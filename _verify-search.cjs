// 验证 memory_search（主动回忆）在真实 DSH 里能不能用
//
// ⚠️ 判据设计踩过一个坑（记下来免得再犯）：
//   原以为"写一条 10 天前的记忆 → 热区只覆盖 5 天 → 一定不在注入里"。
//   **错了** —— `build_context` 的**温区**会把更早的记忆（带摘要）一并注入，
//   那条 10 天前的记忆就出现在【较早的摘要】里。于是模型答对了，
//   但根本不是靠检索，验证结论是假的。
//
//   现在改成：**提示里明确要求它用 `memory_search` 去查**，且提示里不含答案。
//   这样验的是"工具能不能用、返回得对不对"。
//   （"模型会不会自发去查"是另一个问题，取决于模型能力，不靠这个脚本证。）
//
// 用法:  node _verify-search.cjs
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = 'http://127.0.0.1:3080';
const AUTHORITY = '127.0.0.1:3080';
const MODEL = 'deepseek-flash';
const MEMORY = 'http://127.0.0.1:8787';

// 模型绝无先验的具体值
const BAND = '二手玫瑰';
const QUESTION = '请用 memory_search 工具查一下「我最喜欢的乐队」，然后只回答乐队名。';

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
const check = (n, ok, d = '') => { results.push({ n, ok }); line(`  ${ok ? '✅' : '❌'} ${n}${d ? `  — ${d}` : ''}`); };

(async () => {
  line('════════ memory_search 端到端验证 ════════');
  line(`  判据: 「${BAND}」—— 提示词里不会出现它\n`);

  // ── 0. 前置 ──
  line('【0】前置检查');
  try {
    const health = await (await fetch(`${MEMORY}/health`, { signal: AbortSignal.timeout(5000) })).json();
    check('记忆服务在线', true, `共 ${health.total} 条`);
  } catch (e) {
    check('记忆服务在线', false, e.message);
    process.exitCode = 1; return;
  }

  // ── 1. 写判据记忆 ──
  line('\n【1】写判据记忆');
  const wr = await fetch(`${MEMORY}/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: `用户最喜欢的乐队是「${BAND}」，他说现场特别躁。`,
      kind: 'fact',
      source: `verify:${BAND}`,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!wr.ok) { check('写入判据记忆', false, `HTTP ${wr.status}`); process.exitCode = 1; return; }
  const wj = await wr.json();
  check('写入判据记忆', true, `#${wj.memory?.id ?? wj.id}`);

  // ── 2. 明确要求它用工具查（提示里不含答案）──
  line('\n【2】新建会话，明确要求它用 memory_search 查');
  line(`  提示: ${QUESTION}`);
  const t0 = Date.now();
  let j;
  try {
    const res = await fetch(`${BASE}/v1/agent/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie() },
      body: JSON.stringify({ prompt: QUESTION, model: MODEL, reasoningEffort: 'off' }),
      signal: AbortSignal.timeout(300000),
    });
    j = await res.json();
    line(`  HTTP ${res.status} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    check('DSH 接受请求', false, e.message);
    process.exitCode = 1; return;
  }

  // ── 3. 过程 ──
  const steps = j.steps ?? [];
  line('\n【3】过程');
  if (!steps.length) line('  （没有任何步骤）');
  for (const s of steps) {
    const ev = s.event ?? '?';
    const mark = ev === 'tool_start' ? '▶' : ev === 'tool_end' ? '■' : '·';
    line(`  ${mark} ${s.tool ?? ''}${ev === 'tool_end' ? ` (${s.status ?? '?'})` : ''}`);
    if (s.input) line(`      入: ${String(s.input).replace(/\s+/g, ' ').slice(0, 220)}`);
    if (s.output) line(`      出: ${String(s.output).replace(/\s+/g, ' ').slice(0, 320)}`);
  }

  const content = String(j.content ?? '');
  line('\n【4】它说');
  line(`  ${content.replace(/\s+/g, ' ').slice(0, 300)}`);

  // ── 5. 判定 ──
  line('\n════════ 判定 ════════');
  const called = steps.some((s) => String(s.tool ?? '').includes('memory_search'));
  check('模型调用了 memory_search', called,
    called ? '工具被调用' : '没调用 —— 多半是工具没注册（插件代码改动要重启 DSH）');
  check('答出了判据里的乐队名', content.includes(BAND),
    content.includes(BAND) ? `命中 ${BAND}` : `没命中 ${BAND}`);

  const bad = results.filter((r) => !r.ok);
  line('\n════════ 汇总 ════════');
  if (!bad.length) {
    line('  🎉 全通过 —— 主动回忆可用。');
    line('     · 提示里没有答案，模型自己调 memory_search 查出来了');
  } else {
    line(`  ${bad.length} 项没过：`);
    for (const b of bad) line(`    ❌ ${b.n}`);
    line('\n  排查：');
    line('    1. 重启 DSH 了吗？插件代码改动不会热重载');
    line('    2. 启动日志里有没有 [persona-memory] 已注册 memory_search');
    line('    3. 单测（不启动 DSH）：node _test-search.mjs');
  }

  line('');
  line(`  清理判据记忆: python _clean-test-memory.py  （source=verify:${BAND}）`);
  process.exitCode = bad.length ? 1 : 0;
})().catch((e) => { line('\n异常: ' + (e?.stack ?? e)); process.exitCode = 1; });
