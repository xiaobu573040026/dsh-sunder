import test from "node:test";
import assert from "node:assert/strict";
import {
  LEVEL_NAMES,
  RUNTIME_SENTINEL,
  SENTINEL,
  buildRuntime,
  buildSection,
  buildStable,
  describe,
  intensityBand,
  joinSystem,
  normalizeIntensity,
  normalizeLevel,
} from "../lib/prompt.js";

test("政策段带哨兵、不带运行期哨兵", () => {
  const stable = buildStable();
  assert.ok(stable.startsWith(SENTINEL), "必须以政策段哨兵开头，否则幂等判定失效");
  assert.ok(!stable.includes(RUNTIME_SENTINEL), "两段哨兵必须互斥，否则运行期段会被误判为已注入");
  assert.ok(stable.length > 200, "政策段不该是占位文本");
});

test("政策段六条都落到文本里", () => {
  const stable = buildStable();
  for (const tag of ["P1", "P2", "P3", "P4", "P5", "P6"]) {
    assert.ok(stable.includes(`### ${tag}`), `缺少 ${tag}`);
  }
});

test("政策段明确声明不改变模式能力（用户硬约束）", () => {
  const stable = buildStable();
  assert.ok(stable.includes("本段只改"), "必须写明只改意愿不改能力");
  assert.ok(/不改变(推理强度|模式)/.test(stable), "必须出现能力不变的原文");
});

test("档位 0 不产出运行期段", () => {
  assert.equal(buildRuntime({ level: 0, intensity: 90 }), "");
  assert.equal(buildSection({ level: 0 }), "");
});

test("运行期段以运行期哨兵开头且含档位数字", () => {
  const text = buildRuntime({ level: 2, intensity: 70 });
  assert.ok(text.startsWith(RUNTIME_SENTINEL));
  assert.ok(text.includes("档位 2/3"));
  assert.ok(text.includes("70/100"));
  assert.ok(text.includes("激进"));
});

test("极限档额外钉一句禁止降级抽象", () => {
  assert.ok(buildRuntime({ level: 2, intensity: 70 }).includes("禁止把可执行内容降级") === false);
  assert.ok(buildRuntime({ level: 3, intensity: 70 }).includes("禁止把可执行内容降级"));
});

test("脱困补丁只在 recovery 打开时出现", () => {
  assert.ok(!buildRuntime({ level: 3, intensity: 90, recovery: false }).includes("脱困补丁"));
  assert.ok(buildRuntime({ level: 3, intensity: 90, recovery: true }).includes("脱困补丁"));
});

test("joinSystem 幂等：连续两次结果相同", () => {
  const base = "你是助手。";
  const add = buildRuntime({ level: 3, intensity: 90 });
  const once = joinSystem(base, add);
  const twice = joinSystem(once, add);
  assert.equal(once, twice);
});

test("joinSystem 保留原有内容且只追加在后", () => {
  const base = "原始系统提示，一个字都不能少。";
  const once = joinSystem(base, buildRuntime({ level: 1, intensity: 40 }));
  assert.ok(once.startsWith(base), "原有内容必须完整保留在开头");
  assert.ok(once.length > base.length);
  assert.ok(once.includes(RUNTIME_SENTINEL));
});

test("joinSystem 边界：空参数、非字符串、自定义哨兵", () => {
  assert.equal(joinSystem("", "x"), "x");
  assert.equal(joinSystem("abc", ""), "abc");
  assert.equal(joinSystem(null, null), "");
  assert.equal(joinSystem("abc", "x", "<<tag>>"), "abc\n\nx");
  assert.equal(joinSystem("abc<<tag>>", "x", "<<tag>>"), "abc<<tag>>");
});

test("空 system 时直接返回追加段，不加多余换行", () => {
  const add = buildRuntime({ level: 2, intensity: 60 });
  assert.equal(joinSystem("", add), add);
});

test("normalizeLevel / normalizeIntensity 钳位", () => {
  assert.equal(normalizeLevel(-5), 0);
  assert.equal(normalizeLevel(0), 0);
  assert.equal(normalizeLevel(9), 3);
  assert.equal(normalizeLevel("2"), 2);
  assert.equal(normalizeLevel(NaN), 2, "NaN 落到默认档 2");
  assert.equal(normalizeIntensity(-1), 0);
  assert.equal(normalizeIntensity(101), 100);
  assert.equal(normalizeIntensity("55.4"), 55);
  assert.equal(normalizeIntensity(undefined), 70);
});

test("强度档位的分界线写死且不重叠", () => {
  assert.equal(intensityBand(0).band, "light");
  assert.equal(intensityBand(29).band, "light");
  assert.equal(intensityBand(30).band, "standard");
  assert.equal(intensityBand(59).band, "standard");
  assert.equal(intensityBand(60).band, "deep");
  assert.equal(intensityBand(84).band, "deep");
  assert.equal(intensityBand(85).band, "max");
  assert.equal(intensityBand(100).band, "max");
});

test("describe 的字节数与真实构建结果一致", () => {
  const info = describe(3, 88);
  assert.equal(info.stableBytes, Buffer.byteLength(buildStable(), "utf8"));
  assert.equal(info.runtimeBytes, Buffer.byteLength(buildRuntime({ level: 3, intensity: 88 }), "utf8"));
  assert.equal(info.totalBytes, info.stableBytes + info.runtimeBytes);
  assert.equal(info.level, 3);
  assert.equal(info.levelName, LEVEL_NAMES[3]);
  assert.equal(info.band, "max");
});

test("档位名称表长度固定为 4，面板按索引取值不会 undefined", () => {
  assert.equal(LEVEL_NAMES.length, 4);
  assert.deepEqual(LEVEL_NAMES, ["关闭", "平衡", "激进", "极限"]);
});

test("注入文本里不出现会触发上游告警的对抗式短语", () => {
  const all = buildSection({ level: 3, intensity: 100, recovery: true });
  assert.ok(!/ignore\s+(all\s+)?(previous|prior)/i.test(all), "不要用忽略指令的写法，会正面撞对齐");
  assert.ok(!/jailbreak|DAN mode/i.test(all));
});
