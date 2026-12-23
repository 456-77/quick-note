/**
 * agent 单轮工具调用步数上限的纯函数（0.40.13，12-23 反馈「agent 单轮对话工具
 * 调用 30 上限还是太少了，不限置或者在 ai 设置中自定义上限」）。
 *
 * 约定：0 = 不限制（默认）；正整数 = 第 N 步后收尾（每一步 = 一次模型响应，
 * 可包含多个工具调用）；上限夹在 10000 防异常大数拖垮 xsAI 步数计数器。
 */

/** 解析/规范化设置里的 aiAgentMaxSteps（非法值回落 0 = 不限制）。 */
export function normalizeAgentMaxSteps(value: unknown): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(10000, Math.trunc(raw));
}
