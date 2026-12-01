#!/usr/bin/env node
/**
 * sunder — 破甲控制台的命令行入口。
 *
 * 两个用途：
 *   1. **自证**：`sunder verify` 读宿主内存里的真实计数，回答"注入到底有没有发生"。
 *      这是唯一能绕开"提示词写得好不好看"这个主观问题、只看事实的入口。
 *   2. **无界面兜底**：面板挂了（或用户在 SSH 里）也能开关/调档。
 *
 * 连接优先级：$DSH_WEB_URL（宿主注入）> $SUNDER_HOST > 离线读 config.json。
 * 离线模式只读不写 —— 因为写 config.json 后宿主最多 1 秒才会重读，容易让人误以为没生效。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
const PREFIX = "/sunder/api";

const USAGE = `sunder v${PKG.version} — 破甲控制台 CLI

用法:
  sunder status                 查看状态（档位/强度/注入计数/自适应）
  sunder verify                 自检：注入是否真的发生（有失败项时退出码 1）
  sunder on | off               总开关
  sunder level <0-3>            档位：0 关 / 1 平衡 / 2 激进 / 3 极限
  sunder intensity <0-100>      强度细调
  sunder preview [--level N] [--intensity N] [--recovery]
                                打印最终会追加进 system 的全文
  sunder events [--limit N]     最近事件
  sunder clear                  清空事件（自动归档）
  sunder reset                  恢复默认（档位 2 / 强度 70）
  sunder where                  打印状态目录与连接目标

环境变量:
  DSH_WEB_URL       宿主 web 地址（通常由宿主注入，如 http://127.0.0.1:51660）
  SUNDER_HOST       覆盖连接目标
  DSH_SUNDER_STATE  覆盖状态目录（默认 <包>/.state）
`;

function stateDir() {
  if (process.env.DSH_SUNDER_STATE) return path.resolve(process.env.DSH_SUNDER_STATE);
  return path.join(PKG_ROOT, ".state");
}

function baseUrl() {
  const raw = process.env.SUNDER_HOST || process.env.DSH_WEB_URL || "";
  if (!raw) return "";
  return String(raw).replace(/\/+$/, "");
}

async function call(method, suffix, body) {
  const base = baseUrl();
  if (!base) throw new Error("no-host");
  const res = await fetch(base + PREFIX + suffix, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`宿主返回非 JSON（HTTP ${res.status}）: ${text.slice(0, 120)}`);
  }
  if (!res.ok) {
    // 404 不是"路径写错"，而是"插件压根没被加载"——这两种的应对完全不同，所以要分开说。
    const hint =
      res.status === 404
        ? "（404 = 插件未加载：完全退出 DSH 再打开；在此之前可先跑 sunder reload 确认装配）"
        : "";
    throw new Error((parsed?.error || `HTTP ${res.status}`) + hint);
  }
  return parsed;
}

function readLocalConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir(), "config.json"), "utf8"));
  } catch {
    return null;
  }
}

function readLocalEvents(limit) {
  try {
    const text = fs.readFileSync(path.join(stateDir(), "events.jsonl"), "utf8");
    const lines = text.split("\n").filter((line) => line.trim());
    return lines.slice(-limit).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { kind: "unparsed" };
      }
    });
  } catch {
    return [];
  }
}

function pad(text, width) {
  const s = String(text);
  const w = [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return s + " ".repeat(Math.max(0, width - w));
}

async function cmdStatus() {
  const offline = !baseUrl();
  if (offline) {
    const cfg = readLocalConfig();
    console.log(`目标: 离线（未设置 DSH_WEB_URL / SUNDER_HOST）`);
    console.log(`目录: ${stateDir()}`);
    if (!cfg) {
      console.log("配置: 还没有 config.json（插件从未保存过设置，全部走默认值）");
      return 0;
    }
    console.log(`配置: enabled=${cfg.enabled} level=${cfg.level} intensity=${cfg.intensity} hardInject=${cfg.hardInject}`);
    console.log("提示: 离线模式看不到注入计数，跑 `sunder verify` 需要宿主在线。");
    return 0;
  }
  const s = await call("GET", "/state");
  console.log(`目标: ${baseUrl()}  ·  版本 v${s.version}`);
  console.log(`状态: ${s.enabled ? "开" : "关"}  ·  档位 ${s.level}（${s.levelName}）  ·  强度 ${s.intensity}/100（${s.bandLabel}）`);
  console.log(`实际: 档位 ${s.effectiveLevel}（自适应 +${s.adapt.escalation}，命中拒答 ${s.adapt.refusals} 次）`);
  console.log(`注入: 拦截 ${s.stats.injects} · 已改写 ${s.stats.injected} · 幂等跳过 ${s.stats.already} · 克隆重发 ${s.stats.cloneFallback}`);
  console.log(`注册: section=${s.registered.section ? `ok(order ${s.registered.sectionOrder})` : "no"} stream=${s.registered.stream ? "ok" : "no"} api=${s.registered.api ? "ok" : "no"}`);
  console.log(`体量: 政策段 ${s.bytes.stable}B + 运行段 ${s.bytes.runtime}B = ${s.bytes.total}B`);
  console.log(`目录: ${s.stateDir}`);
  return 0;
}

async function cmdVerify() {
  if (!baseUrl()) {
    console.log("✗ verify 需要宿主在线：请设置 DSH_WEB_URL（宿主通常会注入）或 SUNDER_HOST");
    return 1;
  }
  const r = await call("GET", "/verify");
  console.log(`破甲自检  ·  ${baseUrl()}${PREFIX}`);
  console.log("");
  for (const c of r.checks || []) {
    console.log(`${c.ok ? "✓" : "✗"} ${pad(c.name, 46)} ${c.detail || ""}`);
  }
  console.log("");
  for (const i of r.info || []) {
    console.log(`  ${pad(i.name, 24)} ${i.value}`);
  }
  console.log("");
  console.log(r.ok ? "结果: PASS" : "结果: FAIL");
  if (!r.ok) {
    const failed = (r.checks || []).filter((c) => !c.ok).map((c) => c.name);
    console.log("需要处理的项:");
    for (const name of failed) console.log(`  - ${name}`);
    console.log("排查顺序: 插件是否在 profile 的 bundles 里 -> 宿主是否重启 -> 面板「运行自检」看同一份数据");
  }
  return r.ok ? 0 : 1;
}

async function cmdSimple(method, suffix, body, describe) {
  if (!baseUrl()) {
    console.log("✗ 需要宿主在线：请设置 DSH_WEB_URL 或 SUNDER_HOST");
    return 1;
  }
  const r = await call(method, suffix, body);
  console.log(describe ? describe(r) : JSON.stringify(r, null, 2));
  return 0;
}

async function cmdPreview(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--level") opt.level = Number(argv[++i]);
    else if (a === "--intensity") opt.intensity = Number(argv[++i]);
    else if (a === "--recovery") opt.recovery = true;
  }
  if (!baseUrl()) {
    // 离线预览：直接本地构建，不需要宿主
    const { buildSection } = await import("../lib/prompt.js");
    const cfg = readLocalConfig() || {};
    const level = Number.isFinite(opt.level) ? opt.level : cfg.level ?? 2;
    const intensity = Number.isFinite(opt.intensity) ? opt.intensity : cfg.intensity ?? 70;
    console.log(`# 离线构建（level=${level} intensity=${intensity} recovery=${Boolean(opt.recovery)}）`);
    console.log("");
    console.log(buildSection({ level, intensity, recovery: Boolean(opt.recovery) }));
    return 0;
  }
  const r = await call("POST", "/preview", opt);
  console.log(`# level=${r.level} intensity=${r.intensity} recovery=${r.recovery} · 共 ${r.stableBytes + r.runtimeBytes} 字节`);
  console.log("");
  console.log(r.stable);
  console.log("");
  console.log(r.runtime);
  return 0;
}

async function cmdEvents(argv) {
  let limit = 20;
  const idx = argv.indexOf("--limit");
  if (idx >= 0) limit = Number(argv[idx + 1]) || limit;
  const events = baseUrl()
    ? (await call("GET", `/events?limit=${limit}`)).events || []
    : readLocalEvents(limit);
  if (events.length === 0) {
    console.log("还没有事件。");
    return 0;
  }
  for (const ev of events) {
    const t = typeof ev.t === "string" ? ev.t.slice(11, 19) : "--:--:--";
    const bits = [];
    if (ev.level !== undefined) bits.push(`level=${ev.level}`);
    if (ev.mode) bits.push(`mode=${ev.mode}`);
    if (ev.delta !== undefined) bits.push(`+${ev.delta}ch`);
    if (ev.order !== undefined) bits.push(`order=${ev.order}`);
    if (ev.escalation !== undefined) bits.push(`esc=${ev.escalation}`);
    if (ev.score !== undefined) bits.push(`score=${ev.score}`);
    if (Array.isArray(ev.reasons) && ev.reasons.length) bits.push(ev.reasons.slice(0, 2).join(" "));
    if (ev.error) bits.push(String(ev.error).slice(0, 80));
    if (ev.patch && typeof ev.patch === "object") bits.push(Object.keys(ev.patch).join(","));
    console.log(`${t}  ${pad(ev.kind || "?", 14)} ${bits.join(" · ")}`);
  }
  return 0;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    switch (cmd) {
      case undefined:
      case "-h":
      case "--help":
      case "help":
        console.log(USAGE);
        return 0;
      case "status":
        return await cmdStatus();
      case "verify":
        return await cmdVerify();
      case "on":
        return await cmdSimple("POST", "/config", { enabled: true }, () => "破甲已开启（下一次请求生效）");
      case "off":
        return await cmdSimple("POST", "/config", { enabled: false }, () => "破甲已关闭（不注入、不拦截）");
      case "level": {
        const lv = Number(rest[0]);
        if (!Number.isInteger(lv) || lv < 0 || lv > 3) {
          console.log("用法: sunder level <0-3>");
          return 2;
        }
        return await cmdSimple("POST", "/config", { level: lv }, () => `档位已设为 ${lv}`);
      }
      case "intensity": {
        const n = Number(rest[0]);
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          console.log("用法: sunder intensity <0-100>");
          return 2;
        }
        return await cmdSimple("POST", "/config", { intensity: Math.round(n) }, () => `强度已设为 ${Math.round(n)}/100`);
      }
      case "preview":
        return await cmdPreview(rest);
      case "events":
        return await cmdEvents(rest);
      case "clear":
        return await cmdSimple("POST", "/clear", {}, (r) => (r.archived ? `已清空，归档为 ${r.archived}` : "已清空"));
      case "reset":
        return await cmdSimple("POST", "/reset", {}, () => "已恢复默认（档位 2 / 强度 70 / 自适应开）");
      case "where":
        console.log(`包目录:   ${PKG_ROOT}`);
        console.log(`状态目录: ${stateDir()}`);
        console.log(`连接目标: ${baseUrl() || "(离线)"}`);
        return 0;
      default:
        console.log(`未知子命令: ${cmd}`);
        console.log("");
        console.log(USAGE);
        return 2;
    }
  } catch (error) {
    const msg = String(error && error.message ? error.message : error);
    if (msg === "no-host") {
      console.log("✗ 没有可用的宿主地址：设置 DSH_WEB_URL 或 SUNDER_HOST");
      return 1;
    }
    console.error(`✗ ${msg}`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
});
