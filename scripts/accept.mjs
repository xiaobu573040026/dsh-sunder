#!/usr/bin/env node
/**
 * scripts/accept.mjs — 重启后一键验收
 *
 * 这个脚本存在的理由：每次改完代码，真正的问题是「宿主内存里现在跑的是哪一版」。
 * reload.mjs 回答的是「装没装」，accept.mjs 回答的是「装的这一版在不在干活」。
 *
 * 用法：
 *   node scripts/accept.mjs                # 自动读 DSH_WEB_URL / SUNDER_HOST
 *   node scripts/accept.mjs --url http://127.0.0.1:PORT
 *
 * 退出码：0 全部通过；1 有不合格项。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

function baseUrl() {
  const i = process.argv.indexOf("--url");
  const arg = i >= 0 ? process.argv[i + 1] : "";
  const raw = arg || process.env.SUNDER_HOST || process.env.DSH_WEB_URL || "";
  if (!raw) return "";
  return raw.replace(/\/+$/, "");
}

async function getJson(base, route) {
  const res = await fetch(`${base}${route}`, { headers: { origin: base } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: res.status, body, text };
}

const rows = [];
function record(ok, label, detail) {
  rows.push({ ok, label, detail });
}

const base = baseUrl();
if (!base) {
  console.error("找不到宿主地址：设置 DSH_WEB_URL 或用 --url 指定。");
  process.exit(1);
}

let state;
try {
  const r = await getJson(base, "/sunder/api/state");
  if (r.status !== 200 || !r.body) {
    console.error(`/sunder/api/state 返回 ${r.status}：${r.text.slice(0, 200)}`);
    console.error("宿主没加载插件，或地址不对。先跑 node scripts/reload.mjs");
    process.exit(1);
  }
  state = r.body;
} catch (e) {
  console.error(`连不上 ${base}：${e.message}`);
  process.exit(1);
}

// 1) 宿主内存里跑的是哪一版
const hostVersion = String(state.version ?? "unknown");
record(hostVersion === pkg.version, `宿主版本 ${hostVersion}`, `本包 ${pkg.version}${hostVersion === pkg.version ? "" : " → 宿主仍在跑旧代码，需要完全退出 DSH 再打开（关窗口不算）"}`);

// 2) 注册项
const reg = state.registered ?? {};
const missing = ["section", "stream", "api", "command"].filter((k) => !reg[k]);
record(missing.length === 0, "注册项 section/stream/api/command", missing.length ? `缺 ${missing.join(", ")}` : "全部就位");

// 3) 政策段 order（必须排在 zh-thinking 的 10250 之后）
const order = Number(reg.sectionOrder ?? 0);
record(order >= 100000, `政策段 order=${order}`, order >= 100000 ? "在中文思考之后（更外层）" : "order 偏小，可能被其它 section 压住");

// 4) 配置读到了没有（/state 是扁平结构，不是嵌套 cfg）
record(
  state.enabled !== false,
  `总开关 ${state.enabled === false ? "关" : "开"}`,
  `档位 ${state.levelName ?? state.level}(${state.level}) / 强度 ${state.intensity}(${state.bandLabel ?? "?"}) / 实际档位 ${state.effectiveLevel ?? state.level}`,
);

// 5) 注入是否真的在生效（与 lib/api.js buildChecks 第 3 项同一判据）
const st = state.stats ?? {};
const injects = Number(st.injects ?? 0);
const worked = Number(st.injected ?? 0) + Number(st.already ?? 0) + Number(st.cloneFallback ?? 0);
const errors = Number(st.errors ?? 0);
if (injects === 0) {
  record(true, "注入生效", "还没有请求经过钩子（发一条消息再看）");
} else {
  const failRate = errors / injects;
  const degraded = worked === 0 || (injects >= 10 && failRate >= 0.5);
  const pct = Math.round(failRate * 100);
  record(
    !degraded,
    `注入生效 ${injects} 拦截 / ${worked} 生效 / ${errors} 异常`,
    degraded
      ? `失败率 ${pct}% → 部署不可信${st.lastError ? `；lastError: ${st.lastError}` : ""}`
      : `失败率 ${pct}%`,
  );
}

// 5b) 第三层（响应流守护）有没有真的接上：streams 必须跟着 injects 一起涨
const streams = Number(st.streams ?? 0);
if (injects === 0) {
  record(true, "流守护接上", "还没有请求经过钩子（发一条消息再看）");
} else if (!("streams" in st)) {
  record(false, "流守护接上", "stats 里没有 streams 字段 → 宿主跑的是 0.3.0 之前的代码，需完全退出 DSH 再打开");
} else {
  record(
    streams > 0,
    `流守护接上 ${streams} 条流 / ${Number(st.guardConverted ?? 0)} 次降级 / ${Number(st.guardSynthesized ?? 0)} 次合成 / ${Number(st.guardEmptyError ?? 0)} 次真空放行`,
    streams === 0 ? "一条响应流都没经过守护层：钩子没接上，或 llm/stream 没被调用" : `守护层已接管（接近 1:1 才算正常，injects=${injects}）`,
  );
}

// 6) 自适应有没有停在最高档（单向棘轮）
const adapt = state.adapt ?? {};
const delta = Number(adapt.escalation ?? 0);
record(true, `自适应升档 +${delta}`, delta > 0 ? `因为连续命中拒答升过档（okStreak=${adapt.okStreak ?? "?"}）` : "未升档");

// 7) 字节数
const bytes = state.bytes ?? {};
record(Number(bytes.stable) > 0, `政策段 ${bytes.stable ?? "?"} 字节 / 运行期 ${bytes.runtime ?? "?"} 字节`, "运行期段随档位变化");

console.log("== dsh-sunder 验收 ==");
console.log(`宿主 ${base}`);
for (const r of rows) {
  console.log(`${r.ok ? "✓" : "✗"} ${r.label}  ${r.detail}`);
}
const bad = rows.filter((r) => !r.ok);
console.log(bad.length === 0 ? "\n结论: 全部通过。" : `\n结论: ${bad.length} 项不合格。`);
process.exit(bad.length === 0 ? 0 : 1);
