/**
 * 可重绑定的全局快捷键（Obsidian「设置 → 快捷键」同思路）。
 *
 * 结构：一份**命令清单**（id + 中文名 + 默认键位）+ 一份**用户覆盖**（localStorage，
 * 本机偏好不进仓库）。匹配器把 KeyboardEvent 归一成 `Mod-Shift-B` 这样的组合串再比对，
 * Mod 在 Windows/Linux 是 Ctrl、macOS 是 Cmd——同一份配置跨平台语义一致。
 *
 * 设置面板的「捕获下一次按键」会临时挂起全局匹配（{@link isCapturing}），
 * 否则按 Ctrl+B 重绑时文件栏会先被切一下。编辑器内部的键位（Tab 跳格、Ctrl+S 保存）
 * 不在本模块管辖内——那些属于 CodeMirror 的 keymap，与此互不干扰。
 */

/** 快捷键的功能分组（设置页按此分组展示；空组不显示）。 */
export type HotkeyGroupId = "edit" | "file" | "markdown" | "nav" | "view" | "misc";

export const HOTKEY_GROUPS: { id: HotkeyGroupId; label: string }[] = [
  { id: "edit", label: "编辑" },
  { id: "file", label: "文件" },
  { id: "markdown", label: "Markdown" },
  { id: "nav", label: "导航" },
  { id: "view", label: "视图" },
  { id: "misc", label: "其他" },
];

export interface CommandKeys {
  id: string;
  /** 短名称（列表主文案，保持单行）。 */
  label: string;
  /** 辅助说明（名称下方弱化展示；完整说明也可 tooltip 查看）。 */
  desc?: string;
  group: HotkeyGroupId;
  /** 默认键位，`Mod-K` 形式；空数组 = 默认没有快捷键（仍可自定义绑定）。 */
  keys: string[];
}

/** 支持重绑定的命令清单。顺序即设置面板里的展示顺序。 */
export const COMMAND_KEYS: CommandKeys[] = [
  { id: "save", label: "保存当前笔记", desc: "立即落盘一次（平时自动保存）", group: "edit", keys: ["Mod-S"] },
  // 0.39.46 用户需求「未选中内容，使用 Ctrl+N 直接粘贴内容，同时设置内容最大
  // 标题等级」：Mod-N 让位给「粘贴并规范标题」，新建笔记改到 Mod-Shift-N。
  { id: "newNote", label: "新建笔记", desc: "可写 子目录/名称（0.39.46 起 Ctrl+Shift+N；Ctrl+N 改为粘贴并规范标题）", group: "edit", keys: ["Mod-Shift-N"] },
  {
    id: "pasteNormalized",
    label: "粘贴并规范标题",
    desc: "读取剪贴板后弹出标题级别选择（同「选区标题归一」）：选 H1–H6 则把内容里的最高级标题规范到该级、其余保持相对层级；选「原样粘贴」不调整。有选区则替换",
    group: "edit",
    keys: ["Mod-N"],
  },
  { id: "quickCapture", label: "快速笔记（收件箱）", desc: "速记追加到收件仓库，不切当前仓库（Ctrl+Shift+I/J 是 DevTools 保留键，勿绑）", group: "edit", keys: ["Mod-Alt-N"] },
  { id: "captureManager", label: "速记管理（收件箱）", desc: "标签筛选、按目标笔记归档、批量整理收件仓库的速记", group: "edit", keys: ["Mod-Alt-M"] },
  { id: "newDiary", label: "新建今日日记", desc: "按日期命名，落到日记目录", group: "edit", keys: [] },
  { id: "newFolder", label: "新建文件夹", group: "edit", keys: [] },
  { id: "toggleInlineCode", label: "切换行内代码", desc: "选中则包裹，再按取消", group: "edit", keys: ["Mod-`"] },
  { id: "toggleCodeBlock", label: "切换代码块", desc: "围栏包裹选区或插入空块", group: "edit", keys: ["Mod-Shift-`"] },
  {
    id: "copyCode",
    label: "复制行内代码 / 代码块",
    desc: "光标在行内代码里复制其内容；在代码块里复制整块代码（不含围栏）",
    group: "edit",
    keys: ["Mod-Shift-C"],
  },
  { id: "toggleBulletList", label: "切换无序列表", desc: "选中多行整体加/去「- 」标记", group: "markdown", keys: ["Mod-Shift-8"] },
  { id: "toggleNumberList", label: "切换有序列表", desc: "选中多行整体加/去「1. 」序号", group: "markdown", keys: ["Mod-Shift-9"] },
  {
    id: "toggleTaskList",
    label: "切换复选框（任务列表）",
    desc: "无选区作用于当前行；选中内容时每行各加一个「- [ ] 」复选框，再按整批去掉（0.39.12 用户反馈）",
    group: "markdown",
    keys: ["Mod-Shift-7"],
  },
  { id: "insertDate", label: "插入今天日期", desc: "在光标处插入当前日期（日记日期格式）", group: "edit", keys: ["Mod-Shift-D"] },
  { id: "insertTime", label: "插入当前时间", desc: "在光标处插入 HH:mm（Ctrl+Shift+T 是浏览器保留键，勿绑）", group: "edit", keys: ["Mod-Alt-T"] },
  { id: "toggleTags", label: "添加 / 管理标签", desc: "打开当前笔记的标签浮层", group: "edit", keys: ["Mod-Shift-G"] },
  {
    id: "addWord",
    label: "加入单词本",
    desc: "把选中的词（或光标所在词）记进账户级单词本（所有仓库共用），右侧面板的「单词」页签可复习",
    group: "edit",
    keys: ["Mod-Alt-V"],
  },
  {
    id: "addWordDialog",
    label: "手动添加单词…",
    desc: "弹窗输入单词加入单词本（不用先选中，类似快速笔记的快捷入口）",
    group: "edit",
    keys: ["Mod-Alt-U"],
  },
  {
    id: "ddlCapture",
    label: "收录语句（DDL / 实体）…",
    desc: "弹窗粘贴建表语句或 Java 类源码（class/interface/enum/record），自动识别后分别收进 DDL 库 / 实体库笔记，可指定项目段落（## 项目名）；笔记里悬停已收录的表名/类名会浮动显示。按了没反应多半是组合键被其他软件全局占用（QQ 的「锁定」默认就是 Ctrl+Alt+L），在这里改绑即可",
    group: "edit",
    keys: ["Mod-Alt-J"],
  },
  {
    id: "libraryManager",
    label: "语句库管理…",
    desc: "面板浏览库里已收录的全部表/类（DDL 库与 Java 实体库同一个面板，页签切换）：按项目分组、搜索过滤，每条可定位到库笔记对应行、复制语句、删除（两步确认）",
    group: "edit",
    keys: ["Mod-Alt-K"],
  },
  {
    id: "worklogManager",
    label: "工时记录…",
    desc: "整页管理仓库内的工时记录笔记（自动查找 工时记录.md）：按天查看工作条目与工时、搜索、新增/编辑/删除、定位到笔记对应行",
    group: "edit",
    keys: ["Mod-Alt-W"],
  },
  {
    id: "jsonPanel",
    label: "JSON / Base64 转换面板…",
    desc: "格式化 / 压缩 JSON，文本与 JSON 字符串互转（字符串化的多层一次解开）；自动识别并解码 base64（含 URL 里的片段）；打开时带入选区，结果可写回笔记或复制",
    group: "edit",
    keys: ["Mod-Alt-F"],
  },
  {
    id: "aiChat",
    label: "AI 对话…",
    desc: "在右侧面板与 设置 → AI 里配置的模型多轮对话；输入 @ 引用仓库文件，AI 回复可复制或插入笔记光标处",
    group: "edit",
    keys: ["Mod-Alt-I"],
  },
  { id: "openVaultPicker", label: "打开其他仓库…", group: "file", keys: [] },
  { id: "heading1", label: "标题 1", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-1"] },
  { id: "heading2", label: "标题 2", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-2"] },
  { id: "heading3", label: "标题 3", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-3"] },
  { id: "heading4", label: "标题 4", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-4"] },
  { id: "heading5", label: "标题 5", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-5"] },
  { id: "heading6", label: "标题 6", desc: "在光标行切换标题级别，再按取消", group: "markdown", keys: ["Mod-6"] },
  { id: "clampHeading", label: "选区标题归一…", desc: "弹窗选择级别：把选区内最高级标题设为该级，其余小标题保持层级相对平移；空选区作用于全文", group: "markdown", keys: [] },
  { id: "palette", label: "命令面板 / 全局搜索", desc: "搜索笔记、全文或执行命令", group: "nav", keys: ["Mod-K", "Mod-P"] },
  {
    id: "recentFiles",
    label: "最近文件…",
    desc: "类 IDEA 的最近文件弹窗：搜索 + 按一级目录筛选（Ctrl+E 已被「切换实时/源码」占用，默认 Ctrl+Shift+E）",
    group: "nav",
    keys: ["Mod-Shift-E"],
  },
  {
    id: "quickTodo",
    label: "快速添加待办…",
    desc: "弹窗记一条待办；正文可用「明天 / 2026-10-21」开头记到指定日（Ctrl+Shift+T 是浏览器保留键，勿绑）",
    group: "edit",
    keys: ["Mod-Alt-D"],
  },
  {
    id: "toggleBold",
    label: "切换粗体",
    desc: "选中则包裹 **，再按取消（0.22 起 Ctrl+B 让位给它，文件栏改 Ctrl+\\）",
    group: "markdown",
    keys: ["Mod-B"],
  },
  {
    id: "insertLink",
    label: "插入内部链接",
    desc: "选中文本包成 [[链接]]：选区恰好是库内笔记名（或含 / 的路径）就当目标，否则当别名、光标停到前面的目标槽位直接打笔记名（[[长名.md|别名]] 的书写顺序）；光标已在链接里再按取消。外部链接不用它，直接粘贴网址即可",
    group: "markdown",
    keys: ["Mod-Shift-K"],
  },
  { id: "toggleLeft", label: "收起 / 展开文件栏", desc: "默认 Ctrl+\\（Ctrl+B 已让位给粗体，Obsidian 同款）", group: "nav", keys: ["Mod-\\"] },
  { id: "toggleRight", label: "收起 / 展开右侧面板", group: "nav", keys: ["Mod-Shift-B"] },
  { id: "gotoEnd", label: "跳到笔记末尾", desc: "光标移到当前笔记最后一行并滚动到位", group: "nav", keys: ["Mod-End"] },
  { id: "zen", label: "专注模式", desc: "隐藏两侧栏与状态栏", group: "nav", keys: ["Mod-Shift-F"] },
  { id: "toggleMode", label: "切换实时 / 源码", group: "view", keys: ["Mod-E"] },
  { id: "openSettings", label: "打开设置", group: "misc", keys: ["Mod-,"] },
  { id: "syncNow", label: "立即同步", group: "misc", keys: [] },
];

const STORAGE_KEY = "quicknote.hotkeys";

type Overrides = Record<string, string[]>;

function loadOverrides(): Overrides {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Overrides) : {};
  } catch {
    return {};
  }
}

let overrides: Overrides = loadOverrides();
const listeners = new Set<() => void>();

// ---------------------------------------------------------------- 启用/停用

/**
 * 每条快捷键可单独停用（0.20 用户反馈：快捷键设置要能勾选启用）。
 * 与键位覆盖分开存，互不牵连；停用的命令只是不再被**键盘**触发，
 * 命令面板手动执行不受影响。
 */
const DISABLED_KEY = "quicknote.hotkeys.disabled";

function loadDisabled(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(DISABLED_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

let disabledIds: Set<string> = loadDisabled();

/** 该命令当前是否响应键盘快捷键（命令面板不受此限制）。 */
export function isHotkeyEnabled(id: string): boolean {
  return !disabledIds.has(id);
}

export function setHotkeyEnabled(id: string, enabled: boolean): void {
  if (!COMMAND_KEYS.some((cmd) => cmd.id === id)) return;
  const next = new Set(disabledIds);
  if (enabled) next.delete(id);
  else next.add(id);
  disabledIds = next;
  if (typeof localStorage !== "undefined") {
    try {
      if (next.size === 0) localStorage.removeItem(DISABLED_KEY);
      else localStorage.setItem(DISABLED_KEY, JSON.stringify([...next]));
    } catch {
      // 存不进去只影响下次启动，本次会话照常生效
    }
  }
  for (const listener of listeners) listener();
}

/** 命令当前生效的键位（默认 + 覆盖）。 */
export function bindingFor(id: string): string[] {
  const override = overrides[id];
  if (override) return override;
  return COMMAND_KEYS.find((cmd) => cmd.id === id)?.keys ?? [];
}

/** 全部命令与当前键位（面板渲染用，返回新数组，可直接当 state 用）。 */
export function allBindings(): CommandKeys[] {
  return COMMAND_KEYS.map((cmd) => ({ ...cmd, keys: bindingFor(cmd.id) }));
}

/** 写入一条覆盖；null 恢复默认，空数组 = 明确清空（「未设置」）。与默认相同的写入不占存储。没有覆盖时清掉存储键。 */
export function setBinding(id: string, keys: string[] | null): void {
  const def = COMMAND_KEYS.find((cmd) => cmd.id === id);
  if (!def) return;
  // 区分两种「不是自定义值」：null（或恰好等于默认）= 回到默认；[] = 用户明确
  // 清空。此前把空数组也当恢复默认，导致删掉最后一个键位时键帽“弹回”默认
  // 键——删除看起来像失效。
  if (keys === null || keys.join(",") === def.keys.join(",")) {
    delete overrides[id];
  } else {
    overrides[id] = keys;
  }
  if (typeof localStorage !== "undefined") {
    try {
      if (Object.keys(overrides).length === 0) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    } catch {
      // 存不进去只影响下次启动的绑定，本次会话照常生效
    }
  }
  for (const listener of listeners) listener();
}

export function onHotkeysChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 把 event.key 归一成组合串里的键名：字母统一大写，其余保留专名。 */
function keyName(key: string): string {
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  if (key === " ") return "Space";
  if (key === "Escape") return "Esc";
  return key;
}

/** 从键盘事件算出与键位串同口径的组合（`Mod-Shift-B`）。 */
export function comboOf(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(keyName(event.key));
  return parts.join("-");
}

/**
 * 用 `event.code` 归一的组合串；无法归一时返回 null。
 *
 * Shift 会改写 `event.key`（Shift+反引号是 `~`、Shift+8 是 `*`），按 key 匹配会让
 * 「切换代码块」的 `Mod-Shift-\``、「切换无序列表」的 `Mod-Shift-8` 永远打不中。
 * code（物理键位）与键盘布局无关，捕获与匹配两侧都要用它兜底。
 */
const CODE_KEY_NAMES: Record<string, string> = {
  Backquote: "`",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",
  Digit0: "0",
  Minus: "-",
  Equal: "=",
};

export function comboOfCode(event: KeyboardEvent): string | null {
  const name = CODE_KEY_NAMES[event.code];
  if (!name) return null;
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Mod");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  parts.push(name);
  return parts.join("-");
}

// ---------------------------------------------------------------- 捕获模式

let capturing = false;

/** 设置面板正在「捕获下一次按键」时，全局快捷键必须让路。 */
export function isCapturing(): boolean {
  return capturing;
}

export function setCapturing(value: boolean): void {
  capturing = value;
}

// ---------------------------------------------------------------- 匹配与显示

/** 命中键位的命令；没有绑定、正在捕获或该命令已停用时返回 null。 */
export function matchCommand(
  event: KeyboardEvent,
  commands: readonly CommandKeys[] = allBindings(),
): CommandKeys | null {
  if (capturing) return null;
  const combo = comboOf(event);
  return commands.find((cmd) => cmd.keys.includes(combo) && !disabledIds.has(cmd.id)) ?? null;
}

export function resetAllBindings(): void {
  overrides = {};
  disabledIds = new Set();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(DISABLED_KEY);
    } catch {
      // 同 setBinding：清不掉只影响下次启动
    }
  }
  for (const listener of listeners) listener();
}

// 跨窗口热加载（0.23 用户反馈）：每个仓库窗口是独立进程，另一窗口改键位/停用
// 状态只落了 localStorage，本窗口的内存副本不会自己变（重启前两窗口键位不一致）。
// storage 事件只在**别的**窗口触发，正好把新值拉进来并广播给匹配器。
// 本窗口自己的写入不触发 storage 事件，没有回环。
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== DISABLED_KEY && event.key !== null) return;
    const previousBindings = JSON.stringify(overrides);
    const previousDisabled = JSON.stringify([...disabledIds].sort());
    overrides = loadOverrides();
    disabledIds = loadDisabled();
    if (JSON.stringify(overrides) === previousBindings && JSON.stringify([...disabledIds].sort()) === previousDisabled) {
      return;
    }
    for (const listener of listeners) listener();
  });
}

// ---------------------------------------------------------------- 导入 / 导出

/** 导出当前自定义键位与停用清单为 JSON 文本（只含用户改动；恢复默认的键不占条目）。 */
export function exportBindings(): string {
  // 导出内存态（setBinding 对内存与 localStorage 同步写入；重读存储在无
  // localStorage 的环境如 Node 测试里会拿到空表）
  return JSON.stringify({ version: 1, bindings: overrides, disabled: [...disabledIds] }, null, 2);
}

/** 旧版逐级标题归一命令（0.20 起合并为一条弹窗命令）的迁移映射。 */
const LEGACY_IDS: Record<string, string> = {
  clampHeading1: "clampHeading",
  clampHeading2: "clampHeading",
  clampHeading3: "clampHeading",
  clampHeading4: "clampHeading",
  clampHeading5: "clampHeading",
  clampHeading6: "clampHeading",
};

/**
 * 从 JSON 文本导入键位覆盖，返回导入的条数。
 * 无法解析、条目指向不存在的命令、键位值不是字符串数组时抛错（调用方提示）。
 */
export function importBindings(text: string): number {
  const parsed: unknown = JSON.parse(text);
  const record =
    parsed && typeof parsed === "object" && ("bindings" in parsed || "disabled" in parsed)
      ? (parsed as { bindings: unknown; disabled?: unknown })
      : { bindings: parsed };
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("文件里没有键位配置");
  }
  const bindingsRaw = record.bindings;
  if (!bindingsRaw || typeof bindingsRaw !== "object" || Array.isArray(bindingsRaw)) {
    throw new Error("文件里没有键位配置");
  }
  const known = new Set(COMMAND_KEYS.map((c) => c.id));
  const entries = Object.entries(bindingsRaw as Record<string, unknown>);
  for (const [rawId, keys] of entries) {
    const id = known.has(rawId) ? rawId : LEGACY_IDS[rawId];
    if (!id) throw new Error(`未知命令：${rawId}`);
    if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) {
      throw new Error(`命令 ${rawId} 的键位格式不正确`);
    }
  }
  for (const [rawId, keys] of entries) {
    setBinding(known.has(rawId) ? rawId : LEGACY_IDS[rawId], keys as string[]);
  }
  const disabled = (record as { disabled?: unknown }).disabled;
  if (Array.isArray(disabled)) {
    for (const rawId of disabled) {
      if (typeof rawId !== "string") continue;
      const id = known.has(rawId) ? rawId : LEGACY_IDS[rawId];
      if (id) setHotkeyEnabled(id, false);
    }
  }
  return entries.length;
}

// ---------------------------------------------------------------- 键帽显示

const IS_MAC =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

/** 单个键位的展示名：Mac 用 ⌘⌥⇧，Windows 用 Ctrl Alt Shift。 */
function keyDisplayName(part: string): string {
  if (part === "Mod") return IS_MAC ? "⌘" : "Ctrl";
  if (part === "Alt") return IS_MAC ? "⌥" : "Alt";
  if (part === "Shift") return IS_MAC ? "⇧" : "Shift";
  const arrows: Record<string, string> = {
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
  };
  return arrows[part] ?? part;
}

/**
 * 把组合串拆成键帽序列：`Mod-Shift-\`` → ["Ctrl", "Shift", "`"]（Mac 为 ⌘⇧`）。
 * 供设置页的键帽渲染；状态栏/命令面板的文本提示仍用 {@link formatKey}。
 */
export function keycapParts(combo: string): string[] {
  const parts = combo.split("-").filter((part) => part !== "");
  if (parts.length === 0) return [combo];
  return parts.map(keyDisplayName);
}

/** `Mod-Comma` → `Ctrl ,`（macOS 上 Mod 显示为 Cmd）。给界面上的 kbd 标签用。 */
export function formatKey(combo: string): string {
  const mod = navigator.platform.toLowerCase().includes("mac") ? "Cmd" : "Ctrl";
  return combo.replace(/^Mod-/, `${mod} `).replace(/-/g, " ");
}
