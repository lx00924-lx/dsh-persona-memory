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
node _test-core.mjs        # 41 项单元测试（注入/写回），不用启动 DSH
node _test-search.mjs      # 25 项单元测试（主动回忆），不用启动 DSH
node _verify-inject.cjs    # 端到端：注入 + 写回（重启 DSH 之后跑）
node _verify-search.cjs    # 端到端：memory_search 工具（重启 DSH 之后跑）
node _test-writeback.cjs   # 写回完整性（用户 + 角色两半都在）
```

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
