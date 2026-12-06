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
          if (text) state.reasoningTail = text.slice(-TAIL_KEEP);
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
          if (text) state.textTail = text.slice(-TAIL_KEEP);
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
        state.reasoningTail = (state.reasoningTail + text).slice(-TAIL_KEEP);
        try {
          if (typeof chunk.index === "number") state.deltaIndexes.add(chunk.index);
        } catch {
          /* ignore */
        }
      } else {
        state.textChars += text.length;
        state.textTail = (state.textTail + text).slice(-TAIL_KEEP);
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
    text = typeof state?.reasoningTail === "string" ? state.reasoningTail.slice(-maxChars).trim() : "";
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
          // 只有"确实没有正文、也没有工具调用"时才抢救 —— 否则会把正文再写一遍。
          const canSalvage = config.salvage === true && state.textChars === 0 && state.toolCalls === 0;
          const salvaged = canSalvage ? salvageChunks(state, { maxChars: config.salvageChars }) : [];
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
          emit({
            kind: "guard-empty-error",
            code: decision.failure?.code ?? chunk.reason?.failure?.code ?? "",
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
      const canSalvage = config.salvage === true && state.textChars === 0 && state.toolCalls === 0;
      const salvaged = canSalvage ? salvageChunks(state, { maxChars: config.salvageChars }) : [];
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
    reasoningTail: state.reasoningTail.length,
    openBlocks: state.openKinds.size,
  };
}
