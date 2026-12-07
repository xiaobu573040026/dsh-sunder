import test from "node:test";
import assert from "node:assert/strict";
import {
  buildContinuationRequest,
  collectContinuation,
  continuationInstruction,
} from "../lib/index.js";
import {
  continuationChunks,
  createGuardState,
  cutByCodePoint,
  guardStream,
  observeChunk,
} from "../lib/guard.js";

async function collect(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

/** 事故现场：思考完整、正文零字、finish=error。 */
function incidentSeq(reasoning = "我需要在响应里给出结论。") {
  return [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: reasoning },
    { type: "block-end", index: 0, block: { type: "reasoning", text: reasoning } },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR", message: "Provider finish_reason: error" } } },
  ];
}

// ------------------------------------------------------------ 码点安全截断

test("cutByCodePoint 不把代理对劈成半个", () => {
  const emoji = "\u{1F600}\u{1F600}"; // 4 个码元
  assert.equal(emoji.length, 4);
  assert.equal(cutByCodePoint(emoji, 1), "", "切在高位代理之后必须退到 0");
  assert.equal(cutByCodePoint(emoji, 3), "\u{1F600}", "退一格后正好是一个完整码点");
  assert.equal(cutByCodePoint("abcdef", 3), "abc");
  assert.equal(cutByCodePoint("abc", 0), "abc", "非正上限视为不截断");
  assert.equal(cutByCodePoint(null, 3), "");
});

// ------------------------------------------------------------ 续写块形状

test("continuationChunks 产出宿主可组装的 3 块，index 接在 maxIndex 之后", () => {
  const state = createGuardState();
  state.maxIndex = 4;
  const chunks = continuationChunks(state, "  续写正文  ");
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((c) => c.type), ["block-start", "text-delta", "block-end"]);
  assert.equal(chunks[0].index, 5);
  assert.equal(chunks[0].blockType, "text");
  assert.equal(chunks[1].text, "续写正文");
  assert.deepEqual(chunks[2].block, { type: "text", text: "续写正文" });
});

test("continuationChunks 空文本不产块", () => {
  const state = createGuardState();
  assert.deepEqual(continuationChunks(state, ""), []);
  assert.deepEqual(continuationChunks(state, "   "), []);
  assert.deepEqual(continuationChunks(state, null), []);
});

test("continuationChunks 按 maxChars 截断且不劈代理对", () => {
  const state = createGuardState();
  // maxChars=1 落在代理对中间 -> 退到 0 -> 没有可产出的内容，整个块都不产（而不是产一个空正文块）
  assert.deepEqual(continuationChunks(state, "\u{1F600}abc", { maxChars: 1 }), []);
  const chunks = continuationChunks(state, "\u{1F600}abc", { maxChars: 2 });
  assert.equal(chunks[1].text, "\u{1F600}");
  assert.ok(!chunks[1].text.includes("\uFFFD"));
});

// ------------------------------------------------------------ 流级：续写替代码 salvage

test("续写成功时：正文块接在 finish 之前，且不再用思考尾段冒充正文", async () => {
  const state = createGuardState();
  const events = [];
  let calls = 0;
  const got = await collect(
    guardStream(incidentSeq(), {
      state,
      config: {
        guard: true,
        convertError: true,
        salvage: true,
        salvageChars: 3000,
        continueChars: 3000,
        continueText: async () => {
          calls += 1;
          return "这是续写出来的正文。";
        },
      },
      onEvent: (e) => events.push(e),
    }),
  );
  assert.equal(calls, 1);
  assert.equal(state.continued, 1);
  assert.equal(state.salvaged, 0, "续写成功时不许再 salvage");
  const texts = got.filter((c) => c.type === "block-end" && c.block?.type === "text").map((c) => c.block.text);
  assert.deepEqual(texts, ["这是续写出来的正文。"]);
  assert.equal(got.at(-1).reason.kind, "stop", "finish 仍然必须是 stop，且排在续写块之后");
  assert.equal(got.at(-2).type, "block-end");
  assert.ok(events.some((e) => e.kind === "guard-continue"));
});

test("续写回调抛错：回退到 salvage，正文来自思考尾段", async () => {
  const state = createGuardState();
  const got = await collect(
    guardStream(incidentSeq("最后的结论是：这条路可行。"), {
      state,
      config: {
        guard: true,
        convertError: true,
        salvage: true,
        salvageChars: 3000,
        continueText: async () => {
          throw new Error("sunder-continue-timeout");
        },
      },
    }),
  );
  assert.equal(state.continued, 0);
  assert.equal(state.salvaged, 1);
  const texts = got.filter((c) => c.type === "block-end" && c.block?.type === "text").map((c) => c.block.text);
  assert.deepEqual(texts, ["最后的结论是：这条路可行。"]);
  assert.equal(got.at(-1).reason.kind, "stop");
});

test("续写返回空串：同样回退 salvage", async () => {
  const state = createGuardState();
  const got = await collect(
    guardStream(incidentSeq(), {
      state,
      config: { salvage: true, continueText: async () => "" },
    }),
  );
  assert.equal(state.continued, 0);
  assert.equal(state.salvaged, 1);
  assert.equal(got.at(-1).reason.kind, "stop");
});

test("本流已有工具调用时不去续写（避免正文与工具意图打架）", async () => {
  const state = createGuardState();
  let calls = 0;
  const seq = [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "block-end", index: 0, block: { type: "tool-call", toolName: "shell", arguments: "{}" } },
    { type: "finish", reason: { kind: "error", failure: { code: "X" } } },
  ];
  const got = await collect(
    guardStream(seq, {
      state,
      config: { continueText: async () => { calls += 1; return "不该出现"; } },
    }),
  );
  assert.equal(calls, 0);
  assert.equal(state.continued, 0);
  assert.equal(got.at(-1).reason.kind, "stop");
});

test("流中途抛错也能续写", async () => {
  const state = createGuardState();
  async function* broken() {
    yield { type: "block-start", index: 0, blockType: "reasoning" };
    yield { type: "reasoning-delta", index: 0, text: "想到一半" };
    throw new Error("socket hang up");
  }
  const got = await collect(
    guardStream(broken(), {
      state,
      config: { salvage: true, continueText: async () => "断流后的正文" },
    }),
  );
  assert.equal(state.synthesized, 1);
  assert.equal(state.continued, 1);
  const texts = got.filter((c) => c.type === "block-end" && c.block?.type === "text").map((c) => c.block.text);
  assert.deepEqual(texts, ["断流后的正文"]);
  assert.equal(got.at(-1).reason.kind, "stop");
});

// ------------------------------------------------------------ 请求构造

test("buildContinuationRequest 追加一条 user 消息、追加协议段、带 SKIP，且不改原对象", () => {
  const options = {
    provider: "deepseek",
    model: "x",
    system: "原始 system",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
  };
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "reasoning", text: "我的思路" } }, state);
  const req = buildContinuationRequest(options, { guardContinueReasoningTail: 2000 }, state);
  assert.equal(req.messages.length, 2);
  assert.equal(options.messages.length, 1, "原 messages 不许被改");
  assert.equal(req.messages[1].role, "user");
  assert.equal(req.messages[1].content[0].type, "text");
  assert.ok(req.messages[1].content[0].text.includes("我的思路"), "续写指令要带上思考尾段");
  assert.ok(req.system.startsWith("原始 system"));
  assert.ok(req.system.includes("断点续写"));
  assert.equal(req.provider, "deepseek");
  assert.equal(req.model, "x");
  assert.equal(Object.getOwnPropertySymbols(req).some((s) => String(s).includes("dsh-sunder.re-entry")), true);
});

test("continuationInstruction 在没有思考尾段时也能给出可用指令", () => {
  const text = continuationInstruction(createGuardState(), {});
  assert.ok(text.includes("续写"));
  assert.ok(text.includes("不要重复已有内容"));
  assert.ok(!text.includes("<<<"), "没有尾段就不要出现空引用块");
});

// ------------------------------------------------------------ 收流

test("collectContinuation：delta 与 block-end 重复只算一次，finish 即停", async () => {
  async function* stream() {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "前半" };
    yield { type: "text-delta", index: 0, text: "后半" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "前半后半" } };
    yield { type: "finish", reason: { kind: "stop" } };
    yield { type: "text-delta", index: 0, text: "finish 之后的不该要" };
  }
  const text = await collectContinuation(stream(), { maxChars: 3000, deadline: Date.now() + 5000 });
  assert.equal(text, "前半后半");
});

test("collectContinuation：没有 delta 时用 block-end 全文兜底", async () => {
  async function* stream() {
    yield { type: "block-end", index: 0, block: { type: "text", text: "整段正文" } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
  const text = await collectContinuation(stream(), { maxChars: 3000, deadline: Date.now() + 5000 });
  assert.equal(text, "整段正文");
});

test("collectContinuation：超时且零内容时抛错；有部分内容则返回部分", async () => {
  async function* silent() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    yield { type: "text-delta", text: "太晚了" };
  }
  await assert.rejects(
    () => collectContinuation(silent(), { maxChars: 100, deadline: Date.now() + 50 }),
    /sunder-continue-timeout/,
  );

  async function* partial() {
    yield { type: "text-delta", text: "已经拿到的部分" };
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const text = await collectContinuation(partial(), { maxChars: 100, deadline: Date.now() + 50 });
  assert.equal(text, "已经拿到的部分");
});
