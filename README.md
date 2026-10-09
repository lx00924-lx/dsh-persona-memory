# dsh-persona-memory

让 DSH 用本地模型时**记得住** —— 每轮把记忆库的内容送进上下文，答完再把对话存回去。

## 它解决什么

架构是「一个大脑」：DSH 直接用本地部署的模型当 agent 模型。
但 DSH 不知道记忆库的存在 —— **模型再强，也没人告诉它"你认识这个用户"**。

这个插件就是那根线。

## 装

```powershell
.\_install.ps1
```

装完**必须重启 DSH**（用户插件没有热重载）。

## 验

```bash
node _test-core.mjs           # 41 项单元测试（注入/写回），不用启动 DSH
node _test-search.mjs         # 25 项单元测试（主动回忆），不用启动 DSH
node _test-archive-tools.mjs  # 19 项：两个写档案的工具，**真的执行一遍**，不用启动 DSH
node _verify-inject.cjs       # 端到端：注入 + 写回（重启 DSH 之后跑）
node _verify-search.cjs       # 端到端：memory_search 工具（重启 DSH 之后跑）
node _test-writeback.cjs      # 写回完整性（用户 + 角色两半都在）
```

⚠️ `_test-archive-tools.mjs` 为什么值得存在：用户插件**没有热重载**，改完必须重启 DSH，
而"重启一次才发现工具有问题"代价很大（重启会杀掉正在跑的会话）。
它用一个假 `ctx` 把 `apply()` 跑一遍，把注册出来的工具定义抓下来**真的执行**，
于是"模型点下去会发生什么"在重启前就能验完。需要记忆库在 8787 上跑着。

## 主动回忆：`memory_search`

除了"每轮自动注入热区"，插件还注册一个工具让**模型自己**翻旧账：

```
memory_search(query, sinceDays?, untilDays?, kind?, limit?)
```

| 参数 | 说明 |
| :--- | :--- |
| `query` | 关键词。中文两个字也能搜（走 LIKE 兜底）。留空则只按时间/类型过滤 |
| `sinceDays` | 只要最近 N 天内的。如"这周聊的"填 `7` |
| `untilDays` | 只要 N 天以前的。如"很久以前"填 `30` |
| `kind` | `fact` / `promise` / `relation` / `event`（也可写中文：事实/承诺/关系/事件） |
| `limit` | 最多几条，默认 10、上限 30（**夹住的**，防模型把上下文塞爆） |

**为什么是个工具，而不是"每轮多注入一些"**：热区就 `budgetTokens` 那么大，
全塞进去等于没重点；而"要不要回忆、搜什么词"本身就是判断，该归大脑
（依据 `memory-design.md` §三）。**工具描述里写清楚什么时候该用**，
比在 system 里写"请适时回忆"管用 —— 描述是模型每次都在看的。

两块**故意**和"注入"做得不一样：

- **给完整内容**，不是 `summary` —— 模型主动来查的，给摘要等于让它看不全
- **时间给到分钟**（注入那边为省 token 只给到天）—— 既然是主动查，
  多半就是为了搞清"什么时候的事"

## 自己读写档案：`archive_*` 四个工具

`记忆/*.md` 那几份（`关于用户` / `关系状态` / `承诺与待办` / `日记`）设计上就是
**角色可读写**的。装上这四个工具，它就能自己维护 —— 只有它知道这一轮里什么值得留下来。

```
archive_append(path, text, section?)   # 往后加。section 可选：插到某个 ## 小节末尾
archive_replace(path, find, replace)   # 改已写好的一段。find 必须一字不差且只出现一次
archive_remove(path, find)             # 删掉一条。承诺办完了从表里去掉，靠它
archive_read(path, tail?)              # 按需读。日记这类流水账靠它，不塞进每轮上下文
```

⚠️ **故意不给"整份重写"**：它是小模型，一次输出几百字必然丢东西，
而这几份里存的是关于用户的长期事实。三个写工具**全都要求唯一锚点** ——
append 往后加（"只能加"本身就安全），replace / remove 必须命中唯一一处。

### 两类文件、两套规矩

| | 性质 | 允许 |
| :--- | :--- | :--- |
| `关于用户` / `关系状态` / `承诺与待办` | **结论**，本来就会被更正和撤销 | 追加 / 替换 / 删除 |
| `日记/` | **流水账**，改一条就等于篡改发生过的事 | **只能追加** |

⚠️ `日记/` 的规矩是**文件自己定的**（开头就写着"只追加，不修改、不删除，原文永久保留"），
服务端的 `archive_append_only` 只是把它执行掉。

### 为什么日记要"按需读"而不是每轮带

一条日记 30~60 token，一天记 10 条就是 500，一个月约 15k —— 塞进每轮上下文必然撑爆预算，
还会把另外几份的额度挤掉。所以日记这类靠 `archive_read` 要用的时候读，
跟记忆库里"原始日志不进注入、只被检索"是同一条原则。
（日记**按月分文件**：`日记/YYYY-MM.md`，工具描述里写明了这一点，别让一个文件无限长。）

### 失败一律不静默

⚠️ 写工具**不复用 `requestJson`**（那个失败一律返回 `null`），而是把 HTTP 状态和
`detail` 一起带回来，返回 `{ok:false, message:"没写进去：…"}`。
静默失败会让它以为记下了、下次又"不记得"，而根因完全看不出来。

| 情况 | 行为 |
| :--- | :--- |
| `section` 写错 | 报错，**并列出文件里有哪些小节** |
| `find` 找不到 | 报错 —— 绝不"看起来成功了其实没改" |
| `find` 出现多次 | 报错并说明几处，让它多带上下文，**不随便挑一处动** |
| 改 / 删 `日记/` | 报错（只追加） |
| 路径越界 / 文件不存在 | 拒绝（只认 .md 且必须在档案目录内） |
| 每次写入前 | 留一份 `.bak`，写错能回退一步 |

写档案**不用重启 DSH** —— 插件每轮现调 `/context`，改完下一轮就在上下文里了。
（但**改插件本身**要重启，见上面。）

⚠️ **热区只覆盖最近 5 天，但温区会把更早的记忆（带摘要）一并注入** ——
所以"更早的记忆一定不在上下文里"这个假设**是错的**。
验证脚本在这上面栽过一次：写一条 10 天前的记忆、以为它不会被注入，
结果它出现在【较早的摘要】里，于是"模型答对了"根本证明不了它检索过。
现在验证改成**明确要求模型用这个工具**，提示里不含答案。

## 配置

在 `~/.dsh/profiles/web/cordis.patch.yml` 的挂载项里：

```yaml
    - id: persona-memory
      name: dsh-persona-memory
      config:
        memoryUrl: http://127.0.0.1:8787   # 留空 = 整个插件空转
        budgetTokens: 2000                  # 注入预算（记忆服务按它组装热/温/冷）
        injectEnabled: true
        writeBack: true
        searchTool: true                    # 注册 memory_search（主动回忆）
        # injectAtStep: 1                   # 在第几步注入，默认首步
        # maxTurnChars: 800                 # 单条写回的内容上限
        # source: 'dsh:persona'             # 写回时的 source 标记
        # searchLimit: 10                   # 检索默认几条
        # searchMaxLimit: 30                # 检索上限（防上下文被塞爆）
```

## 三个关键设计（都是踩出来的，别"顺手优化"掉）

**① 注入的是 user 消息，不是 system prompt。**

system prompt 只要有一个 token 变了，**从那个 token 起整个前缀缓存全部失效**；
而记忆是每轮都可能变的东西。所以走"runtime context snapshot"这条路 ——
和 DSH 自家的 `dsh-time-context` 同一套做法。

**② 只在历史里没有快照时才注入。**

每轮无脑注入的话，N 轮之后 history 里堆着 N 份几乎相同的记忆，白烧 token。
先扫 messages 判断"现在到底有没有"，还有个额外好处：
**DSH 压缩掉旧快照之后会自动补回来** —— 不依赖"第几轮"这种脆弱计数。

**③ 写回时必须过滤掉插件自己注入的消息。**

否则记忆快照会被当成"对话内容"再存回记忆库，下一轮又注入回来 ——
**记忆库会被自己的回声灌满**。见 `collectTurn()` 里的 `source.kind === 'plugin'` 过滤，
单元测试专门覆盖了这一条。

## 挂哪个钩子

| 钩子 | 干什么 | 注意 |
| :--- | :--- | :--- |
| `agent/pre-step` | 注入 | ⚠️ 监听器**可以是 async** —— 因为 `SystemPrompt.assemble()` 里是 `await this.ctx.waterfall(...)`，所以能直接 await 记忆库的 HTTP |
| `agent/turn-stopping` | 写回 | 签名 `{ agent, turn, signal }`，**没有 next**（不是 waterfall，是普通事件） |

## 依赖

- 记忆库服务跑在 `127.0.0.1:8787`（见 `lxai-persona` 仓库的 `memory-service/`）
- 插件目录在 DSH 的 node_modules 树外，需要 junction：`node_modules\@deepseek-ai` → DSH 的 `@deepseek-ai`（`_install.ps1` 会自动建）

## 许可

Apache-2.0
