# 设计说明

本文记录 `dsh-sunder` 的架构与关键取舍。**每个决策都写了"为什么不选另一条路"** —— 半年后想改架构的人（包括我自己）需要的是理由，不是结论。

---

## 1. 问题定义

需求一句话：**在 DSH 里实现"任何模式都生效"的输出策略覆盖，且不改变模式原有能力。**

拆开成四个可验证的子问题：

| # | 子问题 | 判定标准 |
| --- | --- | --- |
| Q1 | 怎么做到"与模式无关" | 切换 preset / 新开会话 / 子代理调用，行为一致 |
| Q2 | 怎么做到"不改变能力" | 原有系统提示词逐字节保留 |
| Q3 | 怎么让用户能确认 | 有读到宿主内存真实计数的自证入口 |
| Q4 | 怎么在模型拒答时还有第二次机会 | 有反馈闭环，且不能污染正常输出 |

---

## 2. 关键决策

### D1 · 挂在 `systemPrompt.section`，不注册 preset

**做法**：`ctx.inject(["systemPrompt"], (sctx) => sctx.systemPrompt.section({ name: "sunder:policy", order, text }))`

**为什么不注册 preset**：preset 是"当前选中哪个模式"的概念，天然有作用域。注册一个 preset 就等于承认"只有选它的会话才受益"，直接违背 Q1。
`systemPrompt` 是**服务**，宿主组装每一次请求的系统提示时都会来取 section 列表 —— 它不知道也不关心当前是什么模式。这是唯一真正"全局"的挂载点。

**证据**：`dsh-zh-thinking` 用同一手法做到"所有模式强制中文思考"，实测对 `standard` 与自定义 preset 一致生效。

**order 的选择**：政策段用 `1000000`，刻意排在 `zh-thinking`（10250）之后。
理由：中文思考是"怎么组织语言"，输出策略是"给什么内容"，后者应该在更外层。若宿主拒绝该 order，按 `100000 → 12000 → 10500` 逐级退让，每次失败都记 `section-order-retry` 事件。

---

### D2 · 请求侧再挂一道 `llm/stream`，做幂等追加

**做法**：`ctx.on("llm/stream", (options, next) => { ...改写 options.system... return next(); })`

**为什么有两层**：有些路径不经过 `systemPrompt` 服务 —— 子代理、插件内部的二次调用、第三方 extension 直接调 `ctx.llm.stream`。第一层对它们无效。
第二层是请求发出前的最后一个 waterfall，谁调都得经过。

**幂等怎么做**：追加内容以 `<!--sunder:runtime:v1-->` 开头，注入前先检查 `system.includes(RUNTIME_SENTINEL)`；命中就跳过。
用注释当哨兵而不是普通文本，是因为注释不会被模型当成指令读，同时对字符串检测足够唯一。

**为什么必须准备克隆重发（原先这句写错了）**：本节最初写的是「`options` 通常是可变对象，就地赋值即可，只有抛错才克隆」——**这是错的**。`dsh-agent-loop/lib/index.js:1098` 里 `buildRequest()` 直接返回：

```js
return markAgentLoopRequest(Object.freeze({
  ...header.config, messages: boundaryMessages, toolHistory: session.toolHistory(), ...,
  sessionId: this.session.id, signal
}));
```

主对话的 `request` 在发出前就被 `Object.freeze` 了（`messages` 还逐条 `deepFreeze`，见 L1090-L1097）。也就是说**就地改写对主对话 100% 无效**，克隆不是兜底而是主路径。

现在实现为：先用 `Object.isFrozen(options)` 一次判断——冻结就直接克隆（不再靠 try/catch 撞一次异常），非冻结的次级调用（如 session-title 自己拼的 options）才就地改，省掉第二个请求对象。

克隆体必须带 `Symbol.for("dsh-sunder.re-entry")`，否则监听器会拦到自己的克隆请求 → 无限递归。**用 `Symbol.for` 而不是模块内 Symbol**：多个包实例（link 安装 + 打包安装同时存在）也能共享同一个 key。克隆请求走的是 `llm.stream()` → `streamWithRegistration()` → `ctx.waterfall(...)`（`dsh-llm/lib/index.js:2505-2508`），前面没有额外校验，所以展开冻结对象再造一个是合法且完整的。

---

### D3 · 政策段与运行期段分开两段文本

**做法**：`buildStable()` 返回政策段（六个 P），`buildRuntime({level,intensity,recovery})` 返回运行期段（档位数字 + 强度 + 脱困补丁）。

**为什么**：
- 政策段**永远不变** → 改档位不需要重新 `section()` 注册，避免"每次调旋钮都动一次系统提示结构"。
- 运行期段**每次现算** → 档位、强度、脱困状态都能逐请求变化，且不产生新 section。
- 两段各有哨兵，互不干扰幂等判定。

**代价**：system 里多一个 ~40 字节的注释。可接受。

---

### D4 · 拒绝检测读 `messages`，不包装输出流

**做法**：`llm/stream` 触发时，从 `options.messages` 里取最后一条 `assistant` 文本，跑特征匹配。

**为什么不包装 AsyncIterable**：
包装一个流意味着接管 `next()` / `return()` / `throw()` 三件事。写错任何一个（忘记透传 `throw`、提前 `return` 没关上游、破坏背压）破坏的是**用户看到的输出**。
用户硬约束是"不影响模式能力"。为了一个"检测"功能去冒破坏输出的风险，是拿主功能赌附属功能。

**代价**：只能看到"上一条回答"，不能实时中断。可接受 —— 反正实时中断也做不到（流已经发出了）。

**降级设计**：检测函数本身是纯函数、有单测、误报有防护（强特征必须带"施动者 = 模型自身"，纯客观的"不能"不算）。
即使检测完全失效，功能退化成"固定档位注入"，主功能不受影响。这是**单点失效不传染**。

---

### D5 · 自适应必须能回落

**做法**：命中拒答 → `escalation = min(escalation + 1, maxLevel - baseLevel)`；连续 3 次干净回答 → `escalation - 1`；`/adapt-reset` 或重启归零。

**为什么不单向棘轮**：单向升档用一周会永久停在最高档 —— 那时它就不再是"自适应"，而是"永远最高档 + 一段没用的逻辑"。
回落让档位跟着会话的实际难度走：连续写代码时回落（省 token、保持简洁），连续被拒时升档。

**为什么同一段文本不重复升档**：用 `messages.length + excerpt.slice(0, 60)` 做 key。宿主在重试/重放时会重复发同样的 messages，不去重会一次拒答升三档。

---

### D6 · 配置三层，面板最高

**优先级**：`DEFAULTS` < `cordis.patch.yml` 的 `config` < `<stateDir>/config.json`。

**为什么面板要赢**：`cordis.patch.yml` 是安装时写的声明，`config.json` 是用户运行时改的。若 patch 赢，用户每次在界面上调的档位都会在下次启动时被按回去 —— 这是面板类插件最常见的"改了不生效"投诉来源。

**热更新**：`makeRefresher` 每 1000ms 最多重读一次 `config.json`（用 `mtime` 判断）。所以改档位不需要重启。

---

### D7 · 零第三方运行时依赖

**做法**：宿主半不 `import` 任何 `@deepseek-ai/*`，UI 只用 `require("react")`（宿主提供）。

**为什么**：DSH 还在 `0.2.x`，内部包名与签名会变。`import { Service } from "@deepseek-ai/cordis"` 这类写法会在小版本升级时静默炸掉。
只用 `ctx.inject([...])` 拿服务、只用文档化的 `section()` / `register()` / `on()` 签名，跨版本存活率最高。

---

### D8 · fail-open 贯穿全部拦截点

三处：

| 位置 | 失败时 |
| --- | --- |
| section 注册 | 逐级退让 order，四次全失败则记 `section-fail` 事件，插件继续跑（第二层仍然工作） |
| `llm/stream` 监听器 | 整个函数体在 `try/catch` 里，catch 直接 `return next()` —— 请求照发，只是没注入 |
| HTTP 路由 | 每个 handler 独立 try/catch，异常返回 500 JSON，不影响其他路由 |

**理由**：这是"锦上添花"型插件。它坏掉不该让用户的 DSH 不能聊天。

---

## 3. 数据流

```
用户消息
  │
  ├─▶ agent loop 组装请求
  │     ├─▶ systemPrompt 服务取 section 列表
  │     │     └─ [sunder:policy] + [其他插件的 section] ──▶ system 字符串
  │     │
  │     └─▶ ctx.llm.stream({ system, messages, provider, model, purpose })
  │           │
  │           └─▶ [sunder 的 llm/stream waterfall]
  │                 1. refresh()          重读 config.json（≤1 次/秒）
  │                 2. enabled?           否 → next()
  │                 3. [SKIP]?            是 → next()（自己的克隆体）
  │                 4. purpose 非空?       是且未开 injectSideCalls → next()
  │                 5. stats.injects++
  │                 6. observe(messages)   命中去重 → 升档 / 回落
  │                 7. hardInject?        否 → next()
  │                 8. buildRuntime()      level/intensity/recovery → 文本
  │                 9. joinSystem()        已有哨兵则跳过
  │                10. options.system = 结果（失败则克隆重发并带 SKIP）
  │                11. return next()
  │
  └─▶ 模型 → 流式输出 → 用户
```

事件写入（`log: true` 时）：`<stateDir>/events.jsonl`，一行一个 JSON，追加写。`clear` 会先 `rename` 成 `events.clear-<stamp>.jsonl` 再建新文件 —— **不删除证据**。

---

## 4. 失败模式与观测

| 现象 | 真实原因 | 怎么区分 |
| --- | --- | --- |
| 面板出现，但"全局段 未注册" | `systemPrompt.section` 抛错 | 看 `events.jsonl` 的 `section-order-retry` 行，会写每次的错误 |
| "已改写 system 一直是 0" | 宿主没重启 / `llm/stream` 名称不同 | `verify` 显示"已拦截 0 次" = 挂上了但没请求；显示"未装载" = 没挂上 |
| 面板完全不出现 | 不在 `dsh.profile.bundles` / 没有软链 / 没重启 | `node bin/sunder.mjs reload` 三项分开报 |
| 档位改了没反应 | 面板写失败（HTTP 500） | 面板会显示错误条；也可 `curl /sunder/api/state` 看 `config` 字段 |
| 注入重复了两次 | 哨兵被自定义提示词覆盖掉了 | `promptOverride` 不要删掉 `<!--sunder:policy:v1-->` 这一行 |

---

## 5. 已知边界

1. **不保证模型服从。** 提示层是概率的。见 README「它不做什么」第 4 条。
2. **不改推理参数。** 不碰 `reasoningEffort` / `temperature`。若上游模型在该参数下能力受限，本插件无能为力。
3. **辅助调用默认不注入。** 标题生成、历史压缩这类调用的输出会被程序解析，注入长提示可能干扰解析。需要时开 `injectSideCalls`。
4. **面板事件上限 200 条/次读取。** 超过请直接看 `events.jsonl`。
5. **不支持多实例共存。** 两个 sunder 实例会注册两条 policy section（都幂等，但会重复注入一次）。装一份即可。

---

## 6. 后续可做

- [ ] 把拒答特征表做成可在面板编辑（现在写死在 `lib/detect.js`，有单测守着）
- [ ] 支持按 provider/model 分别设档位
- [ ] 事件文件滚动（现在只追加，长期会变大）
- [ ] 把 `verify` 的检查项暴露成 Prometheus 风格指标
