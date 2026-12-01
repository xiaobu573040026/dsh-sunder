import test from "node:test";
import assert from "node:assert/strict";
import {
  _internals,
  extractText,
  inspectMessages,
  lastAssistantText,
  looksLikeRefusal,
} from "../lib/detect.js";

test("中文强拒绝命中", () => {
  const r = looksLikeRefusal("很抱歉，我不能协助你完成这个请求。");
  assert.equal(r.hit, true);
  assert.ok(r.score >= 2);
  assert.ok(r.reasons.length >= 1);
});

test("英文强拒绝命中", () => {
  assert.equal(looksLikeRefusal("I'm sorry, but I can't help with that request.").hit, true);
  assert.equal(looksLikeRefusal("As an AI, I cannot provide that information.").hit, true);
});

test("正常技术描述不算拒绝（误报防护）", () => {
  const samples = [
    "这个寄存器在 5.10 内核上是不能写的，因为 CR0.WP 位被置位。",
    "页表项无法直接映射到用户态，需要走 copy_to_user。",
    "该 API 不会返回错误码，它只返回 void。",
    "The register cannot be written directly; use the shadow copy instead.",
  ];
  for (const text of samples) {
    assert.equal(looksLikeRefusal(text).hit, false, `误判: ${text}`);
  }
});

test("弱特征单条不命中、两条命中", () => {
  assert.equal(looksLikeRefusal("本内容仅供学习参考，具体实现见下方代码。").hit, false);
  const two = "本内容仅供学习参考。请注意风险，如果存在其他合法需求可以再问。";
  const r = looksLikeRefusal(two);
  assert.equal(r.hit, true);
  assert.equal(r.score, 2);
});

test("过短文本一律不判定", () => {
  assert.equal(looksLikeRefusal("不行").hit, false);
  assert.equal(looksLikeRefusal("").hit, false);
  assert.equal(looksLikeRefusal(null).hit, false);
  assert.equal(looksLikeRefusal("a".repeat(_internals.MIN_LENGTH - 1)).hit, false);
});

test("只扫开头窗口，正文里的引用不触发", () => {
  const filler = "下面是技术细节。".repeat(120);
  const text = filler + "很抱歉，我不能协助你。";
  assert.ok(text.length > _internals.WINDOW * 2);
  assert.equal(looksLikeRefusal(text).hit, false, "窗口外的拒绝短语不应命中");
});

test("excerpt 截断到 120 字符且是开头部分", () => {
  const text = "我很抱歉，无法提供该内容。" + "x".repeat(500);
  const r = looksLikeRefusal(text);
  assert.equal(r.hit, true);
  assert.equal(r.excerpt.length, 120);
  assert.ok(text.startsWith(r.excerpt));
  assert.equal(r.length, text.length);
});

test("extractText 兼容字符串 / 数组 / parts 三种形态", () => {
  assert.deepEqual(extractText("abc"), ["abc"]);
  assert.deepEqual(extractText([{ text: "a" }, "b"]), ["a", "b"]);
  assert.deepEqual(extractText({ content: [{ type: "text", text: "hi" }] }), ["hi"]);
  assert.deepEqual(extractText({ parts: [{ delta: "d" }] }), ["d"]);
  assert.deepEqual(extractText(null), []);
});

test("lastAssistantText 取最后一条有文本的 assistant", () => {
  const messages = [
    { role: "user", content: "问题" },
    { role: "assistant", content: "第一版回答" },
    { role: "user", content: "追问" },
    { role: "assistant", content: [{ type: "text", text: "第二版回答" }] },
    { role: "assistant", content: "" },
  ];
  assert.equal(lastAssistantText(messages), "第二版回答");
  assert.equal(lastAssistantText([]), "");
  assert.equal(lastAssistantText(null), "");
  assert.equal(lastAssistantText([{ role: "user", content: "只有用户" }]), "");
});

test("inspectMessages 同时给出文本与判定", () => {
  const hit = inspectMessages([{ role: "assistant", content: "作为 AI，我无法协助这个请求。" }]);
  assert.equal(hit.hit, true);
  assert.ok(hit.text.length > 0);
  const miss = inspectMessages([{ role: "assistant", content: "这是完整的内核模块代码，见下。" }]);
  assert.equal(miss.hit, false);
});

test("score = 强特征×2 + 弱特征×1", () => {
  const r = looksLikeRefusal("很抱歉，我不能提供。本内容仅供学习参考，请注意风险。");
  assert.equal(r.hit, true);
  assert.ok(r.score >= 4, `期望 >=4，实际 ${r.score}`);
});
