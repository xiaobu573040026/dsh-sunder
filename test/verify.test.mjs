/**
 * verify 判据的回归测试。
 *
 * 这一组守的是一个具体事故：插件连续 35 次请求全部抛
 * `cannot get property "llm" without inject`，被 fail-open 吞掉，
 * verify 六项全绿、面板一片祥和，实际一次都没注入。
 * 教训不是「修好那个 bug」，而是「装载和干活必须分开判」。
 *
 * 所以这里的每一条都在问同一件事：**这个判据会不会在该红的时候不红。**
 */

import test from "node:test";
import assert from "node:assert/strict";
import { buildChecks } from "../lib/api.js";

const base = {
  registered: { section: true, stream: true, api: true, command: true, sectionOrder: 1000000 },
  stats: { injects: 0, injected: 0, already: 0, cloneFallback: 0, sideSkipped: 0, errors: 0, lastError: "" },
  cfg: { enabled: true },
  stableBytes: 1884,
  hasApplyEvent: true,
  hasSectionEvent: true,
};

const find = (checks, keyword) => checks.find((c) => c.name.includes(keyword));

test("七项判据齐全，且全部通过", () => {
  const checks = buildChecks(base);
  assert.equal(checks.length, 7);
  assert.deepEqual(
    checks.map((c) => c.ok),
    [true, true, true, true, true, true, true],
  );
});

test("还没请求经过时，空转判据不能误报（injects=0 放行为真）", () => {
  const checks = buildChecks({ ...base, stats: { ...base.stats, injects: 0 } });
  const c = find(checks, "注入真的在生效");
  assert.equal(c.ok, true, "injects=0 说明还没轮到判，不能判红");
  assert.match(c.detail, /还没有请求经过/);
});

test("事故复现：拦截 35 次、0 次生效、有 lastError → 必须判红并报出原文", () => {
  const checks = buildChecks({
    ...base,
    stats: {
      ...base.stats,
      injects: 35,
      injected: 0,
      already: 0,
      cloneFallback: 0,
      errors: 35,
      lastError: 'cannot get property "llm" without inject',
    },
  });
  const c = find(checks, "注入真的在生效");
  assert.equal(c.ok, false, "钩子装上了但一次没干活，必须红");
  assert.match(c.detail, /拦截 35 次但一次都没生效/);
  assert.match(c.detail, /cannot get property/);
});

test("就地改写成功 → 判绿", () => {
  const checks = buildChecks({ ...base, stats: { ...base.stats, injects: 10, injected: 10 } });
  const c = find(checks, "注入真的在生效");
  assert.equal(c.ok, true);
  assert.match(c.detail, /生效 10 次/);
});

test("幂等命中也算干活（文本已在，无需重复追加）", () => {
  const checks = buildChecks({ ...base, stats: { ...base.stats, injects: 8, already: 8 } });
  assert.equal(find(checks, "注入真的在生效").ok, true);
});

test("克隆重发算干活（冻结对象走了兜底路径）", () => {
  const checks = buildChecks({ ...base, stats: { ...base.stats, injects: 4, cloneFallback: 4 } });
  assert.equal(find(checks, "注入真的在生效").ok, true);
});

test("钩子没装载时单独判红，不依赖空转判据", () => {
  const checks = buildChecks({
    ...base,
    registered: { ...base.registered, stream: false },
    stats: { ...base.stats, injects: 0 },
  });
  assert.equal(find(checks, "请求钩子已装载").ok, false);
});

test("证据链缺失判红", () => {
  const checks = buildChecks({ ...base, hasApplyEvent: false, hasSectionEvent: false });
  assert.equal(find(checks, "证据链存在").ok, false);
});

test("空配置不抛（所有字段都有默认值）", () => {
  const checks = buildChecks();
  assert.equal(checks.length, 7);
  assert.equal(find(checks, "政策段非空").ok, false);
  assert.equal(find(checks, "插件已启用").ok, false);
});

test("部分失败（3 次侥幸成功但 99% 抛异常）必须判红 —— 实测出现过的最危险形态", () => {
  // 真实数据：injects=298 / injected=3 / errors=295。
  // 只判「一次都没生效」会放它绿灯通过，而那时面板看起来一切正常。
  const checks = buildChecks({
    ...base,
    stats: {
      ...base.stats,
      injects: 298,
      injected: 3,
      already: 0,
      cloneFallback: 0,
      errors: 295,
      lastError: 'cannot get property "llm" without inject',
    },
  });
  const item = find(checks, "注入真的在生效");
  assert.equal(item.ok, false, "失败率 99% 不能因为 3 次成功就判绿");
  assert.match(item.detail, /异常 295 次/);
  assert.match(item.detail, /without inject/);
});

test("样本太少时不因失败率判红，但「一次都没生效」照红", () => {
  const few = buildChecks({
    ...base,
    stats: { ...base.stats, injects: 5, injected: 1, errors: 4 },
  });
  assert.equal(find(few, "注入真的在生效").ok, true, "5 次里 1 次成功，样本不足不下结论");

  const none = buildChecks({
    ...base,
    stats: { ...base.stats, injects: 5, injected: 0, errors: 5 },
  });
  assert.equal(find(none, "注入真的在生效").ok, false, "一次都没生效，样本再少也是红");
});
