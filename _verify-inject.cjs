// 验证 dsh-persona-memory 真的在工作（重启 DSH 之后跑这个）
//
// 验两件事：
//   ① 注入：往记忆库写一条「模型绝无先验」的事实，然后问 DSH —— 它答得出 = 记忆被注入了
//   ② 写回：这一轮结束后，记忆库行数应该增长
//
// 判据为什么用猫名而不是随机字符串：见 lxai-persona/AGENTS.md §4 ⑤ ——
// 随机串超出小模型的提取能力，会**误判成"没注入"**（这个坑踩过）。
//
// 用法:  node _verify-inject.cjs
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = 'http://127.0.0.1:3080';
const AUTHORITY = '127.0.0.1:3080';
const MODEL = 'deepseek-flash';
const MEMORY = 'http://127.0.0.1:8787';

// 模型不可能凭空知道的具体值
const CAT = '锅贴';
const SECRET = `用户养了一只叫「${CAT}」的橘猫，它特别爱趴在键盘上打断人工作。`;
const QUESTION = '我养的猫叫什么名字？';

function readSecretRaw() {
  const p = path.join(process.env.USERPROFILE, '.dsh', '.credentials.yaml');
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  let inBlock = false, ind = 0;
  for (const line of lines) {
    const m = line.match(/^(\s*)([^\s#][^:]*):\s*$/);
    if (m) {
      const i = m[1].length, k = m[2].trim();
      if (k === 'client-connection/browser-session') { inBlock = true; ind = i; continue; }
      if (inBlock && i <= ind) inBlock = false;
    }
    if (inBlock) { const s = line.match(/^\s*secret:\s*(\S+)\s*$/); if (s) return s[1]; }
  }
  throw new Error('credentials.yaml 里没找到 client-connection/browser-session');
}
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4), 'base64');
function cookie() {
  const key = b64urlDecode(readSecretRaw());
  const now = Date.now();
  const body = b64url(JSON.stringify({ version: 1, authority: AUTHORITY, issuedAt: now, expiresAt: now + 30 * 24 * 3600 * 1000 }));
  const sig = b64url(crypto.createHmac('sha256', key).update(body, 'ascii').digest());
  return `dsh-auth-${b64url(crypto.createHash('sha256').update(AUTHORITY, 'utf8').digest())}=v1.${body}.${sig}`;
}

const line = (s = '') => console.log(s);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  line(`  ${ok ? '✅' : '❌'} ${name}${detail ? `  — ${detail}` : ''}`);
};

async function memTotal() {
  const r = await fetch(`${MEMORY}/health`, { signal: AbortSignal.timeout(5000) });
  return (await r.json()).total;
}
async function memAdd(content, source) {
  const r = await fetch(`${MEMORY}/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, kind: 'fact', source }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`写入失败 HTTP ${r.status}`);
  const j = await r.json();
  return j.id ?? j.memory?.id ?? null;
}

(async () => {
  line('════════ persona-memory 注入验证 ════════');
  line(`  判据事实里的关键值: ${CAT}（提示词里不会出现它）\n`);

  // ── 0. 前置 ──
  line('【0】前置检查');
  let before;
  try {
    before = await memTotal();
    check('记忆服务在线', true, `共 ${before} 条`);
  } catch (e) {
    check('记忆服务在线', false, e.message);
    line('\n  先跑 start-memory.bat，再重跑本脚本。');
    process.exitCode = 1; return;
  }

  // ── 1. 塞判据事实 ──
  line('\n【1】把判据事实写进记忆库');
  const src = `verify:${CAT}`;
  let memId = null;
  try {
    memId = await memAdd(SECRET, src);
    const after = await memTotal();
    check('事实已入库', after === before + 1, `#${memId ?? '?'}，${before} → ${after} 条`);
  } catch (e) {
    check('事实已入库', false, e.message);
    process.exitCode = 1; return;
  }

  // ── 2. 问 DSH（新会话，不带任何历史） ──
  line('\n【2】新建会话问 DSH（不带任何历史，只能靠注入的记忆）');
  line(`  问: ${QUESTION}`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 600000);
  const t0 = Date.now();
  let j;
  try {
    const res = await fetch(`${BASE}/v1/agent/prompt`, {
      method: 'POST', signal: ac.signal,
      headers: { 'Content-Type': 'application/json', Cookie: cookie() },
      body: JSON.stringify({ prompt: QUESTION, model: MODEL, reasoningEffort: 'off' }),
    });
    j = await res.json();
    line(`  HTTP ${res.status} | ${((Date.now() - t0) / 1000).toFixed(1)}s | status=${j.status ?? '?'}`);
    if (res.status !== 200) {
      check('DSH 接受请求', false, `HTTP ${res.status}：${JSON.stringify(j).slice(0, 200)}`);
      process.exitCode = 1; return;
    }
  } catch (e) {
    clearTimeout(timer);
    check('DSH 接受请求', false, e.name === 'AbortError' ? '超时 10 分钟' : e.message);
    process.exitCode = 1; return;
  }
  clearTimeout(timer);

  const content = String(j.content ?? '');
  line(`  它: ${content.replace(/\s+/g, ' ').slice(0, 250)}`);

  // ── 3. 判定 ──
  line('\n════════ 判定 ════════');
  check('DSH 答出了记忆里的猫名（注入生效）', content.includes(CAT),
    content.includes(CAT) ? `命中 ${CAT}` : `没命中 ${CAT} —— 记忆没注入`);

  if (/我不记得|不知道/.test(content) && !content.includes(CAT)) {
    line('     ↳ 它说"不记得"。可能原因：① 插件没挂上 ② 没重启 DSH ③ 记忆库返回为空');
  }

  let after2;
  try { after2 = await memTotal(); } catch { /* 前面已确认在线 */ }
  check('本轮被写回记忆库（写回生效）', after2 > before + 1, `${before + 1} → ${after2} 条`);

  // ── 4. 汇总 ──
  const bad = results.filter((r) => !r.ok);
  line('\n════════ 汇总 ════════');
  if (!bad.length) {
    line('  🎉 全通过 —— 注入和写回都在工作。');
    line('     · 新会话没有任何历史，却答出了猫名 → 记忆确实是从记忆库注入的');
    line('     · 记忆库行数增长 → 这一轮被写回了');
  } else {
    line(`  ${bad.length} 项没过：`);
    for (const b of bad) line(`    ❌ ${b.name}`);
    line('\n  排查顺序：');
    line('    1. 重启 DSH 了吗？用户插件没有热重载。');
    line('    2. 看 DSH 启动日志里有没有 [persona-memory] 已挂载');
    line('    3. mount 配置：~/.dsh/profiles/web/cordis.patch.yml 里的 persona-memory 项');
    line('    4. 单测插件逻辑：node _test-core.mjs');
  }

  line('');
  line(`  清理判据记忆: python _clean-test-memory.py  （或按 source=${src} 手工删）`);
  process.exitCode = bad.length ? 1 : 0;
})().catch((e) => {
  line('\n异常: ' + (e?.stack ?? e));
  process.exitCode = 1;
});
