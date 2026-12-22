/**
 * 详情抽屉宽度夹取（0.40.11，纯函数便于 Node 断言）。
 *
 * `.cm-drawer` 宽度夹在 [min, min(max, 视口宽 - 60)]——60px 是给左侧内容区
 * 留的最小可视宽度，与样式里的 `max-width: calc(100vw - 60px)` 同口径。
 */
export function clampDrawerWidth(width: number, min: number, max: number, viewportWidth: number): number {
  const upper = Math.max(min, Math.min(max, Math.max(0, viewportWidth) - 60));
  if (!Number.isFinite(width)) return min;
  return Math.min(upper, Math.max(min, Math.round(width)));
}
