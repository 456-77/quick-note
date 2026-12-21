/**
 * 桌面三栏（左栏 / 编辑区 / 右栏）的响应式宽度分配。
 *
 * 背景（0.40.7 修复用户反馈「响应式布局发现右边栏内容被截断了」）：左右栏宽度
 * 是用户拖出来的持久化偏好（220~560px），顶栏外缘图标条又各占 40px；窗口缩窄
 * 后三者之和超过视口时，flex 只能把编辑区压成 0，剩下的侧栏直接溢出窗口右缘
 * ——表现为右侧日历/日记/待办被裁掉一截、右侧图标条整条看不见。
 *
 * 这里把「偏好宽度」和「当前视口下的实际宽度」分开：
 *  - fitSidebarLayout：窗口缩窄时按偏好比例收缩两栏（不低过地板 220），优先给
 *    编辑区留 editorMin；实在放不下时宁让编辑区再小一点，也绝不让整窗横向溢出；
 *    窗口恢复变宽后偏好原样生效。
 *  - dragSidebarLayout：拖动分界线时按拖动前的**实际宽度**起算，被拖那一侧 1:1
 *    响应，空间不够时压缩另一侧（另一侧可低到地板）；拖动结束把两侧实际宽度
 *    写回偏好。
 *
 * 纯逻辑（不依赖 DOM/React）：Node 测试可直接断言。
 */

/** 桌面左右外缘图标条宽度（与 CSS .side-strip 的 40px 同口径）。 */
export const SIDEBAR_STRIP_WIDTH = 40;
/** 缩放窗口时优先给中间编辑区保留的最小宽度。 */
export const RESPONSIVE_EDITOR_MIN = 220;
/** 响应式收缩时单侧面板的地板（与拖拽下限 SIDEBAR_MIN_WIDTH 同值）。 */
export const RESPONSIVE_PANEL_FLOOR = 220;
/** 拖拽上限（与 App.SIDEBAR_MAX_WIDTH 同值）。 */
export const SIDEBAR_PREF_MAX = 560;

export interface SidebarLayoutParams {
  /** 当前窗口内容区宽度（window.innerWidth）。 */
  viewport: number;
  /** 左栏持久化偏好宽度。 */
  leftPref: number;
  /** 右栏持久化偏好宽度。 */
  rightPref: number;
  leftOpen: boolean;
  rightOpen: boolean;
  /** 两侧图标条总宽，默认 80（2 × 40）。 */
  stripTotal?: number;
  /** 优先留给编辑区的最小宽度，默认 220。 */
  editorMin?: number;
  /** 单侧面板地板，默认 220。 */
  floor?: number;
}

export interface SidebarLayout {
  left: number;
  right: number;
  /** 编辑区实际可用宽度（可能低于 editorMin——面板地板优先于编辑区）。 */
  editor: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const safeNumber = (value: number, fallback: number): number =>
  Number.isFinite(value) ? value : fallback;

/** 当前视口下两侧面板可用总预算（绝不超过窗口减去图标条后的宽度）。 */
function panelBudget(opts: {
  viewport: number;
  stripTotal?: number;
  editorMin?: number;
  floor?: number;
  openCount: number;
}): { available: number; budget: number } {
  const strip = Math.max(0, opts.stripTotal ?? SIDEBAR_STRIP_WIDTH * 2);
  const editorMin = Math.max(0, opts.editorMin ?? RESPONSIVE_EDITOR_MIN);
  const floor = Math.max(0, opts.floor ?? RESPONSIVE_PANEL_FLOOR);
  const available = Math.max(0, opts.viewport - strip);
  // 先尝试给编辑区留 editorMin；若面板连地板都保不住，则地板优先（编辑区让位），
  // 但总宽仍以 available 封顶，保证任何窗口下都不会横向溢出。
  const withEditorReserve = Math.max(0, available - editorMin);
  const budget = Math.min(available, Math.max(withEditorReserve, opts.openCount * floor));
  return { available, budget };
}

/**
 * 静态布局：把两栏偏好宽度按当前视口收缩到不溢出。
 * 收缩顺序：按偏好比例等比缩小 → 触到地板的一侧钉住 → 剩余超额由另一侧承担。
 */
export function fitSidebarLayout(params: SidebarLayoutParams): SidebarLayout {
  const floor = Math.max(0, params.floor ?? RESPONSIVE_PANEL_FLOOR);
  const leftOpen = params.leftOpen;
  const rightOpen = params.rightOpen;
  const openCount = (leftOpen ? 1 : 0) + (rightOpen ? 1 : 0);
  const { available, budget } = panelBudget({
    viewport: safeNumber(params.viewport, 0),
    stripTotal: params.stripTotal,
    editorMin: params.editorMin,
    floor: params.floor,
    openCount,
  });
  if (openCount === 0) return { left: 0, right: 0, editor: Math.floor(available) };

  let left = leftOpen ? Math.max(floor, safeNumber(params.leftPref, floor)) : 0;
  let right = rightOpen ? Math.max(floor, safeNumber(params.rightPref, floor)) : 0;
  const total = left + right;

  if (total > budget) {
    const factor = budget / total;
    left *= factor;
    right *= factor;
    // 等比结果触到地板的一侧钉住；受保护侧导致的总和超额由另一侧剩余空间吸收
    if (leftOpen && left < floor) left = floor;
    if (rightOpen && right < floor) right = floor;
    const excess = left + right - budget;
    if (excess > 0) {
      const leftSlack = leftOpen ? Math.max(0, left - floor) : 0;
      const rightSlack = rightOpen ? Math.max(0, right - floor) : 0;
      const slackTotal = leftSlack + rightSlack;
      if (slackTotal > 0) {
        const takeLeft = Math.min(leftSlack, (excess * leftSlack) / slackTotal);
        left -= takeLeft;
        const takeRight = Math.min(rightSlack, excess - takeLeft);
        right -= takeRight;
      }
    }
  }

  // 向下取整保证总和 ≤ 预算（少掉的小数位留给编辑区）
  let finalLeft = leftOpen ? Math.floor(left + 1e-6) : 0;
  let finalRight = rightOpen ? Math.floor(right + 1e-6) : 0;
  const overflow = finalLeft + finalRight - budget;
  if (overflow > 0) {
    if (rightOpen && finalRight - overflow >= floor) finalRight -= overflow;
    else if (leftOpen && finalLeft - overflow >= floor) finalLeft -= overflow;
    else finalRight = rightOpen ? Math.max(0, finalRight - overflow) : finalRight;
  }
  return {
    left: finalLeft,
    right: finalRight,
    editor: Math.max(0, Math.floor(available - finalLeft - finalRight)),
  };
}

export interface SidebarDragParams {
  side: "left" | "right";
  /** 向「变宽」方向的位移（px）：左栏向右拖为正，右栏向左拖为正。 */
  delta: number;
  /** 拖动开始时的实际布局（fitSidebarLayout 结果）。 */
  start: Pick<SidebarLayout, "left" | "right">;
  leftOpen: boolean;
  rightOpen: boolean;
  viewport: number;
  maxPref?: number;
  stripTotal?: number;
  editorMin?: number;
  floor?: number;
}

/**
 * 拖动中的实时布局：被拖侧从拖动前的实际宽度起算、1:1 跟随位移（夹在
 * [floor, 上限] 内），另一侧空间不足时最低可让到 floor；另一侧原本就宽于剩余
 * 空间时也被压到剩余空间。返回整数像素且总和不超过面板预算。
 */
export function dragSidebarLayout(params: SidebarDragParams): SidebarLayout {
  const floor = Math.max(0, params.floor ?? RESPONSIVE_PANEL_FLOOR);
  const maxPref = Math.max(floor, params.maxPref ?? SIDEBAR_PREF_MAX);
  const leftOpen = params.leftOpen;
  const rightOpen = params.rightOpen;
  const openCount = (leftOpen ? 1 : 0) + (rightOpen ? 1 : 0);
  const { available, budget } = panelBudget({
    viewport: safeNumber(params.viewport, 0),
    stripTotal: params.stripTotal,
    editorMin: params.editorMin,
    floor: params.floor,
    openCount,
  });
  const startLeft = leftOpen ? Math.max(floor, safeNumber(params.start.left, floor)) : 0;
  const startRight = rightOpen ? Math.max(floor, safeNumber(params.start.right, floor)) : 0;
  if (openCount === 0) return { left: 0, right: 0, editor: Math.floor(available) };

  // 极端窄窗：预算连两侧地板都放不下 → 退化为静态等比收缩（永不溢出）
  if (budget < openCount * floor) {
    return fitSidebarLayout({
      viewport: params.viewport,
      leftPref: startLeft,
      rightPref: startRight,
      leftOpen,
      rightOpen,
      stripTotal: params.stripTotal,
      editorMin: params.editorMin,
      floor: params.floor,
    });
  }

  const delta = safeNumber(params.delta, 0);
  let left = startLeft;
  let right = startRight;
  if (params.side === "left") {
    if (!leftOpen) return { left, right, editor: Math.max(0, Math.floor(available - left - right)) };
    const maxAllowed = Math.min(maxPref, rightOpen ? budget - floor : budget);
    left = clamp(startLeft + delta, floor, Math.max(floor, maxAllowed));
    if (rightOpen) {
      right = clamp(Math.min(startRight, budget - left), floor, maxPref);
      if (left + right > budget) left = Math.max(floor, budget - right);
    }
  } else {
    if (!rightOpen) return { left, right, editor: Math.max(0, Math.floor(available - left - right)) };
    const maxAllowed = Math.min(maxPref, leftOpen ? budget - floor : budget);
    right = clamp(startRight + delta, floor, Math.max(floor, maxAllowed));
    if (leftOpen) {
      left = clamp(Math.min(startLeft, budget - right), floor, maxPref);
      if (left + right > budget) right = Math.max(floor, budget - left);
    }
  }

  let finalLeft = leftOpen ? Math.floor(left + 1e-6) : 0;
  let finalRight = rightOpen ? Math.floor(right + 1e-6) : 0;
  const overflow = finalLeft + finalRight - budget;
  if (overflow > 0) {
    if (rightOpen && finalRight - overflow >= floor) finalRight -= overflow;
    else if (leftOpen && finalLeft - overflow >= floor) finalLeft -= overflow;
    else finalRight = rightOpen ? Math.max(0, finalRight - overflow) : finalRight;
  }
  return {
    left: finalLeft,
    right: finalRight,
    editor: Math.max(0, Math.floor(available - finalLeft - finalRight)),
  };
}
