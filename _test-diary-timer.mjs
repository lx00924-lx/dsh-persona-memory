// 测「每天到点自动让角色写日记」的定时器（不启动 DSH，直接驱动真实实现）。
//
// 为什么非要写这个测试：定时器的 bug **一天才暴露一次**，而且坏了的样子
// 和"今天还没到点"长得一模一样 —— 没人会盯着两天日志去发现它没触发。
// 所以这里把表拨快：patch 全局 Date + setInterval，手动敲 tick，
// 几分钟里就能把"跨天""错过那一分钟""会话是冷的要唤醒""唤醒失败"全验一遍。
//
// 跑法：node _test-diary-timer.mjs
// ⚠️ 全程**不联网、不碰记忆库、不碰真档案**：假 ctx + 假 agent，只验定时器自己。

import { apply, resolveConfig, localDay, localHm, shouldFireDiary, diaryTargetDay, fetchDiaryDays } from './lib/index.js';

let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? '  — ' + detail : ''}`); }
};

// ════════ 1. localDay / localHm 必须是**本地**时间 ════════
//
// 这是整个定时器最容易埋雷的一处：写 `toISOString().slice(0,10)` 也可以"看起来对"，
// 但那是 UTC —— 东八区的 22:00 在它眼里是**同一天的 14:00**，
// 于是日记要么提前 8 小时写，要么"今天是几号"整个错位（跨零点时差一天）。
// 判据不能拿固定串比对（换台机器换个时区就假失败），要比"本地 getter 换算出来的值"。
console.log('════ 1. localDay / localHm 用的是本地时间 ════');
{
  const d = new Date(2026, 9, 12, 22, 0, 30); // 本地 2026-10-12 22:00:30
  ok(localDay(d) === '2026-10-12', 'localDay 给出本地日期', localDay(d));
  ok(localHm(d) === '22:00', 'localHm 给出本地时分', localHm(d));
  // 直接指认那个坑：`toISOString` 给的是 UTC 时分，非 UTC 时区下**必然对不上** ——
  // 写错的话日记会按 UTC 的 14:00 触发（东八区），也就是"提前 8 小时"。
  // ⚠️ 判据要挑**凌晨**的时刻才看得出日期差：本地 22:00 在 UTC 仍是同一天，拿它验日期等于没验。
  const offsetMin = d.getTimezoneOffset();
  const hhmmUtc = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  ok(offsetMin === 0 ? hhmmUtc === '22:00' : hhmmUtc !== '22:00',
    '与 toISOString（UTC）的时分差异符合本机时区',
    `UTC 偏移 ${-offsetMin / 60} 小时 → UTC 说是 ${hhmmUtc}`);
  const dDawn = new Date(2026, 9, 12, 2, 0, 0); // 本地凌晨两点
  const utcDawnDay = dDawn.toISOString().slice(0, 10);
  ok(offsetMin === 0 ? utcDawnDay === '2026-10-12' : utcDawnDay !== '2026-10-12',
    '凌晨时刻的"今天是几号"本地与 UTC 会差一天（日期必须取本地）',
    `本地 ${localDay(dDawn)} / UTC ${utcDawnDay}`);
  // 补零：个位数月份/日期/时分不能漏 0，否则 '2026-1-2' 这种串既不能比大小也不好读
  const d2 = new Date(2026, 0, 2, 9, 5, 0);
  ok(localDay(d2) === '2026-01-02', '月/日补零', localDay(d2));
  ok(localHm(d2) === '09:05', '时/分补零（这一条是 >= 字典序比较的前提）', localHm(d2));
}

// ════════ 2. resolveConfig：四个新键 ════════
console.log('\n════ 2. resolveConfig 的日记配置 ════');
{
  ok(resolveConfig({}).diaryEnabled === false, '默认不开（不装好就自动写日记是越权）');
  ok(resolveConfig({ diaryEnabled: true }).diaryEnabled === true, '显式 true 才开');
  ok(resolveConfig({ diaryEnabled: 'yes' }).diaryEnabled === false, "只认布尔 true（'yes' 这种当没填）");
  ok(resolveConfig({}).diaryAt === '00:01', '默认时间 00:01（给刚过完的那天收尾，见 diaryTargetDay）');

  // 格式归一
  ok(resolveConfig({ diaryAt: '9:05' }).diaryAt === '09:05', "'9:05' → '09:05'", resolveConfig({ diaryAt: '9:05' }).diaryAt);
  ok(resolveConfig({ diaryAt: ' 22:00 ' }).diaryAt === '22:00', '两侧空格被吃掉');
  ok(resolveConfig({ diaryAt: '22:00:00' }).diaryAt === '00:01', '多写秒 → 回落默认值（不猜）');
  ok(resolveConfig({ diaryAt: '乱写' }).diaryAt === '00:01', '垃圾值回落默认值，不抛');
  ok(resolveConfig({ diaryAt: null }).diaryAt === '00:01', 'null 回落默认值');

  // ⚠️ 范围校验 —— 只验格式的话这两个会"通过"然后永远不触发，且日志里毫无异常
  ok(resolveConfig({ diaryAt: '25:00' }).diaryAt === '00:01', "'25:00' 越界 → 回落（不是永远不响的静默坑）");
  ok(resolveConfig({ diaryAt: '9:99' }).diaryAt === '00:01', "'9:99' 分越界 → 回落");
  ok(resolveConfig({ diaryAt: '23:59' }).diaryAt === '23:59', '边界 23:59 收');
  ok(resolveConfig({ diaryAt: '00:00' }).diaryAt === '00:00', '边界 00:00 收');

  const def = resolveConfig({});
  ok(def.diaryPrompt.length > 10, '有默认提示词', `${def.diaryPrompt.length} 字`);
  ok(!/必须|一定要|务必/.test(def.diaryPrompt), '默认提示词里没有硬性要求（写不写由模型定）');
  ok(/不写/.test(def.diaryPrompt), '默认提示词明确允许"不写"');
  // ⚠️ 默认提示词里**不能**出现"今天"：日期由插件钉在最前面（见 fire()），
  // 这里再写一个"今天"就等于给了两个互相竞争的时间基准。
  ok(!/今天/.test(def.diaryPrompt), '默认提示词里没有含糊的"今天"（日期归插件管）');
  ok(resolveConfig({ diaryPrompt: '   ' }).diaryPrompt === def.diaryPrompt, '空白提示词回落默认值');
  ok(resolveConfig({ diarySessionId: ' abc ' }).diarySessionId === 'abc', 'diarySessionId 去空格');
  ok(resolveConfig({}).diarySessionId === '', 'diarySessionId 默认空 = 用最近活跃的会话');
}

// ════════ 3. shouldFireDiary 的真值表 ════════
console.log('\n════ 3. shouldFireDiary 什么时候该响 ════');
{
  const cfg = { diaryAt: '22:00' };
  const at = (s) => new Date(s); // 无时区后缀 → 按本地时间解释，正是我们要的
  ok(shouldFireDiary(cfg, at('2026-10-12T22:00:00'), '') === true, '正好 22:00 → 响');
  ok(shouldFireDiary(cfg, at('2026-10-12T21:59:59'), '') === false, '21:59 还差一秒 → 不响');
  ok(shouldFireDiary(cfg, at('2026-10-12T22:37:00'), '') === true, '22:37 才想起来 → 补写（>= 的意义）');
  ok(shouldFireDiary(cfg, at('2026-10-12T23:59:00'), '') === true, '当天最后一分钟仍然补');
  ok(shouldFireDiary(cfg, at('2026-10-12T02:00:00'), '') === false, '凌晨 2 点 → 不响（新的一天还没到点）');
  ok(shouldFireDiary(cfg, at('2026-10-12T22:00:00'), '2026-10-12') === false, '今天已经塞过 → 不再塞');
  ok(shouldFireDiary(cfg, at('2026-10-13T22:00:00'), '2026-10-12') === true, '到了第二天 → 又响');
  ok(shouldFireDiary(cfg, at('2026-10-13T09:00:00'), '2026-10-12') === false,
    '隔天早上启动 → 不补昨天的（跨天不追）');
  // 字典序 == 时间序，这是用字符串比较的前提
  ok('09:05' < '10:00' && '10:00' < '22:00' && '22:00' > '09:05', 'HH:MM 补零后字典序等于时间序');
  // 午夜整点的配置也要能被 >= 命中（00:00 是唯一"一整天都满足"的值）
  ok(shouldFireDiary({ diaryAt: '00:00' }, at('2026-10-12T00:00:30'), '') === true, '00:00 配置在零点响');
}

// ════════ 3.1 夜里配置写**昨天**（diaryTargetDay） ════════
//
// ⚠️ 这一节 2026-10-12 新加、**2026-10-15 改过一轮**。默认时间定在 00:01 =
// "给刚过完的那天收尾"，那一刻 `localDay()` 已经是新的一天 —— 不处理的话
// 昨天一整天会被记到今天头上，而今天才刚开始、什么都没发生。
//
// ⚠️ 2026-10-15 修的是「**白天补发也该写昨天**」：原来过了早上 5 点就改口写"今天"，
// 于是只要 DSH 不重启，5 点后必然多响一次，写一篇刚开始几个小时的今天，
// 还把名额占掉、让次日 00:01 真正该收尾时哑火 —— 那天永远停在半篇。
// 事故现场：2026-10-15 08:07 收到一条"写 2026-10-15"，而那天只过了 8 小时。
console.log('\n════ 3.1 夜里配置该写哪一天 ════');
{
  const at = (s) => new Date(s);
  const D = { diaryAt: '00:01' };

  ok(diaryTargetDay(at('2026-10-12T00:01:00'), D.diaryAt) === '2026-10-11',
    '00:01 触发 → 写昨天', diaryTargetDay(at('2026-10-12T00:01:00'), D.diaryAt));
  ok(diaryTargetDay(at('2026-10-12T00:00:30'), D.diaryAt) === '2026-10-11', '00:00 也一样是昨天');
  ok(diaryTargetDay(at('2026-10-12T04:59:00'), D.diaryAt) === '2026-10-11', '凌晨 4:59 仍是昨天');

  // ★ 下面四条是 2026-10-15 修的那条线：白天/晚上补发，收的仍是「刚过完的那天」
  ok(diaryTargetDay(at('2026-10-12T05:00:00'), D.diaryAt) === '2026-10-11',
    '★ 5:00 仍是昨天（旧代码从这里开始改口写"今天"）');
  ok(diaryTargetDay(at('2026-10-12T08:07:00'), D.diaryAt) === '2026-10-11',
    '★ 早上 8 点补发 → 还是昨天（当天只过 8 小时，写它必然是半篇）');
  ok(diaryTargetDay(at('2026-10-12T13:00:00'), D.diaryAt) === '2026-10-11',
    '★ 下午才补 → 仍写昨天（补的是"刚过完的那天"；今天还没过完）');
  ok(diaryTargetDay(at('2026-10-12T23:59:00'), D.diaryAt) === '2026-10-11',
    '★ 深夜 23:59 补发 → 也写昨天（此刻只有它是一整个完整的天）');

  // 配置在白天/晚上时，这个函数不该介入：那是"当天写当天"，用户自己选的
  ok(diaryTargetDay(at('2026-10-12T22:00:00'), '22:00') === '2026-10-12', '22:00 配置 → 写当天');
  ok(diaryTargetDay(at('2026-10-12T02:00:00'), '22:00') === '2026-10-12',
    '22:00 配置在凌晨也不改日子');
  ok(diaryTargetDay(at('2026-10-12T13:00:00'), '13:00') === '2026-10-12',
    '白天配置（13:00）→ 写当天（firingAtNight 为 false）');

  // 跨月/跨年边界：减一天不能靠字符串
  ok(diaryTargetDay(at('2026-11-01T00:01:00'), D.diaryAt) === '2026-10-31', '跨月：11-01 凌晨 → 10-31',
    diaryTargetDay(at('2026-11-01T00:01:00'), D.diaryAt));
  ok(diaryTargetDay(at('2027-01-01T00:01:00'), D.diaryAt) === '2026-12-31', '跨年：01-01 凌晨 → 12-31',
    diaryTargetDay(at('2027-01-01T00:01:00'), D.diaryAt));
  ok(diaryTargetDay(at('2027-01-01T09:00:00'), D.diaryAt) === '2026-12-31',
    '跨年 + 白天补发 → 12-31（减一天不能用字符串算）');

  // ⚠️ 去重键是**触发日**：同一天里不管目标天怎么翻，都只响一次
  ok(shouldFireDiary(D, at('2026-10-12T00:01:00'), '2026-10-12') === false,
    '今天已触发过 → 00:01 不再响（防同一天重复塞）');
  ok(shouldFireDiary(D, at('2026-10-12T05:00:00'), '2026-10-12') === false,
    '★ 5 点目标天翻面，但触发日没变 → 不响（2026-10-15 修的就是这条）');
  ok(shouldFireDiary(D, at('2026-10-12T08:07:00'), '2026-10-12') === false,
    '★ 早上 8 点同理不响（旧代码在这里冒出一条"写今天"）');
  ok(shouldFireDiary(D, at('2026-10-12T23:59:00'), '2026-10-12') === false,
    '同一天最后一分钟也不响');
  ok(shouldFireDiary(D, at('2026-10-12T00:01:00'), '2026-10-11') === true,
    '昨天触发过、今天还没 → 响（写 10-11）');
  ok(shouldFireDiary(D, at('2026-10-13T00:01:00'), '2026-10-12') === true,
    '★ 到了第二天凌晨 → 又响（写 10-12）');

  // ★ 把事故的完整形状钉在这里（免得以后有人把它"简化"回去）
  ok(shouldFireDiary(D, at('2026-10-15T08:07:00'), '2026-10-14') === true,
    '★ 10-15 08:07 会响一次（旧代码在这里写下半篇 10-15）');
  ok(shouldFireDiary(D, at('2026-10-16T00:01:00'), '2026-10-15') === true,
    '★ 10-16 00:01 正常收尾 10-15 —— 旧代码在这里哑掉（目标天 10-15 == firedDay）');
}

// ════════ 3.2 重启不重复问（fetchDiaryDays） ════════
//
// ⚠️ 2026-10-12 加。`firedOn` 只在内存里，DSH 一重启就清空；而重启时早过了
// `diaryAt`，`shouldFireDiary` 又是 `>=`（补写语义）—— 于是**每次重启都补发一次**。
// 用户当天重启两回就收了两条"该写日记了"，看着像这提醒自己冒出来。
// 修法：启动时读一次库 —— 库里已经有"这一刻该收尾那天"的日记，就把**今天**标记成已触发。
// ⚠️ 2026-10-15：标记的从"目标天"改成了"触发日"（当天），理由见 3.1 节。
console.log('\n════ 3.2 重启后用库里的日记判断，不重复问 ════');
{
  const at = (s) => new Date(s);
  const D = { diaryAt: '00:01' };

  ok(localDay(at('2026-10-12T13:00:00')) === '2026-10-12', 'localDay 用本地日期（不是 UTC 的 toISOString）');

  // 记忆库没配 → 空集合（宁可多问一次，也不要因为没配就整天不问）
  const empty = await fetchDiaryDays({ memoryUrl: '', timeoutMs: 1000 });
  ok(empty instanceof Set && empty.size === 0, 'memoryUrl 为空 → 返回空集合');

  // 连不上 → 也是空集合，不能抛
  const dead = await fetchDiaryDays({ memoryUrl: 'http://127.0.0.1:1', timeoutMs: 800 });
  ok(dead instanceof Set && dead.size === 0, '记忆库连不上 → 空集合（不抛异常）');

  // 真库（起了才验）—— 顺便把索引格式钉一下：results[].day
  const real = await fetchDiaryDays({ memoryUrl: 'http://127.0.0.1:8787', timeoutMs: 3000 });
  if (real.size > 0) {
    ok(real.has('2026-10-12'), '真库索引解析出 2026-10-12（results[].day 的格式没变）', [...real].join(','));
    ok([...real].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)), '解析出来的全是日期，没混进别的东西');
  } else {
    console.log('  skip  记忆库没起，跳过真库那条（空集合这个行为上面已验）');
  }

  // ★ 这一节的核心：把两半拼起来看"重启后会不会重复问"
  const already = new Set(['2026-10-10', '2026-10-11', '2026-10-12']);
  const noon = at('2026-10-12T13:00:00');
  const target = diaryTargetDay(noon, D.diaryAt);
  ok(target === '2026-10-11', '13:00 补发 → 目标天是昨天（今天还没过完）', target);
  // ⚠️ 标记的是**触发日**（今天 = 10-12），不是目标天（10-11）—— 见 shouldFireDiary
  let firedOn = already.has(target) ? localDay(noon) : '';
  ok(firedOn === '2026-10-12', '库里已有那天的日记 → 标记成"10-12 已触发过"', firedOn);
  ok(shouldFireDiary(D, noon, firedOn) === false,
    '★ 库里写过 → 重启后不再补发（这就是修的那个毛病）');
  ok(shouldFireDiary(D, noon, '') === true,
    '库里没有（那天真没写）→ 照旧补发（修过头会漏写，这条挡着）');

  // 凌晨那次：库里有"昨天"（= 这一刻该收尾的那天），00:01 也不该重复问
  const nightNow = at('2026-10-13T00:01:00');
  const nightTarget = diaryTargetDay(nightNow, D.diaryAt);
  ok(nightTarget === '2026-10-12', '凌晨该收尾的是昨天 10-12', nightTarget);
  const fired2 = already.has(nightTarget) ? localDay(nightNow) : '';
  ok(fired2 === '2026-10-13', '★ 库里写过 10-12 → 标记成"10-13 已触发过"', fired2);
  ok(shouldFireDiary(D, nightNow, fired2) === false, '★ 00:01 也不重复问去年那天');
  ok(shouldFireDiary(D, at('2026-10-13T05:30:00'), fired2) === false,
    '★ 同一个触发日，过了 5 点也不再问（旧代码会在这里再问一次）');
}

// ════════ 4. 端到端：驱动**真实**的定时器（假 ctx + 假 agent） ════════
//
// 前面 1–3 只验了零件。这一段把 apply() 真的跑起来，patch 全局时钟和 setInterval，
// 手动敲 tick，看它到底有没有把话递到 agent 手上 —— 顺带验 resume 那条冷会话路径。

console.log('\n════ 4. 端到端：敲 tick 看有没有真塞进去 ════');

const RealDate = globalThis.Date;
let nowMs = RealDate.now();
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) { super(nowMs); } else { super(...a); } }
  static now() { return nowMs; }
}
const setClock = (s) => { nowMs = new RealDate(s).getTime(); };

const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
let tick = null;
let cleared = 0;
globalThis.setInterval = (fn) => { tick = fn; return 'FAKE_TIMER'; };
globalThis.clearInterval = (id) => { if (id === 'FAKE_TIMER') cleared++; };

/** 假的 agent：只记 followup 收到什么 */
function makeAgent(id) {
  const sent = [];
  return { id, session: { header: { id } }, sent, followup: (m) => sent.push(m) };
}

/** 假的宿主 ctx：effect 立刻执行（拿到 tick），agents.get/resume 可编程，钩子存下来能手敲 */
function makeCtx({ live = null, resumeFails = false, resumeReturns = null } = {}) {
  const resumeCalls = [];
  const cleanups = [];
  const handlers = new Map();
  const ctx = {
    tools: { register: () => {} },
    // ⚠️ 真实 cordis 是**多监听器**：`_hooks[name] ||= []`，prepend 走 unshift、
    // 否则 push（cordis/src/events.ts:255、:299）。这个 mock 原来是覆盖式的
    // `handlers.set(name, fn)` —— 插件一旦挂第二个同类型钩子，前一个就被顶掉，
    // 而真实的 DSH 不会那样，测试却因此给出假信号（2026-10-14 加指针提示时撞到）。
    on: (name, fn, opts) => {
      if (!handlers.has(name)) handlers.set(name, []);
      if (opts?.prepend) handlers.get(name).unshift(fn);
      else handlers.get(name).push(fn);
      return () => {};
    },
    effect: (fn) => { cleanups.push(fn()); },
    agents: {
      get: (id) => (live && id === live.id ? live : undefined),
      resume: async ({ resumeSessionId }) => {
        resumeCalls.push(resumeSessionId);
        if (resumeFails) throw new Error('会话文件不在了（测试构造）');
        return { agent: resumeReturns ?? makeAgent(resumeSessionId), dispose: () => {} };
      },
    },
  };
  return { ctx, resumeCalls, cleanups, handlers };
}

const settle = () => new Promise((r) => realSetInterval(r, 60)); // 等 fire() 里的 await 走完
const msgsOf = (a) => a.sent.map((m) => m.content?.[0]?.text ?? '');

/**
 * 每次 `apply()` 之后的第一下 tick 是**初始化**（读一次库看哪些天写过日记），
 * 它不判断、也不塞东西。测试里得先把它敲掉，之后敲的才是真正被验的那次判断。
 */
const initTick = async (t = tick) => { t(); await settle(); };

try {
  globalThis.Date = FakeDate;

  // ── 4a. 到点 + 会话活着 ──
  //
  // ⚠️ 这里刻意用 **2026-11-15**（而不是"今天"）：
  // 启动时会读一次库：库里已经有"这一刻该收尾那天"的日记，就把**今天**标记成已触发（见 3.2）。
  // 用今天测的话，真库里已经有今天的日记 → 它按设计**不补发** → 这一节会假红。
  // 挑一个库里不可能有的日子，测的才是"该响时响"这条本身。
  setClock('2026-11-15T21:59:30');
  const alive = makeAgent('sess-alive');
  const { ctx, resumeCalls, cleanups } = makeCtx({ live: alive });
  apply(ctx, { diaryEnabled: true, diaryAt: '22:00', diarySessionId: 'sess-alive' });

  ok(typeof tick === 'function', 'apply() 注册了定时器（ctx.effect 里起了 interval）');
  ok(cleanups.length === 1 && typeof cleanups[0] === 'function',
    'ctx.effect 的返回值是清理函数（卸载插件不会留孤儿 interval）');

  await initTick(); // 先走掉"读库"那一下（它不判断、不塞东西）

  tick();
  await settle();
  ok(alive.sent.length === 0, '21:59 敲 tick：什么都没塞');

  setClock('2026-11-15T22:00:10');
  tick();
  await settle();
  ok(alive.sent.length === 1, '22:00 敲 tick：塞了一条', `实际 ${alive.sent.length} 条`);
  ok(resumeCalls.length === 0, '会话本来就活着 → 没去唤醒（resume 不该被调用）');
  ok(/写日记/.test(msgsOf(alive)[0]), '塞的是日记提示词', JSON.stringify(msgsOf(alive)[0].slice(0, 30)));
  ok(!/必须|一定要/.test(msgsOf(alive)[0]), '提示词里没有硬性要求');

  // ⚠️ 日期必须**出现在文本里**，不能只说"今天"：followup 是排队的，
  // 消息可能过很久才跑起来（实测 06:40 投的、07:08 才处理），
  // 跨了午夜的话它会照"今天"把日记写到第二天去，而且不报错。
  // 这里的时间是假时钟拨到 2026-10-12，所以提示词里必须出现这一天。
  const dayWanted = localDay(new Date(nowMs));
  ok(msgsOf(alive)[0].includes(dayWanted),
    `提示词里钉着具体日期 ${dayWanted}`, msgsOf(alive)[0].slice(0, 34));
  ok(/是 20\d\d-\d\d-\d\d 这天/.test(msgsOf(alive)[0]) ||
     /写 20\d\d-\d\d-\d\d 这天/.test(msgsOf(alive)[0]),
    '日期是"写 XXXX-XX-XX 这天"的形状（不是含糊的"今天"）');

  // ⚠️ 这条是防"回声污染"的关键：source.kind 不是 plugin 的话，
  // 这句"该写日记了"会被写回逻辑当成**用户说的话**记进记忆库。
  const src = alive.sent[0].source;
  ok(src?.kind === 'plugin', 'source.kind = plugin（否则写回会把它当成用户的话）',
    JSON.stringify(src));
  ok(src?.plugin === 'persona-memory', 'source.plugin 是插件自己的名字', String(src?.plugin));

  // ── 4b. 同一天不再重复 ──
  setClock('2026-11-15T22:00:40');
  tick();
  await settle();
  ok(alive.sent.length === 1, '同一分钟内再敲：没有重复塞');
  setClock('2026-11-15T23:50:00');
  tick();
  await settle();
  ok(alive.sent.length === 1, '当天晚些时候再敲：仍然只有一条（一天一次）');

  // ── 4c. 真正的核心：会话是冷的，插件自己叫醒它 ──
  //
  // 这正是这个方案比 dsh-schedule 强的地方：schedule 的提醒是会话本地的，
  // DSH 一重启那个会话就 cold、提醒永远逾期等人来开；这里自己 resume。
  //
  // ⚠️ 4c/4d/4e 把 memoryUrl 指到**连不上**的地址（2026-10-13 修）：
  //    `initTick()` 会真读一次库、按"该收尾那天写没写过"决定要不要预填"今天已触发"，而这几节的
  //    时钟用的是「今天 / 明天 / 后天」—— 于是**那天真写过日记之后它们就会红**
  //    （2026-10-13 就是这么挂的：10-13 一写日记，4c 三条立即失败，接着 10-14、
  //    10-15 会依次爆）。连不上 → `fetchDiaryDays` 返回空集合 → 不预填，
  //    正好是这几节要的前提，而且**永远稳定**。
  //    读库这件事在 3.2 节单独验（那边用的是固定的 10-12），这里不需要它真。
  setClock('2026-10-13T22:37:00'); // 顺便验"错过 22:00 那一分钟也能补"
  const cold = makeAgent('sess-cold');
  const c2 = makeCtx({ live: null, resumeReturns: cold }); // get 必然落空
  apply(c2.ctx, {
    diaryEnabled: true, diaryAt: '22:00', diarySessionId: 'sess-cold',
    memoryUrl: 'http://127.0.0.1:1', // 连不上 → 不读库（见上面的 ⚠️）
  });
  await initTick(); // 先把"读库"那一下走掉
  const tick2 = tick;
  tick2();
  await settle();
  ok(c2.resumeCalls[0] === 'sess-cold', 'get 落空 → 按配置的 id 去 resume', String(c2.resumeCalls[0]));
  ok(cold.sent.length === 1, '唤醒之后照样把提示词塞进去了', `实际 ${cold.sent.length} 条`);
  ok(cold.sent[0]?.source?.kind === 'plugin', '唤醒路径塞的消息同样带 plugin 标记');

  // ── 4d. 唤醒失败不能炸，也不能刷屏 ──
  let threw = null;
  const bad = makeCtx({ resumeFails: true });
  apply(bad.ctx, {
    diaryEnabled: true, diaryAt: '22:00', diarySessionId: 'sess-gone',
    memoryUrl: 'http://127.0.0.1:1', // 同上：别让真库的日记状态影响这几节
  });
  await initTick(); // 先把"读库"那一下走掉
  const tick3 = tick;
  setClock('2026-10-14T22:00:05');
  try { tick3(); await settle(); } catch (e) { threw = e; }
  ok(threw === null, 'resume 抛错时定时器不炸（tick 是同步回调，抛出去会打断 interval）',
    threw ? String(threw) : '');
  ok(bad.resumeCalls.length === 1, '失败后当天不再反复重试', `试了 ${bad.resumeCalls.length} 次`);

  // ── 4e. 还没人聊过 → **不算数**，等有人聊天再补 ──
  //
  // ⚠️ 这条是自测成败的关键：DSH 刚重启、还没人说话的时候如果就把"今天"的名额用掉，
  // 之后一整天都不会再触发 —— 用户看到的现象和"定时器根本没生效"一模一样。
  const later = makeAgent('sess-later');
  const nt = makeCtx({ live: later });
  apply(nt.ctx, {
    diaryEnabled: true, diaryAt: '22:00', injectEnabled: false, // 不指定会话 id
    memoryUrl: 'http://127.0.0.1:1', // 同上：别让真库的日记状态影响这几节
  });
  await initTick(); // 先把"读库"那一下走掉
  const tickNT = tick;
  setClock('2026-10-15T22:00:05');
  let threw4 = null;
  try { tickNT(); await settle(); } catch (e) { threw4 = e; }
  ok(threw4 === null, '没有目标会话时不抛错');
  ok(nt.resumeCalls.length === 0, '没有目标会话时不去 resume 一个空 id', String(nt.resumeCalls.length));
  ok(later.sent.length === 0, '没有目标会话时不塞任何东西');

  setClock('2026-10-15T22:00:35'); tickNT(); await settle();
  setClock('2026-10-15T22:01:05'); tickNT(); await settle();
  ok(later.sent.length === 0, '持续没有目标会话 → 一直不塞');

  // 现在有人说话了：pre-step 钩子会记下这个会话
  //（injectEnabled: false → 钩子在取记忆之前就返回，不联网）
  const preSteps = nt.handlers.get('agent/pre-step') ?? [];
  ok(preSteps.length >= 1, 'apply() 挂了 agent/pre-step 钩子（靠它记最近活跃会话）',
    `${preSteps.length} 个`);
  // ⚠️ 遍历调用**所有**同类型钩子：真实 cordis 就是把整条链走完的，
  // 只调第一个会漏掉后面注册的那个（比如指针提示）。
  for (const h of preSteps) {
    await h({ agent: later, turn: 1, step: 0 }, async () => ({ messages: [] }));
  }

  setClock('2026-10-15T22:01:35');
  tickNT();
  await settle();
  ok(later.sent.length === 1, '有人聊过之后立刻补上（名额确实没被提前用掉）',
    `实际 ${later.sent.length} 条`);

  setClock('2026-10-15T23:00:00'); tickNT(); await settle();
  ok(later.sent.length === 1, '补上之后当天不再重复');

  // ── 4f. 开关关着 → 根本不注册 ──
  tick = null;
  apply(makeCtx().ctx, { diaryEnabled: false, diaryAt: '22:00' });
  ok(tick === null, 'diaryEnabled: false 时连 interval 都不起');
} finally {
  globalThis.Date = RealDate;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  // 清掉可能残留的真 interval（正常不该有：全被 patch 拦下来了）
  if (cleared < 0) realSetInterval(() => {}, 1e9);
}

console.log(`\n${fail === 0 ? '✅ 全过' : '❌ 有失败'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
