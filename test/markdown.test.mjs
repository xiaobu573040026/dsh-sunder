import test from "node:test";
import assert from "node:assert/strict";

import { createGuardState, repairMarkdownTail, salvageChunks, tailOf } from "../lib/guard.js";

/** 围栏用码点拼，避免本文件自己被围栏截断。 */
const FENCE = String.fromCharCode(96).repeat(3);

function assertNoLoneSurrogate(text, label) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, label + "：高位代理后必须跟低位代理");
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), label + "：不允许孤立低位代理");
    }
  }
}

test("tailOf：切点落在代理对中间时整对保留", () => {
  const out = tailOf("😀b", 2);
  assert.equal(out, "😀b");
  assertNoLoneSurrogate(out, "tailOf");
});

test("tailOf：短串原样、keep<=0 给空、非字符串给空", () => {
  assert.equal(tailOf("abc", 10), "abc");
  assert.equal(tailOf("abc", 0), "");
  assert.equal(tailOf(null, 3), "");
  assert.equal(tailOf("abcdef", 3), "def");
});

test("repairMarkdownTail：补齐未闭合围栏", () => {
  const out = repairMarkdownTail("结论：先跑测试。\n" + FENCE + "js\nconst a = 1;");
  assert.ok(out.endsWith(FENCE), "结尾应有闭合围栏");
  assert.equal((out.match(new RegExp("^" + FENCE, "gm")) || []).length, 2);
});

test("repairMarkdownTail：已闭合围栏不重复补", () => {
  const input = FENCE + "js\nconst a = 1;\n" + FENCE;
  const out = repairMarkdownTail(input);
  assert.equal((out.match(new RegExp("^" + FENCE, "gm")) || []).length, 2);
  assert.ok(out.endsWith(FENCE));
});

test("repairMarkdownTail：丢掉半句首行", () => {
  const out = repairMarkdownTail("所以这里其实是半句话\n## 小标题\n正文");
  assert.ok(out.startsWith("## 小标题"), "半句首行应被丢掉，实际：" + out);
});

test("repairMarkdownTail：结构首行保留", () => {
  const out = repairMarkdownTail("- 第一项\n- 第二项");
  assert.ok(out.startsWith("- 第一项"));
});

test("salvageChunks：抢救内容围栏闭合且无孤立代理", () => {
  const state = createGuardState();
  state.reasoningTail = FENCE + "js\nlet x = 1;";
  state.maxIndex = 3;
  const chunks = salvageChunks(state, { maxChars: 5000 });
  assert.equal(chunks.length, 3);
  const text = chunks[1].text;
  assert.equal((text.match(new RegExp("^" + FENCE, "gm")) || []).length, 2);
  assertNoLoneSurrogate(text, "salvageChunks");
});

test("salvageChunks：尾部截断不产生半个 emoji", () => {
  const state = createGuardState();
  state.reasoningTail = "x".repeat(10) + "😀";
  const chunks = salvageChunks(state, { maxChars: 1 });
  assert.equal(chunks.length, 3);
  assert.equal(chunks[1].text, "😀");
  assertNoLoneSurrogate(chunks[1].text, "salvage-maxChars1");
});
