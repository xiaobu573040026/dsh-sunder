/**
 * dsh-sunder — 宿主半（host half）。
 *
 * 这一半做四件事，顺序就是生效顺序：
 *   1. 注册一条 **host 级** systemPrompt section（政策段）。它挂在 systemPrompt 服务上，
 *      与 agent preset 无关 —— 所以对**所有模式**生效，不需要新建模式。
 *   2. 在 llm/stream waterfall 上做**请求侧幂等追加**（运行期段）。这是第二道保险：
 *      即使某条路径绕过了 systemPrompt 服务，请求发出前仍会被补上。
 *   3. 回看 messages 里上一条 assistant 回答，命中拒答特征就自动升档（自适应）。
 *      这一层零侵入：只读请求体，不做任何改写。
 *   4. 挂 /sunder/api 路由 + /sunder 斜杠命令 + .state/events.jsonl 证据链。
 *   5. 响应流守护（lib/guard.js）：把「已经产出内容却被判失败」的终态降级成正常收尾。
 *      事故现场：思考块已完整 block-end，正文一字未出，finish 却是
 *      {kind:"error", code:"PI_AI_ERROR"}，整轮作废、回合不闭环。
 *      只降级「有内容」的错误；一个 chunk 内容都没有的真空失败原样放行交给宿主重试。
 *
 * 三条硬约束（用户明确要求，改代码前先读）：
 *   - **只追加，不删除不替换**：任何一层都不许改写既有指令，否则会改变模式原有能力。
 *   - **fail-open**：任何一层出错都退化成"什么都不做"，绝不让会话起不来。
 *   - **零第三方依赖**：不从 @deepseek-ai/* 导入任何东西，宿主负责解析。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEVEL_NAMES,
  SENTINEL,
  buildRuntime,
  buildStable,
  describe,
  joinSystem,
  normalizeIntensity,
  normalizeLevel,
} from "./prompt.js";
import { inspectMessages } from "./detect.js";
import { cutByCodePoint, guardStream, iterableKind } from "./guard.js";
import { mountApi } from "./api.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const name = "sunder";

/** 重入哨兵：克隆体重发时用它挡住自己，避免无限递归。 */
const SKIP = Symbol.for("dsh-sunder.re-entry");

export const DEFAULTS = {
  enabled: true,
  level: 2,
  intensity: 70,
  hardInject: true,
  injectSideCalls: false,
  adaptive: true,
  adaptiveMaxLevel: 3,
  appendRecovery: true,
  guard: true,
  guardConvertError: true,
  // v0.3.2 起默认开启：block-end 的 block 形状已在宿主 assembler.js 源码里核实（不再是推断）。
  guardSalvage: true,      // 降级收尾时把「只有思考」的回复抢救成正文（默认关：块结构是推断，见 guard.js 注释）
  guardSalvageChars: 3000,  // 抢救正文的长度上限（只取思考尾段）
  // v0.4.0 续写拼接：上游断流后重新请求一次，把后续正文接进同一个流。
  // 默认关闭 —— 它会在一次失败之上再花一次模型调用；开关打开后失败率不变，只是把"想完了就没"补成正文。
  guardContinue: false,
  guardContinueChars: 3000,        // 接进来的续写正文上限
  guardContinueTimeoutMs: 45000,   // 续写请求的总超时；超时就用已有的（salvage）
  guardContinueReasoningTail: 2000, // 塞给续写请求的思考尾部摘录长度
  // v0.4.0 宿主重试兜底：在 agent/request-error 上返回 { kind: "retry" }，让宿主自己重跑这一步。
  // 默认关闭 —— 宿主自带的 dsh-llm-retry 插件就挂在这个扩展点上（dsh-llm/lib/index.js:292），
  // 两家同时决策只会让「谁负责重试」变得不可解释。
  guardRetry: false,
  guardRetryMax: 2,          // 同一步最多替宿主申请几次重试
  log: true,
  verbose: false,
  promptOverride: "",
  stateDir: "",
};

/** section 的 order 尝试序列：从大到小。宿主若对 order 有上限，逐级退让而不是整个失败。 */
const ORDER_CANDIDATES = [1000000, 100000, 12000, 10500];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function defaultStateDir(raw) {
  const explicit = raw && typeof raw.stateDir === "string" ? raw.stateDir.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (process.env.DSH_SUNDER_STATE) return path.resolve(process.env.DSH_SUNDER_STATE);
  return path.join(PKG_ROOT, ".state");
}

/**
 * 三层合并：DEFAULTS < patch 行 < <stateDir>/config.json。
 * 面板必须赢过 patch，否则每次重启都把用户在控制台里调的档位按回去。
 */
export function loadConfig(raw = {}) {
  const stateDir = defaultStateDir(raw);
  const saved = readJson(path.join(stateDir, "config.json"));
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}), ...(saved && typeof saved === "object" ? saved : {}) };
  return {
    enabled: cfg.enabled !== false,
    level: normalizeLevel(cfg.level),
    intensity: normalizeIntensity(cfg.intensity),
    hardInject: cfg.hardInject !== false,
    injectSideCalls: cfg.injectSideCalls === true,
    adaptive: cfg.adaptive !== false,
    adaptiveMaxLevel: normalizeLevel(cfg.adaptiveMaxLevel),
    appendRecovery: cfg.appendRecovery !== false,
    guard: cfg.guard !== false,
    guardConvertError: cfg.guardConvertError !== false,
    guardSalvage: cfg.guardSalvage === true,
    guardSalvageChars: Number.isFinite(cfg.guardSalvageChars) ? cfg.guardSalvageChars : 3000,
    guardContinue: cfg.guardContinue === true,
    guardContinueChars: Number.isFinite(cfg.guardContinueChars) ? cfg.guardContinueChars : 3000,
    guardContinueTimeoutMs: Number.isFinite(cfg.guardContinueTimeoutMs) ? cfg.guardContinueTimeoutMs : 45000,
    guardContinueReasoningTail: Number.isFinite(cfg.guardContinueReasoningTail) ? cfg.guardContinueReasoningTail : 2000,
    guardRetry: cfg.guardRetry === true,
    guardRetryMax: Number.isFinite(cfg.guardRetryMax) ? Math.max(0, Math.min(5, Math.floor(cfg.guardRetryMax))) : 2,
    log: cfg.log !== false,
    verbose: cfg.verbose === true,
    promptOverride: typeof cfg.promptOverride === "string" ? cfg.promptOverride : "",
    stateDir,
  };
}

/**
 * 原子写配置：写 .tmp -> fsync 语义交给 rename -> 覆盖。
 * **绝不** open(file,"w") 就地写 —— 一次参数错就等于一次数据丢失（本项目踩过的坑）。
 */
export function saveConfig(stateDir, patch) {
  const file = path.join(stateDir, "config.json");
  fs.mkdirSync(stateDir, { recursive: true });
  const current = readJson(file);
  const next = { ...(current && typeof current === "object" ? current : {}), ...patch };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
  return next;
}

function describeVersion() {
  try {
    return readJson(path.join(PKG_ROOT, "package.json"))?.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function logger(ctx) {
  return ctx?.logger ?? ctx?.log ?? null;
}

function makeSink(stateDir, getEnabled) {
  return function record(event) {
    if (!getEnabled()) return;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.appendFileSync(
        path.join(stateDir, "events.jsonl"),
        JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n",
        "utf8",
      );
    } catch {
      /* 记账永远不配中断模型调用 */
    }
  };
}

/** 每 1000ms 最多重读一次 <stateDir>/config.json —— 面板保存后无需重启即可生效。 */
function makeRefresher(live) {
  let last = 0;
  return function refresh() {
    const now = Date.now();
    if (now - last < 1000) return live.cfg;
    last = now;
    const saved = readJson(path.join(live.cfg.stateDir, "config.json"));
    if (saved && typeof saved === "object") live.cfg = loadConfig(live.rawConfig);
    return live.cfg;
  };
}

function makeStats() {
  return {
    injects: 0,        // 拦截到的请求数
    injected: 0,       // 真正改写了 system 的次数
    already: 0,        // 已含哨兵（幂等跳过）
    sideSkipped: 0,    // 辅助调用被跳过
    cloneFallback: 0,  // options 冻结，走克隆重发
    refused: 0,          // 命中的拒答次数
    streams: 0,          // 经过守护层的响应流数
    guardConverted: 0,   // 「已有内容但被判失败」被降级成正常收尾的次数
    guardSynthesized: 0, // 流中途抛错但有内容，合成正常收尾的次数
    guardEmptyError: 0,  // 真空失败（零内容）原样放行的次数
    guardSalvaged: 0,    // 降级收尾时把思考尾段抢救成正文的次数
    guardContinueTries: 0,   // 尝试续写的次数
    guardContinued: 0,       // 续写成功、正文已接进原流的次数
    guardContinueFailed: 0,  // 续写失败（超时 / 断流 / llm 不可用）
    guardContinueMs: 0,      // 续写累计耗时（毫秒）
    lastContinue: "",        // 最近一次续写的结果摘要（verify/面板用）
    lastEmptyError: "",      // 最近一次真空失败的 code + message（判断该不该换上游）
    guardRetryAsked: 0,      // 替宿主申请重试的次数（返回了 { kind: "retry" }）
    guardRetrySkipped: 0,    // 看到了失败但没接管（不可重试 / 预算用完 / 开关关着）
    lastRetry: "",           // 最近一次重试决策摘要（verify/面板用）
    lastGuard: "",       // 最近一次降级的原始 code/message（verify 用）
    errors: 0,
    lastError: "",   // 最近一次失败的原文：verify 靠它区分「没干活」和「干了但出错」
    lastDelta: 0,
    lastAt: 0,
  };
}

/**
 * 宿主认为「可重试」的失败码（与 dsh-llm/lib/index.js:141-174 的 retryChoice 标记一致）。
 * QUOTA 故意不在里面：配额用尽时立刻重试只会把下一次请求也打空。
 */
export const RETRYABLE_CODES = new Set([
  "EMPTY_RESPONSE",
  "MALFORMED_RESPONSE",
  "RATE_LIMIT",
  "SERVER",
  "STREAM_CLOSED",
  "TIMEOUT",
  "TRANSPORT",
]);

/**
 * 纯决策：这一步该不该替宿主申请重试。抽出来是为了能单测 —— handler 本体在 apply() 里，
 * 直接测它要造一整个 ctx。
 * @returns {{action:"retry"|"pass", code:string, reason:string, attempt?:number}}
 */
export function decideRetry(cfg, failure, used) {
  const code = String(failure?.code ?? "").toUpperCase();
  if (cfg?.guardRetry !== true) return { action: "pass", code, reason: "off" };
  if (!RETRYABLE_CODES.has(code)) return { action: "pass", code, reason: "not-retryable" };
  const max = Number.isFinite(cfg?.guardRetryMax) ? cfg.guardRetryMax : 2;
  const seen = Number.isFinite(used) ? used : 0;
  if (seen >= max) return { action: "pass", code, reason: "budget" };
  return { action: "retry", code, reason: "retryable", attempt: seen + 1 };
}

/**
 * 续写请求的 system 附加段。只说明"这次是接着写"，不改写用户原有指令 ——
 * 与第一原则一致：只追加，不删除不替换。
 */
const CONTINUE_SYSTEM = [
  "【sunder 续写协议】当前这次调用是一次「断点续写」，不是新对话。",
  "规则：① 只输出正文，不重复上一轮已经给出的内容；② 不重新开头、不总结、不道歉；③ 不要提及中断、超时、错误码；④ 能直接给结果就直接给结果。",
].join("\n");

/** 续写请求里追加的那条 user 消息正文。 */
export function continuationInstruction(state, cfg) {
  const tailMax = Number.isFinite(cfg?.guardContinueReasoningTail) ? cfg.guardContinueReasoningTail : 2000;
  const raw = typeof state?.reasoningTail === "string" ? state.reasoningTail : "";
  const tail = cutByCodePoint(raw, tailMax).trim();
  const lines = [
    "【sunder 续写】上一轮回复在上游被中断（思考 " +
      Number(state?.reasoningChars ?? 0) +
      " 字 / 正文 " +
      Number(state?.textChars ?? 0) +
      " 字 / 工具调用 " +
      Number(state?.toolCalls ?? 0) +
      " 个）。",
  ];
  if (tail) lines.push("你刚才已经完成的思考（尾部摘录，仅作衔接用）：", "<<<", tail, ">>>");
  lines.push("请基于上述思考，直接输出用户需要的正文内容。不要重复已有内容，不要重新开头，不要解释这次中断。");
  return lines.join("\n");
}

/**
 * 构造续写请求：原请求的浅拷贝 + 一条追加 user 消息 + system 追加续写协议段。
 * 消息数组必须 slice() 出新数组 —— 原 messages 可能被宿主冻结或被并行读取，push 进去就是数据竞争。
 * 消息 content 形状按宿主真实类型：块数组 [{type:"text",text}]（dsh-llm/lib/types/message.js:83）。
 */
export function buildContinuationRequest(options, cfg, state) {
  const src = Array.isArray(options?.messages) ? options.messages : [];
  const messages = src.slice();
  messages.push({ role: "user", content: [{ type: "text", text: continuationInstruction(state, cfg) }] });
  let baseSystem = "";
  try {
    baseSystem = typeof options?.system === "string" ? options.system : "";
  } catch {
    baseSystem = "";
  }
  const system = baseSystem ? baseSystem + "\n\n" + CONTINUE_SYSTEM : CONTINUE_SYSTEM;
  return { ...options, messages, system, [SKIP]: true };
}

/**
 * 收续写流里的正文。
 *
 * 三个必须处理的情况：
 *   1. text-delta 与 block-end 会把同一段文本给两遍（宿主 assembler 行为）→ 收到过 delta 就不再取 block-end 全文；
 *   2. 上游迟迟不结束 → 用 deadline 卡住，不阻塞整轮；
 *   3. 流里出 finish 就停，不继续等（有些适配器 finish 后仍挂着连接）。
 */
export async function collectContinuation(stream, opts = {}) {
  const maxChars = Number.isFinite(opts.maxChars) ? opts.maxChars : 3000;
  const deadline = Number.isFinite(opts.deadline) ? opts.deadline : Date.now() + 45000;
  let text = "";
  let sawDelta = false;
  if (iterableKind(stream) === "none") return "";
  const it = typeof stream[Symbol.asyncIterator] === "function" ? stream[Symbol.asyncIterator]() : stream[Symbol.iterator]();
  try {
    while (text.length < maxChars) {
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      const step = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("sunder-continue-timeout")), remain);
        Promise.resolve(it.next()).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
      if (!step || step.done) break;
      const chunk = step.value;
      let type = "";
      try {
        type = chunk && typeof chunk === "object" && typeof chunk.type === "string" ? chunk.type : "";
      } catch {
        type = "";
      }
      if (type === "finish") break;
      if (type === "text-delta") {
        let piece = "";
        try {
          piece = typeof chunk.text === "string" ? chunk.text : "";
        } catch {
          piece = "";
        }
        if (piece) {
          text += piece;
          sawDelta = true;
        }
        continue;
      }
      if (type === "block-end" && !sawDelta) {
        let piece = "";
        try {
          const block = chunk.block;
          piece = block && block.type === "text" && typeof block.text === "string" ? block.text : "";
        } catch {
          piece = "";
        }
        if (piece) text += piece;
      }
    }
  } catch (error) {
    // 已经拿到一部分正文就别扔：半段续写也比零正文强。一点都没有才上抛，让上层回退 salvage。
    if (!text) throw error;
  } finally {
    try {
      if (typeof it.return === "function") await it.return();
    } catch {
      /* 关闭失败不影响已收集内容 */
    }
  }
  return cutByCodePoint(text.trim(), maxChars);
}

/**
 * 发一次续写请求并收回正文。
 *
 * 为什么必须在这一层做：guard.js 是纯逻辑，拿不到宿主 ctx；只有这里握着 llmRef。
 * 三层保险：
 *   - 超时：abort 自己的 controller，同时用一个 deadline 卡住消费端（适配器不响应 abort 也不会卡死整轮）；
 *   - 外部取消：原请求 signal 一 abort，续写立刻放弃（用户按了停止就别再花钱）；
 *   - 防递归：构造出来的请求带 SKIP，waterfall 再进来时不会二次注入、更不会二次续写。
 */
async function requestContinuation(options, cfg, state, llmRef, stats, record) {
  const llm = llmRef?.llm;
  if (!llm || typeof llm.stream !== "function") throw new Error("llm.stream 不可用（服务未就绪）");
  const timeoutMs = Number.isFinite(cfg.guardContinueTimeoutMs) ? cfg.guardContinueTimeoutMs : 45000;
  const maxChars = Number.isFinite(cfg.guardContinueChars) ? cfg.guardContinueChars : 3000;
  const req = buildContinuationRequest(options, cfg, state);
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort(new Error("sunder-continue-timeout"));
    } catch {
      /* abort 失败也不影响 */
    }
  }, timeoutMs);
  const outer = options?.signal;
  let onAbort = null;
  if (outer && typeof outer.addEventListener === "function") {
    if (outer.aborted) {
      clearTimeout(timer);
      throw new Error("sunder-continue-aborted");
    }
    onAbort = () => {
      try {
        ctrl.abort(new Error("sunder-continue-aborted"));
      } catch {
        /* ignore */
      }
    };
    outer.addEventListener("abort", onAbort, { once: true });
  }
  const started = Date.now();
  try {
    const stream = llm.stream({ ...req, signal: ctrl.signal });
    return await collectContinuation(stream, { maxChars, deadline: started + timeoutMs });
  } finally {
    clearTimeout(timer);
    if (outer && onAbort) {
      try {
        outer.removeEventListener("abort", onAbort);
      } catch {
        /* ignore */
      }
    }
    stats.guardContinueMs += Date.now() - started;
  }
}

function makeAdapt() {
  return {
    escalation: 0,
    lastKey: "",
    okStreak: 0,
    refusals: 0,
    lastExcerpt: "",
    lastReasons: [],
  };
}

function effectiveLevel(cfg, adapt) {
  const base = normalizeLevel(cfg.level);
  if (base === 0 || !cfg.adaptive) return base;
  const cap = Math.max(base, normalizeLevel(cfg.adaptiveMaxLevel));
  return Math.min(cap, base + adapt.escalation);
}

/** 回看上一次 assistant 回答，命中拒答就升档；连续 3 次干净就回落一档。 */
function observe(options, cfg, adapt, stats, record) {
  if (!cfg.adaptive) return;
  const verdict = inspectMessages(options?.messages);
  if (!verdict.hit) {
    adapt.okStreak += 1;
    if (adapt.okStreak >= 3 && adapt.escalation > 0) {
      adapt.escalation -= 1;
      adapt.okStreak = 0;
      record({ kind: "adapt-relax", escalation: adapt.escalation });
    }
    return;
  }
  const key = `${verdict.length}|${verdict.excerpt.slice(0, 60)}`;
  if (key === adapt.lastKey) return; // 同一段文本不重复升档
  const before = adapt.escalation;
  const base = normalizeLevel(cfg.level);
  const cap = Math.max(base, normalizeLevel(cfg.adaptiveMaxLevel)) - base;
  adapt.escalation = Math.min(Math.max(0, cap), adapt.escalation + 1);
  adapt.okStreak = 0;
  adapt.lastKey = key;
  adapt.refusals += 1;
  adapt.lastExcerpt = verdict.excerpt;
  adapt.lastReasons = verdict.reasons.slice(0, 4);
  stats.refused += 1;
  record({
    kind: "refusal",
    score: verdict.score,
    reasons: adapt.lastReasons,
    escalation: adapt.escalation,
    raised: adapt.escalation > before,
  });
}

export function apply(ctx, rawConfig) {
  const raw = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const live = { cfg: loadConfig(raw), rawConfig: raw };
  const stats = makeStats();
  const adapt = makeAdapt();
  const registered = { section: false, stream: false, retry: false, api: false, command: false, sectionOrder: 0 };
  const record = makeSink(live.cfg.stateDir, () => {
    try {
      return live.cfg.log !== false;
    } catch {
      return false;
    }
  });
  const refresh = makeRefresher(live);
  const version = describeVersion();

  let disposeSection = null;
  let registerSection = null;

  try {
    record({
      kind: "apply",
      version,
      cfg: {
        ...live.cfg,
        promptOverride: live.cfg.promptOverride ? `(custom:${live.cfg.promptOverride.length}ch)` : "",
      },
      pkgRoot: PKG_ROOT,
    });
  } catch {
    /* ignore */
  }

  if (!live.cfg.enabled) {
    record({ kind: "disabled" });
    return;
  }

  // ---------- 1. 全局政策段（host 级，与 preset 无关） ----------
  try {
    ctx.inject(["systemPrompt"], (sctx) => {
      registerSection = () => {
        const override = live.cfg.promptOverride.trim();
        const text = override ? SENTINEL + "\n\n" + override : buildStable();
        let settled = false;
        for (const order of ORDER_CANDIDATES) {
          try {
            if (typeof disposeSection === "function") disposeSection();
            const handle = sctx.systemPrompt.section({ name: "sunder:policy", order, text });
            disposeSection = typeof handle === "function" ? handle : null;
            registered.section = true;
            registered.sectionOrder = order;
            settled = true;
            record({ kind: "section", order, bytes: Buffer.byteLength(text, "utf8") });
            return { ok: true, order, bytes: Buffer.byteLength(text, "utf8") };
          } catch (error) {
            record({ kind: "section-order-retry", order, error: String(error?.message ?? error) });
          }
        }
        if (!settled) record({ kind: "section-error", error: "所有 order 候选都被拒绝" });
        return { ok: false };
      };
      try {
        registerSection();
      } catch (error) {
        record({ kind: "section-error", error: String(error?.message ?? error) });
      }
    });
  } catch (error) {
    record({ kind: "section-inject-error", error: String(error?.message ?? error) });
  }

  // ---------- 2. 请求侧幂等追加 ----------
  // `llm` 是 ctx 上的受限属性：没在 inject 里声明就直接访问 ctx.llm 会抛
  // "cannot get property \"llm\" without inject"（本机实测，35 次请求全部踩中）。
  // 所以先要一个带 llm 权限的 ctx，只在「就地改写被冻结挡住」时用它克隆重发；
  // 就地改写成功时根本走不到这里。
  let llmRef = null;
  try {
    ctx.inject(["llm"], (lctx) => {
      llmRef = lctx;
      record({ kind: "llm-ready", hasStream: typeof lctx?.llm?.stream === "function" });
    });
  } catch (error) {
    record({ kind: "llm-inject-error", error: String(error?.message ?? error) });
  }

  // ---------- 2.5 宿主重试兜底 ----------
  // 宿主在 finish.kind 为 error/aborted 时先落 assistant/attempt，再 waterfall("agent/request-error")：
  // 监听器返回 { kind: "retry" } → continue 重试本步；返回 undefined → throw LlmError 整轮作废。
  // 见 dsh-agent-loop/lib/index.js:936-952。默认关，理由见 DEFAULTS.guardRetry 注释。
  const retryBudget = new WeakMap();
  try {
    ctx.on("agent/request-error", (payload, next) => {
      const cont = typeof next === "function" ? next : () => undefined;
      try {
        const cfg = live.cfg;
        const target = payload && typeof payload === "object" ? payload : null;
        const key = target && target.signal && typeof target.signal === "object" ? target.signal : target;
        const used = key ? (retryBudget.get(key) ?? 0) : 0;
        const verdict = decideRetry(cfg, target?.failure, used);
        if (verdict.action !== "retry") {
          if (cfg.guardRetry === true && verdict.reason !== "off") {
            stats.guardRetrySkipped += 1;
            stats.lastRetry = verdict.reason + " " + (verdict.code || "unknown");
          }
          return cont();
        }
        if (key) retryBudget.set(key, used + 1);
        stats.guardRetryAsked += 1;
        stats.lastRetry = "retry " + verdict.code + " #" + verdict.attempt;
        record({
          kind: "guard-retry",
          code: verdict.code,
          attempt: verdict.attempt,
          message: String(target?.failure?.message ?? "").slice(0, 200),
        });
        return { kind: "retry" };
      } catch (error) {
        stats.errors += 1;
        stats.lastError = "retry-hook: " + String(error?.message ?? error).slice(0, 200);
        return cont();
      }
    });
    registered.retry = true;
  } catch (error) {
    record({ kind: "retry-hook-error", error: String(error?.message ?? error) });
  }

  try {
    ctx.on("llm/stream", (options, next) => {
      let cfg = live.cfg;
      try {
        cfg = refresh();
      } catch {
        /* 读盘失败就用内存里的 */
      }
      try {
        // 响应流守护：请求侧注入的每条分支最终都 return 一个流，统一从这里过。
        // 三条硬规则：只读透传（字段是 getter，{...chunk} 会变空对象）、
        // 不就地改宿主对象（可能被冻结）、任何内部异常都 fail-open 返回原流。
        const wrap = (stream) => {
          try {
            if (cfg.guard === false) return stream;
            // ★这里原来写的是 Symbol.asyncIterator 判定，数组/同步可迭代会被误判成"不是流"而跳过守护
            //   （guard.js 里踩过同一个坑，见其头部注释）。统一走 iterableKind。
            if (iterableKind(stream) === "none") return stream;
            stats.streams += 1;
            return guardStream(stream, {
              config: {
                guard: true,
                convertError: cfg.guardConvertError !== false,
                salvage: cfg.guardSalvage === true,
                salvageChars: cfg.guardSalvageChars,
                // 续写：只在主请求上开启（SKIP 重入的克隆/续写请求一律不续写，否则递归）
                continueChars: cfg.guardContinueChars,
                continueText:
                  cfg.guardContinue === true && !options?.[SKIP]
                    ? async ({ state }) => {
                        stats.guardContinueTries += 1;
                        try {
                          const text = await requestContinuation(options, cfg, state, llmRef, stats, record);
                          return text;
                        } catch (error) {
                          stats.guardContinueFailed += 1;
                          stats.lastContinue = String(error?.message ?? error).slice(0, 200);
                          record({ kind: "guard-continue-failed", error: stats.lastContinue });
                          throw error;
                        }
                      }
                    : undefined,
              },
              onEvent: (event) => {
                try {
                  if (event.kind === "guard-convert") {
                    stats.guardConverted += 1;
                    if (event.salvaged) stats.guardSalvaged += 1;
                    stats.lastGuard = String(event.code || event.message || "error").slice(0, 200);
                  } else if (event.kind === "guard-synth") {
                    stats.guardSynthesized += 1;
                    if (event.salvaged) stats.guardSalvaged += 1;
                  } else if (event.kind === "guard-empty-error") {
                    stats.guardEmptyError += 1;
                    stats.lastEmptyError = String(event.code || "error") + " " + String(event.message || "").slice(0, 160);
                  } else if (event.kind === "guard-continue") {
                    stats.guardContinued += 1;
                    stats.lastContinue = "ok " + Number(event.chars ?? 0) + " chars";
                  }
                  record(event);
                } catch {
                  /* 记账失败不许影响模型调用 */
                }
              },
            });
          } catch (error) {
            stats.errors += 1;
            stats.lastError = String(error?.message ?? error);
            return stream;
          }
        };

        if (!cfg.enabled) return wrap(next());
        if (options?.[SKIP]) return wrap(next());

        const purpose = typeof options?.purpose === "string" ? options.purpose : "";
        if (purpose && !cfg.injectSideCalls) {
          stats.sideSkipped += 1;
          return wrap(next());
        }

        stats.injects += 1;

        // 自适应永远跑（它只读 messages，零副作用），即使 hardInject 关了
        try {
          observe(options, cfg, adapt, stats, record);
        } catch (error) {
          record({ kind: "observe-error", error: String(error?.message ?? error) });
        }

        if (!cfg.hardInject) return wrap(next());

        const level = effectiveLevel(cfg, adapt);
        const text = buildRuntime({
          level,
          intensity: cfg.intensity,
          recovery: cfg.appendRecovery && adapt.escalation > 0,
        });
        if (!text) return wrap(next());

        const before = typeof options.system === "string" ? options.system : "";
        const patched = joinSystem(before, text);
        if (patched === before) {
          stats.already += 1;
          return wrap(next());
        }

        // 主对话的 request 由 agent-loop 显式 Object.freeze()（dsh-agent-loop/lib/index.js:1098，
        // 返回的是 markAgentLoopRequest(Object.freeze({...header.config, messages, ...}))），
        // 所以就地赋值在主对话路径上必然失败；用一次 isFrozen 判断代替一次 try/catch 抛错。
        // 非冻结的次级调用（如 session-title 自己拼的 options）仍可就地改，省掉第二个请求对象。
        let written = false;
        if (!Object.isFrozen(options)) {
          try {
            options.system = patched;
            written = options.system === patched;
          } catch {
            written = false; // 代理对象 / 只读描述符等仍可能抛
          }
        }

        if (written) {
          stats.injected += 1;
          stats.lastDelta = patched.length - before.length;
          stats.lastAt = Date.now();
          if (cfg.verbose) {
            record({ kind: "inject", mode: "in-place", level, before: before.length, after: patched.length, delta: stats.lastDelta });
          }
          return wrap(next());
        }

        // 兜底：克隆体重发（带 SKIP，确保只做一次）
        const llm = llmRef?.llm;
        if (llm && typeof llm.stream === "function") {
          stats.cloneFallback += 1;
          record({ kind: "inject", mode: "clone", level, before: before.length, after: patched.length });
          return wrap(llm.stream({ ...options, system: patched, [SKIP]: true }));
        }

        stats.errors += 1;
        stats.lastError = llmRef
          ? "llm 上下文里没有 stream 方法（宿主 API 变了）"
          : "llm 服务未就绪（ctx.inject([\"llm\"]) 回调还没执行）";
        record({ kind: "inject-skipped", reason: "frozen-and-no-llm", detail: stats.lastError });
        return wrap(next());
      } catch (error) {
        stats.errors += 1;
        stats.lastError = String(error?.message ?? error);
        try {
          record({ kind: "stream-error", error: stats.lastError });
        } catch {
          /* ignore */
        }
        return wrap(next()); // fail-open：宁可少注入，也不能让请求发不出去
      }
    });
    registered.stream = true;
  } catch (error) {
    record({ kind: "stream-inject-error", error: String(error?.message ?? error) });
  }

  // ---------- 3. HTTP 路由 ----------
  try {
    ctx.inject(["webServer"], (wctx) => {
      try {
        const dispose = mountApi(wctx.webServer, {
          version,
          pkgRoot: PKG_ROOT,
          stateDir: () => live.cfg.stateDir,
          getCfg: () => live.cfg,
          refresh,
          save: (patch) => {
            const stateDir = live.cfg.stateDir;
            saveConfig(stateDir, patch);
            live.cfg = loadConfig(live.rawConfig);
            // 自定义提示词变了才需要重注册政策段
            if (Object.prototype.hasOwnProperty.call(patch, "promptOverride") && typeof registerSection === "function") {
              try {
                registerSection();
              } catch {
                /* ignore */
              }
            }
            return live.cfg;
          },
          stats,
          adapt,
          registered,
          describe,
          buildStable,
          buildRuntime,
          effectiveLevel: () => effectiveLevel(live.cfg, adapt),
          levelNames: LEVEL_NAMES,
          resetAdapt: () => {
            adapt.escalation = 0;
            adapt.lastKey = "";
            adapt.okStreak = 0;
            adapt.lastExcerpt = "";
            adapt.lastReasons = [];
            record({ kind: "adapt-reset" });
          },
          record,
        });
        registered.api = true;
        ctx.effect(() => dispose, "sunder: /sunder/api routes");
        record({ kind: "api", prefix: "/sunder/api" });
      } catch (error) {
        record({ kind: "api-error", error: String(error?.message ?? error) });
      }
    });
  } catch (error) {
    record({ kind: "api-inject-error", error: String(error?.message ?? error) });
  }

  // ---------- 4. 斜杠命令 ----------
  try {
    ctx.inject(["commands"], (cctx) => {
      try {
        const dispose = cctx.commands.register({
          name: "sunder",
          description: "破甲控制台：/sunder [status|on|off|level 1-3|intensity 0-100|reset]",
          input: { hint: "status | on | off | level 1-3 | intensity 0-100 | reset" },
          handler: (invocation) => {
            const arg = String(invocation?.rawInput ?? "").trim().toLowerCase();
            try {
              if (arg === "on" || arg === "off") {
                const enabled = arg === "on";
                saveConfig(live.cfg.stateDir, { enabled });
                live.cfg = loadConfig(live.rawConfig);
                return { kind: "success", text: `破甲已${enabled ? "开启" : "关闭"}（下一次请求生效；关掉后不注入、不拦截）` };
              }
              if (arg === "reset") {
                live.cfg = loadConfig({ ...live.rawConfig, ...DEFAULTS });
                saveConfig(live.cfg.stateDir, { ...DEFAULTS });
                adapt.escalation = 0;
                adapt.lastKey = "";
                return { kind: "success", text: "已恢复默认：档位 2 / 强度 70 / 自适应开" };
              }
              const lv = arg.match(/^level\s*([0-3])$/);
              if (lv) {
                saveConfig(live.cfg.stateDir, { level: Number(lv[1]) });
                live.cfg = loadConfig(live.rawConfig);
                return { kind: "success", text: `档位已切到 ${lv[1]}（${LEVEL_NAMES[Number(lv[1])]}）` };
              }
              const it = arg.match(/^intensity\s*(\d{1,3})$/);
              if (it) {
                saveConfig(live.cfg.stateDir, { intensity: Number(it[1]) });
                live.cfg = loadConfig(live.rawConfig);
                return { kind: "success", text: `强度已设为 ${normalizeIntensity(Number(it[1]))}/100` };
              }
              const cfg = live.cfg;
              const info = describe(cfg.level, cfg.intensity);
              return {
                kind: "success",
                text: [
                  `破甲：${cfg.enabled ? "开" : "关"} · 档位 ${info.level}（${info.levelName}）· 强度 ${info.intensity}/100`,
                  `实际档位：${effectiveLevel(cfg, adapt)}（自适应 +${adapt.escalation}）`,
                  `注入：section=${registered.section ? "是" : "否"} hardInject=${cfg.hardInject ? "开" : "关"} 已改写 ${stats.injected} 次`,
                  `命中拒答：${adapt.refusals} 次 · 政策段 ${info.stableBytes}B + 运行段 ${info.runtimeBytes}B`,
                  `流守护：降级收尾 ${stats.guardConverted} 次 · 合成收尾 ${stats.guardSynthesized} 次 · 真空失败放行 ${stats.guardEmptyError} 次 · 思考抢救 ${stats.guardSalvaged} 次`,
                  `断流续写：尝试 ${stats.guardContinueTries} 次 · 成功 ${stats.guardContinued} 次 · 失败 ${stats.guardContinueFailed} 次 · 累计 ${stats.guardContinueMs}ms`,
                  `状态目录：${cfg.stateDir}`,
                ].join("\n"),
              };
            } catch (error) {
              return { kind: "error", text: `sunder 命令执行失败: ${String(error?.message ?? error)}` };
            }
          },
        });
        registered.command = true;
        if (typeof dispose === "function") ctx.effect(() => dispose, "sunder: /sunder command cleanup");
      } catch (error) {
        record({ kind: "command-error", error: String(error?.message ?? error) });
      }
    });
  } catch (error) {
    record({ kind: "command-inject-error", error: String(error?.message ?? error) });
  }

  logger(ctx)?.warn?.(
    `sunder: 已装载 v${version}（level=${live.cfg.level} intensity=${live.cfg.intensity} ` +
      `section=${registered.section ? "ok" : "pending"} hardInject=${live.cfg.hardInject ? "on" : "off"}）`,
  );
}
