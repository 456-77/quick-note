/**
 * 滚动位置锚点（0.39.59 修复「切换标签再切回，阅读位置上移」）。
 *
 * 只按像素 scrollTop 恢复在 CM6 里不可靠：`setState` 换成另一篇文档后，高度图
 * 仍是上一篇的实测值/估算值，随后真实测量落地时**滚动锚定**会修正 scrollTop。
 * 实测（2026-12-14 用户反馈，700 行长文档）：切走时在第 349 行，切回后落到
 * 第 356 行、scrollTop +116px；再切一轮再 +116px。
 *
 * 修复：保存 scrollTop 的同时记下「视口顶部可见行的文档位置 + 行内偏移」，
 * 恢复时在测量稳定的几个时间点按文档位置重新对齐——无论上方内容渲染后变高
 * 还是变矮，读的那一行都钉在视口顶部原来的高度上。
 *
 * 纯逻辑（不依赖 CodeMirror）：Node 测试可直接断言。
 */

/** 一个标签的滚动锚点。 */
export interface ScrollAnchor {
  /** 视口顶部可见行块的起始文档偏移。 */
  pos: number;
  /** 该行块顶边相对视口顶部的像素偏移（0 = 刚好贴顶）。 */
  offset: number;
  /** 保存时的 scrollTop，仅用于诊断/兜底。 */
  top: number;
}

/** lineBlockAtHeight / lineBlockAt 返回值的必要字段。 */
export interface BlockLike {
  from: number;
  top: number;
  height: number;
}

/** 视口顶部像素值 → 锚点。offset 钳在块内（滚动停在块上方时为 0）。 */
export function anchorAt(top: number, block: BlockLike): ScrollAnchor {
  const inside = top - block.top;
  const offset = Math.min(Math.max(inside, 0), Math.max(block.height - 1, 0));
  return { pos: block.from, offset, top };
}

/** 锚点 → 该锚定行贴住视口顶部时应有的 scrollTop。 */
export function targetTop(anchor: ScrollAnchor, block: BlockLike): number {
  const offset = Math.min(Math.max(anchor.offset, 0), Math.max(block.height - 1, 0));
  return block.top + offset;
}
