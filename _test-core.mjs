// 测 dsh-persona-memory 的核心逻辑（不启动 DSH，直接调导出的真实实现）
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  resolveConfig, fetchMemory, saveMemory, clampLimit,
  collectTurn, renderTurn, hasMemorySnapshot, textOf, stripSystemNoise,
  imageLineOf, imagesOfContent, imageTag, trimFlow, renderHit,
  memoryReadValue, imagePartOf,
  syncImageToMedia, withMediaPath, mediaRelOf, syncImagesInEvent,
  memoryBudget, archiveBudget,
} from './lib/index.js';

const MEM = 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? '  — ' + detail : ''}`); }
};

console.log('════ 1. resolveConfig ════');
{
  const d = resolveConfig({});
  ok(d.memoryUrl === 'http://127.0.0.1:8787', '默认 memoryUrl', d.memoryUrl);
  ok(d.budgetTokens === 2000, '默认预算 2000', String(d.budgetTokens));
  ok(d.injectEnabled === true && d.writeBack === true, '注入/写回默认开');
  ok(d.source === 'dsh:persona', 'source 与 ask_brain 区分开', d.source);
  // 写回的原文一字不删（2026-10-13 从 800/20000 改成彻底不设上限）
  ok(d.maxTurnChars === 0, '默认 maxTurnChars = 0（不截断）', String(d.maxTurnChars));
  ok(resolveConfig({ maxTurnChars: 3000 }).maxTurnChars === 3000, '填正整数才真当上限');
  ok(resolveConfig({ maxTurnChars: 800 }).maxTurnChars === 800, '想退回旧行为也能填回去');
  ok(resolveConfig({ maxTurnChars: -5 }).maxTurnChars === 0, '负数 = 不限制');
  ok(resolveConfig({ maxTurnChars: 0 }).maxTurnChars === 0, '显式写 0 = 不限制');
  // 检索条数也不设上限（2026-10-13，和 maxTurnChars 同一个道理）
  ok(d.searchMaxLimit === 0, '默认 searchMaxLimit = 0（不限制）', String(d.searchMaxLimit));
  ok(resolveConfig({ searchMaxLimit: 60 }).searchMaxLimit === 60, '填正整数才是上限');
  ok(resolveConfig({ searchMaxLimit: -1 }).searchMaxLimit === 0, '负数 = 不限制');
  {
    const noCap = resolveConfig({ searchLimit: 10, searchMaxLimit: 0 });
    const capped = resolveConfig({ searchLimit: 10, searchMaxLimit: 30 });
    ok(clampLimit(500, noCap) === 500, '★ 不限制时 limit=500 原样通过（没变成 0 条）');
    ok(clampLimit(undefined, noCap) === 10, '不传 limit → 用默认值 10');
    ok(clampLimit(500, capped) === 30, '★ 填了上限才夹住');
    ok(clampLimit(undefined, capped) === 10, '不传 limit → 默认值（同样受上限约束）');
  }

  const o = resolveConfig({ budgetTokens: '500', injectEnabled: false, memoryUrl: '  ' });
  ok(o.budgetTokens === 500, '字符串数字被转成数字', String(o.budgetTokens));
  ok(o.injectEnabled === false, 'injectEnabled=false 生效');
  ok(o.memoryUrl === '', 'memoryUrl 被 trim 成空', JSON.stringify(o.memoryUrl));

  const bad = resolveConfig({ timeoutMs: -1, budgetTokens: 0, maxTurnChars: 'x' });
  ok(bad.timeoutMs === 5000 && bad.budgetTokens === 2000, '非法值回落默认',
    `timeout=${bad.timeoutMs} budget=${bad.budgetTokens}`);
  ok(bad.maxTurnChars === 0, 'maxTurnChars 非法值 = 不限制（不是悄悄回落成某个数字）',
    String(bad.maxTurnChars));
}

console.log('\n════ 2. textOf（两种事件结构 —— "角色回答丢失"的根因就在这） ════');
{
  // user/message：content 直接挂在 data 上
  ok(textOf({ content: '纯字符串' }) === '纯字符串', 'user：字符串 content');
  ok(textOf({ content: [{ type: 'text', text: '块A' }, { type: 'text', text: '块B' }] }) === '块A块B', 'user：块数组');
  ok(textOf({ content: [{ type: 'image', data: 'xx' }, { type: 'text', text: '只取文本' }] }) === '只取文本', 'user：忽略非文本块');

  // assistant/message：消息包在 message 字段里 —— 漏掉这个就永远拿不到角色的话
  ok(textOf({ message: { content: [{ type: 'text', text: '助手说的话' }] } }) === '助手说的话',
    'assistant：message.content 结构（★关键）');
  ok(textOf({ message: { content: '字符串形式' } }) === '字符串形式', 'assistant：字符串 content');
  ok(textOf({ message: { content: [{ type: 'tool-call', name: 'read' }] } }) === '',
    'assistant：只有 tool-call → 空串（工具调用不进记忆）');
  ok(textOf({ message: { content: [{ type: 'tool-call' }, { type: 'text', text: '说了一句' }] } }) === '说了一句',
    'assistant：tool-call 与 text 混排只取 text');

  ok(textOf({ content: 'user的', message: { content: '不该取这个' } }) === 'user的', '同时存在时优先 content');
  ok(textOf({ content: null }) === '', 'null 安全');
  ok(textOf(undefined) === '' && textOf({}) === '', 'undefined/空对象安全');
  ok(textOf({ message: {} }) === '', 'message 里没有 content 时安全');
}

console.log('\n════ 2.5 stripSystemNoise（防 AGENTS.md 灌进记忆库） ════');
{
  // 实测的真实形态：用户的话后面跟着一大段系统注入的 workspace instructions
  const dirty =
    '请只回一句话：把「青椒」和「土豆」两个词倒过来念。\n' +
    '<system-reminder>\nThe following workspace instructions may be relevant...\n' +
    'Instructions from: AGENTS.md\n# 核心架构与安全准则\n- 本项目是...';
  const clean = stripSystemNoise(dirty);
  ok(clean === '请只回一句话：把「青椒」和「土豆」两个词倒过来念。',
    '剥掉 system-reminder 及其后的全部内容', JSON.stringify(clean.slice(0, 30)));
  ok(stripSystemNoise('<system-reminder>整条都是噪声') === '', '整条都是噪声 → 空串（会被跳过）');
  ok(stripSystemNoise('正常的一句用户话') === '正常的一句用户话', '正常内容不受影响');
  ok(stripSystemNoise('') === '' && stripSystemNoise(undefined) === '', '空/undefined 安全');
  ok(stripSystemNoise('  前后有空白  ') === '前后有空白', '去空白');
}

console.log('\n════ 3. hasMemorySnapshot ════');
{
  const withSnap = [
    { role: 'user', content: '你好' },
    { role: 'user', source: { kind: 'plugin', plugin: 'persona-memory' }, content: '记忆' },
  ];
  ok(hasMemorySnapshot(withSnap) === true, '认得出本插件的快照');
  ok(hasMemorySnapshot([{ role: 'user', content: '你好' }]) === false, '普通历史判定为没有');
  ok(hasMemorySnapshot([
    { role: 'user', source: { kind: 'plugin', plugin: 'time-context' }, content: 'x' },
  ]) === false, '别的插件的快照不算（只认自己）');
  ok(hasMemorySnapshot([]) === false && hasMemorySnapshot(undefined) === false, '空/undefined 安全');
}

console.log('\n════ 4. collectTurn（假 agent，重点验过滤） ════');
{
  // 构造：第 1 轮（含一条插件注入），第 2 轮
  const events = {
    0: { type: 'turn/start', data: { turn: 1 } },
    1: { type: 'user/message', data: { content: '第一轮用户话' } },
    2: { type: 'assistant/message', data: { content: [{ type: 'text', text: '第一轮回答' }] } },
    3: { type: 'turn/start', data: { turn: 2 } },
    4: { type: 'user/message', data: { source: { kind: 'plugin', plugin: 'persona-memory' }, content: '【你的长期记忆】…' } },
    5: { type: 'user/message', data: { content: '第二轮用户话' } },
    6: { type: 'assistant/message', data: { content: '第二轮回答' } },
  };
  const agent = { session: { seq: 7, eventAt: (s) => events[Number(s)] ?? null } };

  const t2 = collectTurn(agent, 2);
  ok(t2 !== null, '拿得到第 2 轮');
  ok(t2.users.join() === '第二轮用户话', '用户话正确（且没混进第 1 轮）', JSON.stringify(t2.users));
  ok(t2.assistants.join() === '第二轮回答', '回答正确', JSON.stringify(t2.assistants));
  ok(!JSON.stringify(t2).includes('长期记忆'), '✅ 插件注入的快照被过滤掉了（关键：否则会回声污染记忆库）');

  // 找不到本轮开头 → 宁可不写
  const t9 = collectTurn(agent, 9);
  ok(t9 === null, 'turn 号对不上时返回 null（不写错数据）');

  // 没有 session 也不能炸
  ok(collectTurn({}, 1) === null, '没有 session 时安全返回 null');
}

console.log('\n════ 4.5 collectTurn 收图片块（2026-10-13 加；漏了就等于"那天没发过图"） ════');
{
  const HASH = '555e5eb3457e260487ceea1fe16ec05d229693e797591180e00c6b89f50283ea';
  const imgBlock = {
    type: 'image',
    attachment: { attachmentId: `sha256:${HASH}`, mediaType: 'image/jpeg', width: 1080, height: 2460, bytes: 261101 },
  };

  // ★ 只发图、不打字：text 是空串。图片块必须在 `if (!text) continue` 之前收，
  //   否则恰恰是"最该记住有张图"的那一轮被整个跳过。
  const only = {
    0: { type: 'turn/start', data: { turn: 1 } },
    1: { type: 'user/message', data: { content: [imgBlock], source: { kind: 'user' } } },
    2: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '我看看' }] } } },
  };
  const t1 = collectTurn({ session: { seq: 3, eventAt: (s) => only[Number(s)] ?? null } }, 1);
  ok(t1 !== null && Array.isArray(t1.images), '只发图那轮拿得到 turn（不是 null）');
  ok(t1.images.length === 1 && t1.images[0].includes(HASH), '★ 图片块被收进来了（实测那条 10-11 13:38 的形状）');
  ok(renderTurn(t1).startsWith('图片：'), '拼出来图片行在最前');

  // 同一张图出现两次（多帧）只记一遍；内容寻址天然去重
  const dup = {
    0: { type: 'turn/start', data: { turn: 1 } },
    1: { type: 'user/message', data: { content: [imgBlock] } },
    2: { type: 'user/message', data: { content: [imgBlock] } },
  };
  ok(collectTurn({ session: { seq: 3, eventAt: (s) => dup[Number(s)] ?? null } }, 1).images.length === 1,
    '同一张图不重复记');

  // 助手消息里的图不收 —— 现在只有用户会发图，多收一层只会多一份噪声
  const asstImg = {
    0: { type: 'turn/start', data: { turn: 1 } },
    1: { type: 'assistant/message', data: { message: { content: [imgBlock, { type: 'text', text: 'x' }] } } },
  };
  ok(collectTurn({ session: { seq: 2, eventAt: (s) => asstImg[Number(s)] ?? null } }, 1).images.length === 0,
    '助手消息里的图块不收（只记用户发的）');

  // 没图的轮次不能凭空多出 images
  const plain = {
    0: { type: 'turn/start', data: { turn: 1 } },
    1: { type: 'user/message', data: { content: '纯文字' } },
  };
  ok(collectTurn({ session: { seq: 2, eventAt: (s) => plain[Number(s)] ?? null } }, 1).images.length === 0,
    '纯文字轮次 images 为空（回归：老行为不变）');
}

console.log('\n════ 5. renderTurn ════');
{
  const s = renderTurn({ users: ['我问了'], assistants: ['它答了'] });
  ok(s.includes('用户说：我问了') && s.includes('角色回答：它答了'), '格式正确');
  const s2 = renderTurn({ users: ['只有用户'], assistants: [] });
  ok(s2 === '用户说：只有用户', '只有用户时不留空行', JSON.stringify(s2));

  // ── 图片占位符：跟文字一起进 content 的那行「图片：…」（2026-10-13 加）──
  const HASH = '555e5eb3457e260487ceea1fe16ec05d229693e797591180e00c6b89f50283ea';
  const imgLine = imageLineOf({
    type: 'image',
    attachment: { attachmentId: `sha256:${HASH}`, mediaType: 'image/jpeg', width: 1080, height: 2460, bytes: 261101 },
  });
  ok(imgLine === `图片：${HASH} 无文件名 1080x2460 image/jpeg 261101字节`,
    '占位符格式：哈希写全（模型要靠它拼磁盘路径）+ 尺寸 + 类型', imgLine.slice(0, 42) + '…');
  ok(!imgLine.includes('sha256'), '不带 sha256: 前缀（磁盘路径上没有它）');
  ok(imageLineOf({ attachment: {} }) === '' && imageLineOf(null) === '',
    '没有 attachmentId 就不记（宁可少一行，也不记个假指针）');

  const got = imagesOfContent(`${imgLine}\n用户说：x`);
  ok(got.length === 1 && got[0].hash.length === 64, '★ 反解出来的哈希正好 64 位', `${got[0]?.hash.length} 位`);
  ok(imagesOfContent('没图的正文').length === 0, '没图 → 空');

  const long = `${imgLine}\n用户说：${'问'.repeat(200)}\n角色回答：${'答'.repeat(400)}`;
  const trimmed = trimFlow(long);
  ok(trimmed.startsWith('[图] '), '★ 超长条目被裁时，图片标记活着（排在行首）', trimmed.slice(0, 8));
  ok(!trimmed.includes(HASH.slice(0, 20)), '裁切后不塞完整哈希（省 token，要哈希就 memory_read）');
  const hit = renderHit({ id: 469, ts: '2026-10-11 13:41', kind: 'event', tokens: 500, content: long });
  // ⚠️ 断言曾写死旧格式 `- [#469 2026-10-11 13:41 事件] [图]`，
  //    后来 renderHit 加了来源标记（`◇原文`）、图标记也带上了尺寸，
  //    于是每次跑都失败。这里钉的是**行首能看到 id / 事件 / [图]** 这件事。
  ok(/^- \[#469 [^\]]*事件\] \[图[^\]]*\]/.test(hit),
    '★ 检索结果行首就看得见"有图"', hit.slice(0, 46));
  ok((hit.match(/\[图\]/g) ?? []).length === 1, '★ 图标记只出现一次（renderHit 与 trimFlow 不能各加一遍）');

  const named = imageLineOf({ attachment: { attachmentId: 'sha256:' + HASH, mediaType: 'image/png', width: 10, height: 20, bytes: 30, name: '截图.png' } });
  ok(imageTag(named) === '[图 截图.png]', '短条目的图标记带文件名（FTS 的语义标签）', imageTag(named));
  ok(imageTag(imgLine) === '[图]', '没有文件名就不硬编一个');

  const withImg = renderTurn({ users: ['看看这张'], assistants: ['嗯'], images: [imgLine] });
  ok(withImg.startsWith(`图片：${HASH}`), '★ 图片行排在正文最前面（放后面会被字数上限和裁切吃掉）');
  ok(renderTurn({ users: [], assistants: [], images: [imgLine] }) === imgLine,
    '★ 只发图不打字的那轮也写得进去');
}

console.log('\n════ 6. 真连记忆库 ════');
{
  const cfg = resolveConfig({ memoryUrl: MEM, budgetTokens: 2000 });
  const mem = await fetchMemory(cfg, null);
  ok(mem.length > 0, 'fetchMemory 拿到内容', `${mem.length} 字符`);
  ok(mem.includes('【最近的记忆】') || mem.includes('记忆库'), '内容形状对');
  console.log('  ── 前 3 行 ──');
  for (const l of mem.split('\n').slice(0, 3)) console.log(`     ${l}`);

  // 离线时不能抛
  const off = await fetchMemory(resolveConfig({ memoryUrl: 'http://127.0.0.1:9', timeoutMs: 800 }), null);
  ok(off === '', '记忆库离线时返回空串（不抛、不阻塞）');

  const empty = await fetchMemory(resolveConfig({ memoryUrl: '' }), null);
  ok(empty === '', 'memoryUrl 为空时早退');

  // 写一条再删掉（验证 saveMemory 真的能写）
  //
  // ⚠️ **必须真的删掉**。这里以前只写不删（注释写着"再删掉"但没删），
  // 于是每跑一次测试就往**用户真实的记忆库**里留一条 `测试写入 ZZPMTEST…`，
  // 而且 `source=test:persona-memory` 不在 exclude_sources 里 ——
  // 结果是它**每轮都被注入进上下文**。实测积了 3 条才被发现。
  // 测试不许弄脏用户的数据。
  const mark = 'ZZPMTEST' + Date.now();
  const r = await saveMemory(resolveConfig({ memoryUrl: MEM }), `测试写入 ${mark}`, 'event', 'test:persona-memory', null);
  ok(r !== null, 'saveMemory 写入成功', r ? `id=${r.memory?.id ?? r.id ?? '?'}` : '返回 null');

  const mid = r?.memory?.id ?? r?.id;
  if (mid != null) {
    const del = await fetch(`${MEM}/memory/${mid}`, { method: 'DELETE' });
    ok(del.ok, '写完立刻删掉（不留垃圾在用户的库里）', `DELETE /memory/${mid} → ${del.status}`);
    const back = await fetch(`${MEM}/memory/${mid}`);
    ok(back.status === 404, '确认删干净了', `再取 → HTTP ${back.status}`);
  }
}

console.log('\n════ 7. memory_read 取值（带图那条要能把图块交出去） ════');
{
  const HASH = '555e5eb3457e260487ceea1fe16ec05d229693e797591180e00c6b89f50283ea';
  const imgLine = `图片：${HASH} 无文件名 1080x2460 image/jpeg 261101字节`;
  const hash2 = 'a'.repeat(64);

  const v = memoryReadValue(
    { id: 814, ts: '2026-10-13 21:08', kind: 'event', source: 'dsh:persona', content: `${imgLine}\n用户说：帮我看看\n角色回答：嗯` },
    true,
  );
  ok(v.found === true && v.text.includes('用户说：帮我看看'), '正文照旧原样返回（回归）');
  ok(v.images.length === 1, '★ 交出一个图片块', JSON.stringify(v.images[0]).slice(0, 80));
  ok(v.images[0].attachmentId === `sha256:${HASH}`, '★ attachmentId 带 sha256: 前缀（宿主认这个形状）');
  ok(v.images[0].width === 1080 && v.images[0].height === 2460 && v.images[0].bytes === 261101,
    '尺寸与字节数拆回来了（不用读图就能判断值不值得读）');
  ok(v.images[0].mediaType === 'image/jpeg', 'mediaType 拆回来了', v.images[0].mediaType);
  ok(!('name' in v.images[0]), '「无文件名」不编一个假文件名');

  const v2 = memoryReadValue({ id: 5, content: `图片：${hash2} 截图.png 10x20 image/png 30字节\n用户说：x` }, true);
  ok(v2.images[0].name === '截图.png', '有文件名就带上', v2.images[0].name);

  const multi = memoryReadValue({ id: 9, content: `图片：${HASH} a.png 1x1 image/png 1字节\n图片：${hash2} b.png 2x2 image/png 2字节` }, true);
  ok(multi.images.length === 1, '★ 多图只回第一张（一张图 1000+ tokens，全回会把窗口吃干净）');

  ok(memoryReadValue({ id: 6, content: '普通文字记忆' }, true).images.length === 0, '没图 → 空数组');
  ok(memoryReadValue({ id: 7, content: `图片：${HASH} x.png 1x1 image/png 1字节` }, false).images.length === 0,
    'imageNote 关掉时连图块都不解析（那是开关的意义）');
  ok(imagePartOf('图片：这不是哈希 无文件名 1x1 image/png 1字节') === null, '哈希不合法 → null（不构造假附件）');
}

console.log('\n════ 8. 图片镜像（记忆自足：db + data/media 就是一个完整记忆） ════');
{
  const HASH = '7f72799950d0c5ae659a11d366b05fc5db2599c6f29b518d2a1d57ecdda372d6';
  const ATT = join(homedir(), '.dsh', 'attachments', 'v1', 'objects');
  const MEDIA = join(homedir(), 'lxai-memory', 'data', 'media');
  const off = { mediaDir: '', attachmentDir: '' };

  ok(syncImageToMedia(HASH, off) === '', 'mediaDir 留空 = 关（老配置一行不用改）');
  ok(syncImageToMedia('不是哈希', off) === '', '哈希看着不对 → 不动作');
  ok(mediaRelOf(HASH, { mediaDir: 'X' }) === `media/7f/${HASH}`, '相对路径：前两位当子目录（和附件库同一套）');
  ok(mediaRelOf(HASH, off) === '', '没配 mediaDir → 空');

  // ⚠️ 这里只测"源不存在"那一支，**绝不往用户的 media 目录里写测试文件**。
  //    真正落地那一支已经由 `_mirror-media.py` 对 311 个真实文件逐字节复验过了。
  ok(!existsSync(join(ATT, 'ff', 'f'.repeat(64))), '测试前提：这个假哈希在附件库里确实不存在');
  ok(syncImageToMedia('f'.repeat(64), { mediaDir: MEDIA, attachmentDir: ATT }) === '',
    '★ 源文件不在 → 返回空（不抛、不阻塞写回）');
  ok(syncImageToMedia(HASH, { mediaDir: MEDIA, attachmentDir: 'C:\\不存在的目录' }) === '',
    '附件库路径写错 → 返回空（不抛）');

  const line = `图片：${HASH} image.png 340x374 image/png 75820字节`;
  const cfg = { mediaDir: MEDIA, attachmentDir: ATT };
  const withPath = withMediaPath(line, cfg);
  ok(withPath.endsWith(`media/7f/${HASH}`), '★ 镜像成功时把路径补进行尾', withPath.slice(-46));
  ok(withMediaPath(withPath, cfg) === withPath, '★ 幂等：再调一次不会越加越长');
  ok(withMediaPath(line, off) === line, '关掉时原样返回');
  ok(withMediaPath('用户说：没有图', cfg) === '用户说：没有图', '不是图片行 → 原样返回');
  // 文件名里有空格时不能按空格切 —— 得整段替换
  const spaced = `图片：${HASH} 我 的 截 图.png 10x20 image/png 30字节`;
  const ws = withMediaPath(spaced, cfg);
  ok(ws.startsWith(spaced) && ws.endsWith(`media/7f/${HASH}`), '带空格的文件名不被截断');

  const v = memoryReadValue(
    { id: 820, ts: '2026-10-13 21:14', kind: 'event', source: 'dsh:persona',
      content: `${withPath}\n用户说：看这张\n角色回答：嗯` },
    true,
  );
  ok(v.text.startsWith('[#820 2026-10-13 21:14 事件 dsh:persona]（其中图片在记忆目录里也有一份：data/media/7f/'),
    '★ 读全文时点明镜像位置（换机器后模型能直接 read_image 读它）');
  ok(v.text.includes('用户说：看这张'), '正文一字没动（原文与库里逐字一致）');
  ok(v.images.length === 1 && v.images[0].attachmentId === `sha256:${HASH}`, '图块照旧');
  ok(!memoryReadValue({ id: 1, content: '没有图的记忆' }, true).text.includes('media/'),
    '没图的记忆不加那句');

  // ── 实时镜像：收到消息那一刻就存，不等 turn/end 写回 ──
  const imgEvent = {
    type: 'user/message',
    data: { content: [{ type: 'image', attachment: { attachmentId: `sha256:${HASH}` } }, { type: 'text', text: '看这张' }] },
  };
  ok(syncImagesInEvent(imgEvent, off).length === 0, 'mediaDir 关着 → 不动作（老配置一行不用改）');
  ok(syncImagesInEvent(imgEvent, cfg).length === 1, '★ 收到带图消息就地同步一张', JSON.stringify(syncImagesInEvent(imgEvent, cfg)));
  ok(syncImagesInEvent(imgEvent, cfg)[0] === `media/7f/${HASH}`, '返回的是相对路径');
  // 幂等 + 同事件内去重（同一张图出现两次只报一次）
  const dupEvent = { type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: `sha256:${HASH}` } }, { type: 'image', attachment: { attachmentId: `sha256:${HASH}` } }] } };
  ok(syncImagesInEvent(dupEvent, cfg).length === 1, '同一事件里重复的同一张图只算一次');
  ok(syncImagesInEvent({ type: 'user/message', data: { content: [{ type: 'text', text: '纯文字' }] } }, cfg).length === 0,
    '纯文字消息 → 空');
  ok(syncImagesInEvent({ type: 'user/message', data: {} }, cfg).length === 0, '没有 content → 空（不炸）');
  ok(syncImagesInEvent(imgEvent, { mediaDir: MEDIA, attachmentDir: 'C:\\不存在' }).length === 0,
    '附件库路径错 → 空（不抛、不影响对话）');
}

console.log('\n════ 9. 注入预算：按比例还是固定值（2026-10-19 补的）════');
{
  // ── memoryBudget：有窗口按比例，没窗口用固定值，且**比例值不能小于固定值** ──
  const m = (o) => memoryBudget(resolveConfig(o));
  ok(m({}) === 2000, '没填窗口 → 用固定值 2000', String(m({})));
  ok(m({ contextWindow: 0 }) === 2000, 'contextWindow=0 → 用固定值', String(m({ contextWindow: 0 })));
  ok(m({ contextWindow: 'abc' }) === 2000, '窗口填了非数字 → 回落固定值', String(m({ contextWindow: 'abc' })));
  ok(m({ contextWindow: 15000 }) === 3000, '窗口 15K × 20% = 3000', String(m({ contextWindow: 15000 })));
  ok(m({ contextWindow: 1000000 }) === 200000, '窗口 1M × 20% = 20 万', String(m({ contextWindow: 1000000 })));
  // ⚠️ 这条是真正要钉的：窗口填小了（比如填错成 8000），按比例只有 1600，
  //    那会把记忆饿到比默认还少 —— Math.max 兜住，必须仍给 2000。
  ok(m({ contextWindow: 8000 }) === 2000, '★ 窗口填错成 8000 → 不能被饿到 1600', String(m({ contextWindow: 8000 })));

  // ── archiveBudget：比例 + 绝对上限；没窗口时保守 1500（不反客为主挤掉记忆）──
  const a = (o) => archiveBudget(resolveConfig(o));
  ok(a({}) === 1500, '没填窗口 → 保守 1500（不反客为主）', String(a({})));
  ok(a({ contextWindow: 15000 }) === 1500, '窗口 15K × 10% = 1500', String(a({ contextWindow: 15000 })));
  // ⚠️ 绝对上限：1M × 10% = 10 万 token 给四份 .md 纯属浪费
  ok(a({ contextWindow: 1000000 }) === 8000, '★ 窗口 1M → 被 8000 上限压住，不是 10 万', String(a({ contextWindow: 1000000 })));
  ok(a({ contextWindow: 1000000, archiveMaxTokens: 3000 }) === 3000, '自定义上限 3000 生效');
  ok(a({ archiveMaxTokens: 1000 }) === 1000, '没窗口 + 自定义上限 1000 → 取小的', String(a({ archiveMaxTokens: 1000 })));
  // 窗口刚好卡在边界：15K × 10% = 1500 = 保守值
  // 14999 × 0.1 = 1499.9 → Math.round 给 1500（说明真的在算，不是直接返回常量）
  ok(a({ contextWindow: 14999 }) === 1500, '窗口 14999 × 10% = 1499.9 → 四舍五入 1500', String(a({ contextWindow: 14999 })));

  // ── 同一份 cfg 两个预算各算各的，且都要能传下去（档案段截断在服务端按它干）──
  const c9 = resolveConfig({ contextWindow: 1000000 });
  ok(memoryBudget(c9) === 200000 && archiveBudget(c9) === 8000,
    '同一份 cfg：记忆 20 万 / 档案 8000，互不影响',
    `mem=${memoryBudget(c9)} arc=${archiveBudget(c9)}`);
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
if (fail === 0) console.log('  🎉 全通过');
else console.log('  ⚠️ 有失败项，见上');
process.exitCode = fail ? 1 : 0;
