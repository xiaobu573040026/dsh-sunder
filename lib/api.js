/**
 * dsh-sunder — HTTP 路由（宿主侧）。
 *
 * 为什么走宿主 HTTP 而不是 client 直接读文件：浏览器拿不到 .state，而 /verify 必须能
 * 拿到**宿主内存里的真实计数**（section 有没有真注册、拦截到几次、改写了几次）。
 * 只有宿主自己知道这些，所以这是唯一的自证通道。
 *
 * 安全：只放行本机同源请求（Origin 与 Host 一致，或 127.0.0.1）。跨站一律 403。
 * 请求体上限 64KB —— 提示词自定义也够，且不会被拿来打满内存。
 */
import fs from "node:fs";
import path from "node:path";

const PREFIX = "/sunder/api";
const MAX_BODY = 64 * 1024;
const EVENT_TAIL_DEFAULT = 40;
const EVENT_TAIL_MAX = 200;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("invalid JSON body");
  }
}

/** 只放行本机页面：跨站请求（含 Origin 不匹配）一律 403。 */
function sameOrigin(req) {
  const origin = req.headers?.origin;
  if (typeof origin !== "string" || origin === "") return true; // 同源 GET / curl
  try {
    const url = new URL(origin);
    const host = String(req.headers?.host ?? "");
    return url.host === host || (url.hostname === "127.0.0.1" && host.startsWith("127.0.0.1"));
  } catch {
    return false;
  }
}

function tailEvents(file, limit) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n").filter((line) => line.trim());
    const slice = lines.slice(-limit);
    return slice.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { kind: "unparsed", raw: line.slice(0, 200) };
      }
    });
  } catch {
    return [];
  }
}

/**
 * verify 的全部判据。抽成纯函数是为了可测 —— 这些检查项的价值全在「什么时候判红」，
 * 而判红逻辑一旦内嵌在 HTTP handler 里，就只能靠人肉点面板来验证，回归测试盖不到。
 *
 * 「注入确实发生过」这一项的来历：插件曾连续 35 次请求全部抛
 * cannot get property "llm" without inject，被 fail-open 吞掉，
 * 于是 verify 六项全绿、面板一片祥和，实际一次都没注入。装载 ≠ 干活，必须分开判。
 */
export function buildChecks({
  registered = {},
  stats = {},
  cfg = {},
  stableBytes = 0,
  hasApplyEvent = false,
  hasSectionEvent = false,
} = {}) {
  const injects = Number(stats.injects) || 0;
  const injected = Number(stats.injected) || 0;
  const already = Number(stats.already) || 0;
  const cloneFallback = Number(stats.cloneFallback) || 0;
  const errors = Number(stats.errors) || 0;
  const lastError = String(stats.lastError || "");
  const worked = injected + already + cloneFallback;
  // 判红分两档：
  //   ① 一次都没生效 —— 硬失败，无条件红；
  //   ② 大面积抛异常 —— 样本 ≥10 且失败率 ≥50%。
  // 只判 ① 会漏掉「失败 99% 但有 3 次侥幸成功」这种形态（实测出现过），那时面板一片绿。
  const lowSample = injects < 10;
  const failRate = injects > 0 ? errors / injects : 0;
  const degraded = injects > 0 && (worked === 0 || (!lowSample && failRate >= 0.5));

  return [
    {
      name: "政策段已注册（host 级 systemPrompt.section）",
      ok: Boolean(registered.section),
      detail: `order=${registered.sectionOrder || "?"}`,
    },
    {
      name: "请求钩子已装载（llm/stream）",
      ok: Boolean(registered.stream),
      detail: `已拦截 ${injects} 次`,
    },
    {
      name: "注入真的在生效（不是只装载了钩子）",
      ok: injects === 0 || !degraded,
      detail:
        injects === 0
          ? "还没有请求经过（发一条消息再看）"
          : worked === 0
            ? `拦截 ${injects} 次但一次都没生效 · 最近错误：${lastError || "（无记录）"}`
            : `拦截 ${injects} 次 · 生效 ${worked} 次 · 异常 ${errors} 次${errors ? ` · 最近错误：${lastError}` : ""}`,
    },
    { name: "HTTP 路由已挂载（/sunder/api）", ok: Boolean(registered.api), detail: PREFIX },
    { name: "政策段非空", ok: stableBytes > 0, detail: `${stableBytes} 字节` },
    { name: "插件已启用", ok: cfg.enabled === true, detail: cfg.enabled ? "on" : "off" },
    {
      name: "证据链存在（events.jsonl 有 apply/section 记录）",
      ok: hasApplyEvent || hasSectionEvent,
      detail: hasSectionEvent ? "section ok" : hasApplyEvent ? "仅 apply" : "无记录",
    },
  ];
}

export function mountApi(webServer, opts) {
  const disposers = [];

  const mount = (suffix, handler) => {
    const dispose = webServer.register({
      kind: "exact",
      path: `${PREFIX}${suffix}`,
      handler: async (req, res) => {
        try {
          if (!sameOrigin(req)) {
            sendJson(res, 403, { ok: false, error: "cross-origin request rejected" });
            return;
          }
          await handler(req, res);
        } catch (error) {
          try {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
          } catch {
            /* 响应可能已经写了一半 */
          }
        }
      },
    });
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  };

  // ---------------------------------------------------------------- state

  const stateBody = () => {
    const cfg = opts.getCfg();
    const info = opts.describe(cfg.level, cfg.intensity);
    const stats = opts.stats;
    return {
      ok: true,
      version: opts.version,
      enabled: cfg.enabled,
      level: cfg.level,
      levelName: info.levelName,
      levelSummary: info.levelSummary,
      effectiveLevel: opts.effectiveLevel(),
      levelNames: opts.levelNames,
      intensity: cfg.intensity,
      band: info.band,
      bandLabel: info.bandLabel,
      bandNote: info.bandNote,
      hardInject: cfg.hardInject,
      injectSideCalls: cfg.injectSideCalls,
      adaptive: cfg.adaptive,
      adaptiveMaxLevel: cfg.adaptiveMaxLevel,
      appendRecovery: cfg.appendRecovery,
      log: cfg.log,
      verbose: cfg.verbose,
      guardConvertError: cfg.guardConvertError,
      guardSalvage: cfg.guardSalvage,
      guardContinue: cfg.guardContinue,
      guardContinueChars: cfg.guardContinueChars,
      guardRetry: cfg.guardRetry,
      guardRetryMax: cfg.guardRetryMax,
      hasOverride: Boolean(cfg.promptOverride),
      overrideChars: cfg.promptOverride.length,
      registered: { ...opts.registered },
      stats: { ...stats },
      adapt: {
        escalation: opts.adapt.escalation,
        refusals: opts.adapt.refusals,
        okStreak: opts.adapt.okStreak,
        lastExcerpt: opts.adapt.lastExcerpt,
        lastReasons: opts.adapt.lastReasons,
        hasLastKey: Boolean(opts.adapt.lastKey),
      },
      bytes: { stable: info.stableBytes, runtime: info.runtimeBytes, total: info.totalBytes },
      stateDir: cfg.stateDir,
      uptimeMs: stats.lastAt ? Date.now() - stats.lastAt : 0,
    };
  };

  mount("/state", async (req, res) => {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    sendJson(res, 200, stateBody());
  });

  // ---------------------------------------------------------------- config

  mount("/config", async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    const patch = body && typeof body === "object" ? { ...body } : {};
    // 只允许白名单键，避免面板误传把 stateDir 之类改坏
    const ALLOWED = [
      "enabled",
      "level",
      "intensity",
      "hardInject",
      "injectSideCalls",
      "adaptive",
      "adaptiveMaxLevel",
      "appendRecovery",
      "log",
      "verbose",
      "promptOverride",
      "guardConvertError",
      "guardSalvage",
      "guardContinue",
      "guardContinueChars",
      "guardRetry",
      "guardRetryMax",
    ];
    const clean = {};
    for (const key of ALLOWED) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) clean[key] = patch[key];
    }
    if (Object.keys(clean).length === 0) {
      sendJson(res, 400, { ok: false, error: "no allowed keys in body" });
      return;
    }
    const cfg = opts.save(clean);
    opts.record({ kind: "config", patch: clean });
    sendJson(res, 200, { ok: true, applied: Object.keys(clean), state: { ...stateBody(), ...{} } , enabled: cfg.enabled });
  });

  // ---------------------------------------------------------------- preview

  mount("/preview", async (req, res) => {
    if (req.method !== "POST" && req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    let body = {};
    if (req.method === "POST") body = await readJsonBody(req);
    const cfg = opts.getCfg();
    const level = Number.isFinite(Number(body.level)) ? Number(body.level) : cfg.level;
    const intensity = Number.isFinite(Number(body.intensity)) ? Number(body.intensity) : cfg.intensity;
    const recovery = body.recovery === true;
    const stable = opts.buildStable();
    const runtime = opts.buildRuntime({ level, intensity, recovery });
    sendJson(res, 200, {
      ok: true,
      level,
      intensity,
      recovery,
      stable,
      runtime,
      stableBytes: Buffer.byteLength(stable, "utf8"),
      runtimeBytes: Buffer.byteLength(runtime, "utf8"),
    });
  });

  // ---------------------------------------------------------------- events

  mount("/events", async (req, res) => {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const requested = Number(url.searchParams.get("limit") ?? EVENT_TAIL_DEFAULT);
    const limit = Math.min(EVENT_TAIL_MAX, Math.max(1, Number.isFinite(requested) ? Math.round(requested) : EVENT_TAIL_DEFAULT));
    const file = path.join(opts.stateDir(), "events.jsonl");
    sendJson(res, 200, { ok: true, limit, events: tailEvents(file, limit) });
  });

  mount("/clear", async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    const dir = opts.stateDir();
    const file = path.join(dir, "events.jsonl");
    let archived = "";
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      archived = path.join(dir, `events.clear-${stamp}.jsonl`);
      fs.renameSync(file, archived);
      opts.record({ kind: "cleared", archived });
    } catch {
      /* 文件本来就不存在也算清空成功 */
    }
    sendJson(res, 200, { ok: true, archived: archived ? path.basename(archived) : "" });
    return;
  });

  // ---------------------------------------------------------------- reset

  mount("/reset", async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    opts.save({
      enabled: true,
      level: 2,
      intensity: 70,
      hardInject: true,
      injectSideCalls: false,
      adaptive: true,
      adaptiveMaxLevel: 3,
      appendRecovery: true,
      log: true,
      verbose: false,
      promptOverride: "",
    });
    opts.resetAdapt();
    opts.record({ kind: "reset" });
    sendJson(res, 200, { ok: true, state: stateBody() });
  });

  mount("/adapt-reset", async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    opts.resetAdapt();
    sendJson(res, 200, { ok: true, adapt: { ...opts.adapt } });
  });

  // ---------------------------------------------------------------- verify

  mount("/verify", async (req, res) => {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return;
    }
    const cfg = opts.getCfg();
    const stats = opts.stats;
    const file = path.join(opts.stateDir(), "events.jsonl");
    const events = tailEvents(file, 200);
    const hasSectionEvent = events.some((e) => e && e.kind === "section");
    const hasApplyEvent = events.some((e) => e && e.kind === "apply");
    const stableBytes = Buffer.byteLength(opts.buildStable(), "utf8");

    const checks = buildChecks({
      registered: opts.registered,
      stats,
      cfg,
      stableBytes,
      hasApplyEvent,
      hasSectionEvent,
    });

    const info = [
      { name: "已改写 system 次数", value: stats.injected },
      { name: "幂等跳过次数", value: stats.already },
      { name: "辅助调用跳过次数", value: stats.sideSkipped },
      { name: "克隆重发次数", value: stats.cloneFallback },
      { name: "命中拒答次数", value: stats.refused },
      { name: "经过守护的流数", value: stats.streams },
      { name: "守护降级收尾次数", value: stats.guardConverted },
      { name: "守护合成收尾次数", value: stats.guardSynthesized },
      { name: "真空失败放行次数", value: stats.guardEmptyError },
      { name: "思考抢救成正文次数", value: stats.guardSalvaged },
      { name: "断流续写成功次数", value: stats.guardContinued },
      { name: "断流续写尝试/失败", value: String(stats.guardContinueTries) + " / " + String(stats.guardContinueFailed) },
      { name: "断流续写累计耗时（毫秒）", value: stats.guardContinueMs },
      { name: "最近一次真空失败原因", value: stats.lastEmptyError || "（无）" },
      { name: "宿主重试接管次数", value: stats.guardRetryAsked },
      { name: "宿主重试跳过次数", value: stats.guardRetrySkipped },
      { name: "最近一次重试决策", value: stats.lastRetry || "（无）" },
      { name: "最近一次增量（字符）", value: stats.lastDelta },
    ];

    sendJson(res, 200, { ok: checks.every((c) => c.ok), prefix: PREFIX, checks, info, stateDir: cfg.stateDir });
  });

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 卸载时忽略 */
      }
    }
  };
}
