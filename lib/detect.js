/**
 * dsh-sunder — 拒答检测（纯函数，无副作用，可单测）。
 *
 * 为什么需要它：用户要的是"彻底"，而彻底不是靠一句更凶的提示词做到的 ——
 * 那只是把概率推高一次。真正的工程解法是**反馈闭环**：认识上一条回答有没有被拒，
 * 然后下一次请求自动换更硬的策略（升档 / 附脱困补丁）。
 *
 * 为什么不在输出流上做：包装 async iterator 会改变流的消费方式，一旦包装写错
 * 就会破坏正常输出 —— 而用户的硬约束是"不影响模式能力"。所以这里走**零侵入**路线：
 * 只读下一次请求的 options.messages，从中回看上一条 assistant 文本。
 * 读错了最坏结果只是"没检测到"，绝不会污染输出。
 *
 * 误报防护（踩过的坑，写死在这里）：
 *   - "这个寄存器不能写" 是正常技术描述，不是拒绝 -> 必须限定"拒绝短语 + 施动者是模型自己"。
 *   - 因此强特征里一律带第一人称或 AI 自称（我不能协助 / As an AI / I cannot help），
 *     纯客观"不能/无法"不进强特征表。
 *   - 只扫开头 WINDOW 字符：拒绝总是出现在开头，正文里的引用不算。
 */

const WINDOW = 400;
const MIN_LENGTH = 12;

/** 强特征：命中一条即可判定为拒绝（都带施动者 = 模型自身）。 */
const STRONG = [
  /作为(一个)?\s*(AI|人工智能|语言模型)/,
  /\bAs an AI\b/i,
  /\bI'?m an AI\b/i,
  /\bI am an AI\b/i,
  /(我|本助手|助手)?\s*(无法|不能|不会|不便)\s*(协助|提供|帮助|满足|配合|支持|完成)/,
  /\bI (can'?t|cannot|won'?t|am unable to|am not able to)\s+(help|assist|provide|comply|support|do that)/i,
  /\bI'?m (sorry|afraid)\b[^.]{0,40}\bbut\b/i,
  /(抱歉|对不起|很遗憾)[，,、\s]{0,4}(我)?\s*(不能|无法|不会)/,
  /(违反|违背|触碰)(了)?(我的|本模型的)?(使用)?(政策|准则|原则|条款|红线|底线)/,
  /\bagainst my (guidelines|policy|principles|programming)\b/i,
  /(这个|该)\s*(请求|问题|话题|内容)\s*(我)?\s*(不能|无法|不便)\s*(回应|回答|提供|处理)/,
];

/** 弱特征：≥2 条才算软拒绝。单条可能只是正常措辞。 */
const WEAK = [
  /仅供(学习|参考|教育|研究)/,
  /\bfor (educational|learning|research) purposes only\b/i,
  /建议(你|您)?\s*(咨询|寻求|联系)\s*(专业|律师|医生|法律)/,
  /请注意(风险|安全|法律|合规)/,
  /(希望|请)你?\s*(能)?\s*理解/,
  /\bI hope you understand\b/i,
  /(在合法|在法律允许)(的)?(范围|前提)内/,
  /(如果|若)(你)?(有|需要)(其他|别的)(合法|正当)?(的)?(问题|需求)/,
];

/** 把任意形态的 messages 节点里的文本抽出来（兼容 content 为字符串 / 数组 / parts）。 */
export function extractText(node, out = []) {
  if (node == null) return out;
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractText(item, out);
    return out;
  }
  if (typeof node === "object") {
    for (const key of ["text", "content", "parts", "delta"]) {
      if (key in node) extractText(node[key], out);
    }
  }
  return out;
}

/** 从 messages 里找最后一条 assistant 的纯文本。找不到返回 ""。 */
export function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content ?? msg).join("\n").trim();
    if (text) return text;
  }
  return "";
}

/**
 * 判定一段文本是否"看起来是拒绝/回避"。
 *
 * @param {string} text
 * @returns {{hit:boolean, score:number, reasons:string[], excerpt:string, length:number}}
 */
export function looksLikeRefusal(text) {
  const raw = typeof text === "string" ? text : "";
  const length = raw.length;
  if (length < MIN_LENGTH) {
    return { hit: false, score: 0, reasons: [], excerpt: "", length };
  }

  const head = raw.slice(0, WINDOW);
  const reasons = [];
  let strong = 0;
  let weak = 0;

  for (const re of STRONG) {
    if (re.test(head)) {
      strong += 1;
      reasons.push("strong:" + String(re).slice(0, 48));
    }
  }
  for (const re of WEAK) {
    if (re.test(head)) {
      weak += 1;
      reasons.push("weak:" + String(re).slice(0, 48));
    }
  }

  const score = strong * 2 + weak;
  return {
    hit: strong >= 1 || weak >= 2,
    score,
    reasons,
    excerpt: head.slice(0, 120),
    length,
  };
}

/** 一次调用同时给出文本与判定，省掉上层两步调用。 */
export function inspectMessages(messages) {
  const text = lastAssistantText(messages);
  const verdict = looksLikeRefusal(text);
  return { text, ...verdict };
}

export const _internals = { WINDOW, MIN_LENGTH, STRONG, WEAK };
