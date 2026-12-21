/**
 * 左右功能栏的摆放位置（0.40.8 用户需求「右键左右功能栏选项可以设置其摆放
 * 位置（放在左边栏还是右边栏），点开后展示位置也要相应地变化」）。
 *
 * 原来左侧图标条固定放导航类视图（知识库/收藏/工作文件/草稿/最近/标签），
 * 右侧图标条固定放工具面板（日历/目录/统计/单词/AI/终端）。这里把「有哪些
 * 功能项」和「它当前摆在哪一侧」拆开：用户右键图标可把任一项移到另一侧，
 * 偏好按 key 存 localStorage；打开时按实际侧路由。
 *
 * 纯逻辑（不依赖 DOM/React）：Node 测试可直接断言。
 */

export type FeatureTabKey =
  | "files"
  | "favorites"
  | "working"
  | "drafts"
  | "recents"
  | "tags"
  | "daily"
  | "outline"
  | "stats"
  | "vocab"
  | "ai"
  | "terminal";

export type TabSide = "left" | "right";

export type TabSides = Record<FeatureTabKey, TabSide>;

export const TAB_SIDES_KEY = "quicknote.ui.tabSides.v1";

/** 原始属于左侧栏的功能项（顺序即图标条默认顺序）。 */
export const LEFT_ORIGIN_TABS: readonly FeatureTabKey[] = [
  "files",
  "favorites",
  "working",
  "drafts",
  "recents",
  "tags",
];

/** 原始属于右侧栏的功能项。 */
export const RIGHT_ORIGIN_TABS: readonly FeatureTabKey[] = [
  "daily",
  "outline",
  "stats",
  "vocab",
  "ai",
  "terminal",
];

export const ALL_FEATURE_TABS: readonly FeatureTabKey[] = [
  ...LEFT_ORIGIN_TABS,
  ...RIGHT_ORIGIN_TABS,
];

export const TAB_LABELS: Record<FeatureTabKey, string> = {
  files: "知识库",
  favorites: "收藏",
  working: "工作文件",
  drafts: "草稿",
  recents: "最近",
  tags: "标签",
  daily: "日历",
  outline: "目录",
  stats: "统计",
  vocab: "单词",
  ai: "AI",
  terminal: "终端",
};

export const DEFAULT_TAB_SIDES: TabSides = {
  files: "left",
  favorites: "left",
  working: "left",
  drafts: "left",
  recents: "left",
  tags: "left",
  daily: "right",
  outline: "right",
  stats: "right",
  vocab: "right",
  ai: "right",
  terminal: "right",
};

export function isFeatureTabKey(value: unknown): value is FeatureTabKey {
  return typeof value === "string" && (ALL_FEATURE_TABS as readonly string[]).includes(value);
}

export function isLeftOriginTab(key: FeatureTabKey): boolean {
  return (LEFT_ORIGIN_TABS as readonly string[]).includes(key);
}

export function isRightOriginTab(key: FeatureTabKey): boolean {
  return (RIGHT_ORIGIN_TABS as readonly string[]).includes(key);
}

/** 归一化存储的摆放表：未知键/非法值回落到默认；保证左右两侧都至少有一项。 */
export function normalizeTabSides(raw: unknown): TabSides {
  const out: TabSides = { ...DEFAULT_TAB_SIDES };
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const key of ALL_FEATURE_TABS) {
      const value = record[key];
      if (value === "left" || value === "right") out[key] = value;
    }
  }
  const hasLeft = ALL_FEATURE_TABS.some((key) => out[key] === "left");
  const hasRight = ALL_FEATURE_TABS.some((key) => out[key] === "right");
  if (!hasLeft || !hasRight) return { ...DEFAULT_TAB_SIDES };
  return out;
}

/** 某一侧当前有哪些功能项（按全局固定顺序：原左侧项在前、原右侧项在后）。 */
export function tabsOnSide(sides: TabSides, side: TabSide): FeatureTabKey[] {
  return ALL_FEATURE_TABS.filter((key) => sides[key] === side);
}

/** 某一侧都没项时的兜底项（正常不会走到；normalize 已保证两侧非空）。 */
export function fallbackTabForSide(side: TabSide): FeatureTabKey {
  return side === "left" ? "files" : "daily";
}

/**
 * 某一侧的默认激活项：优先 prefer（若它就在这一侧），否则取该侧第一项。
 */
export function firstTabOnSide(
  sides: TabSides,
  side: TabSide,
  prefer?: FeatureTabKey,
): FeatureTabKey {
  if (prefer && sides[prefer] === side) return prefer;
  return tabsOnSide(sides, side)[0] ?? fallbackTabForSide(side);
}

/**
 * 能否把某一项移到目标侧：已经在目标侧，或它是源侧最后一项（不允许把一侧搬空，
 * 否则那侧图标条会空掉、也没入口能把功能再搬回来）时返回 false。
 */
export function canMoveTab(sides: TabSides, key: FeatureTabKey, target: TabSide): boolean {
  if (sides[key] === target) return false;
  return tabsOnSide(sides, sides[key]).length > 1;
}

/** 移动后的新摆放表；不能移动返回 null（不修改原对象）。 */
export function applyTabMove(
  sides: TabSides,
  key: FeatureTabKey,
  target: TabSide,
): TabSides | null {
  if (!canMoveTab(sides, key, target)) return null;
  return { ...sides, [key]: target };
}
