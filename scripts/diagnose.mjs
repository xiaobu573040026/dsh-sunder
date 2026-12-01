#!/usr/bin/env node
/**
 * scripts/diagnose.mjs — 从事件流里统计「为什么没注入成功」
 *
 * 为什么需要它：accept.mjs 只告诉你「失败率 99%」，不告诉你失败原因。
 * 事件流里每条 stream-error 都带 error 原文 + 当时的 purpose/provider/model，
 * 按维度分组一算，就知道是「某个 purpose 全冻结」还是「全量冻结」还是「代码 bug」。
 *
 * 用法：
 *   node scripts/diagnose.mjs                    # 默认统计最近 5000 条
 *   node scripts/diagnose.mjs --all              # 全量
 *   node scripts/diagnose.mjs --state <dir>      # 指定 .state 目录
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const stateDir = arg("--state", path.join(ROOT, ".state"));
const file = path.join(stateDir, "events.jsonl");
const all = process.argv.includes("--all");
const LIMIT = all ? Infinity : 5000;

if (!fs.existsSync(file)) {
  console.error(`没有事件文件：${file}`);
  console.error("插件还没产生过事件 —— 先发一条消息，或确认 stateDir 配置。");
  process.exit(1);
}

const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
const window = LIMIT === Infinity ? lines : lines.slice(-LIMIT);
const events = [];
let bad = 0;
for (const line of window) {
  try { events.push(JSON.parse(line)); } catch { bad += 1; }
}

const byKind = new Map();
const byError = new Map();
const byPurpose = new Map();
for (const e of events) {
  byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  if (e.kind === "stream-error") {
    const key = String(e.error ?? "(无 error 字段)").slice(0, 160);
    byError.set(key, (byError.get(key) ?? 0) + 1);
    const p = e.purpose ?? e.meta?.purpose ?? "(未记录)";
    byPurpose.set(p, (byPurpose.get(p) ?? 0) + 1);
  }
}

const span = events.length ? `${events[0].t ?? "?"} → ${events[events.length - 1].t ?? "?"}` : "(空)";
const totalErr = [...byKind.values()].reduce((a, b) => a + b, 0) === 0 ? 0 : (byKind.get("stream-error") ?? 0);

console.log(`== dsh-sunder 事件诊断 ==`);
console.log(`文件 ${file}`);
console.log(`条数 ${events.length}（解析失败 ${bad}）  时间 ${span}`);
console.log("");

console.log("-- 事件类型 --");
for (const [k, v] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(6)}  ${k}`);
}

if (totalErr > 0) {
  console.log("");
  console.log("-- 失败原因（按原文分组）--");
  for (const [k, v] of [...byError.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    const pct = Math.round((v / totalErr) * 100);
    console.log(`  ${String(v).padStart(6)} (${pct}%)  ${k}`);
  }
  console.log("");
  console.log("-- 失败时的 purpose 分布 --");
  for (const [k, v] of [...byPurpose.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${String(v).padStart(6)}  ${k}`);
  }

  const recent = events.filter((e) => e.kind === "stream-error").slice(-5);
  console.log("");
  console.log("-- 最近 5 条失败原文 --");
  for (const e of recent) {
    console.log(`  ${e.t ?? "?"}`);
    console.log(`    ${JSON.stringify(e).slice(0, 400)}`);
  }
} else {
  console.log("");
  console.log("没有 stream-error 记录。");
}

console.log("");
console.log("-- 判读 --");
if (totalErr === 0) {
  console.log("事件流里没有失败记录：要么还没发过消息，要么注入一直成功。");
} else {
  const top = [...byError.entries()].sort((a, b) => b[1] - a[1])[0];
  const pct = Math.round((top[1] / totalErr) * 100);
  if (top[0].includes("without inject")) {
    console.log(`主因是 Cordis 依赖注入缺失（${pct}%）。若已升级到 0.2.x 仍出现，说明 llmRef 未被填充 —— 检查 ctx.inject(["llm"]) 的回调有没有执行。`);
  } else if (/frozen|read.?only|readonly|Cannot assign|not extensible/i.test(top[0])) {
    console.log(`主因是 options 冻结（${pct}%）。此时应走 ctx.llm.stream 克隆重发，去看 stats.cloneFallback 是否在涨。`);
  } else if (/not a function|undefined is not/i.test(top[0])) {
    console.log(`主因像宿主 API 变更（${pct}%）。对照 dsh-zh-thinking 的调用方式核对 llm.stream 签名。`);
  } else {
    console.log(`主因（${pct}%）：${top[0]}`);
    console.log("这是新形态，先按原文 grep 宿主/参考插件的源码再判断。");
  }
}
