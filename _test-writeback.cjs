// 验证写回修复：发一条消息，看记忆库里写回的内容是否**包含角色回答**
// （修复前只写「用户说：…」，角色那半丢了）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = 'http://127.0.0.1:3080';
const AUTHORITY = '127.0.0.1:3080';
const MODEL = 'deepseek-flash';
const MEM = 'http://127.0.0.1:8787';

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
  throw new Error('no secret');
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

const ASK = '请只回一句话：把「青椒」和「土豆」两个词倒过来念。';

(async () => {
  const before = (await (await fetch(`${MEM}/health`, { signal: AbortSignal.timeout(5000) })).json()).total;
  line(`════ 发消息前：记忆库 ${before} 条 ════`);
  line(`  问: ${ASK}\n`);

  const t0 = Date.now();
  const res = await fetch(`${BASE}/v1/agent/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie() },
    body: JSON.stringify({ prompt: ASK, model: MODEL, reasoningEffort: 'off' }),
    signal: AbortSignal.timeout(300000),
  });
  const j = await res.json();
  line(`  HTTP ${res.status} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  line(`  它: ${String(j.content ?? '').replace(/\s+/g, ' ').slice(0, 150)}\n`);

  // 写回是 fire-and-forget，等一会儿
  await new Promise((r) => setTimeout(r, 3000));

  const after = await (await fetch(`${MEM}/memory/recent?limit=5`, { signal: AbortSignal.timeout(8000) })).json();
  const mine = (after.results ?? []).filter((m) => m.source === 'dsh:persona');
  line(`════ 发消息后：共 ${(await (await fetch(`${MEM}/health`, { signal: AbortSignal.timeout(5000) })).json()).total} 条，其中 dsh:persona 的 ${mine.length} 条 ════\n`);

  if (!mine.length) {
    line('  ❌ 没有写回任何东西');
    line('     可能：插件没加载 / 没重启 DSH / 热加载没生效');
    process.exitCode = 1; return;
  }

  const latest = mine[0];
  line(`  最新一条 #${latest.id}（${latest.tokens} tok）：`);
  for (const l of String(latest.content).split('\n')) line(`     ${l}`);
  line('');

  const hasUser = latest.content.includes('用户说：');
  const hasAssistant = latest.content.includes('角色回答：');
  line('════ 判定 ════');
  line(`  ${hasUser ? '✅' : '❌'} 含「用户说：」`);
  line(`  ${hasAssistant ? '✅' : '❌'} 含「角色回答：」   ← 这一条是修复的判据`);
  line(`  ${latest.content.includes('tool') || latest.content.includes('tool_call') ? '❌' : '✅'} 没有工具调用等杂项`);
  line('');
  if (hasUser && hasAssistant) {
    line('  🎉 修复生效：整轮对话（用户 + 角色）都写回了');
  } else {
    line('  ⚠️ 角色那半还是没写回 —— 可能插件跑的仍是旧代码（需要重启 DSH）');
  }
})().catch((e) => line('异常: ' + (e?.stack ?? e)));
