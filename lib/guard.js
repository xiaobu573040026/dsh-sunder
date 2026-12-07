/**
 * dsh-sunder — 响应流守护层（response-side guard，纯逻辑 + 一个包装器）。
 *
 * 为什么需要它（事故现场，2026-12-03 01:34:32 / 会话 seq 18599）：
 *   宿主把一次失败记成 assistant/attempt，chunk 序列是
 *     block-start(reasoning) -> delta -> block-end(reasoning, text=完整思考)
 *     -> usage{0,0,0} -> finish{kind:"error", failure:{code:"PI_AI_ERROR", message:"Provider finish_reason: error"}}
 *   也就是说：**思考已经完整产出，正文一个字都没出**，但整轮被判"运行失败"，
 *   已产出的内容在 UI 上变成废稿，agent-loop 的回合也不闭环。
 *   上游（本地网关 workbuddy / acp-proxy）在内容审核、断流、账号池抖动时会给出这种终态。
 *
 * 本层只做一件确定性的事：
 *   当 finish.kind === "error" **且本流已经产出了内容**（reasoning / text / tool-call）时，
 *   把它降级成正常收尾（kind:"stop"），让宿主保留已产出内容、回合正常结束。
 *   若本流**什么都没产出**，原样放行 —— 真空失败交给宿主自己的 llm/retry 策略，
 *   本层绝不把"真空失败"伪装成成功（那才是真正破坏闭环）。
 *
 * 硬约束（与宿主半同一套）：
 *   - 只读判断，不改写任何透传 chunk 的字段。宿主的 chunk 字段常常是 getter
 *     （展开成字面量对象会得到空对象 {}，会话库里能直接看到），所以透传一律原样 yield。
 *   - 只在 finish 处**新建**一个对象（{type:"finish",reason:{kind:"stop"}}），
 *     绝不就地修改宿主对象（可能被冻结）。
 *   - 任何内部异常都 fail-open：记事件，按原样继续。
 *   - 流中途抛错但有内容 -> 合成一个 stop 收尾，内容不丢；无内容 -> 原样抛出。
 *
 * 迭代协议注意（踩过的坑，别再改回去）：
 *   不能用 "typeof source[Symbol.asyncIterator] !== 'function'" 作为"不是流"的判据。
 *   数组、同步可迭代对象都没有 Symbol.asyncIterator（标准行为，for-await 会走
 *   AsyncFromSyncIterator 适配），那样写会把它们全部判成"不是流"而直接跳过守护。
 *   正确做法：Symbol.asyncIterator 或 Symbol.iterator 任一为函数即认为可迭代。
 */

/** 思考尾段的保留上限（字符）。抢救正文时只取尾部这么多，够一段可读的结论。 */
const TAIL_KEEP = 4000;

/**
 * 从尾部安全截取 keep 个字符：不要把代理对（emoji / 扩展汉字）劈成半个。
 * 与 cutByCodePoint 是一对：那个管「从前面切」，这个管「从后面切」。
 * 为什么必须走这里：state.reasoningTail = text.slice(-4000) 若切点正好落在代理对中间，
 * 尾段里就留下一个孤立低位代理，之后拼进正文块渲染成 U+FFFD 方块。
 */
export function tailOf(text, keep) {
  const value = typeof text === "string" ? text : "";
  const k = Number.isFinite(keep) ? Math.floor(keep) : 0;
  if (k <= 0) return "";
  if (value.length <= k) return value;
  let start = value.length - k;
  const code = value.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start -= 1;
  return start > 0 ? value.slice(start) : value;
}

/**
 * 抢救正文前的 Markdown 结构修复。
 * 思考尾段是从中间切下来的，直接当正文会破坏渲染：
 *   ① 未闭合的围栏会把后面所有内容吞进代码块（最严重，必须补）；
 *   ② 首行往往是半句话，留着会让正文从半个词开始（丢掉首行更干净）。
 * 只做这两件事，不试图重排结构 —— 抢救出来的内容本来就不是完整回答。
 */
export function repairMarkdownTail(text) {
  let out = typeof text === "string" ? text : "";
  if (!out) return "";
  const nl = out.indexOf("\n");
  if (nl > 0) {
    const first = out.slice(0, nl).trim();
    const structural = /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```)/.test(first);
    const closed = /[。！？；：.!?;:)\]】」』”’]$/.test(first);
    if (!structural && !closed && first.length < 200) out = out.slice(nl + 1);
  }
  const fences = (out.match(/^```/gm) || []).length;
  if (fences % 2 === 1) out = out.replace(/\s+$/, "") + "\n```";
  return out.trim();
}

/** 一个流的状态机。每个 llm/stream 调用一份，禁止跨请求复用。 */
export function createGuardState() {
  return {
    reasoningChars: 0,
    textChars: 0,
    toolCalls: 0,
    blocks: 0,
    maxIndex: -1,
    reasoningTail: "",
    textTail: "",
    // 已用 delta 累计过文本的块下标：block-end 再带一遍全文时不重复计数
    deltaIndexes: new Set(),
    // 已经 block-start 但还没 block-end 的块：index -> blockType。
    // 用途只有一个，但很关键：**没闭合的工具调用不能当成功收尾**（见 decideFinish）。
    openKinds: new Map(),
    converted: 0,
    synthesized: 0,
    salvaged: 0,
    // v0.4.0：续写拼接成功次数（上游断流后重新请求、把后续正文接在同一个流里）
    continued: 0,
    observeErrors: 0,
    lastFailure: null,
  };
}

/** 本流是否已经产出过"用户能看见"的东西。 */
export function hasContent(state) {
  return state.reasoningChars > 0 || state.textChars > 0 || state.toolCalls > 0;
}

/**
 * 是否存在"已经开始但没结束"的工具调用块。
 *
 * 为什么要单独判：tool-call 块的参数是流式拼出来的，只有 block-end 才算完整。
 * 上游断流时最常见的坏状态就是——工具调用开了头、参数写到一半就断了。
 * 这时候如果把它降级成 stop，宿主会拿着半截 JSON 去执行，报一个更难查的错，
 * 用户看到的是"工具调用失败了"，而不是"这一轮本来就没跑完"。
 * 所以这种情况本层**不降级**，把失败原样交回宿主：让它重试，才是真正的闭环。
 */
export function hasOpenToolCall(state) {
  for (const kind of state.openKinds.values()) {
    if (kind === "tool-call") return true;
  }
  return false;
}

/** 宿主 BlockAssembler 只认这三种块类型；其余类型未闭合时它直接 throw。 */
const KNOWN_BLOCK_KINDS = new Set(["text", "reasoning", "tool-call"]);

/**
 * 是否存在"宿主组装不出来"的未闭合块（未知 blockType，或 block-start 没带类型）。
 *
 * 依据是宿主原文，不是猜的：
 *   work/tmp/dsh-cli/package/node_modules/@deepseek-ai/dsh-llm/lib/types/assembler.js:106
 *     default: throw new Error(`cannot assemble incomplete block of type "${partial.blockType}"`);
 * 降级成 stop 之后 loop 会走 live.blocks()（dsh-agent-loop/lib/index.js:955），
 * 那里对未知未闭合块会抛错 —— 于是"我们把 error 改成了 stop"，用户却看到一个
 * 更难查的组装错误。所以这种情况同样不降级，原样交回宿主。
 */
export function hasUnknownOpenBlock(state) {
  for (const kind of state.openKinds.values()) {
    if (!KNOWN_BLOCK_KINDS.has(kind)) return true;
  }
  return false;
}

/** 可迭代性判定：async 优先，其次 sync（for-await 会自动适配）。 */
export function iterableKind(source) {
  if (!source) return "none";
  const type = typeof source;
  if (type !== "object" && type !== "function") return "none";
  try {
    if (typeof source[Symbol.asyncIterator] === "function") return "async";
    if (typeof source[Symbol.iterator] === "function") return "sync";
  } catch {
    return "none";
  }
  return "none";
}

/**
 * 观察一个 chunk，更新状态。只读，绝不写回。
 * 兼容三种形态：
 *   1. block-end 携带完整 block（{type, text}）—— 宿主实际形态；
 *   2. delta 携带 text（字段可能是 getter）；
 *   3. block-start 带 blockType:"tool-call"。
 */
export function observeChunk(chunk, state) {
  if (!chunk || typeof chunk !== "object") return;

  let type = "";
  try {
    type = typeof chunk.type === "string" ? chunk.type : "";
  } catch {
    type = "";
  }

  if (type === "block-start") {
    state.blocks += 1;
    let blockType = "";
    try {
      blockType = typeof chunk.blockType === "string" ? chunk.blockType : "";
    } catch {
      blockType = "";
    }
    if (blockType === "tool-call") state.toolCalls += 1;
    try {
      const index = chunk.index;
      if (typeof index === "number") {
        if (index > state.maxIndex) state.maxIndex = index;
        state.openKinds.set(index, blockType);
      }
    } catch {
      /* index 只用于抢救块编号，读不到不影响主流程 */
    }
    return;
  }

  if (type === "block-end") {
    let block = null;
    try {
      block = chunk.block ?? null;
    } catch {
      block = null;
    }
    try {
      if (typeof chunk.index === "number") state.openKinds.delete(chunk.index);
    } catch {
      /* 读不到 index 就清不掉；hasOpenToolCall 会保守地当成未闭合 */
    }
    if (block && typeof block === "object") {
      const blockType = typeof block.type === "string" ? block.type : "";
      const text = typeof block.text === "string" ? block.text : "";
      if (blockType === "reasoning") {
        // block-end 会把同一块的全文本再带一遍；delta 已经累计过就不能再算一次。
        // 判据两道：①该 index 已经出现过 delta ②这几段文本已经被 tail 包含。
        let counted = false;
        try {
          counted = typeof chunk.index === "number" && state.deltaIndexes.has(chunk.index);
        } catch {
          counted = false;
        }
        if (!counted && text) {
          const tail = state.reasoningTail;
          counted = Boolean(tail) && (tail === text || tail.endsWith(text) || text.endsWith(tail));
        }
        if (!counted) {
          state.reasoningChars += text.length;
          if (text) state.reasoningTail = tailOf(text, TAIL_KEEP);
        }
      } else if (blockType === "text") {
        // 与 reasoning 同样的去重：delta 已经算过这一块的文本（宿主 delta 带 index，
        // block-end 会把全文再带一遍）。两道判据：index 命中 / 尾段文本已被包含。
        let counted = false;
        try {
          counted = typeof chunk.index === "number" && state.deltaIndexes.has(chunk.index);
        } catch {
          counted = false;
        }
        if (!counted && text) {
          const tail = state.textTail;
          counted = Boolean(tail) && (tail === text || tail.endsWith(text) || text.endsWith(tail));
        }
        if (!counted) {
          state.textChars += text.length;
          if (text) state.textTail = tailOf(text, TAIL_KEEP);
        }
      }
      else if (blockType === "tool-call") state.toolCalls += 1;
      else if (text) state.textChars += text.length;
    }
    return;
  }

  // delta 形态：字段可能是 getter，逐字段 try。
  // ★类型名以宿主真实 chunk 为准：reasoning-delta / text-delta
  //   （见 dsh-zh-thinking lib/index.js:218，宿主对同一协议的两处消费）。
  // 早期版本只看 blockType，而 delta chunk 上根本没有这个字段 —— 于是所有思考都被算成正文，
  // 后果是"只有思考的流"被当成"已有正文"，抢救永远不会触发。别再改回去。
  try {
    const text = chunk.text;
    if (typeof text === "string" && text) {
      const isReasoning = type === "reasoning-delta" || chunk.blockType === "reasoning";
      if (isReasoning) {
        state.reasoningChars += text.length;
        state.reasoningTail = tailOf(state.reasoningTail + text, TAIL_KEEP);
        try {
          if (typeof chunk.index === "number") state.deltaIndexes.add(chunk.index);
        } catch {
          /* ignore */
        }
      } else {
        state.textChars += text.length;
        state.textTail = tailOf(state.textTail + text, TAIL_KEEP);
        try {
          if (typeof chunk.index === "number") state.deltaIndexes.add(chunk.index);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * finish 判定。
 *
 * @returns {{action:"pass"|"convert", why:string, failure:object|null}}
 */
export function decideFinish(reason, state, opts = {}) {
  const guard = opts.guard !== false;
  const convert = opts.convertError !== false;
  if (!guard || !convert) return { action: "pass", why: "disabled", failure: null };

  if (!reason || typeof reason !== "object") return { action: "pass", why: "no-reason", failure: null };
  let kind = "";
  try {
    kind = typeof reason.kind === "string" ? reason.kind : "";
  } catch {
    kind = "";
  }
  if (kind !== "error") return { action: "pass", why: "kind:" + (kind || "?"), failure: null };

  if (!hasContent(state)) return { action: "pass", why: "empty-error", failure: null };

  // 有内容，但工具调用没闭合 -> 不降级。半截参数交给宿主只会换来更难查的错误。
  if (hasOpenToolCall(state)) {
    let openFailure = null;
    try {
      openFailure = reason.failure ?? null;
    } catch {
      openFailure = null;
    }
    return { action: "pass", why: "open-tool-call", failure: openFailure };
  }

  // 未闭合且宿主组装不出来的块 -> 不降级（assembler.js:106 会 throw）。
  if (hasUnknownOpenBlock(state)) {
    let unknownFailure = null;
    try {
      unknownFailure = reason.failure ?? null;
    } catch {
      unknownFailure = null;
    }
    return { action: "pass", why: "open-unknown-block", failure: unknownFailure };
  }

  let failure = null;
  try {
    failure = reason.failure ?? null;
  } catch {
    failure = null;
  }
  return { action: "convert", why: "error-with-content", failure };
}

/** 合成一个正常收尾的 finish chunk（新对象，宿主可直接消费）。 */
export function stopFinish() {
  return { type: "finish", reason: { kind: "stop" } };
}

/**
 * 把思考尾段抢救成正文块（**可选**，默认关闭，见 DEFAULTS.guardSalvage）。
 *
 * 为什么需要：上游断流时最常见的终态是"思考完整、正文零字"（事故现场就是这样）。
 * 只把 error 降级成 stop，能让回合不报错、思考不丢，但 agent-loop 拿到的仍然是一轮
 * "没有正文也没有工具调用"的回复 —— 对用户来说等于"它想完了就没了"。
 *
 * 协议依据：正文块 = block-start{blockType:"text"} -> text-delta{text} -> block-end{block:{type:"text",text}}
 *   （dsh-zh-thinking test/gate.test.mjs:76-78 用的是同一套 chunk 形状，宿主能吃）。
 * block-end 的 block 字段 shape 不再是推断，已在宿主源码核实：
 *   assembler.js:64-71 直接采用 `partial.block = chunk.block`；assemble() 的 text 分支
 *   产出 `{ type: "text", text }`（assembler.js:98）—— 与这里给出的形状逐字段一致。
 *   所以 v0.3.2 起这个开关默认开启（DEFAULTS.guardSalvage = true）。
 *
 * @param {object} state
 * @param {object} [opts] { maxChars }
 * @returns {object[]} 要按顺序 yield 在 finish 之前的 chunk
 */
export function salvageChunks(state, opts = {}) {
  const maxChars = Number.isFinite(opts.maxChars) ? opts.maxChars : 3000;
  let text = "";
  try {
    text =
      typeof state?.reasoningTail === "string" ? repairMarkdownTail(tailOf(state.reasoningTail, maxChars)) : "";
  } catch {
    text = "";
  }
  if (!text) return [];
  const index = (typeof state.maxIndex === "number" ? state.maxIndex : 0) + 1;
  return [
    { type: "block-start", index, blockType: "text" },
    { type: "text-delta", index, text },
    { type: "block-end", index, block: { type: "text", text } },
  ];
}

/**
 * 按码点安全截断：不要把代理对（emoji / 扩展汉字）劈成半个。
 * 传进来的 text 已经是 JS 字符串（UTF-16），一个代理对占两个码元；
 * 若切点落在高位代理之后，向前退一格。
 */
export function cutByCodePoint(text, maxChars) {
  const value = typeof text === "string" ? text : "";
  const max = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (max <= 0 || value.length <= max) return value;
  let end = max;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
      continue;
    }
    break;
  }
  return value.slice(0, end);
}

/**
 * 把一段续写文本转成一个完整的正文块：block-start / text-delta / block-end。
 * 形状与 salvageChunks 完全一致（宿主 assembler.js:64-71 直接采用 chunk.block）。
 *
 * 与 salvageChunks 的区别（为什么不能合并）：salvage 是把**思考尾段**冒充正文，
 * 续写是上游断流后**重新请求得到的真正正文**。两者语义不同，混用会让用户看到
 * 两段口径不一致的文字，所以只在续写失败时才回退到 salvage。
 */
export function continuationChunks(state, text, opts = {}) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return [];
  const piece = cutByCodePoint(raw, opts.maxChars);
  if (!piece) return [];
  const index = (typeof state.maxIndex === "number" ? state.maxIndex : 0) + 1;
  return [
    { type: "block-start", index, blockType: "text" },
    { type: "text-delta", index, text: piece },
    { type: "block-end", index, block: { type: "text", text: piece } },
  ];
}

/**
 * 调用注入的续写器并把结果转成块。
 *
 * 本层不自己发请求：guard.js 是纯逻辑模块，发请求需要宿主 ctx（llm.stream），
 * 那属于 index.js 的职责。这样分层的好处是单测可以完全离线跑（注入一个假回调即可）。
 *
 * 不续写的两种情况：
 *   - 本流已经有工具调用：再续一段正文会和"模型本来要调工具"的意图打架，宿主拿到
 *     正文+半截工具调用只会更乱；
 *   - 回调不存在或抛错：fail-open，回退到 salvage。
 */
async function awaitedContinuation(config, state, failure, emit) {
  const fn = config.continueText;
  if (typeof fn !== "function") return [];
  if (state.toolCalls > 0) return [];
  let text = "";
  try {
    text = String((await fn({ state, failure })) ?? "");
  } catch (error) {
    emit({ kind: "guard-continue-error", error: String(error?.message ?? error).slice(0, 200) });
    return [];
  }
  const chunks = continuationChunks(state, text, { maxChars: config.continueChars });
  if (chunks.length > 0) {
    state.continued += 1;
    emit({ kind: "guard-continue", chars: text.length, pieces: chunks.length });
  }
  return chunks;
}

/**
 * 包装一个 LLM chunk 流。
 *
 * @param {AsyncIterable|Iterable} source 宿主原流
 * @param {object} opts
 * @param {object} [opts.state]  createGuardState() 的结果
 * @param {object} [opts.config] { guard, convertError }
 * @param {(event:object)=>void} [opts.onEvent] 事件回调（写 .state/events.jsonl）
 * @returns {AsyncGenerator}
 */
export async function* guardStream(source, opts = {}) {
  const state = opts.state ?? createGuardState();
  const config = opts.config ?? {};
  const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  const emit = (event) => {
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch {
      /* fail-open */
    }
  };

  if (iterableKind(source) === "none") return;

  try {
    for await (const chunk of source) {
      let type = "";
      try {
        type = chunk && typeof chunk === "object" && typeof chunk.type === "string" ? chunk.type : "";
      } catch {
        type = "";
      }

      if (type === "finish") {
        const decision = decideFinish(chunk.reason, state, {
          guard: config.guard,
          convertError: config.convertError,
        });
        if (decision.action === "convert") {
          state.converted += 1;
          state.lastFailure = decision.failure;
          // 续写必须先于 stopFinish 完成：块必须在 finish 之前出现，宿主才会把它组装进本轮消息。
          const contChunks = await awaitedContinuation(config, state, decision.failure, emit);
          // 只有"确实没有正文、也没有工具调用"时才抢救 —— 否则会把正文再写一遍。
          const canSalvage = config.salvage === true && state.textChars === 0 && state.toolCalls === 0;
          const salvaged = contChunks.length > 0 ? [] : canSalvage ? salvageChunks(state, { maxChars: config.salvageChars }) : [];
          emit({
            kind: "guard-convert",
            why: decision.why,
            code: decision.failure?.code ?? "",
            message: String(decision.failure?.message ?? "").slice(0, 300),
            reasoning: state.reasoningChars,
            text: state.textChars,
            tools: state.toolCalls,
            blocks: state.blocks,
            salvaged: salvaged.length > 0,
          });
          for (const piece of contChunks) yield piece;
          if (salvaged.length > 0) {
            state.salvaged += 1;
            for (const piece of salvaged) yield piece;
          }
          yield stopFinish();
          continue;
        }
        if (decision.why === "open-tool-call") {
          emit({
            kind: "guard-open-tool-call",
            code: decision.failure?.code ?? "",
            open: state.openKinds.size,
            tools: state.toolCalls,
          });
        }
        if (decision.why === "open-unknown-block") {
          const kinds = [];
          for (const kind of state.openKinds.values()) kinds.push(kind || "?");
          emit({
            kind: "guard-open-unknown-block",
            code: decision.failure?.code ?? "",
            open: state.openKinds.size,
            kinds: kinds.slice(0, 8),
          });
        }
        if (decision.why === "empty-error") {
          // 真空失败（零内容）**故意**原样放行，不在客户端重发。
          // 理由（第 4 项 retry 路径的结论）：
          //   ① 宿主的 llm 层已经有重试策略，客户端再重发会变成双重消耗（同一失败被计费两次）；
          //   ② 客户端伪造一次重试成功，等于把「上游确实不可用」写成「成功」，那才是破坏闭环；
          //   ③ 本层的职责是「已经有内容时别把它判成失败」，没有内容就没有可救的东西。
          // 能做的只有把原因记全，让人能判断该不该换上游 —— 所以这里补 message。
          emit({
            kind: "guard-empty-error",
            code: decision.failure?.code ?? chunk.reason?.failure?.code ?? "",
            message: String(decision.failure?.message ?? "").slice(0, 200),
            blocks: state.blocks,
          });
        }
        yield chunk;
        continue;
      }

      try {
        observeChunk(chunk, state);
      } catch (error) {
        // 以前这里静默吞掉，导致"状态没更新"这类 bug 完全看不见（本次就踩过）。
        state.observeErrors += 1;
        emit({ kind: "guard-observe-error", type, error: String(error?.message ?? error).slice(0, 200) });
      }
      yield chunk;
    }
  } catch (error) {
    // 流内异常：有内容就降级收尾，没内容就原样抛出（交给宿主的重试策略）。
    if (hasContent(state)) {
      state.synthesized += 1;
      // 续写必须先于 stopFinish 完成（同 convert 分支）。
      const contChunks = await awaitedContinuation(config, state, null, emit);
      const canSalvage = config.salvage === true && state.textChars === 0 && state.toolCalls === 0;
      const salvaged = contChunks.length > 0 ? [] : canSalvage ? salvageChunks(state, { maxChars: config.salvageChars }) : [];
      if (salvaged.length > 0) state.salvaged += 1;
      emit({
        kind: "guard-synth",
        reason: "stream-throw",
        error: String(error?.message ?? error).slice(0, 300),
        reasoning: state.reasoningChars,
        text: state.textChars,
        tools: state.toolCalls,
        salvaged: salvaged.length > 0,
      });
      for (const piece of contChunks) yield piece;
      for (const piece of salvaged) yield piece;
      yield stopFinish();
      return;
    }
    throw error;
  }
}

/** 一次性的"流描述"：给日志/面板用，避免各处自己数。 */
export function describeStream(state) {
  return {
    reasoning: state.reasoningChars,
    text: state.textChars,
    tools: state.toolCalls,
    blocks: state.blocks,
    converted: state.converted,
    synthesized: state.synthesized,
    salvaged: state.salvaged,
    continued: state.continued,
    reasoningTail: state.reasoningTail.length,
    openBlocks: state.openKinds.size,
  };
}
