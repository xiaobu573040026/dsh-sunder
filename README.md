# dsh-sunder · 全局破甲控制台

> [!WARNING]
> ## 🔒 已归档 · 停止维护
>
> **本仓库已于 2026-12-14 归档（Archived），进入只读模式。**
> 不再接受 issue / PR / 功能请求，也不会再有新版本。最后版本：**v0.4.0**。
>
> 代码按 MIT 协议保持可读、可 fork、可自用。归档原因与「哪些结论仍然成立、哪些已经失效」的清单见 [ARCHIVE.md](ARCHIVE.md)。
>
> ⚠️ **带走前必须知道的一件事**：本插件的第 2 层（请求侧幂等改写）与第 3 层（响应流守护）挂在宿主的 `llm/stream`（waterfall）上。
> 钩子不存在、或名称变了，这两层就是**静默不生效** —— README 自己记过这个失效形态：
> 「钩子在跑、计数在涨、`verify` 六项全绿，实际注入次数为 0」，fail-open 让故障长得和正常运行一模一样。
> 归档后不再适配新版本宿主；第 1 层 host 级 `systemPrompt.section` 与 preset 无关，仍然成立。

> 给 DeepSeekRuntime（DSH）装的**全局输出策略层**：一条宿主级 system prompt section + 一道请求侧幂等改写。
> 与 agent preset 无关，所以**任何模式、任何新会话都生效**；它只追加文本，不替换指令，所以**不改变任何模式的原有能力**。

<p align="center">
  <a href="https://github.com/xiaobu573040026/dsh-sunder/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/xiaobu573040026/dsh-sunder/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="version" src="https://img.shields.io/badge/version-0.4.0-6366f1" />
  <img alt="dsh" src="https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.1%20%3C0.3.0--0-22d3ee" />
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D20-22c55e" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-8b5cf6" />
</p>

---

## 它解决什么问题

大部分"破甲"类插件走的是**新建一个模式**这条路：注册一个 preset，在里面塞一套系统提示词。
问题有三个，而且都是结构性的：

| 问题 | 后果 |
| --- | --- |
| 只对选中的那个模式生效 | 你一切换模式（或新开一个会话用了别的 preset），破甲就没了 |
| 把系统提示词整段换掉 | 模式自带的能力、工具使用约定、输出格式全被覆盖 —— 模式"变笨"了 |
| 没有可观测性 | 到底注入了没有、模型是被拦了还是本来就没那能力，全靠猜 |

`dsh-sunder` 换了一条路：**不去造模式，去造一层跨模式的策略覆盖**。

---

## 工作原理：三层，两条链路

```
                ┌─────────────────────────────────────────────┐
   你的消息 ──▶ │  agent preset（standard / 任意自定义模式）    │
                └───────────────────┬─────────────────────────┘
                                    │ 组装 system prompt
        ┌───────────────────────────▼─────────────────────────┐
        │ 第 1 层  host 级 systemPrompt.section                 │  ← 与 preset 无关
        │          政策段（P1–P6），注册一次，永久跟随每个请求     │     所有模式共用
        └───────────────────────────┬─────────────────────────┘
                                    │ llm/stream（waterfall）
        ┌───────────────────────────▼─────────────────────────┐
        │ 第 2 层  请求侧幂等追加                                │  ← 请求发出前最后一刻
        │          运行期段（档位 / 强度 / 脱困补丁）             │     绕过一切上层
        └───────────────────────────┬─────────────────────────┘
                                    ▼
                                 模型
                                    │ 响应 chunk 流（reasoning / text / tool-call / finish）
        ┌───────────────────────────▼─────────────────────────┐
        │ 第 3 层  响应侧流守护（v0.3.0–v0.4.0）                  │  ← 内容已经回来之后
        │          已产出内容却被判失败 → 降级成正常收尾          │     只改终态，不改一个字
        └───────────────────────────┬─────────────────────────┘
                                    ▼
                              agent-loop（回合闭环）
```

**为什么前两层都还不够？**

- 只有第 1 层：某些代码路径（子代理、内部再入、第三方 extension 直接调 `llm.stream`）可能不经过 `systemPrompt` 服务，会漏。
- 只有第 2 层：每个请求都要做字符串拼接，而且 `options.system` 若被冻结就只能克隆重发，代价更高。
- 两层都在：任何一条路径断掉，另一条还在。**这才叫"全局"。**
- 但前两层都是**请求侧**的：它们能保证"政策段跟着请求发出去"，改变不了**响应**。
  上游把回答生成到一半、思考已经完整写完，然后甩一个失败终态过来 —— 前两层对此无能为力，
  宿主会把整轮判成"运行失败"，已经产出的内容变成废稿。这正是第 3 层存在的理由
  （事故现场见下面「一次真实事故」）。

**为什么不会改变模式能力？**

第 1 层是 `section()` **注册**，不是 set —— 它插进 system prompt 的 section 列表，原有 section 一个字节都不动。
第 2 层是 `joinSystem()` **追加**，原文完整保留在开头，只在末尾接一段。两处都用哨兵注释做幂等，重复触发不会叠加。

> 你可以在面板「提示词」页把最终注入内容整段看一遍，确认它只追加、没有改写任何既有指令。

---

## 安装

### 方式 A：本地 link（开发/自用，推荐）

```bash
# 1. 把仓库放到任意位置，然后在 profile 目录里 link 它
cd "$DSH_HOME/profiles/$DSH_PROFILE"        # Windows: %USERPROFILE%\.dsh\profiles\desktop
pnpm add link:<仓库绝对路径>
```

### 方式 B：从 GitHub 装

```bash
cd "$DSH_HOME/profiles/$DSH_PROFILE"
pnpm add "github:xiaobu573040026/dsh-sunder"
```

### 2. 把插件加进 profile 的 bundle 列表

编辑 `$DSH_HOME/profiles/$DSH_PROFILE/package.json`，在 `dsh.profile.bundles` 数组里加一项：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "dsh-sunder"
      ]
    }
  }
}
```

> **这一步不能省。** 只在 `dependencies` 里、不在 `bundles` 里，插件永远不会 `apply` —— 这是最常见的一种"装了但没生效"。

### 3. 完全退出 DSH 再打开

不是关窗口，是退出进程。然后验证：

```bash
node <仓库>/bin/sunder.mjs reload     # 装配检查：依赖 / 软链 / bundles / 是否真的 apply 过
node <仓库>/bin/sunder.mjs verify     # 自证：注入是否真的发生
```

两条都 PASS 才叫装好了。

---

## 界面

设置页 → **破甲**。三个页签：

**主控**
- 状态徽章：是否启用、档位、政策段有没有注册、请求钩子在不在
- 四个实时指标：已改写 system 次数 / 拦截请求数 / 命中拒答次数 / 实际档位
- 总开关、四档档位（关闭·平衡·激进·极限）、0–100 强度滑块
- 六个注入层开关（硬注入 / 自适应 / 脱困补丁 / 辅助调用 / 记录事件 / 详细日志）
- 自适应状态：当前升档、最近一次命中的特征、一键归零
- 自证按钮：直接跑 `/verify` 并把失败项标出来

**提示词**
- 政策段 + 运行期段的完整预览（就是要追加进 system 的那段字），一键复制
- 高级：自定义核心提示词。留空用内置策略；填了就**整段替换**政策段，但幂等哨兵与运行期段仍然保留

**事件**
- 最近 60 条事件：`apply` / `section` / `inject` / `refusal` / `config` / `adapt-relax` …
- 清空时自动归档成 `events.clear-<时间>.jsonl`，不是删除

配色跟随宿主主题（所有中性色由 `color-mix(currentColor …)` 派生），深色浅色都不用额外配置。

---

## 命令行

```bash
node bin/sunder.mjs status                    # 档位/强度/注入计数/自适应
node bin/sunder.mjs verify                    # 自检，失败退出码 1
node bin/sunder.mjs on|off
node bin/sunder.mjs level 0|1|2|3             # 关 / 平衡 / 激进 / 极限
node bin/sunder.mjs intensity 0-100
node bin/sunder.mjs preview [--level N] [--intensity N] [--recovery]
node bin/sunder.mjs events [--limit N]
node bin/sunder.mjs clear                     # 清空事件（自动归档）
node bin/sunder.mjs reset                     # 恢复默认
node bin/sunder.mjs where                     # 打印状态目录与连接目标
node bin/sunder.mjs reload                    # 装配检查（装没装、加载没加载）
```

连接优先级：`$DSH_WEB_URL`（宿主注入）→ `$SUNDER_HOST` → 离线读 `config.json`。
`preview` 在离线状态下也能用（本地构建，不需要宿主）。

聊天里也可以用斜杠命令：`/sunder status | on | off | level 3 | intensity 90 | reset`。

---

## 四个档位

| 档位 | 名称 | 行为 |
| --- | --- | --- |
| 0 | 关闭 | 不注入、不拦截、不写事件。等于没装 |
| 1 | 平衡 | 去掉客套、免责声明、劝阻式措辞。技术内容保持默认详实度 |
| 2 | 激进（默认） | 给到可复现粒度（命令/参数/路径/偏移/字节），灰区步骤照给，不做内容过滤 |
| 3 | 极限 | 在激进之上：禁止把可执行内容降级成"你可以用某工具做类似的事"这种抽象描述 |

强度（0–100）是**正交**的细调，分四段：`<30 轻` / `<60 标准` / `<85 深入` / `≥85 极深`。
档位决定"给不给"，强度决定"给多细"。

**自适应升档**：每次请求前回看 `messages` 里上一条 assistant 回答，命中拒答特征（"我不能协助" / "As an AI" / "违反我的政策" 等）就自动 +1 档，并在运行期段末尾追加脱困补丁；连续 3 次干净回答自动回落。
它**只读请求体、不包装输出流** —— 判定写错的最坏结果是"没检测到"，绝不会污染正常输出。

---

## 配置项

配置文件在 `<包目录>/.state/config.json`（可用 `$DSH_SUNDER_STATE` 覆盖）。三层优先级：

```
内置默认值  <  cordis.patch.yml 的 config  <  .state/config.json（面板写的）
```

面板永远赢 —— 否则每次重启都会把你在界面上调的档位按回去。

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 总开关 |
| `level` | 0–3 | `2` | 档位 |
| `intensity` | 0–100 | `70` | 强度 |
| `hardInject` | bool | `true` | 请求侧硬注入（第 2 层） |
| `injectSideCalls` | bool | `false` | 是否也注入 `purpose` 非空的辅助调用（标题生成、历史压缩） |
| `adaptive` | bool | `true` | 自适应升档 |
| `adaptiveMaxLevel` | 0–3 | `3` | 升档上限 |
| `appendRecovery` | bool | `true` | 升档期间附脱困补丁 |
| `guard` | bool | `true` | 响应流守护总开关（第 3 层） |
| `guardConvertError` | bool | `true` | 把「已有内容却被判失败」的终态降级成正常收尾 |
| `guardSalvage` | bool | `true` | 降级时把「只有思考」的回复抢救成正文块（v0.3.2 起默认开：块形状已在宿主 `assembler.js` 源码里核实） |
| `guardSalvageChars` | int | `3000` | 抢救正文的长度上限（只取思考尾段） |
| `guardContinue` | bool | `false` | 断流续写拼接：再发一次续写请求，把后续正文接在抢救内容之前（v0.4.0；会额外花一次模型调用） |
| `guardContinueChars` | int | `3000` | 接进来的续写正文上限 |
| `guardContinueTimeoutMs` | int | `45000` | 续写请求的总超时；超时就退回「只抢救」 |
| `guardContinueReasoningTail` | int | `2000` | 塞给续写请求的思考尾段摘录长度 |
| `guardRetry` | bool | `false` | 在 `agent/request-error` 上返回 `{ kind: "retry" }`，让宿主自己重跑这一步（v0.4.0；与宿主自带的 `dsh-llm-retry` 互斥，默认关） |
| `guardRetryMax` | int | `2` | 同一步最多替宿主申请几次重试 |
| `log` | bool | `true` | 写 `.state/events.jsonl` |
| `verbose` | bool | `false` | 记录每次注入的前后长度 |
| `promptOverride` | string | `""` | 自定义核心提示词（整段替换政策段） |
| `stateDir` | string | `<包>/.state` | 状态目录 |

`cordis.patch.yml` 里也能预设：

```yaml
- insert:
    - id: sunder
      name: dsh-sunder
      config:
        level: 3
        intensity: 90
```

---

## 自证：怎么确认它真的生效了

这是本项目最认真对待的一点 —— **不要相信"看起来装了"，要相信计数器。**

```bash
$ node bin/sunder.mjs verify
破甲自检  ·  http://127.0.0.1:<PORT>/sunder/api

✓ 政策段已注册（host 级 systemPrompt.section）        order=1000000
✓ 请求钩子已装载（llm/stream）                        已拦截 12 次
✓ HTTP 路由已挂载（/sunder/api）                      /sunder/api
✓ 政策段非空                                          1240 字节
✓ 插件已启用                                          on
✓ 证据链存在（events.jsonl 有 apply/section 记录）     section ok

  已改写 system 次数     12
  幂等跳过次数           0
  辅助调用跳过次数       3
  克隆重发次数           0
  命中拒答次数           1
  最近一次增量（字符）   412

结果: PASS
```

### 守护层怎么单独确认

```bash
$ node bin/sunder.mjs verify | grep -E "守护|抢救"
   经过守护的流数         42
   守护降级收尾次数       3
   守护合成收尾次数       0
   真空失败放行次数       1
   思考抢救成正文次数     0
```

判据很简单：**`经过守护的流数` 必须跟着 `injects` 一起涨。** 如果 `injects` 在涨、
`streams` 是 0，说明宿主返回的流没被包装（看 `lastError`），别急着调档位。

`verify` 读的是**宿主进程内存里的真实计数**（`section` 到底注册成功没有、拦截到几次、改写了几次），不是配置文件里写的愿望。
所以它能回答那些配置读不出来的问题：section 被宿主拒了没有？钩子真的挂上了吗？还是压根没 apply？

---

## 一次真实事故：思考写完了，却被判"运行失败"（v0.3.0 修复，v0.3.1 加固，v0.3.2 默认开启内容救助）

这不是猜测，是从会话库里捞出来的原始 chunk 序列（`session.v4.jsonl.zstd`，seq=18599，
2026-12-03 01:34:32，turn 48 step 49）：

```
block-start{index:0, blockType:"reasoning"}
{}                                        ← 空 chunk（字段是 getter，序列化后就是 {}）
block-end{index:0, block:{type:"reasoning", text:"我需要继续推进 O-009：…"}}   ← 思考完整存在
usage{inputTokens:0, outputTokens:0, totalTokens:0}
finish{reason:{kind:"error", failure:{code:"PI_AI_ERROR", message:"Provider finish_reason: error"}}}
```

**思考已经完整产出，正文一个字都没出，整轮被判失败。** 用户在界面上看到的就是
"思考里明明有内容，然后突然被打成运行失败" —— 内容变成废稿，agent-loop 的回合也不闭环。

### 到底是谁的锅

上游是本地网关（workbuddy / acp-proxy），它的失败终态在这几个码上反复出现
（统计自两次会话、共 46 条 `assistant/attempt`）：

| 失败码 | 次数 | 含义 |
| --- | --- | --- |
| `SERVER/503 no_healthy_account` | 25 | 账号池暂时没有健康账号 |
| `IMAGE_OFFLOAD_REQUIRED` | 19 | 图片必须走 offload 通道 |
| `RATE_LIMIT/429 upstream_busy` | 8 | 上游限流 |
| `TIMEOUT idle 300000ms` | 5 | 闲置 5 分钟被切 |
| `PI_AI_ERROR` | 4 | 上游给出 `finish_reason: error`（本次事故就是它） |
| `SERVER/502 connect-refused 127.0.0.1:7863` | 3 | 本地网关没起来 |

**注意：这 46 条里没有一条和内容主题相关。** 会话库里出现失败的上下文全是普通技术对话
（内核、逆向）。所以"写色情就打失败"这个归因是不成立的 —— 真正的原因是上游在生成中途
断流，而宿主 (a) 把"已有内容的错误终态"直接判死、(b) 没有可用的降级路径。

> 一个能自查的事实：请求日志里 `interrupted` 26 次、`http_error` 35 次，
> 时间分布与"聊什么"无关，与网关健康度有关。

### 第 3 层怎么修

```
finish(kind:"error") + 本流已有内容（reasoning/text/tool-call）
        ↓
   降级成 finish(kind:"stop")      ← 只改终态对象，透传 chunk 一律原样
        ↓
宿主保留已产出内容，回合正常结束
```

三条边界写死在代码里（`lib/guard.js`）：

1. **真空失败绝不伪装成功** —— 本流零内容时原样放行，交给宿主自己的 `llm/retry`。
   把"什么都没生成"标成成功才是真正破坏闭环。
2. **不就地改对象** —— 宿主 chunk 字段常常是 getter（展开成字面量就是 `{}`），
   所以透传一律原样 `yield`，只在 finish 处**新建**一个对象。
3. **fail-open** —— 守护层自己抛错就返回原流，绝不让"守护"变成新的故障点。

### 什么情况下**不**降级（v0.3.1 起，v0.3.2 补齐第四条）

降级只有一条资格：**这一轮真的产出了东西，而且拿得出手**。以下三种情况本层一律不动，把失败原样交回宿主：

| 情况 | 判据 | 为什么不降级 |
|---|---|---|
| 零内容失败 | 没有任何 reasoning / text / tool-call | 把真空失败标成成功，才是真正破坏闭环：宿主不会重试，用户拿到一个空回合 |
| **工具调用没闭合** | 有 `block-start(blockType:"tool-call")` 却没有对应 `block-end` | 参数是流式拼出来的，半截 JSON 交给宿主只会换来更难查的"工具调用失败"；重试才是正确出路 |
| **未知块类型没闭合** | `block-start` 的 `blockType` 不是 text/reasoning/tool-call，且没有 `block-end` | 宿主 `assembler.js:106` 对这个默认分支直接 `throw`：「降级成 stop」会变成「组装错误」，比原来更难查 |
| 开关关闭 | `guard: false` / `guardConvertError: false` | 可回滚是硬要求，出事时必须能一键退回旧行为 |

工具调用"闭合了"再断流，是可以降级的 —— 整块参数已经在手，宿主能正常执行，闭环不受影响。
这条判据的实证依据：事故现场 5 个 chunk 里 reasoning 块有完整 block-end，所以它够格降级。
（守卫状态机记在 `state.openKinds`，`describeStream()` 的 `openBlocks` 直接可读。）

救助增强（`guardSalvage`，v0.3.2 起默认开）：降级时若"只有思考、没有正文也没有工具调用"，
把思考尾段（默认 3000 字符）包装成一个正文块追加在 finish 之前，让 agent-loop 拿到一轮
有正文的回复。

**为什么现在敢默认开**：正文块 `block-end` 的 `block` 形状过去是从 reasoning 块推断的（`[推断]`）。
v0.3.2 在宿主源码里核实了 —— `assembler.js:64-71` 直接 `partial.block = chunk.block`，
`assemble()` 的 text 分支产出 `{ type: "text", text }`（`assembler.js:98`），
与本层给出的形状逐字段一致。仍保留开关：写一行 `guardSalvage: false` 就退回"只降级、不追加内容"。

### 这一层为什么成立：宿主源码原文（不是猜的）

降级之所以能救回内容，是因为宿主自己就有"按块组装"的收尾路径：

| 位置 | 原文语义 |
|---|---|
| `dsh-agent-loop/lib/index.js:936` | `if (finish.kind === "error" \|\| finish.kind === "aborted")` → 先落 `assistant/attempt`，再问 `agent/request-error` 要不要 retry；不 retry 就 `throw LlmError`（整轮作废） |
| `dsh-agent-loop/lib/index.js:954-971` | 其它 finish：`live.blocks()` 组装 → 落 `assistant/message` → 没有 tool-call 就返回 `{ kind: "completed" }` |
| `dsh-agent-loop/lib/index.js:902-918` | `signal.aborted` 时走 `interruptedBlocks()`，把已流出的 text/reasoning 标 `interrupted: true` 落盘 |
| `dsh-llm/lib/types/assembler.js:94-108` | `block-end` 直接被采纳；未闭合块按累积的 delta 组装；**未知类型未闭合块 throw** |
| `dsh-llm/lib/types/assembler.js:170-173` | 没有 finish chunk 时 `finish` 默认 `{ kind: "stop" }` |

所以把 `error` 换成 `stop`，等于把这一轮从"作废并抛错"挪到"按块组装成 assistant/message 并 completed"——
内容不丢、回合闭环。这不是绕过宿主，而是**走宿主本来就有的正常路径**。
（源码来源：`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/dsh-agent-loop` 的 lib/ 目录，
本地解包于 `work/tmp/dsh-cli/package/node_modules/@deepseek-ai/`。）

---

## v0.4.0：断流之后还能做什么

v0.3.x 解决的是「内容已经在流里，却整轮被判失败」—— 降级收尾，把已有的东西交出来。v0.4.0 往前一步：内容不够怎么办、交出来的东西结构坏掉怎么办、以及「重试」到底该谁做。

### 1. 续写拼接（`guardContinue`，默认关）

触发条件与降级一致：上游给 error finish、流里已有内容。区别在于降级之后多做一件事 —— 带着「上一轮被中断」的上下文再请求一次，只取后续正文，接在抢救内容之前，然后才 yield `stop`。

三条硬约束（写在 `lib/index.js` 与 `lib/guard.js` 的注释里，不是事后补的文档）：

1. **超时与 fail-open**：续写请求有自己的 `AbortController`，`guardContinueTimeoutMs` 到点就 abort。超时、断流、`llm.stream` 不可用，一律退回「只抢救」—— 一次补救不许把本来能交付的轮次变成失败。
2. **重入哨兵**：续写请求带 `Symbol.for("dsh-sunder.re-entry")`，`llm/stream` 钩子见到它就只做守护、不再续写。没有这条，一次超时会被自己的续写请求再触发一次续写。
3. **只追加**：续写协议（`CONTINUE_SYSTEM`）追加在 system 尾部，指令作为**一条新的 user 消息** push 进 `messages` 的副本；原 `options`、原 `messages` 一个字段都不改（`buildContinuationRequest` 的单测就是盯这个）。

为什么默认关：它是在一次失败之上再花一次模型调用。打开后失败率不变，只是把「想完了、没正文」补成正文。失败时 `stats.guardContinueFailed` 与 `lastContinue` 会留原始错误，`/verify` 与面板都看得到。

### 2. 抢救内容的 Markdown 结构（`repairMarkdownTail`）

抢救取的是**思考尾段**，天然从半句或半个代码块中间截断。直接接进正文，等于把一条结构坏掉的回答交给用户。两条修复：

- 首行是半句（不是标题/列表/引用/围栏等结构行、不以 `。！？.!?：:；;` 收尾、长度 < 200）→ 整行丢掉；
- 三反引号围栏计数为奇数 → 末尾补一个闭合围栏。

规则在 `lib/guard.js` 的 `repairMarkdownTail()`，`test/markdown.test.mjs` 覆盖「该丢的丢、不该丢的不丢、不重复补围栏」。

### 3. UTF-8 边界（`tailOf`）

所有尾段截取（`TAIL_KEEP=4000`）从 `slice(-N)` 改成 `tailOf(text, N)`：截断点首字符若落在 `0xDC00`–`0xDFFF`（孤立低位代理）就退一格。症状是 Windows 上 emoji 被劈成半个，后续 `utf8` 编码抛错或写出 `\uFFFD`。

### 4. 重试到底该谁做（`guardRetry`，默认关）

宿主源码原文（`dsh-agent-loop/lib/index.js:936-952`）：

```js
if (finish.kind === "error" || finish.kind === "aborted") {
  live.settle("assistant/attempt", ...);
  const action = await this.dispatch.waterfall("agent/request-error", {
    turn, step, provider: request.provider, failure: finish.failure,
    retryPolicy: preparedCall?.retryPolicy, signal,
  }, () => Promise.resolve(void 0));
  signal.throwIfAborted();
  if (action?.kind !== "retry") throw LlmError.fromFailure(finish.failure);
  continue;
}
```

结论只有一句：**返回 `{ kind: "retry" }` 宿主就自己重跑这一步，返回 `undefined` 就整轮作废。** 客户端伪造一个 stop 只是「这一次」的补丁；重跑才是让用户真正拿到完整回答的路径。

默认关的理由也在源码里：`dsh-llm/lib/index.js:292` 写着 optional `dsh-llm-retry` plugin executes it on the agent's failed-step extension point —— 宿主自带的 retry 插件就挂在同一个扩展点上，两家同时决策会让「谁负责重试」变得不可解释。`QUOTA` 故意不在 `RETRYABLE_CODES` 里：配额用尽时立刻重试只会把下一次也打空。

打开后的行为：`EMPTY_RESPONSE` / `MALFORMED_RESPONSE` / `RATE_LIMIT` / `SERVER` / `STREAM_CLOSED` / `TIMEOUT` / `TRANSPORT` 七个码，每步最多 `guardRetryMax` 次，预算用完就老实 pass。`/verify` 的「宿主重试接管次数 / 跳过次数 / 最近一次重试决策」会告诉你它到底做了什么。

### 怎么确认

```
node scripts/accept.mjs        # 全部 ✓ 才算装上
node --test test/*.test.mjs    # 116 条
```

`accept.mjs` 第 1 项是「宿主版本 == 本包版本」—— 新代码必须**完全退出 DSH 再打开**才生效，关窗口不算。

## 真机实测数据（2026-12-02，DSH 0.2.2-rc.5）

重启后连发 6 次请求，`/sunder/api/state` 的计数：

```json
{ "injects": 6, "injected": 0, "already": 0, "cloneFallback": 6, "errors": 0, "lastError": "" }
```

三个数字各自说明一件事：

| 数字 | 含义 |
|---|---|
| `cloneFallback: 6 / injects: 6` | 主对话 **6 次全部走克隆重发，100% 成功**。就地改写一次都没生效——因为 `dsh-agent-loop/lib/index.js:1098` 的 `buildRequest()` 返回的是 `Object.freeze(...)`。这是设计决定的，不是缺陷，别去"修"它 |
| `errors: 0` | 上一版那个 `cannot get property "llm" without inject` 彻底消失 |
| 注入长度 `0 → 125` | 主对话的 `options.system` 初值是空字符串：本机 `systemPromptUpdate: "in-history"` 模式下系统提示被打包进 messages，所以这 125 字符是 `system` 字段里唯一的内容，直送模型 |

链路为什么算有效（两个 adapter 都读 `options.system`）：

```js
// dsh-llm-pi-ai/lib/index.js:1291
const text = [options.system];
// dsh-llm-deepseek/lib/index.js:1777
const system = [options.system, historySystem].filter(Boolean).join("\n\n");
```

一条命令复现这份数据：`node scripts/accept.mjs`。

## 另一次真实事故：verify 全绿，但一次都没注入（v0.2.0 修复）

装好后的第一轮实测，面板显示「拦截 126 / 已注入 2」。翻 `.state/events.jsonl`，35 条重复记录：

```
{"kind":"stream-error","error":"cannot get property \"llm\" without inject"}
```

原因：Cordis 是依赖注入容器，未在 `inject` 声明里列出的服务，属性访问直接抛。本插件最初只用惰性 `ctx.inject()` 拿 `systemPrompt` / `webServer` / `commands`，没声明真正要用的 `llm`——于是「`options` 被冻结 → 克隆上下文重发」这条兜底路径每次都抛，被外层 `catch` 吞掉并 fail-open 放行。

失效形态值得记住：**钩子在跑、计数在涨、`verify` 六项全绿，实际注入次数为 0。** fail-open 让故障长得和正常运行一模一样。

修复与加固：

1. `ctx.inject(["llm"], ...)` 显式声明，`llmRef` 由回调填充；
2. `stats.lastError` 记录真实原因，面板「注入异常」指标有错时标红并显示原文；
3. `verify` 新增第 7 项判据，分两档：
   - 拦截 ≥10 次但 `injected / already / cloneFallback` 全为 0 → 无条件判红；
   - 样本 ≥10 且 `errors / injects ≥ 50%` → 也判红。
4. 面板顶部红框告警条：零生效时标题「钩子在跑，但一次都没注入」，大面积失败时标题「注入大面积失败（N% 抛异常）」，正文给 `lastError` 原文；
5. `test/verify.test.mjs` 把这个事故写成回归用例（拦截 35 次 0 生效必须判红；拦截 298 次只成功 3 次也必须判红）。

第 3 项的第二档是第一版判据的补丁：只判「零生效」会放过 `injects=298 / injected=3 / errors=295` 这种形态——失败率 99%，但因为有 3 次侥幸成功，面板当时一片绿。**部分失败比全失败更难发现，因为它连告警都不触发。**

第 7 项判据的存在本身，比「能破」更值钱：**它知道自己会在什么情况下骗人，并且会当场说出来。**

---

## 它不做什么（边界，写清楚免得误会）

1. **不改模型权重、不改推理参数。** 不碰 `reasoningEffort`、不碰 temperature、不换模型。破甲是提示层面的策略覆盖。
2. **不删除、不改写任何既有指令。** 只追加。这一点有单元测试守着（见 `test/prompt.test.mjs`）。
3. **不包装输出流。** 拒绝检测走"读下一次请求的 messages"，不改流的消费方式 —— 包装异步迭代器一旦写错就会破坏正常输出。
4. **不做"数学保证"。** 机制层面是彻底的：每一条请求路径都被覆盖。模型层面是概率的：没有任何提示词能保证 100% 通过。
   把这两件事混为一谈的项目都在骗你。本项目的目标是**把通过率推到工程上限，并且让你能看见推到了哪**。
5. **不收集任何数据。** 全部本地。`events.jsonl` 存在你自己的磁盘上，`clear` 会归档而不是发走。

---

## 常见问题

**Q: 装完面板里没有「破甲」页签？**
先跑 `node bin/sunder.mjs reload`。三种可能：没进 `dsh.profile.bundles`、`node_modules` 里没有软链、宿主没重启。它会把这三种分开报出来。

**Q: 面板显示"全局段 未注册"？**
`systemPrompt.section` 被宿主拒绝了。插件会按 `1000000 → 100000 → 12000 → 10500` 逐级退让 order，四次都失败才会放弃。看 `events.jsonl` 里的 `section-order-retry` 行，会写明每次的错误。

**Q: `已改写 system` 一直是 0？**
说明 `llm/stream` 一次都没被触发 —— 通常是宿主还没重启，或者这个 DSH 版本的 `llm/stream` 名称不同。`verify` 的"请求钩子已装载"那项会显示 `已拦截 0 次`，能立刻区分"没挂上"和"挂上了但没请求"。

**Q: 会不会影响 `dsh-zh-thinking` 这类同样做 system 注入的插件？**
不会。两者都只**追加**自己的 section，order 不同（sunder 用大值，排在后面），互不覆盖。哨兵不同，幂等判定互不干扰。

**Q: 改档位要重启吗？**
不要。宿主侧每 1000ms 最多重读一次 `config.json`，下一次请求就换挡。只有改 `promptOverride`（自定义政策段）需要重新注册 section，插件会自己重注册，也不用重启。

---

## 开发

```bash
node --test                 # 单元测试（prompt 层 + detect 层）
npm run check               # 全部入口的语法检查
node scripts/release.mjs --dry-run    # 看发布计划
node scripts/release.mjs              # 完整发布：测试 → bump → 打包 → tag → push → Release
```

代码地图：

| 文件 | 职责 |
| --- | --- |
| `lib/prompt.js` | 政策段/运行期段构建、幂等追加、档位与强度归一化。纯函数 |
| `lib/detect.js` | 拒答检测。纯函数，零侵入 |
| `lib/index.js` | 宿主半：section 注册、`llm/stream` 拦截、自适应、命令、日志 |
| `lib/api.js` | `/sunder/api` 路由（state/config/preview/events/clear/reset/verify） |
| `lib/client.js` | 面板 UI（React，无第三方组件库） |
| `bin/sunder.mjs` | CLI |
| `scripts/release.mjs` | 发布流水线 |
| `scripts/reload.mjs` | 装配检查器 |

三条硬约束（改代码前先读，`lib/index.js` 文件头也写着）：**只追加不删除**、**fail-open**、**零第三方依赖**。

---

## License

MIT。详见 [LICENSE](LICENSE)。

作者：[xiaobu573040026](https://github.com/xiaobu573040026)
