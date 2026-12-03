/**
 * token 用量（0.39.47 用户需求「agent 添加上下文使用信息，token 使用量信息」）。
 *
 * 首选供应商流里的真实 usage（xsAI `step.done.usage`，需要
 * `streamOptions.includeUsage`）；网关不返回时按字符估算并标注「约」。
 */

export interface TokenUsage {
  /** 本轮所有步骤的输入 token 合计（含重复计费的多步工具循环）。 */
  input: number;
  output: number;
  total: number;
  /** 最后一次请求的输入 token = 当前上下文占用（未提供时取 input）。 */
  context: number;
  /** true = 网关没给 usage，按字符估算。 */
  estimated: boolean;
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, total: 0, context: 0, estimated: false };
}

/**
 * 粗略估算 token：中文/日韩/全角标点按 1.5 token/字，其余按 1.3 token/词。
 * 只用于网关不返回 usage 时的展示（界面标注「约」），不参与计费。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(/[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g);
  const cjkCount = cjk ? cjk.length : 0;
  const rest = text
    .replace(/[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g, " ")
    .trim();
  const words = rest === "" ? 0 : rest.split(/\s+/).length;
  return Math.ceil(cjkCount * 1.5 + words * 1.3);
}

/** 把消息内容（字符串或分段数组）拼成纯文本用于估算。 */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object") return "";
        const item = part as { type?: unknown; text?: unknown };
        if (item.type === "text" && typeof item.text === "string") return item.text;
        // 图片附件按固定预算估个大概（base64 长度不能当 token 用）
        if (item.type === "image_url") return "「图片」".repeat(20);
        return "";
      })
      .join("\n");
  }
  return "";
}

/** 1.2k / 12.3k / 1.0m 这类紧凑显示（上下文进度条用）。 */
export function formatTokens(value: number): string {
  const n = Math.max(0, Math.round(value));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}
