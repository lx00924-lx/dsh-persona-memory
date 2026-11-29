// 回归：子 agent 的转录不许被记成「用户说」（2026-11-27）
//
// 背景（记忆库 #3213 / 原文 #3204）：派 subagent 时子会话也会走写回钩子，而子会话里
// 那条「任务书」是**角色写的**，却顶着 user/message 的身份 —— 于是被写回成
//   「用户说：你在 Windows 上给一个 Flutter 项目加功能… - **不要加新依赖**」
// 压缩器接着提炼成「用户要求不许加新依赖」，我后来还当他的要求引用。
//
// 这个文件只测两道闸的正则本身（纯文本，不连网、不写库）：
//   ① DELEGATED_MARK   —— 认出"这一轮的用户消息其实是给子 agent 的任务书"
//   ② AGENT_REPORT_MARK —— 认出"这条 user/message 是子 agent 的汇报，不是用户说的"
import { DELEGATED_MARK, AGENT_REPORT_MARK } from './lib/index.js';

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log(`✅ ${label}`); }
  else { fail += 1; console.log(`❌ ${label}`); }
};

// ── ① DELEGATED_MARK ─────────────────────────────────────────────────────
// 真实任务书尾部（DSH 自动追加的那段），整条 user/message 里一定有它
const TASK_TAIL =
  'Your parent agent id is "session-8ac5b747-f2f9-464d-896a-814f7450122d". ' +
  'Before you finish, send your result to that agent with send_message(...).';
const TASK_FULL =
  '你在 Windows 上给一个 Flutter 项目加功能。仓库路径：F:\\ai\\flutter\\123（只改这个目录）。\n' +
  '## 硬约束（必须遵守）\n- **不要加新依赖**（不改 pubspec.yaml 的 dependencies）。\n' + TASK_TAIL;
ok(DELEGATED_MARK.test(TASK_FULL), '认得出：给子 agent 的任务书（含 parent agent id）');
ok(DELEGATED_MARK.test('You are a delegated subagent: your permission scope was fixed…'),
  '认得出：委派说明的另一种措辞');

// 用户的正常消息 / 角色自己的回答，都不该误命中
ok(!DELEGATED_MARK.test('把「青椒」和「土豆」两个词倒过来念。'), '不误伤：用户的一句话');
ok(!DELEGATED_MARK.test('我派了个 subagent 去改，它回来说改完了。'),
  '不误伤：角色回答里正常提到 subagent');

// ── ② AGENT_REPORT_MARK ──────────────────────────────────────────────────
const UUID = 'e5db7e1a-dd26-49a3-af2d-420d90722240';
ok(AGENT_REPORT_MARK.test(`Agent ${UUID} sent a message: #58 完成（图片查看器）。`),
  '认得出：子 agent 汇报（行首）');
ok(AGENT_REPORT_MARK.test(`前面还有一句\nAgent ${UUID} sent a message: 已完成`),
  '认得出：汇报出现在第二行');
ok(!AGENT_REPORT_MARK.test('Agent 这个单词怎么念？'), '不误伤：句子里出现 Agent 但没有 uuid');
ok(!AGENT_REPORT_MARK.test(`用户说：Agent ${UUID} 跑完了吗`),
  '不误伤：用户自己打字提到那个 id（没有 "sent a message:"）');
ok(AGENT_REPORT_MARK.test(`Agent ${UUID} sent a message:`), '边界：只有前缀没有正文也算汇报');

// ── 组合：真实那一轮的判定结果 ────────────────────────────────────────────
// 子 agent 首轮：用户消息里带任务书 → 整条会话被跳过
ok(DELEGATED_MARK.test(TASK_FULL) && !AGENT_REPORT_MARK.test(TASK_FULL),
  '真实场景：任务书走 ① 这道闸（不是 ②）');

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
if (fail > 0) { console.log('⚠️ 有失败项'); process.exitCode = 1; }
else console.log('🎉 全通过');
