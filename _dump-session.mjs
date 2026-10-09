// 解压 DSH 的 session，看真实的对话事件序列
// 目的：搞清 assistant/message 到底在 turn-stopping 之前还是之后落库
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.join(process.env.USERPROFILE, '.dsh', 'sessions', '--F-ai-flutter-123--');
const sid = process.argv[2];
if (!sid) {
  // 找最新的
  const dirs = fs.readdirSync(root)
    .filter((d) => d.startsWith('session-'))
    .map((d) => ({ d, p: path.join(root, d, 'session.v3.jsonl.zstd') }))
    .filter((x) => fs.existsSync(x.p))
    .sort((a, b) => fs.statSync(b.p).mtimeMs - fs.statSync(a.p).mtimeMs);
  if (!dirs.length) { console.log('没有 session 文件'); process.exit(1); }
  console.log('最新 session:', dirs[0].d);
  var file = dirs[0].p;
} else {
  var file = path.join(root, sid, 'session.v3.jsonl.zstd');
}

const raw = fs.readFileSync(file);
console.log(`压缩 ${(raw.length / 1048576).toFixed(1)} MB`);

let text;
try {
  text = zlib.zstdDecompressSync(raw).toString('utf8');
} catch (e) {
  console.log('同步解压失败:', e.message, '—— 改用流式');
  const chunks = [];
  const dec = zlib.createZstdDecompress();
  dec.on('data', (c) => chunks.push(c));
  await new Promise((res, rej) => { dec.on('end', res); dec.on('error', rej); dec.end(raw); });
  text = Buffer.concat(chunks).toString('utf8');
}
console.log(`解压后 ${(text.length / 1048576).toFixed(1)} MB`);

const lines = text.split('\n').filter((l) => l.trim());
console.log(`事件 ${lines.length} 条\n`);

// 只看最近的事件
const TAIL = Number(process.argv[3]) || 60;
const events = [];
for (const line of lines.slice(-TAIL * 4)) {
  try { events.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
}

console.log(`════ 最后 ${Math.min(events.length, TAIL)} 条事件 ════`);
const INTERESTING = new Set([
  'turn/start', 'turn/end', 'step/start', 'step/end',
  'user/message', 'assistant/message', 'tool/result', 'tool/call',
]);
let turnNo = null;
for (const ev of events.slice(-TAIL)) {
  const t = ev.type ?? ev.event?.type ?? '?';
  const ts = ev.time ? new Date(ev.time).toTimeString().slice(0, 8) : '';
  if (!INTERESTING.has(t)) continue;
  const d = ev.data ?? {};
  if (t === 'turn/start') turnNo = d.turn;
  let extra = '';
  if (t === 'turn/end') extra = ` turn=${d.turn} reason=${JSON.stringify(d.reason)}`;
  if (t === 'user/message') {
    const src = d.source?.kind ?? '?';
    const c = typeof d.content === 'string' ? d.content
      : (Array.isArray(d.content) ? d.content.map((b) => b.type).join('+') : '?');
    extra = ` src=${src}${d.source?.plugin ? '/' + d.source.plugin : ''} [${String(c).slice(0, 40)}]`;
  }
  if (t === 'assistant/message') {
    const c = Array.isArray(d.content) ? d.content.map((b) => b.type).join('+') : typeof d.content;
    const txt = Array.isArray(d.content)
      ? d.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
      : '';
    extra = ` blocks=[${c}] text=${JSON.stringify(txt.slice(0, 40))}`;
  }
  console.log(`  ${ts}  seq=${ev.seq ?? '?'}  ${t}${extra}`);
}
