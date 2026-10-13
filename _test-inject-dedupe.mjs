/**
 * 注入去重（2026-10-13）—— 专测「记忆只在真该注的时候注一次」。
 *
 * 背景：原来 pre-step 里是 `hasMemorySnapshot(decision.messages)`，而
 * `decision.messages` 是**这一轮待发的新消息**、不是历史 → 它永远返回 false →
 * **每条消息都注一遍**（实测一个会话注了 219 次、窗口里堆 64 份）。
 *
 * 这一套测的就是新判据的两条命根子：
 *   ① 库没变 → **不注**（否则等于没修）；
 *   ② 会话被压缩 → **必须补注**（否则快照被折掉、指纹却没变 → 失忆）。
 * 两条必须同时成立，缺一条这个改动就是错的。
 *
 * 用**本地 mock 记忆库**，不碰真库（往真库塞东西是踩过的坑）。
 */
import http from 'node:http';
import { apply, sessionKey } from './lib/index.js';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}${extra ? `  [${extra}]` : ''}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? `  [${extra}]` : ''}`); }
};

// ── mock 记忆库 ──
// `knownFingerprint` 的语义照抄真服务端（server.py 的 /context）：
// 传了且跟当前一致 → {unchanged:true}；否则回全文 + 指纹。
const mock = { text: '【记忆】第一版', fingerprint: 'fp-1', offline: false, calls: [] };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const known = u.searchParams.get('knownFingerprint');
  mock.calls.push(known);
  if (mock.offline) { res.statusCode = 503; res.end('down'); return; }
  res.setHeader('content-type', 'application/json');
  if (known && known === mock.fingerprint) {
    res.end(JSON.stringify({ status: 'success', unchanged: true, fingerprint: mock.fingerprint }));
    return;
  }
  res.end(JSON.stringify({
    status: 'success', unchanged: false, text: mock.text, fingerprint: mock.fingerprint,
  }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

/** 假宿主 ctx：**同名钩子收成数组**（真 cordis 的 `_hooks[name]` 就是数组） */
function makeCtx() {
  const handlers = new Map();
  const ctx = {
    tools: { register: () => {} },
    on: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      return () => {};
    },
    effect: (fn) => { fn(); },
    agents: { get: () => undefined, resume: async () => { throw new Error('用不到'); } },
  };
  return { ctx, handlers };
}

const agentOf = (id) => ({ session: { header: { id } }, followup: () => {} });
const NEXT = async () => ({ messages: [] });
/** 跑一轮 pre-step，返回"这一轮注了几份快照" */
async function step(handlers, agent, decision = { messages: [] }) {
  const pre = handlers.get('agent/pre-step')[0];
  const out = await pre({ agent, turn: 1, step: 1 }, async () => decision);
  return (out?.messages ?? []).length - (decision.messages ?? []).length;
}
/** 敲一个会话事件到**所有**监听器上（真 cordis 是 parallel 派发，全都会跑） */
function emit(handlers, session, event) {
  for (const fn of handlers.get('session/event') ?? []) fn(session, event);
}

try {
  // ════ 0. sessionKey ════
  console.log('\n════ 0. sessionKey（agent / session 两种形状都吃）════');
  ok(sessionKey({ session: { header: { id: 'a' } } }) === 'a', 'agent 形状 → session.header.id');
  ok(sessionKey({ header: { id: 'b' } }) === 'b', 'session 形状 → header.id');
  ok(sessionKey({ session: { id: 'c' } }) === 'c', 'session.id 兜底');
  ok(sessionKey(null) === '' && sessionKey(undefined) === '', 'null/undefined 安全');
  ok(sessionKey({ session: { header: { id: 123 } } }) === '123', '非字符串 id 也成串');

  // ════ 1. 库没变 → 连着多少轮都只注一次 ════
  console.log('\n════ 1. 库没变 → 只注一次（整件事的目标）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false; mock.calls.length = 0;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true, injectAtStep: 1 });
    const a = agentOf('sess-A');

    ok(await step(handlers, a) === 1, '第 1 轮：注（手上没有记录）');
    let extra = 0;
    for (let i = 0; i < 10; i++) extra += await step(handlers, a);
    ok(extra === 0, '接着 10 轮：**一份都不注**', `实际多注 ${extra} 份`);
    ok(mock.calls[0] === null, '第 1 次请求没带 knownFingerprint（手上确实没有）');
    ok(mock.calls[1] === 'fp-1', '第 2 次请求带上了 fp-1');
    ok(mock.calls.length === 11, '每轮都问了一次（11 轮 11 次）—— 问是便宜的，答全文才贵',
      `${mock.calls.length} 次`);
  }

  // ════ 2. 库变了 → 补一次，然后又不动 ════
  console.log('\n════ 2. 库变了（压缩器出新结论 / 改了档案）→ 补一次 ════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    const a = agentOf('sess-A');
    await step(handlers, a);
    ok(await step(handlers, a) === 0, '没变 → 不注');

    mock.text = '【记忆】第二版（多了三条结论）'; mock.fingerprint = 'fp-2';
    const d = await step(handlers, a);
    ok(d === 1, '指纹变了 → 补一份');
    ok(await step(handlers, a) === 0, '补完又不动了');
    ok(await step(handlers, a) === 0, '继续不动');
  }

  // ════ 3. ★ 压缩 → 必须补注（失忆防线）════
  console.log('\n════ 3. ★ 会话被压缩 → 必补（指纹没变也要补）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    const a = agentOf('sess-A');
    const s = { header: { id: 'sess-A' } };

    await step(handlers, a);
    ok(await step(handlers, a) === 0, '压缩前：不注');

    // ⚠️ 这里**故意不改指纹** —— 真实现场就是这样：压缩把快照折掉了，
    //    可记忆库那会儿一个字没变。只比指纹的实现会在这里判"不用注"→ 失忆。
    emit(handlers, s, { type: 'compaction/summary', data: { compactionId: 'c1' } });
    ok(await step(handlers, a) === 1, '★ 压缩后第一轮：**补注一份**');
    ok(await step(handlers, a) === 0, '补完之后继续不动');

    // ⚠️ prune 是「工具结果修剪器」（dsh-compaction-tool-result-pruner）干的：
    // 它只挑 `tool/result` 事件、替换的也只是 tool/result 节点，**碰不到 user/message**，
    // 也就是碰不到我们的快照。而它跑得极频繁（本机一个会话 96 个 compaction 事件里
    // 大部分是它）—— 认它 = 每修一次工具结果就白补一份 3.7 万字符。
    emit(handlers, s, { type: 'compaction/prune', data: {} });
    ok(await step(handlers, a) === 0, 'prune（工具结果修剪）**不该**补 —— 它碰不到快照');

    // 事务括号不该被当成"折了东西"
    emit(handlers, s, { type: 'compaction/start', data: {} });
    emit(handlers, s, { type: 'compaction/end', data: {} });
    ok(await step(handlers, a) === 0, 'compaction/start、/end 只是括号 → 不补（不然每压缩一次白注两份）');

    // 别的会话压缩，不该影响这个会话
    emit(handlers, { header: { id: 'sess-B' } }, { type: 'compaction/summary', data: {} });
    ok(await step(handlers, a) === 0, '**别的会话**被压缩 → 本会话不受影响');

    // 没见过的会话被压缩：不该抛，也不该凭空造记录
    emit(handlers, { header: { id: 'sess-never' } }, { type: 'compaction/summary', data: {} });
    ok(true, '陌生会话的压缩事件不抛错');

    // 日志必须自己说清"这一份为什么突然又注了"—— 事后翻日志排查全靠它
    const realLog = console.log;
    const logs = [];
    console.log = (...a) => logs.push(a.join(' '));
    try {
      emit(handlers, s, { type: 'compaction/summary', data: {} });
      await step(handlers, a);
    } finally { console.log = realLog; }
    const joined = logs.join('\n');
    ok(/被压缩/.test(joined) && /补注入/.test(joined), '作废那一刻留下了日志');
    ok(/压缩后补/.test(joined), '补注那条写着原因"压缩后补"（不是笼统的"首次"）',
      joined.split('\n').filter((l) => /注入记忆/.test(l))[0]?.slice(-14));
  }

  // ════ 4. 会话之间互不干扰 ════
  console.log('\n════ 4. 各会话各记各的（但记忆内容是同一份）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    const a = agentOf('sess-A'), b = agentOf('sess-B');
    ok(await step(handlers, a) === 1, 'A 会话第一轮：注');
    ok(await step(handlers, b) === 1, 'B 会话第一轮：**也要注**（新会话不能没记忆）');
    ok(await step(handlers, a) === 0, 'A 第二轮：不注');
    ok(await step(handlers, b) === 0, 'B 第二轮：不注');
  }

  // ════ 5. 记忆库离线 ════
  console.log('\n════ 5. 记忆库离线 / 空 → 照常对话，恢复后能注 ════');
  {
    mock.fingerprint = 'fp-1'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    const a = agentOf('sess-A');

    mock.offline = true;
    ok(await step(handlers, a) === 0, '离线：不注（也不抛）');
    ok(await step(handlers, a) === 0, '离线继续：还是不注');
    mock.offline = false;
    ok(await step(handlers, a) === 1, '恢复后：立刻注一份（离线期间没记过账）');

    // 空库（text 为空）
    mock.text = '';
    const { ctx: c2, handlers: h2 } = makeCtx();
    apply(c2, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    ok(await step(h2, agentOf('sess-C')) === 0, '空库：不注空壳');
  }

  // ════ 6. 地址不可达 / 没配地址 ════
  console.log('\n════ 6. 地址不通 → 一律不注、不抛 ════');
  {
    const { ctx, handlers } = makeCtx();
    apply(ctx, {
      memoryUrl: 'http://127.0.0.1:9', diaryEnabled: false,
      injectEnabled: true, timeoutMs: 500,
    });
    let threw = null;
    let n = 0;
    try { n = await step(handlers, agentOf('x')); } catch (e) { threw = e; }
    ok(threw === null, '连不上不抛错');
    ok(n === 0, '连不上不注');

    const { ctx: c2, handlers: h2 } = makeCtx();
    apply(c2, { memoryUrl: '', diaryEnabled: false, injectEnabled: true });
    ok(!h2.has('agent/pre-step'), '没配 memoryUrl：插件整体空转，连 pre-step 钩子都不挂');
  }

  // ════ 7. DSH 重启（重新 apply）→ 重新注一次 ════
  console.log('\n════ 7. DSH 重启 → 每个会话重注一次（故意如此）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false;
    const one = makeCtx();
    apply(one.ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    await step(one.handlers, agentOf('sess-A'));

    const two = makeCtx(); // 新进程 = 新记录表
    apply(two.ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    ok(await step(two.handlers, agentOf('sess-A')) === 1, '重启后该会话重注一次（该刷新）');
  }

  // ════ 8. 旧 bug 不回归：不看 decision.messages ════
  console.log('\n════ 8. 旧 bug 不回归（判据不能退回"看消息里有没有快照"）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-1'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true });
    const a = agentOf('sess-A');
    const snapshot = { source: { kind: 'plugin', plugin: 'persona-memory', form: 'snapshot' } };

    // 就算这一轮待发的消息里**已经**躺着一份快照，也仍然只按指纹判：
    // 连注两轮必须只出 1 份（旧的 bug 是永远返回 false → 每轮都注）。
    const first = await step(handlers, a, { messages: [snapshot] });
    ok(first === 1, '待发消息里有快照 → 该注还是注（那本来就不是历史）');
    ok(await step(handlers, a, { messages: [snapshot] }) === 0, '第二轮：仍然按指纹判 → 不注');
    ok(await step(handlers, a) === 0, '第三轮：不注');
  }

  // ════ 9. 注入出来的那条消息带指纹 ════
  console.log('\n════ 9. 快照自带指纹（出事时能一眼看出注的是哪一版）════');
  {
    mock.text = '【记忆】第一版'; mock.fingerprint = 'fp-9'; mock.offline = false;
    const { ctx, handlers } = makeCtx();
    apply(ctx, { memoryUrl: url, diaryEnabled: false, injectEnabled: true, guard: '护栏句子' });
    const pre = handlers.get('agent/pre-step')[0];
    const out = await pre({ agent: agentOf('s'), turn: 1, step: 1 }, NEXT);
    const snap = out.messages[out.messages.length - 1];
    ok(snap.source.plugin === 'persona-memory', '来源标着本插件');
    ok(snap.source.form === 'snapshot', 'form = snapshot（旧判据认的就是这个）');
    ok(snap.source.fingerprint === 'fp-9', '带上了指纹');
    ok(/第一版/.test(snap.content[0].text), '正文是服务端那份');
    ok(/护栏句子/.test(snap.content[0].text), '护栏句子还在');
    ok(/【你的长期记忆】/.test(snap.content[0].text), '标题还在');
  }
} finally {
  server.closeAllConnections?.();
  server.close();
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
console.log(fail === 0 ? '  🎉 全通过' : '  💥 有失败');
process.exitCode = fail === 0 ? 0 : 1;
