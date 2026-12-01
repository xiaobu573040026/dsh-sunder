# Changelog

本文件记录每个版本"为什么改"，而不只是"改了什么"。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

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
