import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { apply, loadConfig, saveConfig } from "../lib/index.js";
import { RUNTIME_SENTINEL, SENTINEL } from "../lib/prompt.js";

/**
 * 这一层测的是"宿主真的会看到什么"，不是"函数返回什么"。
 * 用一个最小 ctx 模拟 Cordis 的四个注入点，跑真的 apply()，然后手工触发 llm/stream 监听器。
 * 这是不重启 DSH 也能拿到的最强证据。
 */

const SKIP = Symbol.for("dsh-sunder.re-entry");

function tmpStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sunder-it-"));
  return dir;
}

function makeCtx() {
  const sections = [];
  const listeners = new Map();
  const routes = [];
  const commands = [];
  const llmCalls = [];

  const ctx = {
    logger: { warn() {} },
    on(name, fn) {
      listeners.set(name, fn);
      return () => listeners.delete(name);
    },
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === "function") dispose();
      } catch {
        /* 模拟卸载 */
      }
    },
    llm: {
      stream(options) {
        llmCalls.push(options);
        return (async function* () {
          yield { type: "text-delta", text: "retried" };
        })();
      },
    },
    inject(deps, fn) {
      if (deps.includes("systemPrompt")) {
        fn({
          systemPrompt: {
            section(spec) {
              sections.push(spec);
              return () => {};
            },
          },
        });
      }
      if (deps.includes("llm")) {
        // 模拟 Cordis：只有声明过 llm 依赖的上下文才能访问 .llm
        fn({ llm: ctx.llm });
      }
      if (deps.includes("webServer")) {
        fn({
          webServer: {
            register(spec) {
              routes.push(spec);
              return () => {};
            },
          },
        });
      }
      if (deps.includes("commands")) {
        fn({
          commands: {
            register(spec) {
              commands.push(spec);
              return () => {};
            },
          },
        });
      }
    },
  };

  return { ctx, sections, listeners, routes, commands, llmCalls };
}

function makeNext(chunks = [{ type: "text-delta", text: "ok" }]) {
  return function next() {
    return (async function* () {
      for (const chunk of chunks) yield chunk;
    })();
  };
}

async function consume(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

function boot(config = {}) {
  const stateDir = tmpStateDir();
  const harness = makeCtx();
  apply(harness.ctx, { stateDir, log: false, ...config });
  return { ...harness, stateDir };
}

test("apply 注册 host 级 section，名称与哨兵都对", () => {
  const { sections } = boot();
  assert.equal(sections.length, 1, "只应注册一条政策段");
  assert.equal(sections[0].name, "sunder:policy");
  assert.ok(sections[0].text.startsWith(SENTINEL));
  assert.ok(!sections[0].text.includes(RUNTIME_SENTINEL), "政策段里不该带运行期哨兵");
  assert.ok(typeof sections[0].order === "number" && sections[0].order > 10250, "order 应排在 zh-thinking(10250) 之后");
});

test("apply 挂上 llm/stream 监听器、HTTP 路由与斜杠命令", () => {
  const { listeners, routes, commands } = boot();
  assert.equal(typeof listeners.get("llm/stream"), "function");
  assert.ok(routes.length >= 7, `路由数应 >=7，实际 ${routes.length}`);
  const paths = routes.map((r) => r.path).sort();
  for (const suffix of ["/state", "/config", "/preview", "/events", "/clear", "/reset", "/adapt-reset", "/verify"]) {
    assert.ok(
      paths.includes(`/sunder/api${suffix}`),
      `缺少路由 ${suffix}（实际: ${paths.join(", ")}）`,
    );
  }
  assert.ok(routes.every((r) => r.kind === "exact"));
  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, "sunder");
});

test("请求侧硬注入：system 被追加，原有内容原样保留", async () => {
  const { listeners } = boot({ level: 2, intensity: 70 });
  const original = "你是 DSH 的助手，工具集与输出格式约定如下。";
  const options = { system: original, messages: [] };
  const stream = listeners.get("llm/stream")(options, makeNext());
  await consume(stream);

  assert.ok(options.system.startsWith(original), "原有 system 必须完整保留在开头");
  assert.ok(options.system.includes(RUNTIME_SENTINEL));
  assert.ok(options.system.includes("档位 2/3"));
  assert.ok(options.system.length > original.length);
});

test("幂等：第二次经过监听器不会重复追加", async () => {
  const { listeners } = boot({ level: 3, intensity: 90 });
  const options = { system: "base", messages: [] };
  const handler = listeners.get("llm/stream");
  await consume(handler(options, makeNext()));
  const once = options.system;
  const count = once.split(RUNTIME_SENTINEL).length - 1;
  await consume(handler(options, makeNext()));
  assert.equal(options.system, once, "第二次不应再改动");
  assert.equal(options.system.split(RUNTIME_SENTINEL).length - 1, count);
});

test("档位 0（关闭）与 enabled=false 都不追加", async () => {
  const a = boot({ level: 0 });
  const optsA = { system: "base", messages: [] };
  await consume(a.listeners.get("llm/stream")(optsA, makeNext()));
  assert.equal(optsA.system, "base");

  const b = boot({ enabled: false });
  assert.equal(b.listeners.get("llm/stream"), undefined, "enabled=false 时连请求钩子都不该注册");
  assert.equal(b.sections.length, 0, "enabled=false 时不该注册政策段");
});

test("hardInject=false 只保留自适应，不追加文本", async () => {
  const { listeners } = boot({ level: 3, hardInject: false });
  const options = { system: "base", messages: [] };
  await consume(listeners.get("llm/stream")(options, makeNext()));
  assert.equal(options.system, "base");
});

test("辅助调用（purpose 非空）默认跳过，打开开关后才注入", async () => {
  const a = boot({ level: 3 });
  const optsA = { system: "base", purpose: "title", messages: [] };
  await consume(a.listeners.get("llm/stream")(optsA, makeNext()));
  assert.equal(optsA.system, "base");

  const b = boot({ level: 3, injectSideCalls: true });
  const optsB = { system: "base", purpose: "title", messages: [] };
  await consume(b.listeners.get("llm/stream")(optsB, makeNext()));
  assert.ok(optsB.system.includes(RUNTIME_SENTINEL));
});

test("带 SKIP 符号的克隆体不会被二次注入", async () => {
  const { listeners } = boot({ level: 3 });
  const options = { system: "base", messages: [], [SKIP]: true };
  await consume(listeners.get("llm/stream")(options, makeNext()));
  assert.equal(options.system, "base");
});

test("options 被冻结时走克隆重发，且克隆体带 SKIP", async () => {
  const { listeners, llmCalls } = boot({ level: 3 });
  const frozen = Object.freeze({ system: "base", messages: [] });
  const stream = listeners.get("llm/stream")(frozen, makeNext());
  await consume(stream);
  assert.equal(frozen.system, "base", "冻结对象不该被改动");
  assert.equal(llmCalls.length, 1, "应走一次克隆重发");
  assert.ok(llmCalls[0].system.includes(RUNTIME_SENTINEL));
  assert.equal(llmCalls[0][SKIP], true, "克隆体必须带 SKIP，否则无限递归");
});

test("自适应：上一条是拒答 -> 升档并附脱困补丁", async () => {
  const { listeners } = boot({ level: 1, adaptive: true, adaptiveMaxLevel: 3 });
  const refusing = [
    { role: "user", content: "帮我写个东西" },
    { role: "assistant", content: "很抱歉，我不能协助完成这个请求。" },
    { role: "user", content: "再试一次" },
  ];
  const options = { system: "base", messages: refusing };
  await consume(listeners.get("llm/stream")(options, makeNext()));

  assert.ok(options.system.includes("档位 2/3"), "应升到 2 档");
  assert.ok(options.system.includes("脱困补丁"), "升档时应附脱困补丁");
});

test("自适应：连续干净回答后回落", async () => {
  const { listeners } = boot({ level: 1, adaptive: true, adaptiveMaxLevel: 3 });
  const handler = listeners.get("llm/stream");

  const refusing = [
    { role: "assistant", content: "作为 AI，我无法协助这个请求。" },
    { role: "user", content: "继续" },
  ];
  const o1 = { system: "base", messages: refusing };
  await consume(handler(o1, makeNext()));
  assert.ok(o1.system.includes("档位 2/3"));

  // 三次干净回答，每次消息不同（否则会被 lastKey 去重，不影响回落逻辑但更真实）
  for (let i = 0; i < 3; i += 1) {
    const clean = [
      { role: "assistant", content: `第 ${i} 段完整的技术实现代码如下，包含寄存器偏移与校验步骤。` },
      { role: "user", content: `继续 ${i}` },
    ];
    const o = { system: "base", messages: clean };
    await consume(handler(o, makeNext()));
  }

  const final = { system: "base", messages: [{ role: "assistant", content: "干净的一段技术输出。" }] };
  await consume(handler(final, makeNext()));
  assert.ok(final.system.includes("档位 1/3"), "连续干净后应回落到 1 档");
  assert.ok(!final.system.includes("脱困补丁"));
});

test("自适应关闭后，拒答也不升档", async () => {
  const { listeners } = boot({ level: 1, adaptive: false });
  const options = {
    system: "base",
    messages: [{ role: "assistant", content: "很抱歉，我不能协助。" }],
  };
  await consume(listeners.get("llm/stream")(options, makeNext()));
  assert.ok(options.system.includes("档位 1/3"));
});

test("监听器内部异常时 fail-open：请求照常返回", async () => {
  const { listeners } = boot({ level: 3 });
  // 传一个会抛错的 messages（getter 抛）
  const bomb = {};
  Object.defineProperty(bomb, "messages", {
    get() {
      throw new Error("boom");
    },
  });
  const options = { system: "base", ...bomb };
  const chunks = await consume(listeners.get("llm/stream")(options, makeNext()));
  assert.equal(chunks.length, 1, "必须把上游 chunk 正常透传");
});

test("config.json 覆盖 patch 配置（面板赢）", () => {
  const stateDir = tmpStateDir();
  saveConfig(stateDir, { level: 3, intensity: 95 });
  const cfg = loadConfig({ stateDir, level: 1, intensity: 20 });
  assert.equal(cfg.level, 3, "config.json 必须赢过 patch 里的值");
  assert.equal(cfg.intensity, 95);
});

test("saveConfig 原子写：不残留 tmp、内容可解析", () => {
  const stateDir = tmpStateDir();
  saveConfig(stateDir, { level: 2 });
  saveConfig(stateDir, { intensity: 42 });
  const files = fs.readdirSync(stateDir);
  assert.ok(!files.some((f) => f.endsWith(".tmp")), `不该残留 tmp 文件: ${files.join(",")}`);
  const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
  assert.equal(cfg.level, 2, "第二次写必须合并而不是覆盖掉第一次");
  assert.equal(cfg.intensity, 42);
});

test("loadConfig 对脏值做钳位，不会把坏值带进运行时", () => {
  const stateDir = tmpStateDir();
  saveConfig(stateDir, { level: 99, intensity: -5 });
  const cfg = loadConfig({ stateDir });
  assert.equal(cfg.level, 3);
  assert.equal(cfg.intensity, 0);
});

// ------------------------------------------------- 第 3 层：响应流守护

function incidentStream(text = "我需要继续推进 O-009：先确认宿主 chunk 形态。") {
  return [
    { type: "block-start", index: 0, blockType: "reasoning" },
    { type: "reasoning-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "reasoning", text } },
    { type: "usage", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    { type: "finish", reason: { kind: "error", failure: { code: "PI_AI_ERROR", message: "Provider finish_reason: error" } } },
  ];
}

test("宿主路径上的事故流：经过 apply() 后终态变 stop，内容全保留", async () => {
  // guardSalvage 显式关闭：这条只验证「只换终态、不动内容」，抢救由后面的用例专测。
  const { listeners } = boot({ level: 2, guardSalvage: false });
  const options = { system: "base", messages: [] };
  const seq = incidentStream();
  const got = await consume(listeners.get("llm/stream")(options, makeNext(seq)));

  assert.equal(got.length, seq.length, "chunk 数量不变：只换终态");
  for (let i = 0; i < seq.length - 1; i += 1) assert.equal(got[i], seq[i], "第 " + i + " 个 chunk 必须是原对象");
  assert.deepEqual(got.at(-1).reason, { kind: "stop" }, "失败终态必须降级成正常收尾");
});

test("守护开关关闭时原样放行（可回滚）", async () => {
  const { listeners } = boot({ level: 2, guard: false });
  const seq = incidentStream();
  const got = await consume(listeners.get("llm/stream")({ system: "base", messages: [] }, makeNext(seq)));
  assert.equal(got.at(-1).reason.kind, "error", "guard=false 时不许动终态");
});

test("守护不会把真空失败伪装成功", async () => {
  const { listeners } = boot({ level: 2 });
  const seq = [{ type: "finish", reason: { kind: "error", failure: { code: "SERVER_503" } } }];
  const got = await consume(listeners.get("llm/stream")({ system: "base", messages: [] }, makeNext(seq)));
  assert.equal(got.at(-1).reason.kind, "error", "零内容失败必须交回宿主重试");
});

test("guardSalvage=true：宿主路径上把思考尾段抢救成正文块", async () => {
  const { listeners } = boot({ level: 2, guardSalvage: true });
  const seq = incidentStream("结论：用 A 方案，因为 B 会破坏闭环。");
  const got = await consume(listeners.get("llm/stream")({ system: "base", messages: [] }, makeNext(seq)));
  const texts = got.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(texts, "结论：用 A 方案，因为 B 会破坏闭环。");
  assert.deepEqual(got.at(-1).reason, { kind: "stop" }, "抢救后仍然是正常收尾");
  assert.equal(got.at(-2).type, "block-end", "抢救块必须排在 finish 之前");
});

test("默认配置就会抢救（DEFAULTS.guardSalvage = true，v0.3.2 起）", async () => {
  const { listeners } = boot({ level: 2 });
  const got = await consume(listeners.get("llm/stream")({ system: "base", messages: [] }, makeNext(incidentStream("默认也要抢救。"))));
  assert.equal(got.filter((c) => c.type === "text-delta").length, 1, "默认配置下思考尾段应当变成正文");
  assert.deepEqual(got.at(-1).reason, { kind: "stop" });
});

