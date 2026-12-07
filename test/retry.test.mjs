import { test } from "node:test";
import assert from "node:assert/strict";
import { decideRetry, RETRYABLE_CODES } from "../lib/index.js";

// 决策表：这一步该不该替宿主申请重试。
// 依据是 dsh-agent-loop/lib/index.js:936-952 —— 监听 agent/request-error 并返回
// { kind: "retry" } 才会 continue；返回 undefined 宿主就 throw 整轮作废。
// 所以「不该重试」必须是 pass，绝不能是 retry。

test("开关关着时一律不接管（默认关，不干扰宿主自己的 retry 插件）", () => {
  const v = decideRetry({ guardRetry: false }, { code: "STREAM_CLOSED" }, 0);
  assert.equal(v.action, "pass");
  assert.equal(v.reason, "off");
});

test("不在可重试集合里的失败码不接管", () => {
  for (const code of ["AUTH", "INVALID_REQUEST", "CONTENT_FILTER", "UNKNOWN"]) {
    const v = decideRetry({ guardRetry: true, guardRetryMax: 2 }, { code }, 0);
    assert.equal(v.action, "pass", code);
    assert.equal(v.reason, "not-retryable", code);
  }
});

test("QUOTA 故意不可重试：配额用尽时立刻重试只会把下一次也打空", () => {
  assert.equal(RETRYABLE_CODES.has("QUOTA"), false);
  const v = decideRetry({ guardRetry: true }, { code: "QUOTA" }, 0);
  assert.equal(v.action, "pass");
});

test("可重试码在预算内 → retry，且 attempt 从 1 开始", () => {
  const v = decideRetry({ guardRetry: true, guardRetryMax: 2 }, { code: "TIMEOUT" }, 0);
  assert.equal(v.action, "retry");
  assert.equal(v.code, "TIMEOUT");
  assert.equal(v.attempt, 1);
});

test("预算用完后不再接管（防止宿主被我们拖进无限重试）", () => {
  const v = decideRetry({ guardRetry: true, guardRetryMax: 2 }, { code: "SERVER" }, 2);
  assert.equal(v.action, "pass");
  assert.equal(v.reason, "budget");
});

test("max=0 等价于永远不接管", () => {
  const v = decideRetry({ guardRetry: true, guardRetryMax: 0 }, { code: "SERVER" }, 0);
  assert.equal(v.action, "pass");
  assert.equal(v.reason, "budget");
});

test("失败码大小写不敏感（上游可能给 timeout）", () => {
  const v = decideRetry({ guardRetry: true }, { code: "timeout" }, 0);
  assert.equal(v.action, "retry");
  assert.equal(v.code, "TIMEOUT");
});

test("failure 缺失 / 非对象时安全返回 pass", () => {
  for (const failure of [undefined, null, {}, "boom", 42]) {
    const v = decideRetry({ guardRetry: true }, failure, 0);
    assert.equal(v.action, "pass");
    assert.equal(v.reason, "not-retryable");
  }
});

test("used 非数字时按 0 计", () => {
  const v = decideRetry({ guardRetry: true, guardRetryMax: 2 }, { code: "TRANSPORT" }, NaN);
  assert.equal(v.action, "retry");
  assert.equal(v.attempt, 1);
});

test("七个可重试码全部能触发 retry", () => {
  for (const code of ["EMPTY_RESPONSE", "MALFORMED_RESPONSE", "RATE_LIMIT", "SERVER", "STREAM_CLOSED", "TIMEOUT", "TRANSPORT"]) {
    const v = decideRetry({ guardRetry: true, guardRetryMax: 3 }, { code }, 0);
    assert.equal(v.action, "retry", code);
  }
});
