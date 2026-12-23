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

/**
 * 构造 xsAI 的 stopWhen 判定函数（0.40.14 修：不能给 xsAI 传 undefined——
 * xsAI 在 `options.stopWhen ?? stepCountAtLeast(1)` 里把缺省当「1 步就停」，
 * 于是不限制（0）时第一步返回的工具调用全被拦下不执行，用户看到「达到上限」）。
 * 这里**永远返回一个函数**：maxSteps = 0 时恒 false（不设上限，模型不再发
 * 工具调用时由 streamText 自身的 `validToolCalls.length > 0` 自然结束循环）。
 * 判定口径与 xsAI `stepCountAtLeast` 一致：context.steps 已包含当前步。
 */
export function agentStopWhen(
  maxStepsRaw: unknown,
): (context: { steps: readonly unknown[] }) => boolean {
  const limit = normalizeAgentMaxSteps(maxStepsRaw);
  return (context) => limit > 0 && context.steps.length >= limit;
}
