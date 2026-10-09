/**
 * dsh-persona-memory —— 让 DSH 用本地模型时"记得住"
 *
 * ## 为什么需要它
 *
 * 架构是「一个大脑」：DSH 直接用本地部署的模型当 agent 模型。
 * 但 DSH 不知道记忆库的存在 —— 模型再强，也没人告诉它"你认识这个用户"。
 * 这个插件就是那根线：每轮把记忆送进上下文，答完再把对话存回去。
 *
 * ## 注入的是 user 消息，**不是** system prompt（关键设计，别改）
 *
 * 原因在 KV cache：system prompt 只要有一个 token 变了，**从那个 token 起
 * 整个前缀缓存全部失效**。而记忆是每轮都可能变的东西，塞进 system 等于
 * 每轮重建缓存。
 *
 * 追加一条 user 消息则不同 —— 这是 DSH 自家的 `dsh-time-context` 用的同一套
 * 做法（"runtime context snapshot"）。前缀保持稳定，只有尾部增长。
 *
 * ## 挂在哪个钩子
 *
 *   `agent/pre-step`      → 注入。⚠️ **监听器可以是 async 的** ——
 *                            因为 `SystemPrompt.assemble()` 里是
 *                            `await this.ctx.waterfall(...)`，所以能直接
 *                            await 记忆库的 HTTP 请求。
 *   `agent/turn-stopping` → 写回。签名 `{ agent, turn, signal }`，
 *                            **没有 next**（它不是 waterfall，是普通事件）。
 *
 * ## 为什么不每轮都注入（重要）
 *
 * 每轮无脑注入的话，N 轮之后 history 里会堆着 N 份内容几乎相同的记忆快照，
 * 白烧 token。所以注入前先扫一遍 messages：**历史里已经有本插件注入的快照
 * 就跳过**。
 *
 * 这个判断还有个额外好处：**DSH 压缩掉旧快照之后会自动补回来** ——
 * 不依赖"第几轮"这种脆弱的计数，而是看"现在上下文里到底有没有"。
 *
 * ## 一条铁律：写回时要过滤掉插件自己注入的消息
 *
 * 否则记忆快照会被当成"对话内容"再存回记忆库，下一轮又注入回来 ——
 * 记忆库会被自己的回声灌满。见 `collectTurn` 里的 `source.kind === 'plugin'` 过滤。
 *
 * @module dsh-persona-memory
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';

const name = 'persona-memory';

/** 需要 DSH 的 agent 注册表（pre-step / turn-stopping 都由它派发） */
const inject = ['agents'];

/** 默认配置（可在 cordis.patch.yml 的 config 里覆盖） */
const DEFAULTS = {
  /** 记忆库地址。留空 = 整个插件空转（不注入也不写回） */
  memoryUrl: 'http://127.0.0.1:8787',
  /** 记忆库超时——它是本机服务，5 秒足够；超时只跳过本轮记忆，不阻塞对话 */
  timeoutMs: 5000,
  /** 注入预算（估算 token）。记忆服务侧按这个数组装热/温/冷 */
  budgetTokens: 2000,
  /** 在第几个 step 注入。默认只注入首步：后续 step 里快照已在 history 中 */
  injectAtStep: 1,
  /** 关掉注入（只写回）时设 false */
  injectEnabled: true,
  /** 每轮结束把对话写回记忆库 */
  writeBack: true,
  /** 单条写回的内容上限（字符） */
  maxTurnChars: 800,
  /** 写回时的 source —— 与 `dsh:ask_brain` 区分开，便于分别过滤 */
  source: 'dsh:persona',
  /**
   * 附加在记忆块末尾的约束。
   *
   * ⚠️ 位置不能挪到前面。实测（ask_brain 时期）：约束放段首会让小模型把
   * 「我不记得」泛化成万能回答，连记忆里有的也不答了；放末尾才既能读到记忆、
   * 又不编造。换了大模型之后这条约束依然值得留着。
   */
  guard:
    '（上面是记忆库里关于这个用户的内容。只依据它回答关于"我/我的"的问题；' +
    '记忆里没有的，直接说不记得，不要编造。）',
};

function resolveConfig(raw) {
  const c = { ...DEFAULTS, ...(raw ?? {}) };
  c.memoryUrl = String(c.memoryUrl ?? '').trim();
  c.timeoutMs = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : DEFAULTS.timeoutMs;
  c.budgetTokens = Number(c.budgetTokens) > 0 ? Number(c.budgetTokens) : DEFAULTS.budgetTokens;
  c.injectAtStep = Number.isFinite(Number(c.injectAtStep)) ? Number(c.injectAtStep) : 1;
  c.maxTurnChars = Number(c.maxTurnChars) > 0 ? Number(c.maxTurnChars) : DEFAULTS.maxTurnChars;
  c.injectEnabled = c.injectEnabled !== false;
  c.writeBack = c.writeBack !== false;
  return c;
}

/** 带超时的 fetch，失败一律返回 null —— 记忆库的问题不该拖垮对话 */
async function requestJson(url, init, timeoutMs, outer) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('记忆库超时')), timeoutMs);
  const onOuterAbort = () => ac.abort(new Error('调用方已取消'));
  if (outer) {
    if (outer.aborted) ac.abort(new Error('调用方已取消'));
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 取"组装好的记忆上下文"。热/温/冷已在服务侧按预算拼好。
 * @returns 纯文本；记忆库不可用时返回空串（**不是**抛错）
 */
async function fetchMemory(cfg, outer) {
  if (!cfg.memoryUrl) return '';
  const url =
    cfg.memoryUrl.replace(/\/+$/, '') +
    `/context?budgetTokens=${encodeURIComponent(cfg.budgetTokens)}`;
  // ⚠️ 是 POST（见 memory service 的 @app.post("/context")），不是 GET
  const j = await requestJson(url, { method: 'POST' }, cfg.timeoutMs, outer);
  return typeof j?.text === 'string' ? j.text.trim() : '';
}

/** 写一条记忆（原文，供以后检索）。失败静默 —— 存不进去不该影响这一轮 */
async function saveMemory(cfg, content, kind, source, outer) {
  const body = String(content ?? '').trim();
  if (!cfg.memoryUrl || !body) return null;
  return requestJson(
    cfg.memoryUrl.replace(/\/+$/, '') + '/memory',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: body, kind, source }),
    },
    cfg.timeoutMs,
    outer,
  );
}

/**
 * 从一条事件里取出纯文本。
 *
 * ⚠️ **两种事件的结构不一样**（这就是"角色回答老是丢失"的真正原因）：
 *   · `user/message`      → content 直接挂在 data 上：`data.content`
 *   · `assistant/message` → 消息包在 message 字段里：`data.message.content`
 *     因为 agent-loop 是
 *     `append("assistant/message", { turn, step, message: createAssistantMessage({...}) })`
 *
 * 只读 `data.content` 的话，assistant 永远取到空串 → 被当成"这一步没说话"跳过 →
 * 写回记忆库的内容里就只剩「用户说：…」。
 *
 * 这个坑绕了很久：先怀疑写回时机太早（改过一次，没用），最后靠**解压 session 文件
 * 看真实事件序列**才定位到 —— 而 Node 的 zstd 解不了这种多帧文件，
 * 得用 Python 3.14 的 `compression.zstd`（见 `_dump-session.py`）。
 *
 * content 本身可能是字符串，也可能是块数组（每块 type 为 text / tool-call / image…），
 * 这里只取 text 块 —— 工具调用之类的杂项不进记忆。
 */
function textOf(event) {
  const content = event?.content ?? event?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  return '';
}

/**
 * 剥掉系统注入的噪声 —— ⚠️ **不剥的话记忆库会被 AGENTS.md 灌满**。
 *
 * 实测：`user/message` 里除了用户真说的话，还夹着 DSH 自己注入的
 * `<system-reminder>…Instructions from: AGENTS.md…</system-reminder>`，
 * 那是 50KB 级的项目说明。有一条写回的是 534 tokens，正文几乎全是它。
 *
 * 做法是"见到标记就把后面的全丢掉"，而不是配对删除 ——
 * 因为实测那条**没有闭合标签**（内容被截断），正则配对会匹配不上。
 */
function stripSystemNoise(text) {
  let t = String(text ?? '');
  const idx = t.indexOf('<system-reminder>');
  if (idx >= 0) t = t.slice(0, idx);
  return t.trim();
}

/**
 * 这一轮用户和角色各说了什么。
 *
 * ⚠️ 两层过滤，缺一条都会污染记忆库：
 *   ① `source.kind === 'plugin'` —— 插件自己注入的记忆快照。
 *      不过滤的话快照会被当对话存回去，下一轮又注入回来，越滚越多。
 *   ② `<system-reminder>` 噪声 —— 见 {@link stripSystemNoise}。
 *
 * ⚠️ **故意没有**按 `source.kind !== 'user'` 来过滤系统注入的消息：
 * 那个假设（真用户消息的 kind 一定是 `'user'`）尚未验证，
 * 一旦猜错就会把**真用户的话全丢掉**，比漏掉噪声严重得多。
 * 现在靠内容过滤已经能挡住实测见到的那种注入；
 * 真要收紧，得先用日志把 source 的实际分布打出来再说。
 */
function collectTurn(agent, turn) {
  const session = agent?.session;
  if (!session || typeof session.eventAt !== 'function') return null;
  const users = [];
  const assistants = [];
  let found = false;
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    let event;
    try {
      event = session.eventAt(SessionSeq(seq));
    } catch {
      break;
    }
    if (!event) continue;
    // ⚠️ 遇到**第一个** turn/start 就停 —— 不能按 `data.turn === turn` 才停，
    // 否则上一轮的 turn/start 不匹配时会继续往前收集，把上一轮的内容也算进本轮。
    if (event.type === 'turn/start') {
      found = event.data?.turn === turn;
      break;
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
    const data = event.data;
    if (data?.source?.kind === 'plugin') continue; // ← ① 插件注入的
    const text = stripSystemNoise(textOf(data)); // ← ② 剥掉 system-reminder
    if (!text) continue;
    if (event.type === 'user/message') users.unshift(text);
    else assistants.unshift(text);
  }
  if (!found) return null; // 没找到本轮开头 → 宁可不写，也不写错
  if (users.length === 0 && assistants.length === 0) return null;
  return { users, assistants };
}

/** 把一轮对话拼成一条记忆。只保留用户说的和角色说的，丢掉过程细节 */
function renderTurn(turn) {
  const parts = [];
  if (turn.users.length) parts.push(`用户说：${turn.users.join('\n')}`);
  if (turn.assistants.length) parts.push(`角色回答：${turn.assistants.join('\n')}`);
  return parts.join('\n');
}

/** 历史里是否已经有本插件注入的记忆快照 */
function hasMemorySnapshot(messages) {
  return (messages ?? []).some(
    (m) => m?.source?.kind === 'plugin' && m.source.plugin === name,
  );
}

/**
 * 插件入口。
 * @param {any} ctx - DSH 插件上下文
 * @param {any} rawConfig - 插件配置
 */
function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig);
  if (!cfg.memoryUrl) {
    console.log('[persona-memory] memoryUrl 为空，插件空转（不注入、不写回）');
    return;
  }
  console.log(
    `[persona-memory] 已挂载：${cfg.memoryUrl} · 预算 ${cfg.budgetTokens} tok` +
      ` · 注入=${cfg.injectEnabled ? '开' : '关'} 写回=${cfg.writeBack ? '开' : '关'}`,
  );

  // ── ① 注入：每轮首步，把记忆追加成一条 user 消息 ──
  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next();
      // 拒绝或已取消：什么都不做，连记忆都不取
      if (decision?.kind === 'reject' || signal?.aborted) return decision;
      if (!cfg.injectEnabled) return decision;
      if (step !== cfg.injectAtStep) return decision;
      // 历史里已有快照就跳过（避免每轮堆一份；DSH 压缩掉旧的后会自动补回）
      if (hasMemorySnapshot(decision?.messages)) return decision;

      const memory = await fetchMemory(cfg, signal);
      if (!memory) return decision; // 记忆库离线/为空 → 照常对话

      const text = `【你的长期记忆】\n${memory}` + (cfg.guard ? `\n\n${cfg.guard}` : '');
      console.log(
        `[persona-memory] 注入记忆 ${memory.length} 字符（turn ${turn} step ${step}）`,
      );
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text }],
            source: {
              kind: 'plugin',
              plugin: name,
              form: 'snapshot',
              sections: [{ name, text }],
            },
          }),
        ],
      };
    },
    { prepend: true },
  );

  // ── ② 写回：⚠️ **不能直接挂在 `agent/turn-stopping` 上**（踩过的坑） ──
  //
  // 实测症状：挂在 turn-stopping 上写回时，**只捞到用户的话，角色那轮的回答丢了**——
  // 记忆库里写出来的是「用户说：开始写把」，没有「角色回答：…」。
  //
  // 时序（`dsh-agent-loop/lib/index.js`）：
  //     L957  await this.step(decision)          模型这一步（assistant/message 在其内部落库）
  //     L960  append("step/end")
  //     L967  dispatch("agent/turn-stopping")    ← 原以为"够晚"了
  //     L994  append("turn/end")                 ← 在 finally 里，**必然在所有消息之后**
  //
  // 所以真正安全的时机是 `turn/end`。它经 `session/event` 派发
  // （签名是 `(session, event)`，**不是**对象解构），但**不带 agent** ——
  // 于是先用 turn-stopping 记下 `{agent, turn}`，等 turn/end 到了再取用。
  const pendingTurns = new Map();

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (!cfg.writeBack) return;
    pendingTurns.set(agent.session, { agent, turn });
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    const pending = pendingTurns.get(session);
    if (!pending) return;
    pendingTurns.delete(session);
    // 轮次对不上就丢掉，绝不写错数据
    if (pending.turn !== event.data?.turn) return;
    void writeBackTurn(pending.agent, pending.turn);
  });

  /** 把某一轮写回记忆库。尽力而为，任何失败都不影响对话 */
  async function writeBackTurn(agent, turn) {
    try {
      const collected = collectTurn(agent, turn);
      if (!collected) {
        console.log(`[persona-memory] turn ${turn} 没有可写回的内容，跳过`);
        return;
      }
      const text = renderTurn(collected);
      if (!text.trim()) return;
      const clipped =
        text.length > cfg.maxTurnChars ? `${text.slice(0, cfg.maxTurnChars)}…` : text;
      console.log(
        `[persona-memory] 写回 turn ${turn}：用户 ${collected.users.length} 段 / ` +
          `角色 ${collected.assistants.length} 段，共 ${clipped.length} 字符`,
      );
      await saveMemory(cfg, clipped, 'event', cfg.source, null);
    } catch {
      /* 写回是尽力而为，绝不影响对话 */
    }
  }
}

export { apply, inject, name };
// 供测试脚本直接复用真实实现（别再复制一份逻辑，否则测试通过 ≠ 插件正确）
export { fetchMemory, saveMemory, resolveConfig, collectTurn, renderTurn, hasMemorySnapshot, textOf, stripSystemNoise };
