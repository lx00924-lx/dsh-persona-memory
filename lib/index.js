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
import { defineTool } from '@deepseek-ai/dsh-tools';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const name = 'persona-memory';

/**
 * 需要 DSH 的服务：
 *   agents             —— pre-step / turn-stopping 由它派发；日记定时器还要用它
 *                         `get()` / `resume()` 找会话、唤醒 cold 会话
 *   tools              —— 注册 memory_search 等工具
 *   sessionPersistence —— ⚠️ `ctx.agents.resume()` **要求**它已存在
 *                         （resume 要打开持久化会话来写、读并修复日志）。
 *                         漏了它的话日记定时器在"会话不 live"时唤醒会失败 ——
 *                         而那正是它存在的理由，所以别顺手删。
 */
const inject = ['agents', 'tools', 'sessionPersistence'];

/** 记忆类型的中文名（渲染时用） */
const KIND_CN = { fact: '事实', promise: '承诺', relation: '关系', event: '事件' };

/**
 * 单条记忆超过这么多 token，就裁成摘要再返回。
 *
 * ⚠️ 判据是"这条会不会撑爆上下文"，**不是**"它属于哪一层" —— 层号是服务端的
 * 内部约定（`store.SOURCE_LAYER` / 返回里的 `layer` 字段），在这里再抄一份迟早会漂。
 * 实际效果一样：`compressed` 约 33 tokens 永远不裁；`dsh:persona` 单条约 534
 * 一定裁；`diary` 几百则看情况。
 *
 * ⚠️ 裁掉的**没有丢**：全文还在库里，用 `memory_read(id)` 就读回来了 ——
 * 这也正是"先看摘要、需要细节再读全文"那条回忆路径赖以为生的东西。
 */
const FLOW_MAX_TOKENS = 200;
// 裁多少：用户问了什么**必须留**（那是这条记忆的索引），回答只留开头够判断"要不要读全文"
const FLOW_ASK_CHARS = 60;
const FLOW_REPLY_CHARS = 40;

function clip(s, n) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * 图片占位符的行首标记。**改这里必须同时改 README 和测试**（`_test-core.mjs` 第 5 节）。
 *
 * 格式（整行，独占一行）：
 *   `图片：<64位哈希> <文件名|无文件名> <宽>x<高> <mediaType> <字节数>字节`
 *
 * ⚠️ 哈希**写全 64 位**，不是给人看的、是给模型当指针用的：
 * 磁盘路径 = `~/.dsh/attachments/v1/objects/` + 哈希前 2 位 + `/` + 哈希其余 62 位。
 * 只写前 16 位的话人就只能干看着 —— 拼不出路径，等于没记。
 * `sha256:` 前缀故意不写（磁盘上没有它），解析时两种都能吃（见 `imageOfContent`）。
 *
 * ⚠️ 这行会被 FTS 索引（`memory_fts` 只索引 `content`），所以它同时是**语义标签**：
 * 搜「截图」能不能命中那天的记忆，取决于文件名里有没有这三个字 —— 这就是索引。
 */
const IMAGE_MARK = '图片：';

/**
 * 把一个图片块（DSH 事件里的 `{type:'image', attachment:{…}}`）变成占位符那一行。
 *
 * attachmentId 缺失或不是字符串时返回空串（**宁可少记一行，也不能记个假指针**）。
 * 形状参考实测：`{"type":"image","attachment":{"attachmentId":"sha256:20d4c4…52ca",
 * "mediaType":"image/png","width":1387,"height":830,"bytes":136338,"name":"image.png"}}`
 */
function imageLineOf(block) {
  const a = block?.attachment ?? block;
  const raw = a?.attachmentId;
  if (typeof raw !== 'string' || !raw) return '';
  const hash = raw.replace(/^sha256:/i, '').trim();
  if (!hash) return '';
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : '无文件名';
  const media = typeof a.mediaType === 'string' ? a.mediaType : '?';
  const w = Number.isFinite(Number(a.width)) ? Number(a.width) : 0;
  const h = Number.isFinite(Number(a.height)) ? Number(a.height) : 0;
  const bytes = Number.isFinite(Number(a.bytes)) ? Number(a.bytes) : 0;
  return `${IMAGE_MARK}${hash} ${name} ${w}x${h} ${media} ${bytes}字节`;
}

/**
 * 从一条记忆的正文里把图片指针全部抠出来。
 *
 * 返回 `[{ hash, line }, …]`，`hash` 是 64 位十六进制（喂给 DSH 的 `read_image` 用），
 * `line` 是那一行的原文（喂给人看）。抠不出来就返回 `[{ hash:'', line }]` ——
 * 宁可给一条没有指针的，也不假装这条记忆没有图。
 */
function imagesOfContent(content) {
  const out = [];
  for (const line of String(content ?? '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith(IMAGE_MARK)) continue;
    const hash = (t.slice(IMAGE_MARK.length).trim().match(/^[\da-f]{8,}/i) ?? [''])[0];
    out.push({ hash, line: t });
  }
  return out;
}

/** 检索结果里的紧凑图标记：`[图1 截图.png]`。文件名给的是**语义**，不是装饰 */
function imageTag(line) {
  const m = String(line ?? '').slice(IMAGE_MARK.length).trim().split(/\s+/);
  const name = m[1] && m[1] !== '无文件名' ? ` ${m[1]}` : '';
  return `[图${name}]`;
}

/** 从占位符那一行里把附件元信息拆回 DSH 认的 `ImageBlock.attachment` 形状 */
function imagePartOf(line) {
  const rest = String(line ?? '').slice(IMAGE_MARK.length).trim().split(/\s+/);
  const hash = rest[0] ?? '';
  if (!/^[\da-f]{8,}$/i.test(hash)) return null;
  const name = rest[1] && rest[1] !== '无文件名' ? rest[1] : '';
  const dim = (rest.find((t) => /^\d+x\d+$/.test(t)) ?? '0x0').split('x');
  const media = (rest.find((t) => /^image\//i.test(t)) ?? 'image/png').toLowerCase();
  const bytes = Number((rest.find((t) => /字节$/.test(t)) ?? '0').replace(/[^\d]/g, '')) || 0;
  return {
    attachmentId: `sha256:${hash}`,
    mediaType: media,
    bytes,
    width: Number(dim[0]) || 0,
    height: Number(dim[1]) || 0,
    ...(name ? { name } : {}),
  };
}

/** 镜像里那张图的相对路径。只给**相对**形式，因为绝对路径一换机器就全错 */
function mediaRelOf(hash, cfg) {
  if (!cfg?.mediaDir) return '';
  return `media/${hash.slice(0, 2)}/${hash}`;
}

/**
 * 把一张图同步进记忆自己的 `data/media/`（尽力而为，失败只记日志）。
 *
 * 为什么值得做：图原本只住在 DSH 的附件库里 —— 那是**别人家的目录**，
 * 不在 git、不在 db、不在任何备份里。镜像一份之后，`memory.db` + `data/media/`
 * 就是一套**自足**的记忆：搬机器、备份、恢复都只认这一个目录。
 *
 * ⚠️ 内容是内容寻址的（文件名就是它的 sha256），所以"已经存在"就等于"内容对"，
 * 直接跳过即可 —— 不用每次重算哈希（311 个文件全量校验要读 47MB）。
 * ⚠️ 复制而不是硬链接：见 `DEFAULTS.mediaDir` 的注释。
 */
function syncImageToMedia(hash, cfg) {
  if (!cfg?.mediaDir || !/^[\da-f]{40,}$/i.test(String(hash ?? ''))) return '';
  try {
    const h = String(hash);
    const srcDir = cfg.attachmentDir
      || join(homedir(), '.dsh', 'attachments', 'v1', 'objects');
    const src = join(srcDir, h.slice(0, 2), h);
    const dstDir = join(cfg.mediaDir, h.slice(0, 2));
    const dst = join(dstDir, h);
    if (!existsSync(src)) return '';
    if (existsSync(dst) && statSync(dst).size === statSync(src).size) return mediaRelOf(h, cfg);
    mkdirSync(dstDir, { recursive: true });
    copyFileSync(src, dst);
    return mediaRelOf(h, cfg);
  } catch (e) {
    console.log(`[persona-memory] 图片镜像失败（不影响写回）：${e?.message ?? e}`);
    return '';
  }
}

/**
 * 从一个事件里把图片同步进 media（**收到消息就做，不等写回**）。
 *
 * ⚠️ 为什么必须是实时的、而不是等 `turn/end` 写回时顺手做（2026-10-13 改）：
 * 写回挂在 `turn/end` 上，而 `turn/end` **不是必然发生**的 ——
 * 用户发完图点停止、会话被取消、进程重启，那一轮就走不到 turn/end。
 * 结果是：图还在宿主库里，但 media 永久少一份，而**没人会注意到**
 *（占位符也没写，两头都看不出来）。
 * 镜像的本质是"宿主存了我就存"，那就该在**收到消息那一刻**做，与写回成败解耦。
 *
 * ⚠️ 此刻文件一定已经在磁盘上了：宿主的顺序是「先落盘附件 → 再 append user/message」，
 * 实测两者时间戳同为 21:14:25（写回是 21:14:53，晚 28 秒）。
 *
 * 返回这次真正同步到的相对路径（没图、或没开 mediaDir 就是空数组）。
 */
function syncImagesInEvent(event, cfg) {
  const out = [];
  if (!cfg?.mediaDir) return out;
  const content = event?.data?.content ?? event?.data?.message?.content;
  if (!Array.isArray(content)) return out;
  const seen = new Set();
  for (const b of content) {
    if (b?.type !== 'image') continue;
    const raw = b?.attachment?.attachmentId;
    const hash = typeof raw === 'string' ? raw.replace(/^sha256:/i, '').trim() : '';
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    const rel = syncImageToMedia(hash, cfg);
    if (rel) out.push(rel);
  }
  return out;
}

/**
 * 往占位符那一行尾部补上镜像路径。
 *
 * ⚠️ 不用 `split(' ').pop()` 那种写法找末尾 —— 文件名里可能有空格，
 * 所以是**按 `图片：` 前缀定位、整段替换**，其余部分一个字不动。
 * 幂等：已经有 ` media/` 的行原样返回（同一轮被调两次也不会越加越长）。
 */
function withMediaPath(line, cfg) {
  if (!line.startsWith(IMAGE_MARK) || line.includes(' media/')) return line;
  const hash = (line.slice(IMAGE_MARK.length).trim().match(/^[\da-f]{8,}/i) ?? [''])[0];
  if (!hash) return line;
  const rel = syncImageToMedia(hash, cfg);
  return rel ? `${line} ${rel}` : line;
}

/**
 * `memory_read` 的返回值。**抽成纯函数是为了能测** ——
 * 嵌在工具的 `execute` 里就得起一个 DSH 才跑得到，而这里是"存了图到底能不能取回来"
 * 的最后一环，恰恰最需要测（见 `_test-core.mjs` 第 7 节）。
 *
 * ⚠️ 一条记忆带多张图时**只回第一张**：一张图 1000+ tokens 且永久留在上下文里，
 * 连回几张能把窗口吃干净。要多看让模型自己用 `read_image` 读 ——
 * 正文里那行「图片：」写着完整哈希，磁盘路径 =
 * `~/.dsh/attachments/v1/objects/` + 哈希前 2 位 + `/` + 其余 62 位。
 */
function memoryReadValue(m, imageNote) {
  const kind = KIND_CN[m?.kind] ?? m?.kind ?? '?';
  // ⚠️ 只动**头一行**（那行是占位符），正文一个字都不改 ——
  // 这样整条 `content` 与库里存的原文保持逐字一致，不会出现"读了却对不上"。
  // 目的：告诉后来读这条的人（以及模型）图**在记忆自己的目录里也有一份**。
  const rel = /(?:^|\s)(media\/[\da-f]{2}\/[\da-f]{8,})(?=\s|$)/i.exec(String(m?.content ?? ''));
  const head =
    `[#${m?.id} ${String(m?.ts ?? '').slice(0, 16)} ${kind} ${m?.source}]` +
    (rel ? `（其中图片在记忆目录里也有一份：data/${rel[1]}）` : '');
  const content = String(m?.content ?? '');
  const found = imageNote ? imagesOfContent(content) : [];
  const parts = found.map((im) => imagePartOf(im.line)).filter(Boolean);
  return {
    found: true,
    text: `${head}\n${content}`,
    images: parts.slice(0, 1),
  };
}

/** 把一条很长的流水裁成「用户说了什么 → 回答的开头」。 */
function trimFlow(body) {
  // ⚠️ 图片行**先摘出来**，不参与裁剪。
  // 裁切只留「问题 60 字 → 回答 40 字」，一条几百字的流水裁完，
  // 排在末尾的图片行必被吃掉 —— 而"这条有图"恰恰是最不该丢的信息（丢了就再也想不起来去读）。
  // 摘出来的图标记放在最前面，和 `renderHit` 给未裁条目的位置保持一致。
  let head = '';
  let rest = String(body ?? '');
  const first = rest.split('\n')[0]?.trim() ?? '';
  if (first.startsWith(IMAGE_MARK)) {
    head = `${imageTag(first)} `;
    rest = rest.slice(rest.indexOf('\n') + 1);
    if (rest === '') rest = '';
  }
  const MARK = '角色回答：';
  const i = rest.indexOf(MARK);
  if (i < 0) return `${head}${clip(rest, FLOW_ASK_CHARS + FLOW_REPLY_CHARS)}`;
  const asked = rest.slice(0, i).replace(/^用户说[：:]\s*/, '').trim();
  const replied = rest.slice(i + MARK.length).trim();
  return `${head}${clip(asked, FLOW_ASK_CHARS)} → ${clip(replied, FLOW_REPLY_CHARS)}`;
}

/**
 * 渲染一条检索结果。
 *
 * ⚠️ 三个细节和"注入"那边**故意不同**：
 *   · 给**完整内容**而不是 summary —— 模型是主动来查的，给它摘要等于让它看不全；
 *   · 时间给到**分钟**（注入那边为省 token 只给到天）。既然是主动查，
 *     多半就是为了搞清"什么时候的事"；
 *   · **带上 id** —— 超过 `FLOW_MAX_TOKENS` 的会被裁，要看全文得靠这个 id 去
 *     `memory_read`。**没有 id 的话，裁掉的内容就真的找不回来了。**
 *
 * ⚠️ **带图的那条，图标记必须出现在行首**（2026-10-13 加）：模型只在
 * `memory_search` 的结果里挑要不要往下读 —— 结果里看不见"这条有图"，
 * 它就**永远不会去** `memory_read`，等于图没存。所以这里排第一位、且不参与裁剪。
 */
/**
 * 从 tags 里取「这批结论是从哪批原文提炼的」。
 *
 * 压缩器写结论时会打一个 `from:782-790` 的标签（那批原文的 id 区间）。
 * ⚠️ 服务端**一直**在返回体里带着 `tags`，是 `renderHit` 没渲染它 ——
 *    于是模型搜到结论之后**不知道原文在哪**，只能换个关键词重搜一遍，
 *    还可能被结论挤掉（2026-10-14 查实）。这一步通了，「压缩更精炼」才敢真做：
 *    结论省掉的细节随时一跳就能拿回来，而不是"省了就没了"。
 *
 * ⚠️ 返回的是**区间**，不保证区间里每条都相关 —— 别把它当"精确指针"用。
 */
function fromTag(m) {
  const tags = Array.isArray(m?.tags) ? m.tags : [];
  const hit = tags.find((t) => typeof t === 'string' && t.startsWith('from:'));
  return hit ? hit.slice(5).trim() : '';
}

/** 层号 → 来源标记。层的定义只在服务端 `store.SOURCE_LAYER` 一份，这里只管显示。 */
const LAYER_MARK = { 0: '◆结论', 1: '▤日记', 2: '●记忆', 3: '◇原文' };

function renderHit(m) {
  const kind = KIND_CN[m.kind] ?? m.kind ?? '?';
  const when = String(m.ts ?? '').slice(0, 16);
  // `↳原文 #782-790`：只在结论层出现（原文层没有 from: 标签）。
  // ⚠️ 不参与裁剪、也不占正文位置 —— 它是"去哪拿全文"的路标，丢了这条
  //    就等于那条结论省掉的细节再也找不回来。
  // ⚠️ 来源标记（◆结论 / ▤日记 / ●记忆 / ◇原文）**必须显示**：
  //    结论和原文的 `kind` 经常都是「事件」，光看 `[#812 时间 事件]` 分不清
  //    哪条是提炼过的、哪条是原始记录 —— 模型会把同一件事的两条当成两件事，
  //    或者拿一条 500 tok 的原文当结论用。标出来它才知道该看哪条、要不要 memory_read。
  //    层号由服务端给（`store.SOURCE_LAYER`），插件只负责显示，不自己再判一次。
  const layer = Number.isInteger(m.layer) ? m.layer : 3;
  const mark = LAYER_MARK[layer] ? LAYER_MARK[layer] + ' ' : '';
  const from = fromTag(m);
  const back = from ? ` ↳原文 #${from}` : '';
  // ⚠️ 压缩空白**必须晚于**取图：`\s+→' '` 会把换行也抹掉，
  // 图片行那种"独占一行"的结构就没了（`trimFlow` 靠换行找行首）。
  const oneLine = String(m.content ?? '').replace(/\s+/g, ' ').trim();
  const tok = Number(m.tokens) || 0;
  if (tok > FLOW_MAX_TOKENS) {
    // 裁切这一路**由 `trimFlow` 自己带图标记** —— 这里再加一次就会打印两遍
    // （2026-10-13 实测踩到：`[图] [图] 问题…`）。两处只能有一处负责。
    return `- [#${m.id} ${when} ${mark}${kind}${back}] ${trimFlow(String(m.content ?? ''))}`;
  }
  const images = imagesOfContent(m.content);
  const tag = images.length
    ? `${imageTag(images[0].line)}${images.length > 1 ? `+${images.length - 1}` : ''} `
    : '';
  // ⚠️ `back` 放在方括号**里面**：它是这条记忆的"出处"，和 id / 时间 / 类型同级；
  //    放外面会跟正文黏在一起，裁剪时不保底。
  return `- [#${m.id} ${when} ${mark}${kind}${back}] ${tag}${oneLine}`;
}

/** 默认配置（可在 cordis.patch.yml 的 config 里覆盖） */
const DEFAULTS = {
  /** 记忆库地址。留空 = 整个插件空转（不注入也不写回） */
  memoryUrl: 'http://127.0.0.1:8787',
  /** 记忆库超时——它是本机服务，5 秒足够；超时只跳过本轮记忆，不阻塞对话 */
  timeoutMs: 5000,
  /** 注入预算（估算 token）。记忆服务侧按这个数组装热/温/冷 */
  budgetTokens: 2000,
  /**
   * 当前模型的上下文窗口。**填了就按比例算，不填就用上面那个固定值。**
   *
   * ⚠️ 为什么要按比例：同一个插件要同时伺候两边 —— 会话用云端（1M 窗口）时
   * 2000 是九牛一毛，切回本地小模型（15K）时 2000 又嫌多。写死的数在两头都不对。
   *
   * ⚠️ 为什么不自动读：DSH 的 `dsh-token-meter` **确实**提供 `contextWindow`
   *（`ContextPressureProjection.contextWindow`），但它有两个硬伤：
   *   ① 注释写着 "absent when no adapter advertised one" —— 适配器不报就是 undefined；
   *   ② 它是"**最近一次请求**"的容量，而注入发生在**第一次请求之前** —— 那一刻多半是空的。
   * 所以配置是**兜底**，将来接上投影就读投影（它是真的，配置是猜的）。
   * 换模型时改这一个数即可。
   */
  contextWindow: 0,
  /** 记忆段占窗口的比例（`contextWindow` 填了才生效）*/
  budgetRatio: 0.2,
  /** 档案段占窗口的比例。⚠️ 档案只有几份文件，不该跟着窗口无限涨，所以另有上限 */
  archiveRatio: 0.1,
  /** 档案段的**绝对上限** —— 不管窗口多大，档案最多吃这么多 */
  archiveMaxTokens: 8000,
  /** 在第几个 step 注入。默认只注入首步：后续 step 里快照已在 history 中 */
  injectAtStep: 1,
  /** 关掉注入（只写回）时设 false */
  injectEnabled: true,
  /** 每轮结束把对话写回记忆库 */
  writeBack: true,
  /**
   * 单条写回的内容上限（字符）。
   *
   * ⚠️ **这个上限对 `dsh:persona` 是误伤，所以给到极高（2026-10-13 从 800 放开）**：
   *   · 这一层**根本不进注入**（被 `exclude_sources` 排除），靠 `memory_search` /
   *     `memory_read` 现查 —— 所以"别占注入额度"这个理由对它**不成立**；
   *   · **读取端本来就有闸**：`memory_search` 返回时 `renderHit` 会把长条裁成摘要，
   *     要全文得显式 `memory_read`。存的端放开、读的端有闸，这才是对的分工。
   *   · 库变大**不是代价**：一天约 87K 字符，十年 300 MB，SQLite 毫发无伤。
   *
   * **默认 0 = 不限制**（2026-10-13 从 20000 改成彻底不设上限）。
   *
   * 为什么不留任何数字：留了刀就一定会落在某一轮上。写回的文本是
   * 「用户说：… / 角色回答：…」，**用户的话在前、回答在后** —— 给定一个
   * 字符数，先被用户的话吃掉，剩下的才轮到回答，于是被砍的正是推理和
   * 结论那半段。而写日记时读「当天原文」，要的恰恰就是这半段。
   *
   * 事故背景：800 的时候全库 153/188 条被砍（81%），结尾都被补了个「…」，
   * 长度分布峰值正好卡在 801 字符 —— 同一刀每次都落在同一个位置。
   *
   * 代价（已知并接受）：库长得快，一轮可能几千到几万字符。但原文这一层
   * 本来就是「一字不删」的那层 —— **闸门由读取端按需控制**（`memory_search` 的
   * limit 现在由调用方说了算，见 `searchMaxLimit`），存储端不该替读取端做决定。
   *
   * 想恢复限制就填正整数；0 / 负数 / 非数字一律当「不限制」。
   */
  maxTurnChars: 0,
  /** 写回时的 source —— 与 `dsh:ask_brain` 区分开，便于分别过滤 */
  source: 'dsh:persona',
  /** 注册 memory_search 工具（让模型能主动翻旧账） */
  searchTool: true,
  /** 检索默认返回几条 */
  searchLimit: 10,
  /**
   * 检索一次最多返回几条。**0 = 不限制**（2026-10-13 改，和 `maxTurnChars` 同一个道理）。
   *
   * 为什么放开：闸门该由**调用方按需**控制，工具层不该写死一个全局常数 ——
   * 日记要读一整天的原文，30 条根本不够（10-12 那天 44 条），而"这次要查多少"
   * 只有调用方知道。写死的结果是：想多拿的人拿不到，不想多拿的人也不会因此少拿。
   *
   * ⚠️ 别顺手写成 `Math.min(n, 0)` —— 那会变成"一条都不给"。判断见 `clampLimit`：
   * **只有 > 0 才夹**。
   */
  searchMaxLimit: 0,
  /**
   * 把图片记进记忆里（写成一行「图片：…」占位符，跟文字一起进 `content`）。
   *
   * ⚠️ **不复制图片本体**：宿主（DSH）早就把每张聊天图永久落盘了 ——
   * `~/.dsh/attachments/v1/objects/<sha256 前2位>/<其余62位>`，内容寻址、天然去重。
   * 记忆库这边缺的从来不是存储，是「那一轮有图」这句话。所以这里只记指针。
   *
   * 记的东西正好三样，各有用处：
   *   · `attachmentId` —— 模型拿它能自己拼出磁盘路径（见占位符格式的注释）；
   *   · 尺寸 + 字节数 —— 不读图也能判断"值不值得读"；
   *   · 文件名 —— FTS 的语义标签（搜「截图」能命中）。
   *
   * ⚠️ 图片行**排在正文最前面**，两个理由：
   *   ① 写回的正文是「用户说：… / 角色回答：…」，用户的话先吃掉字符预算
   *      （`maxTurnChars`），图片行放后面会被砍掉；
   *   ② `trimFlow` 按「角色回答：」切分，切之前的那段（含图片行）要单独摘出来，
   *      否则检索结果里根本看不见"这条有图"。见 `trimFlow`。
   */
  imageNote: true,
  /**
   * 图片镜像文件夹。**填了才启用**（留空 = 关，现有链路一行不变）。
   *
   * 为什么要它：图本来只住在 `~/.dsh/attachments/v1/objects/` —— 那是 **DSH 自己的**
   * 目录，不在 git、不在 `memory.db`、也不在任何备份里。而库里的占位符只是一串
   * 哈希指针：那个目录没了，指针全变死链，**没有任何东西能恢复**。
   * 填上这个路径，每张新图会同时留一份在 `记忆/data/media/` 下，
   * 于是**搬库只要带走一个 `data/` 目录**（db + 图片），不再看 DSH 的脸色。
   *
   * ⚠️ **复制，不是硬链接**：同卷（实测 C: 同卷）建硬链接能省下全部空间，
   * 但硬链接**共享字节** —— DSH 那边万一原地改写文件，两边会一起坏。
   * 复制是两份独立数据，"不会一起坏"比那几十 MB 值。
   *
   * ⚠️ 同步是**尽力而为**：失败只写日志，绝不阻塞写回。镜像缺一张的后果是
   * "多一份依赖"，而不是"记忆写不进去"。
   */
  mediaDir: '',
  /**
   * DSH 附件库的物理目录。留空则按 `~/.dsh/attachments/v1/objects` 推导
   * （实测附件库里存的就是**原始字节**，文件名 = 文件内容的 sha256，5/5 自校验通过）。
   */
  attachmentDir: '',

  // ── 每日写日记的定时器 ──
  //
  // ⚠️ 为什么自己当定时器，而**不用** DSH 的 `dsh-schedule`：
  // schedule 的提醒是**会话本地**的，而且"交付需要 live 根 agent" —— DSH 一重启，
  // 那个会话变 cold，提醒就一直**逾期**，直到有人手动把它打开（2026-10-11 实测过：
  // 关浏览器没事，但重启 DSH 会断）。对"每天写日记、要跑好几年"来说这个前提太脆。
  // 这里改用 `setInterval` + `ctx.agents.resume()` **自己唤醒会话**，
  // 不依赖那条提醒记录、也不依赖会话被打开。
  //
  // ⚠️ 到点只塞**一句提示词**。写不写、写什么，由模型自己判断
  //（用户定的："没有聊天或者少到没有有意义的信息，模型可以选择不写"）。
  // 所以这里**不做**任何"今天有没有聊天"的检查 —— 那是模型的判断，不是插件的。
  /** 开关。默认关：没验证过的东西不默认开 */
  diaryEnabled: false,
  /**
   * 每天几点（本地时间 HH:MM）。⚠️ 是"到这个点"而不是"这个点之后"。
   *
   * ⚠️ 定在 **00:01** 的用意：那是"给刚过完的那天收尾"，
   * 所以这时触发要写的是**昨天** —— 判断在 `diaryTargetDay()`。
   * 改到白天（比如 22:00）也没问题，那样就写当天。
   */
  diaryAt: '00:01',
  /**
   * 到点塞给模型的那句话的**后半句** —— 前半句（含日期）由插件拼，见 `fire()`。
   *
   * ⚠️ 措辞里**只指路，不规定写什么** —— 用户定的规矩是"只给提示词，不写 prompt 限制"。
   *
   * ⚠️ 2026-10-11 修掉一版自相矛盾的说法：原来写的是"看看今天有没有值得记的事"，
   * 而**材料在哪**根本没交代。角色只能看到"这个会话里聊过什么"，
   * 于是被塞进一个当天没聊过的会话时，它会认真地说"今天没什么事"。
   * 改完之后材料指向**记忆库**（全库、不分会话，按日期查得到），
   * 而日记是**要写的地方**、不是材料的来源 —— 今天要写的日记此刻当然是空的。
   * ⚠️ 别再把"先看看前几天怎么写的"写进来：那是格式参考，不是那天的材料，
   * 混在一起又会把它绕回去。
   *
   * ⚠️ 这里也**别写"今天"** —— 日期由 `fire()` 钉在最前面，理由见那儿。
   *
   * ⚠️ 2026-10-12 补了最后两句。原因：**日记被写成了工作日志** ——
   * 实测有一天写了 102 行 / 7229 tok（53 条顶格 + 67 行缩进），
   * 比同一天的 `compressed` 结论（194 条）还啰嗦，而"干了什么"那三个层里都有了。
   * 日记于是变成一个**没人会扫**的层，等于白留。
   *
   * 那两句只做**指路**，不是加限制（用户定的规矩是"只给提示词，不写 prompt 限制"）：
   *   ① 指向文件头的模板 —— 写什么、多长，模板里写着，且**用户能在界面上改**，
   *      这样"日记长什么样"就落在档案里、不散在提示词里；
   *   ② 点名"干了什么不写" —— 这是最容易搞错的那条边界。指令里给出去了要说清，
   *      否则它会老老实实把这天干的事全列一遍（模板里也写了，两边都提一句最稳）。
   *   ③ 顺手问一句"有没有谁让你印象变了"（2026-10-12 加）—— 情景认识那层
   *      **只有规矩、没有触发**：文件头写着"印象变了就重写那一段"，但没有任何东西
   *      去问它"变了没"。所以它此前只会在我聊天时碰巧想起来才动。
   *      ⚠️ 措辞必须是「**改写**、不是追加」，跟文件头对齐 —— 两边规矩不一致
   *      比没有规矩更糟（用户专门点过这个：两个时间基准打架）。
   *      ⚠️ 问的是「**刚过去的这一天**」而不是"今天"：00:01 触发时那一天是**昨天**，
   *      而补发时（白天重启）它就是今天 —— 这个说法两边都成立，不会指错日子。
   *   ④ 顺手过一眼「承诺与待办」（2026-10-12 加）—— 那份档案**每轮都在注入**，
   *      但"看得见"不等于"会去查"：它文件头自己写的「每天定时检查一次」从来没接上线
   *      （`dsh-schedule` 那两条早撤了，提示词里也没这句），结果那张表**只增不减**
   *      （归档区空的、`archive_remove` 一次没用过），过期的条目一直挂着。
   *      ⚠️ 所以措辞是「**过一眼那张表**」，不是"提醒我有这个文件" —— 后者它本来就看得见。
   *   ⑤ **把"怎么拿到原文"写死**（2026-10-13 加）—— 这条不是措辞问题，是那条路本身不通。
   *      实测（2026-10-13，拿 10-12 那天当样本）：
   *        · 只带 `since`/`until` 查 → 返回 30 条**全是 compressed 结论**，原文一条进不来
   *          （分层排序把结论抬在前面，当时的 `searchMaxLimit` 又只有 30）；
   *        · 换成 `q=角色回答` → 返回的**几乎全是 `dsh:persona` 原文**（那天 44 条里拿到 30 条）；
   *        · 再加 `kind=event` → **一条不漏、一条不多**（2026-10-13 实测：原文真值 28 条，
   *          这个组合正好 28 条；只用 `q=角色回答` 会混进 2 条"提到过这个词"的结论，
   *          只用 `kind=event` 则混进 3 条 `compressed/event`）。
   *      为什么灵：原文正文是「用户说：… / 角色回答：…」的格式，而结论是提炼过的句子，
   *      基本不含「角色回答」这四个字；再叠加"原文写回时 kind 恒为 `event`"，就只剩原文了。
   *      ⚠️ 光靠关键词**不够** —— 只要哪天聊到过「角色回答」这个词，那天的结论就会带上它
   *      （2026-10-13 就踩了），所以 `kind` 那一道不能省。
   *      ⚠️ 还有一层：`memory_search` 的正文被 `renderHit` 裁过（超 200 tok 只留
   *      「问题 60 字 → 回答 40 字」）—— **不 `memory_read` 就等于没读到原文**。
   *      所以两件事都要说死：**搜什么词** + **必须再逐条读一遍**。
   *      只写"记忆库里查得到"，等于让它拿着一堆摘要去写判断（改之前就是这个病）。
   *      ⚠️ 2026-10-13 又补一条：原文里现在会出现「图片：<哈希> 名字 尺寸 类型 字节」这种行
   *      （那天的对话里有图就会有）。那是**附件指针**，模型看不到图 —— 不交代清楚的话，
   *      写日记时很容易顺手把"图里是什么"编出来，而日记是要留很多年的东西。
   */
  diaryPrompt:
    '**先把那天说过的话读进来**（读原文，不是读结论）：\n' +
    '  · `memory_search`：since / until 都填那一天，**query 填「角色回答」，kind 填 event**。\n' +
    '    只带日期查会返回一堆压缩结论、原文一条都进不来；补上这两个过滤，返回的就全是原文。\n' +
    '  · ⚠️ 搜出来的正文是**裁过的**（只留开头）—— 没 `memory_read` 就等于没读到原文，\n' +
    '    记得拿结果里的 `[#id]` 逐条读一遍。**limit 直接填大**（不设上限了，多拿不亏）。\n' +
    '  · ⚠️ 原文里「图片：」开头的那行（后面跟着一串十六进制、尺寸、字节数）是**附件指针**：\n' +
    '    你能确认的只有"谁、什么时候、发了张多大的图"，**图里是什么你并不知道**。\n' +
    '    值得记就记一句"他发了张图"，**不要描述图的内容** —— 没看见就别写，编出来的会留很多年。\n' +
    '没有、或者没什么有意义的，就不写。\n' +
    '怎么写（写哪几样、多长）看日记文件开头的说明 —— 照那个来。\n' +
    '「这天干了什么」不用记，原文里都有。\n' +
    '顺手想一下：刚过去的这一天，有没有谁让你印象变了（某个人、某只猫、某件事）。\n' +
    '有就把「情景认识」里那一段**改写**成新的整体判断 —— 不是追加，那一段永远只有"现在怎么看"；\n' +
    '没有就算了，不用勉强改。\n' +
    '再顺手过一眼「承诺与待办」那张表：有没有到点了还没做的？有就提一句。\n' +
    '做完了或不做的那几条，从表里移走（`archive_remove`），别让它只增不减。\n' +
    '最后再想一件：有没有哪个**场景**下的做法值得记下来（出门带什么、做饭几步、几点睡、\n' +
    '遇到某类事怎么处理这类 —— 以后真的会用上的那种）。\n' +
    '有就**追加进 `记忆/习惯.md` 的 `## 场景` 那一节**末尾（用 `archive_append`，section 填「场景」）：\n' +
    '一节一个场景，标题是 `### 场景名`，正文四个小标题 `#### 什么时候用` / `#### 他会怎么做` /\n' +
    '`#### 我该注意什么` / `#### 怎么确认`。\n' +
    '**不用去改 `## 索引`** —— 名字会自动从 `### 场景名` 长出来。**也别新建文件**，都在这一份里。\n' +
    '没有就不写，别为了凑数硬记；只出现过一次的场景，不如让它待在原文里。',
  /** 固定塞给哪个会话。留空 = 塞给最近活跃过的那个 */
  diarySessionId: '',
  /**
   * 附加在记忆块末尾的约束。
   *
   * ⚠️ 位置不能挪到前面。实测（ask_brain 时期）：约束放段首会让小模型把
   * 「我不记得」泛化成万能回答，连记忆里有的也不答了；放末尾才既能读到记忆、
   * 又不编造。换了大模型之后这条约束依然值得留着。
   *
   * ⚠️ 2026-10-11 改了措辞，加了两件事，都是为了让"去查"成为**默认动作**：
   *   ① 「只是最近的一部分，不是全部」—— 原来那句"记忆里没有的，直接说不记得"
   *      说的其实是**注入的这一块**，小模型很容易理解成"注入里没有 = 不记得"，
   *      于是**连查都不查**。检索再准，它不查也是白搭。
   *   ② 点名工具（memory_search / archive_read）—— 只说"去查"它未必知道用哪个。
   * 保留了"查过还是没有再说不知道、不要编造" —— 防幻觉那半不能丢。
   */
  /**
   * 指针提示：用户刚开口时，先在库里探一下"有没有相关的"，有就补一行提醒。
   *
   * ⚠️ 这条链路解决的是**「想不到去查」**，不是「查不到」——
   * 用户 2026-10-11 自己点出过这个区别：`memory_search` 再准，模型没有搜索动机
   * 也是白搭。而"没动机"的典型场景正是**用户话里没有可搜的词**（只说「他」），
   * 或者话里的说法和库里记的对不上（用户说「猫」，库里写的是「锅贴」）。
   *
   * 所以它**不做检索、只提示有货**：告诉模型"这话题库里有东西，值得查一次"。
   * 真正的内容仍由它自己 `memory_search` 取 —— 提示的成本只有一行，
   * 不会把整段记忆硬塞进上下文（那是快照段的事，两者分工不同）。
   */
  pointerEnabled: true,
  /**
   * 一次最多提几个词去探。
   *
   * ⚠️ 词之间是 **OR**（服务端 `fts_query` 就是这么拼的），提得越多召回越宽、
   * 误报越高。12 是"够覆盖一句话、又不至于把半句话的碎片都丢进去"的量。
   */
  pointerMaxTerms: 12,
  /** 探测时取几条。只看"有没有、大概多少"，不需要全量 */
  pointerProbeLimit: 20,
  /**
   * 命中少于这个数就不提示。
   *
   * 1 = 只要有一条相关就提。**别调高**：提词已经滤过一遍了，
   * 再要求"至少 N 条"会把"库里只有一条相关"这种最该提醒的情况漏掉。
   */
  pointerMinHits: 1,
  /**
   * 提词时要丢掉的词（空格分隔）。
   *
   * ⚠️ **这张表是这条链路成不成立的关键**：库里几乎每条都含「用户」「记忆」
   * 「模型」这类词，任何一句中文都容易切出它们 —— 不滤的话每轮都命中，
   * 提示变成噪音，模型很快就学会无视它（比不做还糟）。
   *
   * ⚠️ 判据是**子串**（`term.includes(stop)` 就算命中），所以写「确定」能挡住
   * 「确定的」「不确定」；写单字要谨慎，会误伤一大片。
   */
  pointerStopwords:
    '用户 记忆 模型 上下文 内容 问题 结果 系统 项目 文件 代码 数据 时间 方式 方法 情况 ' +
    '可以 什么 怎么 这个 那个 一个 没有 就是 不是 还是 如果 因为 所以 但是 而且 然后 ' +
    '现在 已经 需要 应该 可能 知道 觉得 看到 说完 做完 好了 行了 对的 是的 一样 ' +
    '记忆库 压缩 注入 检索 插件 服务 接口 返回 请求 参数 配置 测试 提交 推送 仓库 ' +
    // 英文按**整词**收进来，所以泛词也得按整词挡，一律小写写（比较时会转小写）。
    // ⚠️ `windows` 是 2026-10-14 真库实测加的：`刷新了没有，Windows弹出这个提示`
    // 光这一个词就把探测打满到 20 条，命中的全是「Windows 版 App 构建」
    // 「Windows To Go 休眠」—— 跟用户说的"Windows 弹了个提示"毫无关系。
    // 库里满地都是的专有名词都会这样，以后撞到一个补一个。
    'the and for you that with this windows app dsh api lxai node npm python',
  /**
   * `memory_search` 的 query 要不要**先切片再搜**（默认开）。
   *
   * ⚠️ 关掉它 = 退回"中文整句当一个长短语"，实测那会搜不到**库里明明有的东西**
   *    （见 `sliceQuery` 里那三个例子）。除非在排查切片带来的噪音，否则别关。
   */
  searchSlice: true,
  guard:
    '（上面是记忆库里关于这个用户的内容 —— 只是最近的一部分，不是全部。' +
    '这里没有的，不代表没发生过：**先用工具查一次**（memory_search 翻记忆、' +
    'archive_read 翻日记），查过还是没有，再说"不记得"，不要编造。）',
};

function resolveConfig(raw) {
  const c = { ...DEFAULTS, ...(raw ?? {}) };
  c.memoryUrl = String(c.memoryUrl ?? '').trim();
  c.timeoutMs = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : DEFAULTS.timeoutMs;
  c.budgetTokens = Number(c.budgetTokens) > 0 ? Number(c.budgetTokens) : DEFAULTS.budgetTokens;
  c.injectAtStep = Number.isFinite(Number(c.injectAtStep)) ? Number(c.injectAtStep) : 1;
  // >0 才是真上限；0 / 负数 / 非数字一律 = 不限制（保持 0，别回落到别的数字上）
  const rawMaxTurn = Number(c.maxTurnChars);
  c.maxTurnChars = Number.isFinite(rawMaxTurn) && rawMaxTurn > 0 ? Math.floor(rawMaxTurn) : 0;
  c.injectEnabled = c.injectEnabled !== false;
  c.writeBack = c.writeBack !== false;
  c.searchTool = c.searchTool !== false;
  c.archiveTool = c.archiveTool !== false;
  c.searchLimit = Number(c.searchLimit) > 0 ? Math.floor(Number(c.searchLimit)) : DEFAULTS.searchLimit;
  // >0 才是真上限；0 / 负数 / 非数字 = 不限制（别回落到某个数字上）
  const rawSearchMax = Number(c.searchMaxLimit);
  c.searchMaxLimit = Number.isFinite(rawSearchMax) && rawSearchMax > 0 ? Math.floor(rawSearchMax) : 0;
  c.diaryEnabled = c.diaryEnabled === true;
  // "9:05" / "22:00" 都收，统一补成 HH:MM；格式不对就回落默认值（不抛）
  //
  // ⚠️ **范围也要卡，不能只验格式**：只写 `/^\d{1,2}:\d{2}$/` 的话 `"25:00"` / `"9:99"` 会通过，
  // 然后永远等不到那一刻 —— 症状是"日记从来不触发"，而日志里一切正常、没有任何报错，
  // 与"还没到点"完全无法区分。定时器类配置的错值必须在配置期就挡掉。
  const at = String(c.diaryAt ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(at);
  const hh = m ? Number(m[1]) : -1;
  const mm = m ? Number(m[2]) : -1;
  c.diaryAt =
    hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
      ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
      : DEFAULTS.diaryAt;
  c.diaryPrompt = String(c.diaryPrompt ?? '').trim() || DEFAULTS.diaryPrompt;
  c.diarySessionId = String(c.diarySessionId ?? '').trim();
  c.pointerEnabled = c.pointerEnabled !== false;
  c.searchSlice = c.searchSlice !== false;
  c.pointerMaxTerms =
    Number(c.pointerMaxTerms) > 0 ? Math.floor(Number(c.pointerMaxTerms)) : DEFAULTS.pointerMaxTerms;
  c.pointerProbeLimit =
    Number(c.pointerProbeLimit) > 0
      ? Math.floor(Number(c.pointerProbeLimit))
      : DEFAULTS.pointerProbeLimit;
  // ⚠️ 0 在这里是**合法值**（语义是"命中 0 条也提示"，没意义但无害）——
  // 别顺手写成 `> 0 ? ... : 默认值`，那会把显式填的 0 悄悄改成 1。
  const rawMinHits = Number(c.pointerMinHits);
  c.pointerMinHits =
    Number.isFinite(rawMinHits) && rawMinHits >= 0
      ? Math.floor(rawMinHits)
      : DEFAULTS.pointerMinHits;
  // 停用词预先切成数组并**转小写**：提词是每轮都跑的路径，字符串每次都要 split 一遍；
  // 转小写是因为英文整词收进来时保留原样，`Windows` / `windows` 得都能挡住。
  c.pointerStopwordList = String(c.pointerStopwords ?? '')
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  return c;
}

/** 本地日期 YYYY-MM-DD 和 HH:MM。⚠️ 用本地时间，不用 toISOString（那是 UTC，会差 8 小时） */
function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function localHm(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 这次触发**该写哪一天**的日记？
 *
 * ⚠️ 凌晨触发要写**昨天** —— 定时器定在 00:01 就是为了"给刚过完的那天收尾"。
 * 那一刻 `localDay()` 已经是新的一天了，直接用它会把昨天一整天记到今天头上，
 * 而今天才刚开始、什么都没发生。
 *
 * ⚠️⚠️ **白天的补发也写昨天**（2026-10-15 修）。
 * 原来这里只看 `now` 在不在凌晨窗口：凌晨写昨天、5 点以后写今天。这个"启发式"
 * 被 `>=` 的补写语义一放大就成了事故 —— 只要 DSH 不重启，**过了早上 5 点目标天
 * 就从"昨天"翻成"今天"、必然多响一次**，而那次写的是**刚开始几个小时的今天**；
 * 名额又被它吃掉，次日 00:01 真正该收尾时反而不响了 —— **那天永远停在半篇**。
 * 2026-10-15 就是这么来的：08:07 收到一条"写 2026-10-15"，而那天只过了 8 小时。
 * 补发晚了几小时，要收的仍然是那一天：昨天是完整的，"今天"从来都不完整。
 *
 * 想改触发时间的话注意：把 `diaryAt` 定在白天（`firingAtNight` 为 false），
 * 这个函数原样返回 `localDay(now)` —— 也就是"当天写当天"，那是用户自己选的。
 */
function diaryTargetDay(now = new Date(), at = DEFAULTS.diaryAt) {
  const firingAtNight = String(at) >= '23:00' || String(at) < '05:00';
  if (!firingAtNight) return localDay(now);
  const y = new Date(now.getTime() - 86400_000);
  return localDay(y);
}

/**
 * 日记定时器：这一刻该不该塞提示词？
 *
 * ⚠️ 用 **`>=`** 而不是 `===`。精确匹配那一分钟的话，进程在 22:00:00–22:00:59
 * 这一分钟里没跑（正好在重启 / 机器刚唤醒 / 系统时钟被校）就**整天不再补**，
 * 而"今天该写的日记"到 22:37 补写依然是对的 —— 只是晚一点，内容没损失。
 * 补写**只限当天**：跨天不追（隔了一天，模型也不知道那天发生了什么，硬写只会编）。
 * 比较用字符串即可：补成 HH:MM 后字典序 == 时间序（'09:05' < '10:00' < '22:00'）。
 *
 * ⚠️ 抽成纯函数是为了**能单测** —— 定时器的 bug 最难发现：一天才跑一次，
 * 而且"该触发时没触发"在日志里看起来和"还没到点"一模一样。
 * 这里把判断和 setInterval 分开，判断就能用假时间反复验。
 *
 * ⚠️ 去重键是**触发日**（`localDay(now)`），不是目标天（2026-10-15 修）。
 * 记目标天的话，目标天会随钟点翻面（凌晨算昨天、5 点后算今天）—— 同一个触发日
 * 就被判成"没塞过"而**多响一次**，写一篇刚开始的今天，还把名额占掉、让次日 00:01 哑火。
 * 记触发日则是干净的"一天最多一次"。
 * （反过来的担心"每次轮询都重塞"不成立：同一天里 `localDay(now)` 是常量，
 *  响过那一次就记上了，30 秒后的 tick 立刻对得上。）
 *
 * @param firedOn 已经触发过的那一天（'YYYY-MM-DD'，**触发日**）。一天只触发一次。
 */
function shouldFireDiary(cfg, now, firedOn) {
  return localHm(now) >= cfg.diaryAt && firedOn !== localDay(now);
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
 * 和 `requestJson` 一样带超时，但**把服务端的错误详情带回来**。
 *
 * 为什么单独一个：`requestJson` 失败一律返回 null，调用方只能说"失败了"。
 * 而向量检索的失败有三种完全不同的原因，模型必须分得清：
 *   · 400 「向量功能没启用」  → 别再用它了，换 memory_search
 *   · 503 「模型文件缺失 / LM Studio 没开」 → 暂时不可用，等会儿再试
 *   · 超时                  → 记忆库可能没起
 * 全吞成"没找到"等于骗模型：它会以为记忆里真的没有那条。
 */
async function requestJsonDetail(url, init, timeoutMs, outer) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('记忆库超时')), timeoutMs);
  const onOuterAbort = () => ac.abort(new Error('调用方已取消'));
  if (outer) {
    if (outer.aborted) ac.abort(new Error('调用方已取消'));
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* 非 JSON 响应（比如代理层报错页）——下面按 HTTP 状态给个能看懂的 */
    }
    if (!res.ok) {
      const detail = (j && (j.detail || j.error)) || `HTTP ${res.status}`;
      return { ok: false, error: String(detail), json: null };
    }
    return { ok: true, error: '', json: j };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), json: null };
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 库里**已经写过日记**的那些天（`Set<'YYYY-MM-DD'>`）。
 *
 * 存在的唯一理由：`firedOn` 只在内存里，DSH 一重启就清空。而重启时早就过了
 * `diaryAt`，`shouldFireDiary` 用的是 `>=`（补写语义，见它自己的注释）——
 * 于是**每次重启都会补发一次**。用户 2026-10-12 一天里重启两回，就收了两条
 * "该写日记了"，看起来像"这提醒怎么老是自己冒出来"。
 *
 * 所以启动时读一次库：库里已经有"这一刻该收尾那天"的日记，就把**今天**标记成已触发，
 * 重启不再重复问。
 * 读不到（记忆库没起）就返回空集合：**宁可多问一次，也不要因为记忆库离线
 * 就整天不问**（补写那次的价值高于"偶尔多问一句"的代价）。
 */
async function fetchDiaryDays(cfg) {
  if (!cfg.memoryUrl) return new Set();
  const j = await requestJson(
    cfg.memoryUrl.replace(/\/+$/, '') + '/diary/index',
    { method: 'GET' },
    Math.min(Number(cfg.timeoutMs) || 8000, 8000),
  );
  const days = new Set();
  if (j && Array.isArray(j.results)) {
    for (const r of j.results) {
      const d = String(r?.day ?? '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) days.add(d);
    }
  }
  return days;
}

/**
 * 记忆段预算：配了 `contextWindow` 就按比例，否则用写死的 `budgetTokens`。
 *
 * ⚠️ 用 `Math.max` 兜一道：**按比例算出来的绝不能比原来的固定值还小**。
 * 万一窗口填错（比如填了 8000），不至于把记忆饿到几乎没有 —— 宁可多给。
 */
function memoryBudget(cfg) {
  const win = Number(cfg.contextWindow);
  if (!Number.isFinite(win) || win <= 0) return cfg.budgetTokens;
  return Math.max(cfg.budgetTokens, Math.round(win * cfg.budgetRatio));
}

/**
 * 档案段预算：同样是比例，但**另有一道绝对上限**。
 *
 * ⚠️ 为什么档案要单独设上限：档案就那几份文件，**它不该跟着窗口无限涨**。
 * 1M × 10% = 10 万 token 给四份 .md，纯属浪费；而小窗口上 15K × 10% = 1500
 * 又刚好够用。所以取两者的小值。
 *
 * ⚠️ 这个数**必须传下去**：档案段的截断是服务端按 `archive_budget_tokens`
 * 干的（默认 600），只改记忆那一个数**档案照样被截** —— 那正是之前
 * 「情景认识.md 正文被切掉」的真正原因。
 */
function archiveBudget(cfg) {
  const win = Number(cfg.contextWindow);
  const cap = Number(cfg.archiveMaxTokens) > 0 ? cfg.archiveMaxTokens : 8000;
  if (!Number.isFinite(win) || win <= 0) {
    // ⚠️ 没填窗口时**不能直接给 8000** —— 那在本地 15K 的模型上会喧宾夺主、
    // 把记忆段挤掉（档案是补充，记忆才是主线）。
    // 给个保守值：比原来服务端的 600 宽（几份小档案不会再被截），又不至于反客为主。
    return Math.min(cap, 1500);
  }
  return Math.min(cap, Math.round(win * cfg.archiveRatio));
}

/**
 * 取"组装好的记忆上下文"，**顺便问一句"跟我手上那份一样吗"**。
 *
 * 这是 2026-10-13 修「每条消息都注入一遍」的核心：
 *   · 带上 `knownFingerprint`（上次注入那份的指纹）→ 一样就只回一个 `unchanged`，
 *     服务端**不回正文**（省掉两三万字符的传输），插件也就不往上下文里塞；
 *   · 不一样 / 没带 → 照常回全文 + 新指纹。
 *
 * ⚠️ 判据是**服务端渲染结果**的指纹，不是"库里有没有新行"。库里的原文
 *    （dsh:persona）每轮都在长，但它根本不进这段文本（进的是压缩结论 + 档案）——
 *    拿它当判据等于每轮都说"变了"，插件就退化成每条消息注一次。
 *
 * @returns `{ text, fingerprint, unchanged }`；
 *          记忆库不可用 / 内容为空时返回 **null**（调用方据此走"照常对话"的降级路，
 *          跟原来拿到空串是一个意思）
 */
async function fetchMemoryVersioned(cfg, outer, knownFingerprint) {
  if (!cfg.memoryUrl) return null;
  let url =
    cfg.memoryUrl.replace(/\/+$/, '') +
    `/context?budgetTokens=${encodeURIComponent(memoryBudget(cfg))}` +
    `&archiveBudgetTokens=${encodeURIComponent(archiveBudget(cfg))}`;
  // 只在手上**真有一份**指纹时才带这个参数。带空串会被服务端当成"一份空指纹"，
  // 语义不对 —— 我们想说的是"我手上没有"。
  if (knownFingerprint) url += `&knownFingerprint=${encodeURIComponent(knownFingerprint)}`;
  // ⚠️ 是 POST（见 memory service 的 @app.post("/context")），不是 GET
  const j = await requestJson(url, { method: 'POST' }, cfg.timeoutMs, outer);
  if (!j || j.status !== 'success') return null;
  const fingerprint = typeof j.fingerprint === 'string' ? j.fingerprint : '';
  if (j.unchanged) return { text: '', fingerprint, unchanged: true };
  const text = typeof j.text === 'string' ? j.text.trim() : '';
  if (!text) return null; // 记忆库是空的 → 跟"取不到"一样：不注，也不记账
  return { text, fingerprint, unchanged: false };
}

/**
 * 取"组装好的记忆上下文"。热/温/冷已在服务侧按预算拼好。
 * @returns 纯文本；记忆库不可用时返回空串（**不是**抛错）
 */
async function fetchMemory(cfg, outer) {
  const r = await fetchMemoryVersioned(cfg, outer);
  return r ? r.text : '';
}

/** 写一条记忆（原文，供以后检索）。失败静默 —— 存不进去不该影响这一轮 */
async function saveMemory(cfg, content, kind, source, outer, tags) {
  const body = String(content ?? '').trim();
  if (!cfg.memoryUrl || !body) return null;
  const payload = { content: body, kind, source };
  // ⚠️ `tags` 只在真给了非空数组时才发（2026-10-17 加）。写回原文时带 `s:<会话短id>`，
  //    检索端据此排掉"当前会话最近写回的东西" —— 那是上下文回声（见 store.search
  //    的 exclude_session_tag）。不带 tag 的老调用方行为一个字不变。
  if (Array.isArray(tags) && tags.length) payload.tags = tags;
  return requestJson(
    cfg.memoryUrl.replace(/\/+$/, '') + '/memory',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    cfg.timeoutMs,
    outer,
  );
}

/**
 * 把检索条数夹一下。
 *
 * `searchMaxLimit = 0` 表示**不限制**（2026-10-13 改）—— 想查多少由调用方定，
 * 见 `DEFAULTS.searchMaxLimit` 的注释。⚠️ 只有 > 0 才夹，否则 0 会变成"一条都不给"。
 */
function clampLimit(raw, cfg) {
  const n = Number(raw);
  const want = !Number.isFinite(n) || n <= 0 ? cfg.searchLimit : Math.floor(n);
  return cfg.searchMaxLimit > 0 ? Math.min(want, cfg.searchMaxLimit) : want;
}

/**
 * 写档案（角色用）。
 *
 * ⚠️ **不能复用 requestJson**：它失败一律返回 null，而写操作"失败"和"成功"
 * 必须让模型分得清 —— 静默失败会让它以为记下了，实际什么都没写，
 * 下次又"不记得"，而根因完全看不出来。所以这里把 HTTP 状态和 detail 一起带回来。
 *
 * @returns {{ok: boolean, error?: string, path?: string, size?: number}}
 */
async function writeArchive(cfg, endpoint, body, outer) {
  if (!cfg.memoryUrl) return { ok: false, error: '记忆库地址没配（memoryUrl）' };
  const url = cfg.memoryUrl.replace(/\/+$/, '') + endpoint;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('记忆库超时')), cfg.timeoutMs);
  const onOuterAbort = () => ac.abort(new Error('调用方已取消'));
  if (outer) {
    if (outer.aborted) ac.abort(new Error('调用方已取消'));
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: String(data?.detail || `HTTP ${res.status}`) };
    return { ok: true, path: data.path, size: data.size };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 主动回忆：按关键词 / 时间窗口 / 类型检索记忆库。
 *
 * ⚠️ 这是**留给模型自己调**的工具 —— "什么时候该回忆、搜什么词"由它判断，
 * 不是链路硬塞进去的。依据是 `memory-design.md` §三（主动回忆）。
 *
 * 时间参数**两套并存**，各有各的场合：
 *   · `sinceDays` / `untilDays`（相对天数）—— 模型说"7 天前"时用它，比绝对时间戳可靠
 *   · `since` / `until`（绝对日期 `YYYY-MM-DD`）—— 用户说"上个月15号"时用它。
 *     ⚠️ 加这一套是因为：让模型把"上个月15号"自己算成"25 天前"，
 *     小模型经常算错，而算错的表现是**搜出一段不相干的时间**，
 *     看起来像"记忆里没有"，很难发现是算错了。
 *     绝对日期也有个前提：模型得知道今天几号 —— 注入的快照头上带了"今天是 …"。
 */
async function searchMemory(cfg, args, outer, excludeSession) {
  const empty = { count: 0, results: [] };
  if (!cfg.memoryUrl) return empty;

  const qs = new URLSearchParams();
  // ⚠️ 长 query 要**先切片再发**（2026-10-14 加）—— 理由见 `sliceQuery`。
  //    服务端的 `split_query` 只按空白拆词，中文整句会变成**一整个短语**：
  //    实测「爱趴在键盘上的那个动物」0 条、「现场很躁的那个乐队」0 条、
  //    「我养的那个」0 条 —— 而库里那两句话**字面都在**，切完立刻全中。
  const raw = String(args?.query ?? '').trim();
  const q = sliceQuery(raw, cfg);
  if (q) qs.set('q', q);
  qs.set('limit', String(clampLimit(args?.limit, cfg)));
  if (Number.isFinite(Number(args?.sinceDays))) qs.set('sinceDays', String(Number(args.sinceDays)));
  if (Number.isFinite(Number(args?.untilDays))) qs.set('untilDays', String(Number(args.untilDays)));
  // ⚠️ 时间参数现在也接受**带时刻**的形状：`2026-10-14T15:40`（2026-10-18 加）。
  //    原来 `slice(0,10)` + 只认 YYYY-MM-DD，会把时间部分**直接截掉** ——
  //    于是「15:40~15:55」永远被当成"一整天"。
  //    转换由模型做（它把"下午三点到五点"翻成 15:00/17:00），这里只做格式校验打底。
  const isTimePoint = (s) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(s);
  const since = String(args?.since ?? '').trim();
  const until = String(args?.until ?? '').trim();
  if (isTimePoint(since)) qs.set('since', since);
  if (isTimePoint(until)) qs.set('until', until);
  // 只按钟点过滤（不分日期）：`hourFrom=15&hourTo=17`
  const hf = Number(args?.hourFrom);
  const ht = Number(args?.hourTo);
  if (Number.isFinite(hf) && hf >= 0 && hf <= 23) qs.set('hourFrom', String(Math.floor(hf)));
  if (Number.isFinite(ht) && ht >= 0 && ht <= 23) qs.set('hourTo', String(Math.floor(ht)));
  const kind = String(args?.kind ?? '').trim();
  if (kind) qs.set('kind', kind);
  // ⚠️ 自我污染（2026-10-17）：默认让服务端排掉**本会话最近写回的原文** ——
  //    那几条命中率最高（含提问原话），但内容就在上下文里，检索它等于复制上下文。
  //    `includeSession` 是"我要找回刚被压缩掉的对话"时的逃生口，优先级高于排除。
  if (args?.includeSession === true) {
    qs.set('includeSession', 'true');
  } else if (excludeSession) {
    qs.set('excludeSession', String(excludeSession));
  }
  // 翻页：从第 N 条开始（2026-10-17 加）。只收正整数，0/缺省 = 从头。
  // 分块读一整天原文时必需 —— 没有它，第二次拿不到「从第 31 条开始」。
  const off = Number(args?.offset);
  if (Number.isFinite(off) && off > 0) qs.set('offset', String(Math.floor(off)));

  const url = `${cfg.memoryUrl.replace(/\/+$/, '')}/memory/search?${qs.toString()}`;
  const j = await requestJson(url, { method: 'GET' }, cfg.timeoutMs, outer);
  const rows = Array.isArray(j?.results) ? j.results : [];
  // ⚠️ `matched` 是**命中总数**（服务端 2026-10-14 起给）。没有它的话，模型
  //    只看到"给了 10 条"，分不清是"全库就这 10 条"还是"有 800 条、只给了前 10"——
  //    于是**没有任何理由去收窄**，直接把 10 条当全部答出去，而且不报错。
  //    老服务端不给这个字段时回落成 rows.length（等于"看起来就是全部"，与旧行为一致）。
  const matched = Number(j?.matched);
  return {
    count: rows.length,
    matched: Number.isFinite(matched) && matched >= rows.length ? matched : rows.length,
    hint: typeof j?.hint === 'string' ? j.hint : '',
    results: rows.map(renderHit),
  };
}

/**
 * 按**意思**找记忆（向量检索，服务端可选功能）。
 *
 * 和 `searchMemory` 的分工：
 *   · searchMemory        → /memory/search（字面命中，快、准）
 *   · searchSimilar       → /memory/vector-search（语义相似，字面不重叠时才有用）
 *
 * ⚠️ 它**不参与自动排序**、也不混进 memory_search —— 混进去就变成"每次搜索都跑向量"，
 *    而且刚写回的原文在语义上最近，会把真结论再压下去一次（同一层自我污染）。
 * ⚠️ 失败**必须带原因**（见 requestJsonDetail），不能吞成"没找到"。
 */
async function searchSimilar(cfg, args, outer, excludeSession) {
  if (!cfg.memoryUrl) return { ok: false, count: 0, error: '记忆库地址没配（memoryUrl）', results: [] };
  const query = String(args?.query ?? '').trim();
  if (!query) return { ok: false, count: 0, error: 'query 不能为空', results: [] };
  const body = { query };
  const lim = Number(args?.limit);
  if (Number.isFinite(lim) && lim > 0) body.top = Math.floor(lim);
  // 翻页：用户否掉这一批时，模型传 offset 拿下一批（top=20 就 offset=20）
  const off = Number(args?.offset);
  if (Number.isFinite(off) && off > 0) body.offset = Math.floor(off);
  // 时间窗：先框住时段、再在段内按意思找（2026-10-18 加）。
  // 段内搜比全库搜更准 —— 不会被别的日子里相似的内容干扰。
  const isTp = (s) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(s);
  const simSince = String(args?.since ?? '').trim();
  const simUntil = String(args?.until ?? '').trim();
  if (isTp(simSince)) body.since = simSince;
  if (isTp(simUntil)) body.until = simUntil;
  const hf2 = Number(args?.hourFrom);
  const ht2 = Number(args?.hourTo);
  if (Number.isFinite(hf2) && hf2 >= 0 && hf2 <= 23) body.hourFrom = Math.floor(hf2);
  if (Number.isFinite(ht2) && ht2 >= 0 && ht2 <= 23) body.hourTo = Math.floor(ht2);
  if (args?.includeSession === true) body.includeSession = true;
  else if (excludeSession) body.excludeSession = excludeSession;

  const r = await requestJsonDetail(
    cfg.memoryUrl.replace(/\/+$/, '') + '/memory/vector-search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    cfg.timeoutMs,
    outer,
  );
  if (!r.ok) return { ok: false, count: 0, error: r.error, results: [] };
  const rows = Array.isArray(r.json?.results) ? r.json.results : [];
  const out = { ok: true, count: rows.length, error: '', results: rows.map(renderHit) };
  // 候选总数 —— 有它模型才分得清「这 8 条就是全部」和「还有很多没给」。
  // ⚠️ 服务端现在**全库搜也会返回**（以前只给时间窗时才有），所以要用 `window`
  //    区分措辞：窗内 = 可能就这么多；全库 = 还有很多没看、该翻页。
  const cand = Number(r.json?.candidates);
  if (Number.isFinite(cand)) out.candidates = cand;
  out.window = r.json?.window === true;
  return out;
}

/**
 * 从"用户这一轮说的话"里提词，供指针提示去探库。
 *
 * ⚠️ **为什么不能整句直接搜**（2026-10-14 真库实测）：服务端 `split_query`
 * **只按空白拆词**，`fts_query` 又把每个词包成**短语**，而 `memory_fts` 用的是
 * **trigram（三字滑窗）**分词 —— 于是中文整句「我昨天让你改的那个界面」会变成一个
 * 长短语，要求原文里**连续出现这一整串**。实测两条长句都是 **0 条**；
 * 同一句话提词之后再搜能命中 3~20 条。差别全在这里。
 *
 * ⚠️ **为什么只收纯中文的窗口**：n-gram 会把英文也切碎 ——
 * `Windows` 切出 `Win`/`ind`/`ndo`/`dow`/`ows`，全是永远匹配不上的垃圾词，
 * 白占 `pointerMaxTerms` 的名额、把有用的中文词挤出去。所以中文段只收**整窗全中文**
 * 的 n-gram，英文则**整词**保留（`Windows`、`npm` 本身有区分度）。
 *
 * ⚠️ **为什么从 3 字起**：trigram 索引不到 2 字词（服务端 `like_only` 那条注释
 * 写得很清楚：两字词走 FTS 是 0 条），低于 3 字提了也白提。
 */
function pointerTerms(text, cfg) {
  const out = [];
  const seen = new Set();
  const stops = cfg.pointerStopwordList ?? [];
  const max = cfg.pointerMaxTerms;
  const push = (w) => {
    if (!w || seen.has(w)) return;
    // 判据是**子串**：写「确定」能挡住「确定的」「不确定」。
    // ⚠️ 两边都转小写再比 —— 停用词表存的是小写，而英文整词收进来时是原样
    //    （`Windows` 得被 `windows` 挡住）。中文转小写无影响。
    const lw = w.toLowerCase();
    if (stops.some((s) => lw.includes(s))) return;
    seen.add(w);
    out.push(w);
  };
  // 先按标点/空白切段 —— 跨标点拼出来的不是词（「好了那」这种东西搜不出东西）
  const segs = String(text ?? '').split(/[^\p{Script=Han}\p{L}\p{N}]+/u);
  for (const seg of segs) {
    if (!seg) continue;
    // ① 先抽英文/数字整词。
    // ⚠️ 必须在滑窗**之前**抽，而且**不能**写成"整段是纯英文才收整词"：
    //    `Windows弹出这个提示` 是一个段（中英直接相连、中间没有标点），
    //    那种写法会因为"段里有中文"而跳过整词，把 `Windows` 直接丢掉（实测踩到）。
    for (const m of seg.matchAll(/[A-Za-z0-9]{3,}/g)) push(m[0]);
    // ② 再滑中文窗，只收**整窗全是中文**的
    for (const n of [3, 4]) {
      for (let i = 0; i + n <= seg.length; i += 1) {
        const w = seg.slice(i, i + n);
        if (!/^[\p{Script=Han}]+$/u.test(w)) continue; // 混着字母的窗口不要
        push(w);
      }
    }
    // 早停：提词是每轮都跑的路径，够用就别把整段话滑完
    if (out.length >= max * 3) break;
  }
  return out.slice(0, max);
}

/**
 * 把一句"人话"切成能拿去搜的词 —— `memory_search` 走这条路。
 *
 * ⚠️ **为什么必须切**（2026-10-14 真库实测，三句话整句搜全是 0 条）：
 *    「爱趴在键盘上的那个动物」「现场很躁的那个乐队」「我养的那个」
 *    —— 而库里**字面就写着**「特别爱趴在键盘上打断工作」「你说现场特别躁」。
 *    所以问题不在"词对不上"，在**服务端 `split_query` 只按空白拆词**：
 *    中文整句会变成**一整个短语**，而 FTS5 的 trigram 要求原文里
 *    **连续出现这一整串** —— 12 个字的短语一个字都不能差，当然搜不到。
 *    切成 3~4 字片段去 OR 之后，同一句话立刻命中（实测 8 / 6 / 10 条）。
 *
 * ⚠️ **只在"单个长片段"上切**，两种情况下原样发：
 *   · **已经带空格**（模型自己给了多个词）—— 服务端会按空白拆、词间本就是 OR，
 *     那是它自己会用的写法，别替它重切；
 *   · **切不出两片以上**（整句 ≤4 字、或全是停用词）—— 别把「锅贴」搅成空串。
 *
 * ⚠️ 代价：OR 松开后**召回变宽**，会混进 `个动物`、`上的那` 这类碎片。
 *    兜底有两层：`pointerTerms` 的停用词表、以及 FTS 的 bm25 排序。
 *    而"命中多少、给了多少"由 `matched` / `returned` 说清，模型能自己收窄。
 */
function sliceQuery(q, cfg) {
  const t = String(q ?? '').trim();
  if (!t) return t;
  if (!cfg.searchSlice) return t;
  if (/\s/.test(t)) return t; // 模型已经给了多个词 → 别动它
  const parts = pointerTerms(t, cfg);
  if (parts.length < 2) return t; // 切不出 / 只切出一片 → 原样
  return parts.join(' ');
}

/**
 * 从 `decision.messages` 里取"用户这一轮刚说的话"。
 *
 * ⚠️ `decision.messages` **不是历史**，是本轮待发的新消息
 * （`dsh-agent-loop` 的 `inbox.claim(target, turn)`）—— 这正好是我们要的：
 * 「刚开口那一句」，而历史里翻不到。
 * 但它同时**混着 DSH 自己注入的 runtime context**，所以必须挑。
 *
 * ⚠️ 判据用 `source.kind === 'user'`，**不用"最后一条非 plugin"**：
 * runtime context 的 source 形状没验证过，用"排除法"很可能把
 * 一大段运行时上下文当成用户的话（那会提出一堆垃圾词，而且很难发现）。
 * 挑不到就**不提示** —— 宁可漏一轮，不可拿错文本去探库。
 */
function lastUserAsk(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || typeof m !== 'object') continue;
    if ((m.source ?? {}).kind !== 'user') continue;
    const t = stripSystemNoise(textOf(m));
    if (t) return t;
  }
  return '';
}

/**
 * 探一次库：这组词在库里有没有相关的东西。
 *
 * 只回**数量与来源分布**，不回正文 —— 提示不搬运内容，只负责"提醒有货"。
 * 词之间是 OR（服务端 `fts_query` 的语义），所以命中数是"任一命中"的量。
 */
async function probeMemory(cfg, terms, outer) {
  if (!cfg.memoryUrl || !terms.length) return null;
  const qs = new URLSearchParams();
  qs.set('q', terms.join(' '));
  qs.set('limit', String(cfg.pointerProbeLimit));
  const url = `${cfg.memoryUrl.replace(/\/+$/, '')}/memory/search?${qs.toString()}`;
  try {
    const j = await requestJson(url, { method: 'GET' }, cfg.timeoutMs, outer);
    const rows = Array.isArray(j?.results) ? j.results : [];
    const by = {};
    for (const r of rows) {
      const s = String(r?.source ?? '?');
      by[s] = (by[s] ?? 0) + 1;
    }
    return {
      count: rows.length,
      // 打满探测上限 → 说明这组词很泛，报数时要说"≥"
      saturated: rows.length >= cfg.pointerProbeLimit,
      concluded: by['compressed'] ?? 0,
      originals: by['dsh:persona'] ?? 0,
      titles: rows
        .filter((r) => String(r?.source ?? '') === 'compressed')
        .slice(0, 2)
        .map((r) => String(r?.summary ?? r?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
        .filter(Boolean),
    };
  } catch {
    return null; // 探店失败就静默跳过，绝不因为它拦住对话
  }
}

/**
 * 把探测结果拼成**一行**提示。
 *
 * ⚠️ 刻意写得短、且**不复述内容**：它每轮都可能出现，长了就是新的上下文负担。
 * 结论层点名（只有几十字，且是"判断"那层，最能提示"这事有记录"），
 * 原文层只报数 —— 原文一条几百 token，点名等于把它们拖进上下文。
 */
function renderPointer(p) {
  if (!p || p.count < 1) return '';
  const bits = [];
  if (p.concluded) bits.push(`结论 ${p.titles.length ? p.titles.join(' / ') : `${p.concluded} 条`}`);
  if (p.originals) bits.push(`原文 ${p.saturated ? '≥' : ''}${p.originals} 条`);
  if (!bits.length) bits.push(`记忆 ${p.saturated ? '≥' : ''}${p.count} 条`);
  return (
    `⚠️ 你刚说的这句，记忆库里**可能有相关的**：${bits.join('；')}。` +
    `要细节就用 memory_search 查一次（别凭印象答）。`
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

// ── 子 agent 的转录**不算**「用户说」（2026-11-27 加）──
//
// 踩过的坑（记忆库 #3213 / 原文 #3204）：派 subagent 时，DSH 会把**子会话**也走一遍
// 写回钩子，而子会话里那条「任务书」是**我（角色）写的**，却顶着 `user/message` 的
// 身份进来 —— 于是写回成：
//     用户说：你在 Windows 上给一个 Flutter 项目加功能… ## 硬约束 - **不要加新依赖**
// 压缩器（deepseek-chat）把它提炼成「用户要求不许加新依赖」，我后来还拿这句话当他的
// 要求引用，被他追问出处才发现是自己写的。全库这种条目 8 条，都是这一族。
//
// 判据：子 agent 的**首轮**用户消息里必然带 DSH 注入的委派说明（下面两个特征之一）。
// 一旦认出就记住这条会话，**之后每一轮都跳过** —— 特征只在首轮出现，不粘住就会漏。
//
// ⚠️⚠️ **只能拿 `source.kind === 'user'` 的文本去测**（2026-11-29 血的教训）。
// 这两个字符串是英文、又短，什么正文都可能**引述**它们：
// 实测主会话 turn 288（11-27 22:19）的用户消息是一条 `compact-checkpoint`，
// 内容正是我 11-27 写这段守卫时的会话摘要 —— 它把这两个字符串原样带了进来，
// 于是主会话被当成子 agent、粘进 `delegatedSessions`，**从下一轮起整条会话永久不写回**。
// 结果：11-28 一整天（以及 11-27 深夜、11-29 凌晨）的原文一条都没进库，
// 而症状完全看不出来 —— 对话正常、日志无错，只有「那天记忆是空的」。
// 判据落在 `collectTurn` 的 `delegatedHit` 上，别在这里改回扫全部 users。
const DELEGATED_MARK = /Your parent agent id is|You are a delegated subagent/;
/** 已确认是子 agent 的会话 id —— 粘性，避免只挡住首轮。 */
const delegatedSessions = new Set();

/** 子 agent 汇报回主会话的消息：`user/message` 身份，但说话的不是用户。 */
const AGENT_REPORT_MARK =
  /(?:^|\n)\s*Agent [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} sent a message:/;

/**
 * 这一轮用户和角色各说了什么。
 *
 * ⚠️ 两层过滤，缺一条都会污染记忆库：
 *   ① `source.kind === 'plugin'` —— 插件自己注入的记忆快照。
 *      不过滤的话快照会被当对话存回去，下一轮又注入回来，越滚越多。
 *   ② `<system-reminder>` 噪声 —— 见 {@link stripSystemNoise}。
 *   ③ 子 agent 汇报 —— 见 {@link AGENT_REPORT_MARK}。它在会话里是 `user/message`，
 *      但说话的是被派出去的那个 agent，不是用户本人。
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
  const images = [];
  let found = false;
  // ⚠️ 子 agent 判据**只能看用户真说的话**（2026-11-29 修，踩过整段丢失的坑）。
  let delegatedHit = false;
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
    // V4 起 source.kind 是 producer-owned 的 `plugin:<name>`，不再用泛化的 `plugin`
    if (typeof data?.source?.kind === 'string' &&
        (data.source.kind === 'plugin' || data.source.kind.startsWith('plugin:'))) continue; // ← ① 插件注入的
    // ⚠️ 图片块必须在 `if (!text) continue` **之前**收（2026-10-13 加）：
    // 只发图不打字是正常用法，那种消息的 text 是空串 —— 放在后面收的话，
    // 恰恰是"最该记住有张图"的那些轮次被整个跳过。
    // 位置：本轮只可能有一张"用户发的图"，但一条消息可以带多张，倒序遍历要 unshift 保序。
    if (event.type === 'user/message') {
      const content = data?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type !== 'image') continue;
          const line = imageLineOf(b);
          if (line && !images.includes(line)) images.unshift(line); // 同一张图传两次只记一遍
        }
      }
    }
    const text = stripSystemNoise(textOf(data)); // ← ② 剥掉 system-reminder
    if (!text) continue;
    if (event.type === 'user/message') {
      // ⚠️ ③ 子 agent 的汇报不算用户说的话（见 AGENT_REPORT_MARK 的注释）
      if (AGENT_REPORT_MARK.test(text)) continue;
      // ④ 委派判据只认 `kind === 'user'` 这一种来源（2026-11-29 修）。
      //    见 DELEGATED_MARK 的注释：别的来源（尤其 `compact-checkpoint`）
      //    只是**引述**了那两个字符串，不是谁在说话。
      if (data?.source?.kind === 'user' && DELEGATED_MARK.test(text)) delegatedHit = true;
      users.unshift(text);
    } else {
      assistants.unshift(text);
    }
  }
  if (!found) return null; // 没找到本轮开头 → 宁可不写，也不写错
  if (users.length === 0 && assistants.length === 0 && images.length === 0) return null;
  return { users, assistants, images, delegatedHit };
}

/** 把一轮对话拼成一条记忆。只保留用户说的和角色说的，丢掉过程细节 */
function renderTurn(turn) {
  const parts = [];
  // ⚠️ 图片行**排在最前面**（2026-10-13 加）。三个理由，缺一个都不行：
  //   ① 它是这条记忆的"索引"—— 检索结果里先看见它，才知道要 `memory_read`；
  //   ② 写回的字数上限（`maxTurnChars`）从**头**开始砍，放后面会被整行切掉；
  //   ③ `trimFlow` 把超过 200 tokens 的条目裁成「问题 60 字 → 回答 40 字」，
  //      排在正文里的图标记同样会被裁掉，只有行首那份会被单独摘出来保住。
  if (turn.images?.length) parts.push(turn.images.join('\n'));
  if (turn.users.length) parts.push(`用户说：${turn.users.join('\n')}`);
  if (turn.assistants.length) parts.push(`角色回答：${turn.assistants.join('\n')}`);
  return parts.join('\n');
}

/**
 * 这堆消息里有没有本插件注入的快照。
 *
 * ⚠️ **别拿 `decision.messages` 喂它** —— 这是 2026-10-11 → 10-13 那个坑的源头：
 * 那个参数是"**这一轮待发的新消息**"，不是历史
 * （`dsh-agent-loop/lib/index.js:894` 的 `inbox.claim(target, turn)`）。
 * 于是它永远返回 false，判"历史里没有快照"，然后每轮都注一遍
 * （实测一个会话注了 219 次、窗口里堆 64 份）。
 * 要问"历史里有没有"，得看 `agent.session.surface.nodes`，不是这个数组。
 *
 * 留着它是当**工具**（喂一批真正的历史消息来问是合理的），不是判据。
 */
function hasMemorySnapshot(messages) {
  return (messages ?? []).some(
    (m) => m?.source?.kind === `plugin:${name}`,
  );
}

/**
 * 会话 id 的短形式，**只用于日志**。
 *
 * ⚠️ 别把它接进任何逻辑 —— 记忆**不跟会话绑定**：
 *   · 注入拉的是 `/context`（全局的，不含会话信息）
 *   · 写回存的是 `/memory`（全局的）
 *   · 新建/切换会话拿到的是**同一份记忆**（这正是设计目标：
 *     「切换会话或新建会话不会丢记忆」）
 *
 * 它存在的唯一理由：日志里光看 `turn 2` 分不清是哪个会话 ——
 * 实测有过"同一个 turn 号出现两次"，差点被当成重复注入的 bug，
 * 最后是解压了 26MB 的 session 文件才确认是两个会话。
 */
/**
 * 从 **agent 或 session** 里取会话 id（两种都吃 —— `agent/pre-step` 给的是 agent，
 * `session/event` 给的是 session）。
 *
 * ⚠️ 这个 id **只用来记"这个会话眼前有没有那份快照"**，绝不用来筛记忆内容。
 * 记忆不跟会话绑定：注入拉的是全局 `/context`，写回存的是全局 `/memory`，
 * 所有会话看到的是同一份（这正是"切会话不失忆"的实现方式，见 shortSession 的注释）。
 * 用错方向后果很隐蔽：一旦拿它去过滤记忆，就变成"每个会话各记各的"，
 * 恰恰把设计目标做掉了。
 */
function sessionKey(x) {
  return String(x?.session?.header?.id ?? x?.session?.id ?? x?.header?.id ?? x?.id ?? '');
}

/**
 * 从完整会话 id 取一个**能区分会话**的短标记（`s:xxxxxxxx`）。
 *
 * ⚠️ 取**后缀**，不是前缀（2026-10-18 修）：
 *    DSH 的 session id 形如 `session-<唯一部分>`，**前 8 位是公共前缀 `session-`**。
 *    原来的 `slice(0, 8)` 让所有会话的 tag 都变成 `s:session-` —— 实测库里
 *    最近 3 条原文的 tags 全是 `["s:session-"]`，于是"排除当前会话的回声"
 *    在数据层**完全失效**（排谁都是排同一个假 id）。
 *    取后 8 位才区分得开。非字母数字剔掉，免得 tag 里带 `-` 影响 LIKE 匹配。
 */
function shortKey(id) {
  const s = String(id || '');
  if (!s) return '';
  const tail = s.slice(-8).replace(/[^0-9a-zA-Z]/g, '');
  return tail ? `s:${tail}` : '';
}

function shortSession(agent) {
  return shortKey(sessionKey(agent)) || 's:?';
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
  /** 最近活跃过的会话 id —— 日记定时器往它塞（见下面 ⑨） */
  let lastActiveSessionId = '';
  console.log(
    `[persona-memory] 已挂载：${cfg.memoryUrl} · 预算 ${cfg.budgetTokens} tok` +
      ` · 注入=${cfg.injectEnabled ? '开' : '关'} 写回=${cfg.writeBack ? '开' : '关'}`,
  );

  // ── ⓪ 主动回忆：把记忆检索暴露成工具，让**模型自己**决定什么时候翻旧账 ──
  //
  // 为什么是个工具而不是"每轮多注入一些"：热区就这么大（budgetTokens），
  // 全塞进去等于没重点；而且"要不要回忆、搜什么词"本身就是判断，
  // 该归大脑（见 memory-design.md §三）。工具描述里写清楚**什么时候该用**，
  // 比在 system 里写一堆"请适时回忆"管用 —— 描述是模型每次都在看的。
  if (cfg.searchTool) {
    ctx.tools.register(
      defineTool({
        name: 'memory_search',
        description:
          '在长期记忆库里翻旧账：检索关于这个用户的过往记录。' +
          '当你要回答的是「用户以前说过什么」「之前发生过什么」「我们聊过这个吗」，' +
          '而当前上下文里没有答案时，用它去查。' +
          '用户说了**具体哪天**（"上个月15号"）就用 since/until 填那天；' +
          '只记得「大概什么时候」就用 sinceDays/untilDays 或直接给关键词。' +
          '如果上下文里的记忆已经够回答，就不要查 —— 查一次是有代价的。' +
          '结果按**信息密度**排过：提炼过的结论在前，完整对话流水在后。' +
          '⚠️ 日记**不在**这个工具里（服务端已排除，一条都不会返回）—— 想按天看日记用 `diary_read`：' +
          '不带 day 先列出有哪些天，带了 day 读那天的正文。' +
          '⚠️ 要定位"某天"但没有日期时：先用本工具搜结论拿到日期，再用 `diary_read` 读那天。' +
          '⚠️ 很长的那些是**摘要**（对话原文一条就几百 tokens，全给会撑爆上下文）：' +
          '看到结尾带 `…`、又确实需要细节的那条，用 `memory_read` 带上它开头的 `[#id]` 读全文。',
        parameters: {
          query: {
            type: 'string',
            description: '关键词。中文两个字也能搜（如「锅贴」）。留空则只按时间/类型过滤。',
          },
          sinceDays: {
            type: 'number',
            description: '只要最近 N 天内的。比如「这周聊的」填 7。',
          },
          untilDays: {
            type: 'number',
            description: '只要 N 天以前的。比如「很久以前」填 30。',
          },
          since: {
            type: 'string',
            description:
              '起始时间（含）。两种格式：`2026-10-14`（那天 0 点）或 `2026-10-14T15:40`（精确到分钟）。' +
              '⚠️ 用户说了**具体哪天**就用这个，别自己换算成天数 —— 「上个月15号」直接填那天。' +
              '⚠️ 说了**时段**就把时间也带上：「10-14 下午三点到五点」→ ' +
              'since=`2026-10-14T15:00`、until=`2026-10-14T17:00`。' +
              '把「下午三点」翻成 15:00 是**你的事**，服务端只认时间点，没有写死的时段表。',
          },
          until: {
            type: 'string',
            description:
              '结束时间（含）。只给日期时含当天整天；给到分钟时含那一分钟。' +
              '查单独一天就 since 和 until 填一样。',
          },
          hourFrom: {
            type: 'number',
            description:
              '**只按钟点**过滤的起始小时（0~23），**不分日期**。' +
              '用在「有一次傍晚……」「有天晚上……」这种**记不清哪一天**、但记得大概几点的情况：' +
              '傍晚 = hourFrom 17、hourTo 19。可以和 since/until 叠加（既限日期又限钟点）。',
          },
          hourTo: {
            type: 'number',
            description:
              '按钟点过滤的结束小时（含）。`hourFrom=22&hourTo=2` 表示跨零点到次日 2 点。',
          },
          kind: {
            type: 'string',
            description:
              '记忆类型：fact(事实) / promise(承诺) / relation(关系) / event(事件)。留空 = 全部。',
          },
          limit: {
            type: 'number',
            description: `最多返回几条。默认 ${DEFAULTS.searchLimit}；要一次多拿就往上填，不设上限。`,
          },
          includeSession: {
            type: 'boolean',
            description:
              '默认**不返回**本会话最近 30 分钟写回的原文 —— 那是刚聊过的回声，你上下文里本来就有，' +
              '检索它只会挤掉真结论。要找回「刚被压缩掉、上下文里已经没有」的对话时设为 true。',
          },
          offset: {
            type: 'number',
            description:
              '跳过前 N 条，接着上一次往后拿 —— **分块读一整天原文**（写日记时）靠它。' +
              '⚠️ 翻页期间库里还在写入，可能重复/漏一两条，不是精确分页。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              count: { type: 'number', required: true },
              // ⚠️ `matched` / `hint` 必须在这里声明（2026-10-14 加）。
              //    `additionalProperties: false` 会**直接拒掉**没声明的字段，报错发生在
              //    **工具输出校验**那一刻 —— 症状是 `memory_search` 整个不可用
              //    （`tool "memory_search" returned invalid output`），
              //    而单测全绿（它们直接调 `searchMemory`，不走 defineTool 这层校验）。
              //    **改了 `searchMemory` 的返回结构，就必须同步改这里。**
              matched: { type: 'number', required: true },
              hint: { type: 'string', required: true },
              results: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          render: (_args, value) => {
            if (!value.results.length) {
              return [{
                type: 'text',
                text: '（没有找到相关记忆。可以换个关键词，或者放宽时间范围再试一次。）',
              }];
            }
            // ⚠️ "还有多少没给"必须说出来（2026-10-14 加）—— 只报"找到 N 条"会让模型
            //    以为那就是全部。实测：搜 `searchMaxLimit` 给了 5 条、实际命中 20 条；
            //    搜「桥接」给了 10 条、实际 64 条。**它不知道有剩下的，就不会去收窄。**
            // ⚠️ 但别让这个数变成偷懒的捷径：`matched` 是**命中数，不是已读内容**——
            //    措辞上把 returned 和 matched 并排摆出来，就是在提醒"你手上只有这几条"。
            const rest =
              value.matched > value.count
                ? `\n（命中 ${value.matched} 条，只给了前 ${value.count} 条` +
                  `${value.hint ? `。${value.hint}` : ' —— 要更准就换/加关键词，要更少就加 since/until/kind'}）`
                : '';
            return [{
              type: 'text',
              text: `找到 ${value.count} 条记忆${rest}：\n${value.results.join('\n')}`,
            }];
          },
        },
        async execute(args, exec) {
          // 当前会话 id：优先从 exec 拿（多会话并发时比 lastActiveSessionId 准），
          // 拿不到就回落到 pre-step 记下的"最近活跃会话"（单会话下就是它）。
          const curId = sessionKey(exec?.agent ?? exec?.session ?? null) || lastActiveSessionId;
          const curSid = shortKey(curId);
          const out = await searchMemory(cfg, args, exec?.signal, curSid);
          console.log(
            `[persona-memory] memory_search ${JSON.stringify(args)} → ${out.count} 条`,
          );
          return out;
        },
      }),
    );
    console.log('[persona-memory] 已注册 memory_search（主动回忆）');

    // ── memory_search_similar：按「意思」找（向量检索，服务端可选功能）──
    //
    // ⚠️ **独立工具、不混进 memory_search**：混进去就退化成"每次搜索都跑向量"
    //    （成本高，而且刚写回的原文语义上最近，会加重自我污染）。
    //    它也不参与自动排序 —— 决定权在模型手上（2026-10-16 定的方案 d）。
    // ⚠️ 服务端没启用 / 模型没加载时**必须让模型看见原因**，不能吞成"没找到"：
    //    那会让它以为记忆里真的没有那条，然后凭印象编。
    ctx.tools.register(
      defineTool({
        name: 'memory_search_similar',
        description:
          '按**意思**找记忆（语义相似），不是按字面。' +
          '用在「想不起具体的词、只知道大概长什么样」的时候：' +
          '「我吃过一个大大圆圆的东西」「那个红褐色的、串起来卖的肉肠子」。' +
          '⚠️ **能想到具体词的，别用它** —— memory_search 更快也更准。' +
          '⚠️ 结果是**混着来的**，每条开头标了来源：' +
          '◆结论（提炼过的，短）/ ▤日记（那天的叙述）/ ●记忆（手工加的）/ ◇原文（完整对话，长）。' +
          '同一件事常常同时出现 ◆结论 和 ◇原文 —— **结论够用就别去读原文**；' +
          '要具体细节或原话时，按 ◆结论 后面的「↳原文 #id」用 memory_read 取。' +
          '⚠️ 用户说「不是这个」时，用 **offset** 往下翻（这批给了 10 条就传 offset=10）——' +
          '换个说法重搜大概率还是同一批。' +
          '⚠️ **分数低不代表无关** —— 实测：同一件事换个说法，命中可能从第 1 条掉到第 5 条、分数从 0.72 掉到 0.46，而排在前面的几条完全是别的事。' +
          '所以**前几条没看到想要的，别急着说「没有」** —— 这一批 10 条看完再判断。' +
          '⚠️ 返回里的 `candidates` = 库里一共多少条（给时间窗时是窗内多少条）：' +
          '`returned` 比它小很多就说明还有很多没看，可以带 `offset` 翻页。' +
          '⚠️ 这是可选功能：服务端没启用 / 嵌入模型没加载时会**明确报错**，' +
          '看到报错就换回 memory_search，别反复试。',
        parameters: {
          query: { type: 'string', description: '一段**描述**（不是关键词）' },
          limit: { type: 'number', description: '最多返回几条，默认 10' },
          offset: {
            type: 'number',
            description: '跳过前几条（翻页）。用户否掉这一批时，传上一批的条数往下翻',
          },
          since: {
            type: 'string',
            description:
              '起始时间（含）：`2026-10-14` 或 `2026-10-14T15:40`。' +
              '用户给了日期/时段就填 —— 先在时间段里找，比全库找更准（不会被别的日子的相似内容干扰）。',
          },
          until: {
            type: 'string',
            description: '结束时间（含）。只给日期时含当天整天；给到分钟时含那一分钟。',
          },
          hourFrom: {
            type: 'number',
            description:
              '**只按钟点**过滤的起始小时（0~23），不分日期 —— ' +
              '「有一次傍晚想不起来了」这种记得几点、记不清哪天的情况用它（傍晚 = 17~19）。',
          },
          hourTo: {
            type: 'number',
            description: '按钟点过滤的结束小时（含）。`22→2` 表示跨零点。',
          },
          includeSession: {
            type: 'boolean',
            description:
              '默认不返回本会话最近 30 分钟写回的原文（那是回声）。要找回刚被压缩掉的对话时设 true。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              count: { type: 'number', required: true },
              // ⚠️ 加了字段必须同步声明：`additionalProperties: false` 会把没声明的
              //    字段整个拒掉，返回体直接不可用（2026-10-14 踩过）。
              candidates: { type: 'number' },
              // `window` = 候选数是"时间窗内"还是"全库"（渲染时措辞不同）。
              window: { type: 'boolean' },
              error: { type: 'string' },
              results: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          render: (_args, value) => {
            if (!value.ok) {
              return [{
                type: 'text',
                text: `向量检索不可用：${value.error}\n（先用 memory_search 顶着，别反复试这个。）`,
              }];
            }
            if (!value.results.length) {
              return [{
                type: 'text',
                text: '（没有语义相近的记忆 —— 可能索引还没建，也可能库里确实没有。）',
              }];
            }
            return [{
              type: 'text',
              // 有 candidates 说明用了时间窗 —— 报出窗里共几条，模型才知道
              // 「这 10 条就是全部」还是「窗里有 71 条、只挑了最像的 10 条」。
              text: `按意思找到 ${value.count} 条`
                + (Number.isFinite(value.candidates)
                    ? (value.window
                      ? `（时间窗内共 ${value.candidates} 条）`
                      : `（库里共 ${value.candidates} 条）`)
                    : '')
                + `：\n${value.results.join('\n')}`,
            }];
          },
        },
        async execute(args, exec) {
          const curId = sessionKey(exec?.agent ?? exec?.session ?? null) || lastActiveSessionId;
          const curSid = shortKey(curId);
          const out = await searchSimilar(cfg, args, exec?.signal, curSid);
          console.log(
            `[persona-memory] memory_search_similar ${JSON.stringify(args)} → ` +
              (out.ok ? `${out.count} 条` : `失败：${out.error}`),
          );
          return out;
        },
      }),
    );
    console.log('[persona-memory] 已注册 memory_search_similar（向量检索，可选）');

    // ── memory_read：把"被裁掉的那半条"读回来 ──
    //
    // 为什么必须有它：`renderHit` 会把超过 FLOW_MAX_TOKENS 的条目裁成摘要。
    // 没有这个工具的话，**裁掉的内容就真的拿不回来了** —— 那不是"省上下文"，
    // 那是"悄悄丢数据"，而模型只会以为自己记岔了。
    // 有了它，"先看摘要、需要细节再读全文"这条路才成立（= memory-design 的三层回忆）。
    ctx.tools.register(
      defineTool({
        name: 'memory_read',
        description:
          '按 id 读一条记忆的**完整原文**。' +
          'memory_search 的结果里，很长的条目会被裁成摘要（结尾带 `…`）—— ' +
          '需要那条的细节就用这个，id 就是结果行开头 `[#123 …]` 里的数字。' +
          '⚠️ 只在**确实需要细节**时才读：一条对话原文几百 tokens，连读几条就把上下文占满了。' +
          '⚠️ 这条记忆**带图**的话，你会**同时收到那张图本身**（正文里那行「图片：…」是它的指针）。' +
          '收不到（提示当前模型不支持图片输入）就说明这个模型看不了图 —— ' +
          '**那就别猜图里是什么**，让用户看图、或者换个能读图的模型再说。',
        parameters: {
          id: { type: 'number', description: '记忆 id —— memory_search 结果行里 [#123] 那个数字' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              found: { type: 'boolean', required: true },
              text: { type: 'string', required: true },
              // 图片附件。结构逐字段照 DSH `read_image` 输出的那张表抄 ——
              // 那是宿主自己认的形状，抄它才不会在投喂那一刻被卡住。
              images: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    attachmentId: { type: 'string', required: true },
                    mediaType: { type: 'string', required: true },
                    bytes: { type: 'integer', required: true },
                    width: { type: 'integer', required: true },
                    height: { type: 'integer', required: true },
                    name: { type: 'string' },
                  },
                },
              },
            },
          },
          render: (_args, value) => {
            const blocks = [{ type: 'text', text: value.text }];
            // ⚠️ 一条记忆带多张图时**只回第一张**：一张图 1000+ tokens 且永久留在
            // 上下文里，连回几张能把窗口吃干净。要多看让模型自己用 `read_image` 读
            //（正文里那行「图片：」写着完整哈希，磁盘路径 = ~/.dsh/attachments/v1/objects/
            //  + 哈希前2位 + / + 其余62位）。
            const first = Array.isArray(value.images) ? value.images[0] : null;
            if (first) blocks.push({ type: 'image', attachment: first });
            return blocks;
          },
        },
        async execute(args, exec) {
          const id = Math.floor(Number(args?.id));
          // ⚠️ 正常情况下走不到这里：`defineTool` 会在调 execute **之前**按 parameters
          // 校验类型，`id: 'abc'` 直接抛 `ToolArgsError`（实测过）。留着是防御 ——
          // 万一校验规则松了，这里也不该拿个 NaN 去拼 URL。
          if (!Number.isFinite(id) || id <= 0) {
            return {
              found: false,
              text: '（id 不对，应该是 memory_search 结果里 [#123] 那个数字）',
              images: [],
            };
          }
          const url = `${cfg.memoryUrl.replace(/\/+$/, '')}/memory/${id}`;
          const j = await requestJson(url, { method: 'GET' }, cfg.timeoutMs, exec?.signal);
          const m = j?.memory;
          if (!m) return { found: false, text: `（没有 id=${id} 的记忆）`, images: [] };
          const value = memoryReadValue(m, cfg.imageNote);
          console.log(
            `[persona-memory] memory_read #${id}（${m.tokens} tokens` +
              `${value.images.length ? `，带图 ${value.images.length} 张` : ''}）`,
          );
          return value;
        },
      }),
    );
    console.log('[persona-memory] 已注册 memory_read（读全文，给被裁过的流水用）');
  }

  // ── ③-b 读写档案：让角色自己维护那几份 .md ──
  //
  // 设计文档里写着这几份文件「角色可读写」，但在此之前只有人能在 Web 界面上改。
  // 这里把"读写"交给它自己 —— 它才知道这一轮里什么值得留下来。
  //
  // ⚠️ **故意不给"整份重写"**：它是小模型，一次输出几百字必然丢东西，
  // 而这几份里存的是关于用户的长期事实。三个写工具**全都要求唯一锚点**：
  //   append  往后加（唯一没有锚点要求的一个，但"只能加"本身就安全）
  //   remove  删掉唯一匹配的一段 —— 承诺办完了从表里去掉，靠它
  //   replace 把唯一匹配的一段换掉
  // 这跟"压缩绝不覆盖原文"是同一条原则。
  //
  // ⚠️ 日记**不再是只追加的**（2026-10-10 改）：这几份都是角色自己的东西，
  // 用户平时不看，记岔了就该让它自己改掉。原来给日记设的"只追加"挡不住什么 ——
  // **日记不是唯一的原文**：DB 里的 `dsh:persona` 是插件每轮自动写回的对话流水
  //（不可篡改，压缩也绝不覆盖它），日记只是在那之上自己整理的第二层。
  // 而且删除在这个系统里不等于丢失：写入前有 `.bak`，`记忆/` 整个目录还在 git 里。
  //（`archive_append_only` 这个开关留着，想把某份锁成只追加填进去即可。）
  if (cfg.archiveTool) {
    const ARCH_NOTE =
      '几份档案文件在角色的记忆目录里（关于用户 / 关系状态 / 承诺与待办 / 日记等）。' +
      '被标成"每轮带"的那几份已经在你上下文里了，不用再读。';

    ctx.tools.register(
      defineTool({
        name: 'archive_append',
        description:
          `往一份记忆档案的末尾追加内容。${ARCH_NOTE} ` +
          '**只写你确定发生过、或用户明确说过的事**；不确定就不要写。' +
          '⚠️ 日记**按月分文件**：写今天的事要写进「日记/YYYY-MM.md」（当前月份那个），' +
          '不要往旧月份里写。那个文件还不存在的话会自动建，直接写就行。' +
          '每条带上日期。追加是安全的（不会动到已有内容）。',
        parameters: {
          path: {
            type: 'string',
            description: '文件名，如「关于用户.md」「承诺与待办.md」「日记/2026-10.md」。',
          },
          text: {
            type: 'string',
            description: '要追加的内容，可以多行。表格行要写成 | a | b | 的样子。',
          },
          section: {
            type: 'string',
            description:
              '可选：插到哪个 ## 小节的末尾（写小节标题，如「偏好与习惯」）。' +
              '不传 = 加到文件最后。小节名写错会报错并列出有哪些小节。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              message: { type: 'string', required: true },
            },
          },
          render: (_a, v) => [{ type: 'text', text: v.message }],
        },
        async execute(args, exec) {
          const r = await writeArchive(
            cfg,
            '/archive/append',
            { path: args.path, text: args.text, section: args.section || null },
            exec?.signal,
          );
          console.log(`[persona-memory] archive_append ${args.path} → ${r.ok ? 'ok' : r.error}`);
          return r.ok
            ? { ok: true, message: `已写进「${r.path}」（现在 ${r.size} 字节）` }
            : { ok: false, message: `没写进去：${r.error}` };
        },
      }),
    );

    ctx.tools.register(
      defineTool({
        name: 'archive_remove',
        description:
          `从档案里删掉一条已经失效的内容。${ARCH_NOTE} ` +
          '典型用途：**承诺办完了或取消了，把那一行从表格里删掉**（文件里写着"完成后移到归档"）；' +
          '或者写错的一条删掉重写。' +
          '⚠️ `find` 要和文件里一字不差、且只出现一次，否则会报错（不会瞎猜删哪条）。' +
          '⚠️ 日记也能删改 —— 它是你自己写的东西，记岔了就改掉，不用留着。',
        parameters: {
          path: { type: 'string', description: '文件名，如「承诺与待办.md」。' },
          find: { type: 'string', description: '要删掉的那段原文，一字不差（整行删就写整行）。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              message: { type: 'string', required: true },
            },
          },
          render: (_a, v) => [{ type: 'text', text: v.message }],
        },
        async execute(args, exec) {
          const r = await writeArchive(
            cfg, '/archive/remove', { path: args.path, find: args.find }, exec?.signal);
          console.log(`[persona-memory] archive_remove ${args.path} → ${r.ok ? 'ok' : r.error}`);
          return r.ok
            ? { ok: true, message: `已从「${r.path}」删掉那一条` }
            : { ok: false, message: `没删成：${r.error}` };
        },
      }),
    );

    ctx.tools.register(
      defineTool({
        name: 'archive_replace',
        description:
          `改一份记忆档案里已经写好的一段话（比如把「（待填）」换成实际内容、更新某个字段）。${ARCH_NOTE} ` +
          '⚠️ `find` 必须和文件里**一字不差**、而且**只出现一次**；否则会报错，' +
          '这时多带一点上下文再试。' +
          '⚠️ 日记也能改 —— 它是你自己写的东西，记岔了就改掉。',
        parameters: {
          path: { type: 'string', description: '文件名，如「关系状态.md」。' },
          find: { type: 'string', description: '要被替换掉的原文，一字不差。' },
          replace: { type: 'string', description: '换成什么。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              message: { type: 'string', required: true },
            },
          },
          render: (_a, v) => [{ type: 'text', text: v.message }],
        },
        async execute(args, exec) {
          const r = await writeArchive(
            cfg,
            '/archive/replace',
            { path: args.path, find: args.find, replace: args.replace },
            exec?.signal,
          );
          console.log(`[persona-memory] archive_replace ${args.path} → ${r.ok ? 'ok' : r.error}`);
          return r.ok
            ? { ok: true, message: `「${r.path}」已更新` }
            : { ok: false, message: `没改成：${r.error}` };
        },
      }),
    );

    // ── 按需读 ──
    //
    // ⚠️ 存在的理由：**日记是流水账，会一直长，不该每轮带。**
    // 一条日记 30~60 token，一天 10 条就是 500，一个月 15k —— 塞进每轮上下文
    // 必然撑爆预算（还会把另外几份的额度挤掉）。所以日记这类靠"要用的时候读"，
    // 跟记忆库里"原始日志不进注入、只被检索"是同一条原则。
    ctx.tools.register(
      defineTool({
        name: 'archive_read',
        description:
          '读一份记忆档案的**原文**（整份文件）。被标成"每轮带"的那几份已经在上下文里了，**不用读**。' +
          '⚠️ **日记不归这个工具管** —— 想按天读日记用 `diary_read`（它按 `## 日期` 拆好、按天给）。' +
          '这里读日记只会拿到一整月的原文，又长又不好定位。' +
          '⚠️ 情景认识也不归这里 —— 它按人拆成了卡片，用「情景认识」页或 `archive_read` 读整份都行，' +
          '但**改一条**要走 `/scene/entry`（这个工具只能整份或追加）。',
        parameters: {
          path: { type: 'string', description: '文件名，如「日记/2026-10.md」。' },
          tail: {
            type: 'number',
            description: '可选：只要最后多少行（日记很长时用）。不传 = 全读，上限 400 行。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              text: { type: 'string', required: true },
            },
          },
          render: (_a, v) => [{ type: 'text', text: v.text }],
        },
        async execute(args, exec) {
          const url =
            cfg.memoryUrl.replace(/\/+$/, '') +
            '/archive/file?path=' + encodeURIComponent(args.path);
          const j = await requestJson(url, { method: 'GET' }, cfg.timeoutMs, exec?.signal);
          if (!j || typeof j.content !== 'string') {
            console.log(`[persona-memory] archive_read ${args.path} → 读不到`);
            return { ok: false, text: `读不到「${args.path}」（文件不存在？记忆库没跑？）` };
          }
          let lines = j.content.split('\n');
          const want = Number(args.tail);
          if (Number.isFinite(want) && want > 0) {
            lines = lines.slice(-Math.min(Math.floor(want), 400));
          }
          console.log(`[persona-memory] archive_read ${args.path} → ${lines.length} 行`);
          return { ok: true, text: `—— ${j.path} ——\n${lines.join('\n')}` };
        },
      }),
    );

    console.log(
      '[persona-memory] 已注册 archive_append / archive_remove / archive_replace / archive_read' +
        '（角色自己读写档案）',
    );

    // ── 日记：按天写、按天读 ──
    //
    // ⚠️ 为什么单独做两个工具，而不是让它拿 `archive_append` 去写日记：
    // 那样它得**自己判断**"今天那一节（`## 2026-10-11`）在文件里有没有" ——
    // 判错的后果是写出两个同名日期节（界面上就是两条"今天"）。
    // 服务端的 `/diary/day` 本来就是为这个准备的（它的注释写着"角色也不用给锚点"），
    // 这里只是把它暴露成工具：**"有没有今天那节"由服务端管，模型不用猜**。
    ctx.tools.register(
      defineTool({
        name: 'diary_write',
        description:
          '写（或改、或删）**某一天**的日记。' +
          '日记按天存、按月分文件，但这些**你都不用管** —— 它落在哪个文件、' +
          '那一天有没有开过头，服务端自己会找，没有就建。' +
          '⚠️ 内容里**别写 `## 日期` 标题**，标题它加。' +
          '⚠️ text 传**空字符串 = 删掉那一天**（删日记就用这个，别用 archive_remove）。' +
          // ⚠️⚠️ 这条是**写日记时差点踩到的坑**（2026-10-11）：服务端是把整节替换掉的，
          // 不是往后追加。当时先读了今天再写才没出事 —— 不读就写会静默清空当天。
          '⚠️⚠️ 这是**整份替换那一天**，不是往后追加！要给今天补几条，' +
          '**必须先用 `diary_read` 把今天读出来**，在它后面接上新的，再整份写回去 —— ' +
          '不读就写会把当天已经记下的东西**全清掉**，而且不报错，看起来像写成功了。',
        parameters: {
          day: { type: 'string', description: '哪一天，格式 YYYY-MM-DD。不传 = 今天。' },
          text: {
            type: 'string',
            description: '这一天的内容，可以多行。**传空字符串 = 删掉这一天**。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              day: { type: 'string', required: true },
              action: { type: 'string', required: true },
            },
          },
          render: (_args, v) => [
            {
              type: 'text',
              text: v.ok
                ? `日记 ${v.day}：${v.action}`
                : `日记 ${v.day}：**没写进去**（记忆库没响应，内容还在你手里，重试一次）`,
            },
          ],
        },
        async execute(args, exec) {
          const raw = String(args?.day ?? '').trim().slice(0, 10);
          // ⚠️ 分两种情况，**不能都回落到今天**：
          //   · **没给** day       → 今天（合理的默认）
          //   · **给了但格式不对** → **直接拒绝**
          // 都回落到今天的话，模型写 `2026/10/11` 时会以为写到了那天、
          // 实际落在今天，而且**不会有任何提示**。静默改目标是这类工具最坏的失败方式。
          if (raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            console.log(`[persona-memory] diary_write 拒绝：日期格式不对 ${raw}`);
            return { ok: false, day: raw, action: `日期格式不对（要 YYYY-MM-DD，收到「${raw}」）` };
          }
          // ⚠️ 用本地日期，不是 toISOString（那是 UTC，东八区会差一天）
          const day = raw || localDay();
          const j = await requestJson(
            `${cfg.memoryUrl.replace(/\/+$/, '')}/diary/day`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ date: day, text: String(args?.text ?? '') }),
            },
            cfg.timeoutMs,
            exec?.signal,
          );
          const action = j?.action ?? '失败';
          console.log(`[persona-memory] diary_write ${day} → ${action}`);
          return { ok: j?.status === 'success', day, action: String(action) };
        },
      }),
    );

    ctx.tools.register(
      defineTool({
        name: 'diary_read',
        description:
          '读日记 —— **想知道"某天大概发生了什么"，走这里**。' +
          '**给 day** → 读那一天写了什么；**不给 day** → 只列出"写过哪些天"（不含正文）。' +
          '⚠️ **日记要用这个工具读，不要指望 memory_search 搜出来**：' +
          '日记在检索里排在压缩结论后面，而结论有几百条，' +
          '实测搜「日记」二字返回的 20 条**全是结论、一条日记都没有**。' +
          '另外日记是**一天一条**，所以条目数很少、但每条包含一整天。' +
          '日记只写"这天怎么样、我怎么看"，**具体事要看细节再去 memory_search 查那天的对话原文**。',
        parameters: {
          day: { type: 'string', description: '可选，YYYY-MM-DD。不传 = 只列有哪些天。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              found: { type: 'boolean', required: true },
              text: { type: 'string', required: true },
            },
          },
          render: (_args, v) => [{ type: 'text', text: v.text }],
        },
        async execute(args, exec) {
          const raw = String(args?.day ?? '').trim().slice(0, 10);
          const base = cfg.memoryUrl.replace(/\/+$/, '');
          if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            const j = await requestJson(
              `${base}/diary/day?date=${raw}`, { method: 'GET' }, cfg.timeoutMs, exec?.signal,
            );
            if (!j) return { found: false, text: '（记忆库没响应，等一下再试）' };
            if (!j.found) return { found: false, text: `（${raw} 这天还没有日记）` };
            console.log(`[persona-memory] diary_read ${raw}（${j.tokens} tokens）`);
            return { found: true, text: `## ${raw}\n${j.text}` };
          }
          const j = await requestJson(
            `${base}/diary/index`, { method: 'GET' }, cfg.timeoutMs, exec?.signal,
          );
          if (!j) return { found: false, text: '（记忆库没响应，等一下再试）' };
          const rows = Array.isArray(j.results) ? j.results : [];
          if (!rows.length) return { found: false, text: '（日记还是空的，一天都没写过）' };
          console.log(`[persona-memory] diary_read 索引 ${rows.length} 天`);
          return {
            found: true,
            text:
              `日记里有 ${rows.length} 天（新 → 旧）：\n` +
              rows.map((d) => `- ${d.day}（${d.items} 条，约 ${d.tokens} tokens）`).join('\n') +
              '\n\n（要看哪天，再用 diary_read 带上 day。）',
          };
        },
      }),
    );
    console.log('[persona-memory] 已注册 diary_write / diary_read（按天写读，不用给锚点）');
  }

  // ── ⑨ 每日写日记的定时器：插件自己当闹钟，不依赖 dsh-schedule ──
  //
  // 为什么不用 DSH 的 schedule：它的提醒是**会话本地**的，交付要"live 根 agent" ——
  // DSH 一重启，那个会话变 cold，提醒就一直逾期，直到有人手动打开它。
  // 这里改成：到点自己找会话 → 不在就 `ctx.agents.resume()` 唤醒 → 塞一句提示词。
  // **不依赖那条提醒记录，也不依赖会话被打开。**
  //
  // ⚠️ 塞的只是**一句话**。写不写、写什么，模型自己判断 —— 这是用户定的
  //（"没有聊天或者少到没有有意义的信息，模型可以选择不写"）。
  // 所以插件**不检查**"今天聊过没有"：那是模型的判断，插件越俎代庖就成了硬规则。
  if (cfg.diaryEnabled) {
    // 今天触发过没有（YYYY-MM-DD，**触发日**）。
    //
    // ⚠️ 它**只活在内存里**，DSH 一重启就清空 —— 而重启时早就过了 `diaryAt`，
    // `shouldFireDiary` 又是 `>=`（补写语义），于是**每次重启都会补发一次**。
    // 用户 2026-10-12 一天重启两回就收了两条"该写日记了"，看着像这提醒自己冒出来。
    // 修法：启动时先读一次库（`fetchDiaryDays`），库里已经有"这一刻该收尾那天"的日记，
    // 就把**今天**标记成已触发 —— 今天不再补发，明天 00:01 照常收尾明天该收的那天。
    // 读不到就退回"内存里什么都没有"，行为跟以前一样。
    let firedOn = '';
    let initTried = false;      // 库只问一次，别每 30 秒重试
    let initing = false;        // 初始化期间别叠着来（DSH 刚重启时它会和首个 tick 撞上）
    let warnedNoTarget = false; // "还没人聊过"的日志只说一次，别每 30 秒刷
    console.log(
      `[persona-memory] 日记定时器已启动：每天 ${cfg.diaryAt}（本地时间）` +
        ` · 目标会话 ${cfg.diarySessionId ? cfg.diarySessionId.slice(0, 12) : '（最近活跃的那个）'}`,
    );

    /**
     * 塞一次提示词。
     * @returns 这次算不算"今天已经塞过" —— `true` 表示消耗掉今天的名额。
     *   ⚠️ "还没有目标会话"要返回 **false**：那种情况下一分钟就可能有人来聊天，
     *   提前把名额用掉的话，今天剩下的时间就再也不会触发了。
     */
    const fire = async () => {
      // 找目标会话：配置指定的优先，否则用最近活跃过的
      const want = cfg.diarySessionId || lastActiveSessionId;
      if (!want) {
        // 只在第一次说一声，否则每 30 秒刷一条（等有人聊天就会自己好）
        if (!warnedNoTarget) {
          warnedNoTarget = true;
          console.log(
            '[persona-memory] 日记定时器：还不知道该塞给哪个会话（启动后还没人聊过）' +
              ' —— 等有人聊过就会自动补上，今天不算数',
          );
        }
        return false;
      }
      warnedNoTarget = false;
      let agent = ctx.agents.get(want);
      if (!agent) {
        // ⚠️ 会话不 live（典型场景：DSH 刚重启过）→ 自己唤醒。
        // 这正是这个方案比 dsh-schedule 强的地方：schedule 到这儿只会一直逾期等人来开。
        //
        // ⚠️ **必须先 get 再 resume，不能直接 resume**：`resume()` 内部会
        // `persistence.open(id, 'write')` 把会话文件**以写模式**打开 —— 对着一个
        // 活着的会话再来一次，就是两个 agent 抢同一个会话文件。
        // 而 `agents.get(id)` 的语义是"查一个**活着**的 agent，没有就返回 undefined"
        //（dsh-agent 里 `get` 收的正是 agent/session 共用的那个 id），
        // 所以 get 落空 == 该会话当前没有活着的 agent == resume 安全。这个前提不能动。
        console.log(`[persona-memory] 日记定时器：会话不在内存里，尝试唤醒 ${want.slice(0, 12)}`);
        try {
          const handle = await ctx.agents.resume({ resumeSessionId: want });
          agent = handle.agent;
        } catch (e) {
          // 唤醒失败就放弃今天：resume 失败基本是"会话 id 不存在/文件坏了"这类
          // 永久原因，每 30 秒重试一次只会刷屏。原因留在日志里，人能看到。
          console.log(`[persona-memory] 日记定时器：唤醒失败 —— ${e?.message || e}`);
          return true;
        }
      } else {
        console.log(`[persona-memory] 日记定时器：会话本来就活着 ${want.slice(0, 12)}`);
      }
      try {
        // ⚠️ 日期要**钉在投递这一刻**，不能只写"今天"两个字就完事：
        // `followup` 是**排队**的，消息投出去之后可能过很久才真正跑起来
        //（2026-10-11 实测：06:40 投的、07:08 才被处理 —— 用户中间点了"插话发送"，
        // 那条一直等到 DSH 重启后才跑）。跨了午夜的话，模型会照"今天"把日记写到
        // **第二天**去，而且**不报错** —— 是静默写错一天，事后很难发现。
        // 日期写死在文本里，拖多久它都知道该写哪天。
        //
        // ⚠️ 用 `diaryTargetDay()`，不是 `localDay()` —— 触发点在夜里时 `localDay()`
        // 已经是新的一天，而那要写的是**昨天**。理由见 `diaryTargetDay` 的注释。
        // ⚠️ 必须把 `cfg.diaryAt` 传进去：不传就用 `DEFAULTS.diaryAt` 去判"是不是夜里触发"，
        // 配置一旦改成白天，这里算出的日子会和 `shouldFireDiary` 判的不是同一天。
        const day = diaryTargetDay(new Date(), cfg.diaryAt);
        const diaryText = `该写日记了（写 ${day} 这天）—— ${cfg.diaryPrompt}`;
        // ⚠️ 用 `followup`（= `send(msg, 'next-turn', true)`），**不要**换成 `steer`
        //（= `send(msg, 'next-step', true)`）：followup 是**排队等当前这轮跑完**，
        // steer 会插进当前轮的下一步 —— 等于打断它。
        // 日记不该打断正在进行的工作：用户在跟角色聊着，突然插一句"该写日记了"很讨厌。
        //
        // 代价必须知道：**当前这轮不结束，这条提示词就一直排着**
        //（DSH 网页端会把它显示成输入框上方的待发排队消息）。
        // 所以**别在会话里 sleep 等它触发** —— 那等于自己把路堵上，而现象看着像"定时器没生效"。
        // 2026-10-11 06:40 实测踩到过：为了等它触发 sleep 了 100 秒，正好把它堵在队列里。
        agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: diaryText }],
            // ⚠️ source.kind 必须是 producer-owned 的 `plugin:<name>`：写回那边靠它
            // **过滤掉插件自己塞的消息**，否则这条"该写日记了"会被当成用户说的话记进记忆库（回声污染）。
            source: { kind: `plugin:${name}` },
          }),
        );
        console.log('[persona-memory] 日记定时器：提示词已入队');
        return true;
      } catch (e) {
        console.log(`[persona-memory] 日记定时器：入队失败 —— ${e?.message || e}`);
        return true; // 入队都失败，重试也是白搭
      }
    };

    // 每 30 秒看一次表。不用"算好下次时间再 setTimeout"：那种写法一旦机器休眠/改系统时间
    // 就会漂，而"到点没"每半分钟问一次表是最不容易错的（判断本身见 shouldFireDiary）。
    //
    // 内存里的 `firedOn` 够用，不必落盘：DSH 重启后 firedOn 清空，如果重启时已经过点，
    // 当天会**再补问一次**。这是有意的取舍 —— 多问一次，比"因为重启过所以今天没写"好得多；
    // 而库里已经有那天日记时，启动读库会把它挡掉（见 `fetchDiaryDays` 那段）。
    ctx.effect(() => {
      let running = false; // 防重入：唤醒一个冷会话可能超过 30 秒，别叠着来两次
      const timer = setInterval(() => {
        const now = new Date();
        // ⚠️ 第一次 tick 先把库里"已经写过日记的天"读回来（只读一次）。
        // 不 await：读取失败或很慢都不该卡住定时器，下一个 tick 照常按内存判断。
        if (!initTried) {
          if (!initing) {
            initing = true;
            void (async () => {
              try {
                const days = await fetchDiaryDays(cfg);
                // 只有真读到东西才认（空集合 = 记忆库没起/读不通，别当成"一天都没写过"）
                if (days.size > 0) {
                  const bootNow = new Date();
                  const target = diaryTargetDay(bootNow, cfg.diaryAt);
                  // ⚠️ 标记的是**今天**（触发日），不是 target —— 见 `shouldFireDiary`。
                  // "库里已经有 target 那天的日记" == 这次收尾动作做过了 → 今天不再问；
                  // 明天 00:01 照常收尾明天该收的那天。（记 target 的话，目标天一会儿是
                  // 昨天一会儿是今天，5 点后必然多问一次 —— 2026-10-15 之前的写法。）
                  if (days.has(target)) {
                    firedOn = localDay(bootNow);
                    console.log(
                      `[persona-memory] 日记定时器：库里已有 ${target} 的日记，今天不重复问` +
                        `（库中共 ${days.size} 天）`,
                    );
                  }
                }
              } catch (e) {
                console.log(`[persona-memory] 日记定时器：读日记索引失败 —— ${e?.message || e}`);
              } finally {
                initTried = true;
                initing = false;
              }
            })();
          }
          return; // 这次先不判断，等下一个 tick（30 秒后）再按刚读到的结果来
        }
        if (running || !shouldFireDiary(cfg, now, firedOn)) return;
        // ⚠️ 记的是**触发日**（`localDay(now)`），不是目标天 —— 理由见 `shouldFireDiary`。
        // 用 tick 这一刻的 `now`，别在 then 里重新取时间：跨了午夜的话名额会记到
        // 第二天头上，第二天 00:01 那次就哑了。
        const firedOnDay = localDay(now);
        running = true;
        fire()
          .then((consumed) => {
            // ⚠️ 只有真的塞进去了（或确定性失败）才消耗这个名额。
            // "还没有目标会话"不算 —— 否则重启后还没人聊天就白白用掉一次，
            // 之后一整天都不会再触发，而这正是自测时最容易撞上的情形。
            if (consumed) firedOn = firedOnDay;
          })
          .catch((e) => console.log(`[persona-memory] 日记定时器出错：${e?.message || e}`))
          .finally(() => { running = false; });
      }, 30_000);
      // ctx.effect 的返回值就是清理函数 —— 插件卸载时自动清掉，不会留个孤儿 interval
      return () => clearInterval(timer);
    });
  }

  // ── ① 注入：每轮首步，把记忆追加成一条 user 消息 ──
  //
  // 顺带记下"最近活跃过的会话" —— 日记定时器到点要往它塞（见 ⑨）。
  // 为什么不写在配置里让人填会话 id：会话 id 会变（用户新建会话就换），
  // 而"角色最近在哪儿聊天"就是它该写日记的地方。
  //
  // 每个会话**眼前那份快照**的指纹（key = 会话 id）。只在内存里 ——
  // DSH 一重启就清空，这是故意的：重启后每个会话第一轮重注一次，本来就该刷新。
  const injectedMemory = new Map();

  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next();
      // 拒绝或已取消：什么都不做，连记忆都不取
      if (decision?.kind === 'reject' || signal?.aborted) return decision;
      const sid = sessionKey(agent);
      lastActiveSessionId = sid || lastActiveSessionId;
      if (!cfg.injectEnabled) return decision;
      if (step !== cfg.injectAtStep) return decision;

      // ── 要不要重新注入：**比指纹**，不看历史 ──
      //
      // ⚠️ 这里原来是 `hasMemorySnapshot(decision.messages)`，而它**从来没生效过**：
      //    `decision.messages` 是"这一轮待发的新消息"，**不是历史**
      //    （dsh-agent-loop/lib/index.js:894 `inbox.claim(target, turn)`）。
      //    历史里有没有快照，它根本看不见 → 每轮都判"没有" → 每轮注一坨。
      //    实测一个会话注了 **219 次**，窗口里同时堆着 64 份，把真对话挤出去，
      //    硬生生逼出 14 次压缩 —— 而规格是"最多一份"。
      //
      // 现在的判据只有一条：**服务端说"跟我手上那份一样"就不注**。
      //   · 新会话 / DSH 刚重启 / 刚被压缩折掉 → 手上没记录 → 注
      //   · 库变了（压缩器出了新结论、改了档案、跨天了）→ 指纹不同 → 注
      //   · 都没变 → 不注 ← 常态
      const known = sid ? injectedMemory.get(sid) : undefined;
      const fetched = await fetchMemoryVersioned(cfg, signal, known);
      if (!fetched) return decision; // 记忆库离线/为空 → 照常对话
      if (fetched.unchanged) return decision; // 没变 → 不注（这才是常态）

      const text = `【你的长期记忆】\n${fetched.text}` + (cfg.guard ? `\n\n${cfg.guard}` : '');
      if (sid) injectedMemory.set(sid, fetched.fingerprint);
      // 为什么这一份会注：排查"它怎么又注了"时，日志得自己说清楚
      const why = known === undefined ? '首次' : known === '' ? '压缩后补' : '库有更新';
      console.log(
        `[persona-memory] 注入记忆 ${fetched.text.length} 字符` +
          `（${shortSession(agent)} turn ${turn} step ${step} ${why}）`,
      );
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text }],
            source: {
              kind: `plugin:${name}`,
              form: 'snapshot',
              fingerprint: fetched.fingerprint,
              sections: [{ name, text }],
            },
          }),
        ],
      };
    },
    { prepend: true },
  );

  // ── ①-c 指针提示：让模型"想到去查" ──
  //
  // 和 ① 的分工：① 是**常驻**的（认得眼前有什么），这一条是**当轮触发**的（想起去查）。
  // 用户 2026-10-11 点的那个缺口 ——「真正的缺口不是查不到，是想不到去查」——
  // 正是这条要补的：`memory_search` 工具一直都在，缺的是**搜索动机**。
  //
  // ⚠️ 它**不依赖 ① 有没有注入**：① 只在库变了才注（常态是不注），
  // 而指针提示每轮都该有机会出现。所以两条各判各的，**别合并成一条路径** ——
  // 合并的话，① 判"没变、不注"时会顺手把指针提示也吞掉。
  //
  // ⚠️ `{prepend: true}` 的语义**和直觉相反**，这里是刻意加的（查过 cordis 源码）：
  //   · `register` 是 `options.prepend ? 'unshift' : 'push'`（`cordis/src/events.ts:255`）
  //     —— prepend 是**插到数组最前**；
  //   · 而 `waterfall` 从 `[0]` 起依次 shift（同文件 :234），所以**排在最前的那个
  //     是最外层、最先跑**，它的 `return` 才是整条链的最终结果；
  //   · 谁**最后追加**消息，谁的消息就排在最后 —— 而最后追加的正是**最外层**那个。
  // ①（快照）是 prepend 注册的；这一条注册在它**之后**又 prepend，于是 unshift 到
  // ① 前面成为最外层 → 最终顺序是「(claimed, context) → 快照 → 指针提示」。
  // **去掉这个 prepend 顺序就会反过来**，提示会排在快照前面被先读到。
  ctx.on('agent/pre-step', async ({ step, signal }, next) => {
    const decision = await next();
    if (decision?.kind === 'reject' || signal?.aborted) return decision;
    if (!cfg.pointerEnabled) return decision;
    // 只探首步：后续 step 里这句提示已经在 history 中了，再探就是重复烧 token
    if (step !== cfg.injectAtStep) return decision;

    const ask = lastUserAsk(decision.messages);
    if (!ask) return decision;
    const terms = pointerTerms(ask, cfg);
    if (!terms.length) return decision;

    const probe = await probeMemory(cfg, terms, signal);
    if (!probe || probe.count < cfg.pointerMinHits) return decision;
    const text = renderPointer(probe);
    if (!text) return decision;

    console.log(
      `[persona-memory] 指针提示 ${probe.count} 条` +
        `（结论 ${probe.concluded} / 原文 ${probe.originals}）` +
        ` 词=${terms.slice(0, 6).join(',')}${terms.length > 6 ? '…' : ''}`,
    );
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          // ⚠️ `kind: \`plugin:${name}\`` 是**必须的**：写回时 `collectTurn` 靠它过滤掉
          // 插件自己注入的消息。漏了的话，这条提示会被当成"对话内容"存回记忆库，
          // 下一轮又搜到它自己 —— 记忆库会被自己的回声灌满。
          // `form` 与快照的 'snapshot' 区分开，排查时一眼看出是哪条链路注的。
          source: { kind: `plugin:${name}`, form: 'pointer' },
        }),
      ],
    };
  }, { prepend: true });

  // ── ①-b 会话被压缩过 → 手上那份快照作废，下一轮补一份 ──
  //
  // ⚠️ 这一步**不能省**。压缩会把一段范围折成一个 checkpoint，我们注进去的那份
  //    快照就在里面（被折掉了）；可那时**记忆库多半没变** —— 只比指纹的话会判
  //    "不用注"，于是**模型眼前的记忆凭空消失**。那正是最该避免的失忆。
  //
  // 事件来源：dsh-compaction 经 `session/event` 派发 compaction/start|summary|end
  // （见 dsh-compaction/lib/types/invariant.js:266，它自己就是这么监听的）。
  // 这里**只认 `compaction/summary`** —— 生成摘要、把一段范围折成一个 checkpoint，
  // 我们注进去的快照就在那段范围里，必补。
  //
  // ⚠️ **不认 `compaction/prune`**（2026-10-13 查证后改的，原先两种都认）：
  // prune 是「工具结果修剪器」干的（`dsh-compaction-tool-result-pruner`），
  // 它只挑 `tool/result` 事件（那个包的 lib/index.js:142 `if (event?.type === "tool/result")`），
  // 替换的也只是 tool/result 节点 —— **碰不到 `user/message`**，也就碰不到我们的快照。
  // 而它跑得**极频繁**：本机这个会话的 96 个 compaction 事件里大部分是它，
  // 一次工具结果变大就修一次。认它 = 每修一次就白补一份 3.7 万字符。
  //
  // `compaction/start` / `compaction/end` 只是事务括号，也不认。
  //
  // ⚠️ 这条判据的前提是"没有别的 prune 会折 user/message"。DSH 以后要真加了
  // 折任意消息的 prune，这里得跟着改 —— 判断方法：看它 append 时 `surfaceOp`
  // 替换的是哪一类节点。
  ctx.on('session/event', (session, event) => {
    const t = event?.type;
    if (t !== 'compaction/summary') return;
    const sid = sessionKey(session);
    if (!sid) return;
    const had = injectedMemory.has(sid);
    // ⚠️ 置成空串（"作废但留痕"）而不是 delete：
    //   · 空串是 falsy → 下一轮不会带 knownFingerprint → 服务端回全文 → 必注 ✅
    //   · 但 `get()` 能区分"从没注过"（undefined）和"注过、被压缩作废了"（''），
    //     日志里就能说清"这一份为什么突然又注了" —— 排查时最需要的就是这句。
    injectedMemory.set(sid, '');
    if (had) {
      console.log(
        `[persona-memory] ${shortSession(session)} 被压缩（${t}）→` +
          ` 旧的记忆快照已折掉，下一轮补注入`,
      );
    }
  });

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
    // ① 图片实时镜像：**收到消息就存**，不等写回（见 syncImagesInEvent 的注释）。
    //    和下面的写回是两条独立的路 —— 用户中途点停止，这条也照样跑过。
    if (event?.type === 'user/message' && cfg.mediaDir) {
      const synced = syncImagesInEvent(event, cfg);
      if (synced.length) {
        console.log(`[persona-memory] 图片已镜像 ${synced.length} 张：${synced.join(', ')}`);
      }
    }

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
      const sid = shortSession(agent);
      if (!collected) {
        console.log(`[persona-memory] ${sid} turn ${turn} 没有可写回的内容，跳过`);
        return;
      }
      // ⚠️ 子 agent 的会话**整条不进记忆库**（见 DELEGATED_MARK 的注释）。
      //    判据只出现在子 agent 的首轮，所以用完整 session id 记住它，之后每轮都跳过 ——
      //    否则第 2 轮起就拦不住了。用完整 id 而不是 `s:xxxxxxxx`：后者 8 位会撞。
      //
      // ⚠️ 判据只看 `collected.delegatedHit` —— 即**真用户文本**（`source.kind === 'user'`）
      //    命中了特征。2026-11-29 之前这里扫的是 `collected.users` 全部内容，
      //    而 `compact-checkpoint`（压缩摘要）会把我们写进会话的
      //    `Your parent agent id is` / `You are a delegated subagent` 当普通正文引述进来，
      //    于是主会话被一次误判、从此整条永久静默 —— 11-28 一整天原文一条都没进库，
      //    就是这么丢的（turn 288 @ 11-27 22:19 起）。
      //    `delegatedSessions` 是**内存** Set，DSH 重启即清空，所以修好后重启就自愈。
      const fullSid = sessionKey(agent) || sid;
      if (delegatedSessions.has(fullSid) || collected.delegatedHit) {
        delegatedSessions.add(fullSid);
        console.log(
          `[persona-memory] ${sid} 是子 agent 会话（任务书是角色写的），不写回记忆库`,
        );
        return;
      }
      // 有图就先把它们镜像进记忆自己的 data/media/，然后占位符里带上镜像路径。
      // ⚠️ 放在 renderTurn **之前**：占位符一旦写进库就定形了，事后再补路径得改库。
      if (collected.images?.length) {
        collected.images = collected.images.map((l) => withMediaPath(l, cfg));
      }
      const text = renderTurn(collected);
      if (!text.trim()) return;
      // maxTurnChars = 0（默认）= 不限制：原文一字不删，整个写回
      const clipped =
        cfg.maxTurnChars > 0 && text.length > cfg.maxTurnChars
          ? `${text.slice(0, cfg.maxTurnChars)}…`
          : text;
      console.log(
        `[persona-memory] 写回 ${sid} turn ${turn}：用户 ${collected.users.length} 段 / ` +
          `角色 ${collected.assistants.length} 段，共 ${clipped.length} 字符`,
      );
      // `sid` 是 `s:<8位>`（shortSession）。写进 tags 后，检索端能排掉
      // "本会话最近写回的原文" —— 那是上下文回声，见 store.search 的 exclude_session_tag。
      await saveMemory(cfg, clipped, 'event', cfg.source, null, [sid]);
    } catch {
      /* 写回是尽力而为，绝不影响对话 */
    }
  }
}

export { apply, inject, name };
// 供测试脚本直接复用真实实现（别再复制一份逻辑，否则测试通过 ≠ 插件正确）
export {
  fetchMemory, fetchMemoryVersioned, sessionKey, saveMemory,
  resolveConfig, collectTurn, renderTurn,
  hasMemorySnapshot, textOf, stripSystemNoise,
  searchMemory, searchSimilar, shortKey, renderHit, clampLimit, KIND_CN,
  imageLineOf, imagesOfContent, imageTag, trimFlow, IMAGE_MARK,
  memoryReadValue, imagePartOf, fromTag,
  syncImageToMedia, withMediaPath, mediaRelOf, syncImagesInEvent,
  localDay, localHm, shouldFireDiary, diaryTargetDay, fetchDiaryDays,
  memoryBudget, archiveBudget,
  pointerTerms, lastUserAsk, probeMemory, renderPointer, sliceQuery,
  // 子 agent 转录的两道闸（2026-11-27 加）—— 导出给 _test-subagent-guard.mjs 用
  DELEGATED_MARK, AGENT_REPORT_MARK,
};
