import test from "node:test";
import assert from "node:assert/strict";
import {
  createGuardState,
  decideFinish,
  describeStream,
  guardStream,
  hasContent,
  hasOpenToolCall,
  hasUnknownOpenBlock,
  observeChunk,
  stopFinish,
} from "../lib/guard.js";

async function collect(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

/** 复刻宿主真实形态：字段是 getter，JSON.stringify 会得到 {}。 */
function getterChunk(type, extra = {}) {
  const target = {};
  for (const [key, value] of Object.entries({ type, ...extra })) {
    Object.defineProperty(target, key, { get: () => value, enumerable: false, configurable: true });
  }
  return target;
}

/** 事故现场的最小复刻：思考完整、正文为零、finish=error。 */
function incidentSeq() {
  return [
    { type: "block-start", index: 0, blockType: "reasoning" },
    getterChunk("reasoning-delta", { text: "我需要继续推进 O-009：先确认宿主 chunk 形态。" }),
    { type: "block-end", index: 0, block: { type: "reasoning", text: "我需要继续推进 O-009：先确认宿主 chunk 形态。" } },
    { type: "usage", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    { type: "finish", reason: { kind: "error", failure: { message: "Provider finish_reason: error", code: "PI_AI_ERROR" } } },
  ];
}

// ---------------------------------------------------------------- 判定层

test("零内容 + error：原样放行（真空失败不伪装成功）", () => {
  const state = createGuardState();
  const d = decideFinish({ kind: "error", failure: { code: "PI_AI_ERROR" } }, state, { guard: true, convertError: true });
  assert.equal(d.action, "pass");
  assert.equal(d.why, "empty-error");
});

test("有 reasoning + error：降级成 stop", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "reasoning", text: "12345" } }, state);
  assert.equal(hasContent(state), true);
  const d = decideFinish({ kind: "error", failure: { code: "PI_AI_ERROR", message: "x" } }, state, { guard: true, convertError: true });
  assert.equal(d.action, "convert");
  assert.equal(d.failure.code, "PI_AI_ERROR");
});

test("有正文 + error：降级成 stop", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "text", text: "正文" } }, state);
  assert.equal(decideFinish({ kind: "error" }, state, {}).action, "convert");
});

test("有 tool-call + error：降级成 stop", () => {
  const state = createGuardState();
  observeChunk({ type: "block-start", blockType: "tool-call" }, state);
  assert.equal(state.toolCalls, 1);
  assert.equal(decideFinish({ kind: "error" }, state, {}).action, "convert");
});

test("kind 不是 error 一律放行", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "text", text: "正文" } }, state);
  for (const kind of ["stop", "length", "tool-calls", ""]) {
    assert.equal(decideFinish({ kind }, state, {}).action, "pass", `kind=${kind}`);
  }
});

test("开关关闭时一律放行", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "text", text: "正文" } }, state);
  assert.equal(decideFinish({ kind: "error" }, state, { guard: false }).action, "pass");
  assert.equal(decideFinish({ kind: "error" }, state, { convertError: false }).action, "pass");
});

test("reason 缺失或畸形不抛错", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "text", text: "正文" } }, state);
  for (const reason of [null, undefined, {}, 0, "error"]) {
    assert.doesNotThrow(() => decideFinish(reason, state, {}));
    assert.equal(decideFinish(reason, state, {}).action, "pass");
  }
});

test("stopFinish 是新的 finish 对象", () => {
  const f = stopFinish();
  assert.deepEqual(f, { type: "finish", reason: { kind: "stop" } });
});

// ---------------------------------------------------------------- 端到端

test("事故现场：思考保留 + 终态改成 stop", async () => {
  const seq = incidentSeq();
  const events = [];
  const state = createGuardState();
  const got = await collect(guardStream(seq, { state, config: { guard: true, convertError: true }, onEvent: (e) => events.push(e) }));

  assert.equal(got.length, seq.length, "chunk 数量必须一致：只替换终态，不吞内容");
  // 前 4 个 chunk 必须是原对象引用（字段是 getter，复制会变 {}）
  for (let i = 0; i < 4; i += 1) assert.equal(got[i], seq[i], `第 ${i} 个 chunk 被换成了新对象`);
  assert.equal(got[4].type, "finish");
  assert.deepEqual(got[4].reason, { kind: "stop" });
  assert.equal(state.converted, 1);
  assert.equal(events.filter((e) => e.kind === "guard-convert").length, 1);
  assert.equal(events[0].code, "PI_AI_ERROR");
  assert.equal(state.reasoningChars, "我需要继续推进 O-009：先确认宿主 chunk 形态。".length);
});

test("getter chunk 透传后仍可读（不许 {} 化）", async () => {
  const chunk = getterChunk("reasoning-delta", { text: "abc" });
  assert.deepEqual(JSON.parse(JSON.stringify(chunk)), {}, "前提：该形态序列化后就是 {}");
  const got = await collect(guardStream([chunk, { type: "finish", reason: { kind: "stop" } }], {}));
  assert.equal(got[0], chunk);
  assert.equal(got[0].text, "abc");
  assert.equal(got[0].type, "reasoning-delta");
});

test("零内容失败：finish 原样透传，不算降级", async () => {
  const seq = [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR" } } },
  ];
  const events = [];
  const state = createGuardState();
  const got = await collect(guardStream(seq, { state, onEvent: (e) => events.push(e) }));
  assert.equal(got[1], seq[1], "真空失败必须交回宿主，由它自己的重试策略处理");
  assert.equal(state.converted, 0);
  assert.equal(events[0].kind, "guard-empty-error");
});

test("流中途抛错但有内容：合成 stop 收尾，不把内容丢掉", async () => {
  async function* source() {
    yield { type: "block-end", block: { type: "text", text: "半截正文" } };
    throw new Error("upstream exploded");
  }
  const events = [];
  const state = createGuardState();
  const got = await collect(guardStream(source(), { state, onEvent: (e) => events.push(e) }));
  assert.equal(got.length, 2);
  assert.deepEqual(got[1].reason, { kind: "stop" });
  assert.equal(state.synthesized, 1);
  assert.equal(events[0].kind, "guard-synth");
  assert.match(events[0].error, /upstream exploded/);
});

test("流中途抛错且无内容：原样抛出（fail-open，不伪造成功）", async () => {
  async function* source() {
    throw new Error("boom");
  }
  const state = createGuardState();
  await assert.rejects(() => collect(guardStream(source(), { state })), /boom/);
  assert.equal(state.synthesized, 0);
});

test("非流输入不炸（宿主 API 变化的兜底）", async () => {
  const state = createGuardState();
  assert.deepEqual(await collect(guardStream(null, { state })), []);
  assert.deepEqual(await collect(guardStream(undefined, { state })), []);
});

test("onEvent 自己抛错也不影响流", async () => {
  const seq = incidentSeq();
  const got = await collect(
    guardStream(seq, {
      onEvent: () => {
        throw new Error("sink down");
      },
    }),
  );
  assert.equal(got.length, 5);
  assert.deepEqual(got[4].reason, { kind: "stop" });
});

// ------------------------------------------------- 内容抢救（guardSalvage）

function reasoningOnlySeq(text) {
  return [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "reasoning", text } },
    { type: "usage", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR", message: "Provider finish_reason: error" } } },
  ];
}

test("抢救默认关闭：只有思考的流仍然只有思考（开关必须显式打开）", async () => {
  const state = createGuardState();
  const got = await collect(guardStream(reasoningOnlySeq("我想了一半"), { state, config: { guard: true, convertError: true } }));
  assert.equal(got.length, 5, "默认不追加任何块");
  assert.deepEqual(got[4].reason, { kind: "stop" });
  assert.equal(state.salvaged, 0);
});

test("抢救开启：思考尾段变成正文块，排在 finish 之前且 index 递增", async () => {
  const state = createGuardState();
  const events = [];
  const got = await collect(guardStream(reasoningOnlySeq("我想了一半，结论是这样做"), {
    state,
    config: { guard: true, convertError: true, salvage: true },
    onEvent: (e) => events.push(e),
  }));
  assert.equal(got.length, 8, "5 个原始 chunk + 3 个抢救块（原 finish 被替换）");
  assert.equal(got[4].type, "block-start");
  assert.equal(got[4].blockType, "text");
  assert.equal(got[4].index, 1, "编号必须接在已有最大 index 之后");
  assert.equal(got[5].type, "text-delta");
  assert.equal(got[5].text, "我想了一半，结论是这样做");
  assert.equal(got[6].type, "block-end");
  assert.equal(got[6].block.type, "text");
  assert.deepEqual(got[7].reason, { kind: "stop" });
  assert.equal(state.salvaged, 1);
  assert.equal(events[0].salvaged, true);
});

test("抢救开启但已有正文：绝不重复写一遍", async () => {
  const seq = [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: "思考" },
    { type: "block-end", index: 0, block: { type: "reasoning", text: "思考" } },
    { type: "block-start", index: 1, blockType: "text" },
    { type: "text-delta", index: 1, text: "正文已经有了" },
    { type: "block-end", index: 1, block: { type: "text", text: "正文已经有了" } },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR" } } },
  ];
  const state = createGuardState();
  const got = await collect(guardStream(seq, { state, config: { guard: true, convertError: true, salvage: true } }));
  assert.equal(got.length, 7, "只把终态换成 stop，不追加块");
  assert.deepEqual(got[6].reason, { kind: "stop" });
  assert.equal(state.salvaged, 0);
  assert.equal(state.textChars, "正文已经有了".length);
});

test("抢救有长度上限：只取思考尾段", async () => {
  const long = "A".repeat(5000) + "TAIL";
  const state = createGuardState();
  const got = await collect(guardStream(reasoningOnlySeq(long), {
    state,
    config: { guard: true, convertError: true, salvage: true, salvageChars: 100 },
  }));
  const delta = got.find((c) => c.type === "text-delta");
  assert.equal(delta.text.length, 100);
  assert.ok(delta.text.endsWith("TAIL"), "必须是最尾部，不是开头");
});


test("工具调用没闭合时不许降级：半截参数必须交回宿主重试", async () => {
  const state = createGuardState();
  const stream = [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: "我要先读一下文件再改。" },
    { type: "block-end", index: 0, block: { type: "reasoning", text: "我要先读一下文件再改。" } },
    { type: "block-start", index: 1, blockType: "tool-call" },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR" } } },
  ];
  const got = await collect(guardStream(stream, { state }));
  assert.equal(got.at(-1).reason.kind, "error", "未闭合工具调用不能被伪装成正常收尾");
  assert.equal(state.converted, 0);
  assert.equal(state.openKinds.size, 1);
});

test("工具调用闭合后就可以降级（闭合是唯一判据）", async () => {
  const state = createGuardState();
  const stream = [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: "先看文件。" },
    { type: "block-end", index: 0, block: { type: "reasoning", text: "先看文件。" } },
    { type: "block-start", index: 1, blockType: "tool-call" },
    { type: "block-end", index: 1, block: { type: "tool-call" } },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR" } } },
  ];
  const got = await collect(guardStream(stream, { state }));
  assert.equal(got.at(-1).reason.kind, "stop");
  assert.equal(state.converted, 1);
  assert.equal(state.openKinds.size, 0);
});
test("describeStream 汇总", () => {
  const state = createGuardState();
  observeChunk({ type: "block-end", block: { type: "reasoning", text: "abcd" } }, state);
  observeChunk({ type: "block-end", block: { type: "text", text: "ef" } }, state);
  observeChunk({ type: "block-start", blockType: "tool-call" }, state);
  const d = describeStream(state);
  assert.equal(d.reasoning, 4);
  assert.equal(d.text, 2);
  assert.equal(d.tools, 1);
  assert.equal(d.salvaged, 0);
});

test("未知块类型没闭合 -> open-unknown-block（宿主 assembler.js:106 会 throw）", () => {
  const state = createGuardState();
  observeChunk({ type: "block-start", index: 0, blockType: "reasoning" }, state);
  observeChunk({ type: "reasoning-delta", index: 0, text: "abc" }, state);
  observeChunk({ type: "block-start", index: 1, blockType: "" }, state);
  assert.equal(hasOpenToolCall(state), false, "空类型不是 tool-call");
  assert.equal(hasUnknownOpenBlock(state), true);
  const d = decideFinish({ kind: "error", failure: { code: "X" } }, state, {});
  assert.equal(d.action, "pass");
  assert.equal(d.why, "open-unknown-block");
});

test("未知块类型没闭合时，流级也不降级，并发出事件", async () => {
  const state = createGuardState();
  const events = [];
  const stream = [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text: "想想。" },
    { type: "block-end", index: 0, block: { type: "reasoning", text: "想想。" } },
    { type: "block-start", index: 1, blockType: "weird-block" },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR" } } },
  ];
  const got = await collect(guardStream(stream, { state, onEvent: (e) => events.push(e) }));
  assert.equal(got.at(-1).reason.kind, "error");
  assert.equal(state.converted, 0);
  const ev = events.find((e) => e.kind === "guard-open-unknown-block");
  assert.ok(ev, "应当发出 guard-open-unknown-block");
  assert.ok(ev.kinds.includes("weird-block"));
});

test("只有 text/reasoning 未闭合 -> 仍然可以降级（宿主 assemble 得出）", async () => {
  const state = createGuardState();
  const stream = [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text: "写到一半" },
    { type: "finish", reason: { kind: "error", failure: { code: "TIMEOUT" } } },
  ];
  const got = await collect(guardStream(stream, { state }));
  assert.equal(got.at(-1).reason.kind, "stop");
  assert.equal(state.converted, 1);
  assert.equal(state.openKinds.size, 1, "text 块仍未闭合，但宿主能组装");
});
