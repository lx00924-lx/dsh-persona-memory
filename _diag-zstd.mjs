// 诊断 session 文件的 zstd 结构
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.join(process.env.USERPROFILE, '.dsh', 'sessions', '--F-ai-flutter-123--');
const dirs = fs.readdirSync(root)
  .filter((d) => d.startsWith('session-'))
  .map((d) => ({ d, p: path.join(root, d, 'session.v3.jsonl.zstd') }))
  .filter((x) => fs.existsSync(x.p))
  .sort((a, b) => fs.statSync(b.p).mtimeMs - fs.statSync(a.p).mtimeMs);
const file = dirs[0].p;
const raw = fs.readFileSync(file);
console.log(`文件: ${file}`);
console.log(`大小: ${raw.length} 字节`);
console.log(`头 8 字节: ${[...raw.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);

// zstd 魔数 28 B5 2F FD —— 数一下有多少帧
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
let count = 0, pos = 0;
const positions = [];
while (true) {
  const i = raw.indexOf(MAGIC, pos);
  if (i < 0) break;
  count++;
  if (positions.length < 5) positions.push(i);
  pos = i + 4;
}
console.log(`zstd 魔数出现次数: ${count}  （前几个位置: ${positions.join(', ')}）`);
console.log(count > 1 ? '→ 多帧文件，同步解压只能拿第一帧' : '→ 单帧');

// 同步解压实际拿到多少
try {
  const out = zlib.zstdDecompressSync(raw);
  console.log(`同步解压: ${out.length} 字节`);
  console.log(`前 200 字符: ${out.toString('utf8').slice(0, 200)}`);
} catch (e) {
  console.log('同步解压失败:', e.message);
}

// 流式解压（看能不能吃多帧）
try {
  const chunks = [];
  const dec = zlib.createZstdDecompress();
  dec.on('data', (c) => chunks.push(c));
  await new Promise((res, rej) => { dec.on('end', res); dec.on('error', rej); dec.end(raw); });
  const out = Buffer.concat(chunks);
  console.log(`流式解压: ${out.length} 字节`);
  const text = out.toString('utf8');
  const lines = text.split('\n').filter((l) => l.trim());
  console.log(`行数: ${lines.length}`);
  if (lines.length) {
    console.log('最后 3 行的前 120 字符:');
    for (const l of lines.slice(-3)) console.log('  ' + l.slice(0, 120));
  }
} catch (e) {
  console.log('流式解压失败:', e.message);
}
