// 回归：`DELEGATED_MARK` 只许拿“用户真说的话”去测（2026-11-29 修）
//
// 事故：主会话 `session-8ac5b747`（11-19 建、一直用到 11-29）在 turn 288
// （11-27 22:19:42）被判定成子 agent 会话。那一轮的用户消息是一条
// `source.kind === 'compact-checkpoint'` 的压缩摘要 —— 它把 11-27 那次
// 写守卫时的会话内容压了进来，里面**原样引述**了
//   `Your parent agent id is` / `You are a delegated subagent`
// 于是 `delegatedSessions` 粘住这条会话，从 turn 289 起每一轮都
// 「是子 agent 会话，不写回记忆库」，静默丢弃。
// 后果：11-27 深夜 + 11-28 整天 + 11-29 凌晨的原文一条都没进库，
// 而对话一切正常、日志无错，只有「翻记忆发现那天是空的」。
//
// 这条测试用**假的 session 对象**喂 collectTurn，直接验来源判定：
//   · kind='user'            + 含特征 → delegatedHit = true（真子 agent 照样拦）
//   · kind='compact-checkpoint' + 含特征 → delegatedHit = false（引述不算）
import { collectTurn } from './lib/index.js';

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log(`✅ ${label}`); }
  else { fail += 1; console.log(`❌ ${label}`); }
};

/**
 * 造一个只实现 `collectTurn` 用到的那点东西的假会话。
 * @param {Array<{type: string, data: any}>} events 从旧到新
 */
function fakeSession(events) {
  // collectTurn 从 `session.seq - 1` 往 0 倒着走，遇到第一个 turn/start 停 ——
  // 所以 turn/start 要放在**最旧**位置（数组开头）。
  const all = [{ type: 'turn/start', data: { turn: 1 } }, ...events];
  return {
    seq: all.length,
    eventAt(i) {
      return all[Number(i)];
    },
  };
}

const FEATURE_TEXT =
  'Your parent agent id is "session-8ac5b747-f2f9-464d-896a-814f7450122d". ' +
  'Before you finish, send your result to that agent with send_message(...).';
const USER_MSG = '把「青椒」和「土豆」两个词倒过来念。';

const um = (text, kind) => ({
  type: 'user/message',
  data: { content: [{ type: 'text', text }], source: { kind } },
});
const am = (text) => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text }] } },
});

// ── ① 引述不算：压缩摘要里出现特征，不该把会话判成子 agent ────────────────
{
  const s = fakeSession([
    um(`This is an automatically generated checkpoint… 守卫提到 ${FEATURE_TEXT}`, 'compact-checkpoint'),
    am('好的。'),
  ]);
  const r = collectTurn({ session: s }, 1);
  ok(r !== null, '压缩摘要那一轮仍然收得到内容');
  ok(r.delegatedHit === false,
    '不误判：compact-checkpoint 引述了特征字符串，delegatedHit 仍为 false');
  ok(r.users.some((t) => t.includes('automatically generated checkpoint')),
    '压缩摘要本身仍进 users（它确实是这一轮的输入）');
}

// ── ② 真委派照拦：kind='user' 的任务书必须命中 ──────────────────────────
{
  const s = fakeSession([um(`帮我加功能。\n${FEATURE_TEXT}`, 'user'), am('开始。')]);
  const r = collectTurn({ session: s }, 1);
  ok(r.delegatedHit === true, '照拦：真任务书（kind=user）命中 delegatedHit');
}

// ── ③ 正常对话不受影响 ────────────────────────────────────────────────
{
  const s = fakeSession([um(USER_MSG, 'user'), am('土豆青椒。')]);
  const r = collectTurn({ session: s }, 1);
  ok(r.delegatedHit === false, '不误伤：普通用户消息 delegatedHit 为 false');
  ok(r.users.length === 1 && r.assistants.length === 1, '普通一轮仍是 1 用户 + 1 角色');
}

// ── ④ 其它注入来源也不会误判 ──────────────────────────────────────────
for (const kind of ['runtime-context', 'agent-instructions', 'time-context', 'skill-catalog']) {
  const s = fakeSession([um(`xx ${FEATURE_TEXT}`, kind), um(USER_MSG, 'user'), am('好。')]);
  const r = collectTurn({ session: s }, 1);
  ok(r.delegatedHit === false, `不误判：${kind} 引述特征不触发委派判定`);
}

// ── ⑤ 没有 turn/start 时不写（原有语义别破坏）──────────────────────────
{
  const s = { seq: 1, eventAt: () => um(USER_MSG, 'user') };
  ok(collectTurn({ session: s }, 1) === null, '守旧：找不到本轮开头就返回 null');
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
if (fail > 0) { console.log('⚠️ 有失败项'); process.exitCode = 1; }
else console.log('🎉 全通过');
