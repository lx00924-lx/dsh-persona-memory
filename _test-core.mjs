// 测 dsh-persona-memory 的核心逻辑（不启动 DSH，直接调导出的真实实现）
import {
  resolveConfig, fetchMemory, saveMemory,
  collectTurn, renderTurn, hasMemorySnapshot, textOf, stripSystemNoise,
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

  const o = resolveConfig({ budgetTokens: '500', injectEnabled: false, memoryUrl: '  ' });
  ok(o.budgetTokens === 500, '字符串数字被转成数字', String(o.budgetTokens));
  ok(o.injectEnabled === false, 'injectEnabled=false 生效');
  ok(o.memoryUrl === '', 'memoryUrl 被 trim 成空', JSON.stringify(o.memoryUrl));

  const bad = resolveConfig({ timeoutMs: -1, budgetTokens: 0, maxTurnChars: 'x' });
  ok(bad.timeoutMs === 5000 && bad.budgetTokens === 2000, '非法值回落默认',
    `timeout=${bad.timeoutMs} budget=${bad.budgetTokens}`);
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

console.log('\n════ 5. renderTurn ════');
{
  const s = renderTurn({ users: ['我问了'], assistants: ['它答了'] });
  ok(s.includes('用户说：我问了') && s.includes('角色回答：它答了'), '格式正确');
  const s2 = renderTurn({ users: ['只有用户'], assistants: [] });
  ok(s2 === '用户说：只有用户', '只有用户时不留空行', JSON.stringify(s2));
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

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
if (fail === 0) console.log('  🎉 全通过');
else console.log('  ⚠️ 有失败项，见上');
process.exitCode = fail ? 1 : 0;
