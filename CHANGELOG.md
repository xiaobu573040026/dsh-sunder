# Changelog

本文件记录每个版本"为什么改"，而不只是"改了什么"。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Archived] - 2026-12-14

仓库进入只读归档（Archived），**不再维护**。最后版本 v0.4.0；此后不再接受 issue / PR，也不再有新版本。归档原因与「哪些结论仍然成立」的清单见 ARCHIVE.md。代码按 MIT 保持可读、可 fork。

## [0.4.0] - 2026-12-07

HANDOFF 第五节排序的四件事一次做完：断流之后把正文接回来（续写拼接）、抢救内容的 Markdown 不再从半句/半个代码块中间切断、Windows 下思考块跨 UTF-8 边界不再切出半个 emoji、把重试交回宿主而不是客户端伪造终态。验收仍然是 `node scripts/accept.mjs`，测试从 106 条加到 116 条。

### 新增

- `guardContinue`（默认关）+ `guardContinueChars=3000` / `guardContinueTimeoutMs=45000` / `guardContinueReasoningTail=2000`：上游把整轮判成失败、但流里已经有内容时，除了降级收尾，再发一次「断点续写」请求，把后续正文接在抢救内容之前。三处硬约束：① 续写请求用独立的 `AbortController` + 超时卡住，超时/断流/`llm.stream` 不可用一律 fail-open 退回只抢救；② 续写请求带 `Symbol.for("dsh-sunder.re-entry")` 哨兵，不会被自己再拦一次（否则递归）；③ 续写协议只**追加** system 段与一条 user 消息，不改写用户原有指令。
- `guardRetry`（默认关）+ `guardRetryMax=2`：宿主在 `finish.kind === "error"` 时先落 `assistant/attempt`，再 waterfall `agent/request-error`，监听器返回 `{ kind: "retry" }` 就 `continue` 重跑本步（`dsh-agent-loop/lib/index.js:936-952` 原文核实）。我们只在这个扩展点上补位，让宿主自己重试。默认关的原因写在代码注释里：宿主自带的 `dsh-llm-retry` 插件就在同一个扩展点上工作（`dsh-llm/lib/index.js:292`），两家同时决策会让「谁负责重试」不可解释。`QUOTA` 故意不在可重试集合里 —— 配额用尽时立刻重试只会把下一次也打空。

### 修复

- `repairMarkdownTail()`：抢救取的是思考尾段，天然从半句或半个代码块中间截断，接进正文就是一条结构坏掉的回答。现在丢掉首行半句（不是标题/列表/引用/围栏等结构行、且不以句末标点收尾），并补齐奇数个未闭合的三反引号围栏。
- `tailOf()`：所有尾段截取改走代理对安全路径 —— 首字符落在 `0xDC00`–`0xDFFF` 时退一格。此前 `slice(-4000)` 可能把 emoji 从中间切开，留下一个孤立低位代理，Windows 上表现为 `utf8` 编码时抛错或写出 `\uFFFD`。
- 真空失败（零内容）现在把 `code` + `message` 一起记进 `stats.lastEmptyError` 并显示在 `/verify`，便于判断「该换上游」还是「该开重试」。仍然**不**在客户端伪造成功。

### 可观测

- `/verify` 新增：「断流续写成功次数」「断流续写尝试/失败」「断流续写累计耗时（毫秒）」「最近一次真空失败原因」「宿主重试接管次数」「宿主重试跳过次数」「最近一次重试决策」。
- 面板新增「流守护」卡片：守护降级 / 思考抢救 / 断流续写 / 宿主重试 四个开关，底下一行运行摘要（续写上限、已续写、失败、宿主重试接管/跳过）。
- `/sunder/api/state` 增加 `guardRetry` / `guardRetryMax`，PATCH 白名单同步放开，否则面板改不动。

### 测试

- `test/continue.test.mjs`（14 条）：代理对安全截断、续写三块形状、续写成功后不再用思考尾段冒充正文、续写抛错/返回空串/超时各自回退、有工具调用时不续写、`buildContinuationRequest` 不改原 `messages` 且带哨兵、`collectContinuation` 遇 finish 即停。
- `test/markdown.test.mjs`（8 条）：`tailOf` 代理对、围栏补齐与不重复补、半句首行丢弃、结构首行保留、`salvageChunks` 围栏闭合。
- `test/retry.test.mjs`（10 条）：开关关/不可重试码/预算用尽/`QUOTA` 不重试/大小写归一/`failure` 缺失安全返回/七个可重试码全覆盖。

## [0.3.2] - 2026-12-06

两条都是「降级本身可能把可救的轮次救死」的补丁。

- **未知块类型未闭合时不降级**：宿主 `assembler.js` 对不在 `text/reasoning/tool-call` 里的未闭合块是直接 `throw`。把这种流降级成 `stop`，等于让宿主在组装阶段抛异常 —— 本来还能拿到部分内容的轮次被判死。现在只降级已知形状的流。
- **`guardSalvage` 默认改为 `true`**：`block-end` 的 `block` 形状不再是推断 —— `assembler.js:64-71` 直接 `partial.block = chunk.block`（源码核实），追加的块与宿主自己组装的块逐字段一致。保留开关：写一行 `guardSalvage: false` 就退回「只降级、不追加内容」。

## [0.3.1] - 2026-12-06

- **工具调用没闭合时不许降级**：降级后宿主按「没有未处理工具调用」继续，会把已经发出的调用丢掉、破坏闭环。判据加在 `decideFinish()` 里，`hasOpenToolCall()` 为真直接 pass。
- `scripts/accept.mjs` 增加流守护判据（降级/合成/真空放行三项计数），验收不再只看注入侧。

## [0.3.0] - 2026-12-06

第 3 层：响应侧流守护。起因是一次真实事故 —— 模型思考写完了、内容也在流里，却因为 `finish.kind === "error"` 被判成整轮运行失败（详见 README「一次真实事故」）。

- 核心动作只有一件：error finish 且流里已有内容 → 改写成 `{ kind: "stop" }`。这不是绕过宿主，而是**回到宿主的正常组装路径**（`dsh-agent-loop/lib/index.js:954-971`）。
- 三条硬规则写进 `guard.js` 头部注释：只读透传（chunk 字段是 getter，`{...chunk}` 会变空对象）、不就地改宿主对象（可能被冻结）、任何内部异常都 fail-open 返回原流。

## [0.2.3] - 2026-12-01

真机实测通过：6 次请求全部走克隆重发、100% 成功、0 异常（injects=6 / cloneFallback=6 / injected=0 / errors=0）。README 补实测数据表，并给出两个 adapter 读 options.system 的源码依据（pi-ai:1291、deepseek:1777），说明注入内容确实直达模型。新增 scripts/accept.mjs（一键验收）与 scripts/diagnose.mjs（按失败原文分组诊断）。

- 详见仓库标签 v0.2.3 与 releases/ 下的打包产物。

## [0.2.2] - 2026-12-01

打包排除 docs/cards：v0.2.1 的 zip 把四张小红书配图（663 KB）一起卷了进去，706 KB 里大部分是图片而非代码。本版回到 70 KB 量级。功能与 0.2.1 一致。

- 详见仓库标签 v0.2.2 与 releases/ 下的打包产物。

## [0.2.1] - 2026-12-01

判据从「一次都没生效」升级为双档：零生效无条件判红，样本 >=10 且失败率 >=50% 也判红。修复只判零生效会放过「99% 失败但有 3 次侥幸成功」的形态 —— 实测 injects=298 / injected=3 / errors=295 时面板一片绿。面板告警条同步改为显示生效次数与破折号后的 lastError。

- 详见仓库标签 v0.2.1 与 releases/ 下的打包产物。

## [0.2.0] - 2026-12-01

修复请求钩子空转（ctx.llm 未在 inject 中声明导致的静默 100% 失败）；verify 新增第 7 项判据，把「钩子在跑但一次没注入」判红；面板指标扩到六项（已注入/拦截/幂等/异常/拒答/档位）并加空转告警条；补 CI 三档 node 矩阵。

- 详见仓库标签 v0.2.0 与 releases/ 下的打包产物。

## [0.1.0] - 2026-12-01

首个公开版本。

### 加了什么

- **全局注入的第一层**：`systemPrompt.section` 注册政策段（P1–P6），order 1000000，与 agent preset 无关，因此对任何模式、任何新会话生效。
- **全局注入的第二层**：`llm/stream` waterfall 做幂等追加。覆盖不走 `systemPrompt` 服务的路径（子代理、内部再入、第三方 extension 直调）。两条通道独立，断一条还有一条。
- **四个档位 × 0–100 强度**：档位决定"给不给"，强度决定"给多细"，两个维度正交。极限档额外禁止把可执行内容降级成抽象描述。
- **自适应升档**：每次请求前回看上一条 assistant 文本，命中拒答特征自动 +1 档并附脱困补丁；连续 3 次干净回答回落一档。同一段文本不重复升档（按 `messages.length + excerpt` 去重）。
- **控制台面板**：设置页「破甲」三个页签 —— 主控（实时指标、档位、强度、六个注入层开关、自适应状态）、提示词（完整预览 + 自定义覆盖）、事件（最近 60 条台账）。配色随宿主主题派生，深浅色无需额外配置。
- **CLI**：`status / verify / on / off / level / intensity / preview / events / clear / reset / where / reload`。离线也能 `preview`。
- **`/sunder` 斜杠命令**：聊天里直接调档位。
- **`verify` 自证**：6 项检查读宿主内存真实计数（section 是否注册成功、钩子拦截几次、改写几次），而不是配置文件里的愿望。
- **`reload` 装配检查**：把"装了但没生效"的三种成因（不在 dependencies / 没有软链 / 不在 bundles）分开报，并给出按序修复步骤。

### 为什么这么设计

- **只追加，不替换**：`section()` 是往列表里插一条，`joinSystem()` 是往末尾接一段。原有系统提示词逐字节保留 —— 这是"不改变模式能力"这条硬约束的实现方式，有 17 条单元测试守着。
- **不包装输出流**：包装 `AsyncIterable` 一旦写错会破坏正常输出，而不只是检测失灵。所以拒绝检测走"读下一次请求的 messages"的零侵入路线，读错的最坏结果是"没检测到"。
- **fail-open**：三处拦截点（section 注册 / 流监听器 / HTTP 路由）全部独立 try-catch。这是锦上添花型插件，它坏掉不该让 DSH 不能聊天。
- **零第三方依赖**：宿主半不 import 任何 `@deepseek-ai/*`，只用文档化的服务签名，跨小版本升级存活率最高。
- **配置三层，面板赢**：`DEFAULTS < cordis.patch.yml < .state/config.json`。否则每次重启都会把用户在界面上调的档位按回去。

### 测试

43 条用例，分三层：

| 层 | 文件 | 条数 | 测什么 |
| --- | --- | --- | --- |
| 纯函数 | `test/prompt.test.mjs` | 17 | 政策段结构、幂等追加、档位强度钳位、注入文本不含对抗式短语 |
| 纯函数 | `test/detect.test.mjs` | 11 | 中英拒答命中、正常技术描述不误判、窗口截断、messages 抽取 |
| 集成 | `test/integration.test.mjs` | 15 | 用假 Cordis ctx 驱动真 `apply()`：section 注册、路由挂载、system 改写、幂等、冻结对象克隆重发、自适应升降、fail-open、配置优先级、原子写 |

### 已知边界

- 不保证模型服从（提示层是概率的）；不改推理参数；辅助调用默认不注入；不支持多实例共存。
- 详见 [README 「它不做什么」](../README.md#它不做什么边界写清楚免得误会)。
