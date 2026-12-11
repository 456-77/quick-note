/**
 * 编辑器 slash 命令菜单（0.39.56，12-11 用户需求：「参考飞书文档，使用 /，自动
 * 展开下拉框供用户选择功能，用户未选中则保持原样 /」）。
 *
 * 行为约定（与飞书一致、同时满足「未选中保持原样」）：
 *   - 行首或空白后输入 `/` 立即弹出分组下拉（基础 / 常用），继续输入用于过滤；
 *   - **默认不高亮任何项**：直接回车/换行或继续打字，`/` 与查询词原样留在文档里
 *     （「未选中」= 不选）；Esc / 点击面板外同样只关面板、不动文本；
 *   - 按 ↓/↑ 或鼠标悬停才产生选中，Enter/Tab 或点击应用：删除 `/查询词` 并插入
 *     对应的 Markdown（行级命令替换整行前缀，代码块/表格/分隔线按块插入）；
 *   - 代码块、行内代码、HTML 块、表格单元格里不触发（写代码/路径时不打扰）。
 *
 * 实现要点：
 *   - 触发判定与命令应用都是纯函数（slashAnchorAt / filterSlashItems /
 *     slashCommandChanges），verify-slash-menu.mjs 直接断言，不依赖 DOM；
 *   - 面板是 `position: fixed` 挂在 body 上（编辑器祖先有 overflow 裁剪，用
 *     CM tooltip 体系反而要处理定位约束）；打开期间监听编辑器滚动/窗口
 *     resize/面板外点击自动关闭，输入变化时重新过滤并跟随光标定位；
 *   - 键位接管用 Prec.highest 的 domEventHandlers（createEditorState 里排在
 *     listItemEnter 的 Prec.highest keymap 之前，菜单有选中时先吃掉 Enter）；
 *     IME 组词期间一律让路（event.isComposing / view.composing）。
 */
import { EditorSelection, Prec, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";

// ------------------------------------------------------------------ 命令定义

export interface SlashItem {
  id: string;
  /** 分组标题（下拉里的分段）。 */
  group: string;
  label: string;
  /** 右侧的 Markdown 语法提示。 */
  desc: string;
  /** 额外过滤词（中英文别名，小写）。 */
  keywords: string;
  /** 图标（静态 SVG 字符串，只在本文件内定义，无用户输入参与 innerHTML）。 */
  glyph: string;
}

const ICONS = {
  text: '<svg viewBox="0 0 16 16"><path d="M3 4h10M3 8h10M3 12h6"/></svg>',
  h1: '<svg viewBox="0 0 16 16"><path d="M2.5 3.5v9M7.5 3.5v9M2.5 8h5"/><text x="9" y="12.5" font-size="8" font-weight="600">1</text></svg>',
  h2: '<svg viewBox="0 0 16 16"><path d="M2.5 3.5v9M7.5 3.5v9M2.5 8h5"/><text x="9" y="12.5" font-size="8" font-weight="600">2</text></svg>',
  h3: '<svg viewBox="0 0 16 16"><path d="M2.5 3.5v9M7.5 3.5v9M2.5 8h5"/><text x="9" y="12.5" font-size="8" font-weight="600">3</text></svg>',
  ol: '<svg viewBox="0 0 16 16"><path d="M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5"/><text x="2" y="6" font-size="5.5">1</text><text x="2" y="10" font-size="5.5">2</text><text x="2" y="14" font-size="5.5">3</text></svg>',
  ul: '<svg viewBox="0 0 16 16"><circle cx="3" cy="4" r="1"/><circle cx="3" cy="8" r="1"/><circle cx="3" cy="12" r="1"/><path d="M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5"/></svg>',
  task: '<svg viewBox="0 0 16 16"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><path d="M3.6 4.8l1 1 2-2.2"/><path d="M9.5 4.8h4"/><path d="M2.5 12h11"/></svg>',
  code: '<svg viewBox="0 0 16 16"><path d="M5.5 4L2.5 8l3 4M10.5 4l3 4-3 4"/></svg>',
  quote: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5h2.2v3.2c0 1.7-.9 2.9-2.2 3.6M9.8 4.5h2.2v3.2c0 1.7-.9 2.9-2.2 3.6"/></svg>',
  hr: '<svg viewBox="0 0 16 16"><path d="M2.5 8h11"/><path d="M5 4.5h6M5 11.5h6"/></svg>',
  link: '<svg viewBox="0 0 16 16"><path d="M6.7 9.3a2.9 2.9 0 0 0 4.1 0l1.8-1.8a2.9 2.9 0 0 0-4.1-4.1l-1 1M9.3 6.7a2.9 2.9 0 0 0-4.1 0L3.4 8.5a2.9 2.9 0 0 0 4.1 4.1l1-1"/></svg>',
  image: '<svg viewBox="0 0 16 16"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M3 12l3.5-3.2 2.3 1.9L11 8.5l2 2.3"/><circle cx="6" cy="6.3" r=".9"/></svg>',
  table: '<svg viewBox="0 0 16 16"><rect x="2.5" y="3.5" width="11" height="9" rx="1"/><path d="M2.5 6.8h11M2.5 10h11M6.2 3.5v9M9.8 3.5v9"/></svg>',
} as const;

/** 下拉里的全部功能项（顺序即展示顺序）。 */
export const SLASH_ITEMS: readonly SlashItem[] = [
  { id: "text", group: "基础", label: "文本", desc: "正文", keywords: "正文 普通 段落 paragraph plain text", glyph: ICONS.text },
  { id: "h1", group: "基础", label: "一级标题", desc: "# ", keywords: "标题 heading h1 大标题", glyph: ICONS.h1 },
  { id: "h2", group: "基础", label: "二级标题", desc: "## ", keywords: "标题 heading h2", glyph: ICONS.h2 },
  { id: "h3", group: "基础", label: "三级标题", desc: "### ", keywords: "标题 heading h3", glyph: ICONS.h3 },
  { id: "ol", group: "基础", label: "有序列表", desc: "1. ", keywords: "有序 数字 编号 列表 ordered list", glyph: ICONS.ol },
  { id: "ul", group: "基础", label: "无序列表", desc: "- ", keywords: "无序 圆点 列表 bullet list", glyph: ICONS.ul },
  { id: "code", group: "基础", label: "代码块", desc: "```", keywords: "代码 围栏 code fence", glyph: ICONS.code },
  { id: "quote", group: "基础", label: "引用", desc: "&gt; ", keywords: "引用 引述 blockquote quote", glyph: ICONS.quote },
  { id: "hr", group: "基础", label: "分隔线", desc: "---", keywords: "分隔线 分割线 横线 divider horizontal rule", glyph: ICONS.hr },
  { id: "link", group: "基础", label: "链接", desc: "[ ]( )", keywords: "链接 超链接 link url", glyph: ICONS.link },
  { id: "task", group: "常用", label: "任务", desc: "- [ ] ", keywords: "待办 任务 复选 勾选 checkbox todo task", glyph: ICONS.task },
  { id: "image", group: "常用", label: "图片", desc: "![]()", keywords: "图片 图像 image img picture", glyph: ICONS.image },
  { id: "table", group: "常用", label: "表格", desc: "table", keywords: "表格 table", glyph: ICONS.table },
];

// ------------------------------------------------------------------ 纯逻辑

/**
 * 光标前是否是一个尚未结束的 `/查询词`。
 *
 * 返回 `slashOffset`（`/` 在该行内的偏移）与查询词。`/` 必须位于行首或空白
 * 之后，查询词里不允许再出现 `/` 或空白——所以 `http://x`、`a/b`、`/a b`
 * 都不会触发；用户输入空格即视为放弃，菜单随之关闭、文本原样保留。
 */
export function slashAnchorAt(
  lineText: string,
  posInLine: number,
): { slashOffset: number; query: string } | null {
  if (posInLine <= 0 || posInLine > lineText.length) return null;
  const before = lineText.slice(0, posInLine);
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  const slashOffset = posInLine - query.length - 1;
  return lineText[slashOffset] === "/" ? { slashOffset, query } : null;
}

/** 按查询词过滤（label 与 keywords 大小写不敏感包含）。 */
export function filterSlashItems(query: string): SlashItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...SLASH_ITEMS];
  return SLASH_ITEMS.filter(
    (item) => item.label.toLowerCase().includes(needle) || item.keywords.toLowerCase().includes(needle),
  );
}

/** 一次命令应用的结果：单段（或同点两段）替换 + 应用后的选区（文档坐标）。 */
export interface SlashApply {
  changes: { from: number; to: number; insert: string }[];
  anchor: number;
  head: number;
}

/** 行首标记：标题 / 列表 / 任务 / 引用（不含缩进）。 */
const LINE_PREFIX_RE = /^(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+|>[ \t]?)/;

/** 反复剥掉行首标记（`> - [ ] x` → `x`，最多 4 层）。 */
export function stripSlashLinePrefix(text: string): string {
  let out = text;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(LINE_PREFIX_RE, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 行级命令 → 行首前缀。 */
const LINE_PREFIX_BY_ID: Record<string, string> = {
  text: "",
  h1: "# ",
  h2: "## ",
  h3: "### ",
  ol: "1. ",
  ul: "- ",
  task: "- [ ] ",
  quote: "> ",
};

const CODE_TEMPLATE = "```\n\n```";
const TABLE_TEMPLATE = "| 列 1 | 列 2 |\n| --- | --- |\n|  |  |";

/**
 * 计算应用某个功能项的文本改动（纯函数，verify-slash-menu.mjs 直接断言）。
 *
 * `lineText` 是当前行文本（不含换行），`lineFrom/lineTo` 是行的文档范围，
 * `slashFrom/slashTo` 是 `/查询词` 的文档范围。行级/块级命令统一整行替换
 * （坐标最简单，也不会把行内别处的空格吃出双空格）；链接/图片是行内替换，
 * 光标落到占位词上，用户直接输入即可覆盖。
 *
 * 光标落点：
 *   - 行级命令 → 行尾；
 *   - 代码块 → 空行正中（``` 与 ``` 之间）；
 *   - 表格 → 选中表头第一格的「列 1」；
 *   - 链接 → 选中「链接文字」；图片 → 选中「图片路径」。
 */
export function slashCommandChanges(
  lineText: string,
  lineFrom: number,
  lineTo: number,
  slashFrom: number,
  slashTo: number,
  id: string,
): SlashApply | null {
  if (slashFrom < lineFrom || slashTo > lineTo || slashTo < slashFrom) return null;
  const localSlash = slashFrom - lineFrom;
  const localEnd = slashTo - lineFrom;
  if (lineText[localSlash] !== "/") return null;
  // `/查询词` 前面若是空白一并删掉（「你好 /」→「你好」）；但如果前面**全是**
  // 空白（`/` 是缩进行的首个非空白字符），那段空白是缩进，必须保留。
  let cut = localSlash;
  while (cut > 0 && /[ \t]/.test(lineText[cut - 1])) cut -= 1;
  if (cut === 0) cut = localSlash;
  const before = lineText.slice(0, cut);
  const after = lineText.slice(localEnd);

  // 行内命令：只替换 `/查询词` 这一段，行内其他内容不动
  if (id === "link" || id === "image") {
    const insert = id === "link" ? "[链接文字](url)" : "![](图片路径)";
    const start = lineFrom + cut;
    return {
      changes: [{ from: start, to: lineFrom + localEnd, insert }],
      anchor: start + (id === "link" ? 1 : 4),
      head: start + (id === "link" ? 5 : 8),
    };
  }

  const indentMatch = /^[ \t]*/.exec(before);
  const indent = indentMatch ? indentMatch[0] : "";
  const body = stripSlashLinePrefix(before.slice(indent.length) + after);

  // 行级命令：整行替换成「缩进 + 新前缀 + 清理后的正文」
  const prefix = LINE_PREFIX_BY_ID[id];
  if (prefix !== undefined) {
    const line = indent + prefix + body;
    const caret = lineFrom + line.length;
    return { changes: [{ from: lineFrom, to: lineTo, insert: line }], anchor: caret, head: caret };
  }

  const blockText = id === "hr" ? "---" : id === "code" ? CODE_TEMPLATE : id === "table" ? TABLE_TEMPLATE : null;
  if (blockText === null) return null;
  const hasBody = body.trim() !== "";
  const cleaned = hasBody ? indent + body : "";
  const insert = hasBody ? `${cleaned}\n${blockText}` : blockText;
  const blockStart = lineFrom + (hasBody ? cleaned.length + 1 : 0);
  const anchor = id === "hr" ? blockStart + 3 : id === "code" ? blockStart + 4 : blockStart + 2;
  const head = id === "table" ? blockStart + 5 : anchor;
  return { changes: [{ from: lineFrom, to: lineTo, insert }], anchor, head };
}

// ------------------------------------------------------------------ 编辑器扩展

/** 代码/表格语境里不触发（写代码、填单元格时不打扰）。 */
function slashBlockedAt(state: EditorState, pos: number): boolean {
  for (let node: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent as typeof node) {
    const name = node.name;
    if (
      name === "FencedCode" ||
      name === "CodeBlock" ||
      name === "HTMLBlock" ||
      name === "InlineCode" ||
      name === "TableCell"
    ) {
      return true;
    }
  }
  return false;
}

interface ActiveMenu {
  el: HTMLDivElement;
  from: number;
  to: number;
  query: string;
  visible: SlashItem[];
  /** 当前高亮下标；-1 = 未选中（默认，回车保持原样）。 */
  index: number;
}

const slashMenuPlugin = ViewPlugin.fromClass(
  class SlashMenu {
    private menu: ActiveMenu | null = null;
    /** 合帧的定位任务（见 schedulePosition——update 期间禁止读布局）。 */
    private positionRaf = 0;

    private readonly onScroll = (): void => this.close();
    private readonly onResize = (): void => this.close();
    private readonly onDocDown = (event: MouseEvent): void => {
      if (!this.menu) return;
      if (this.menu.el.contains(event.target as Node)) return;
      this.close();
    };

    private readonly view: EditorView;

    constructor(view: EditorView) {
      this.view = view;
    }

    update(update: ViewUpdate): void {
      if (update.focusChanged && !update.view.hasFocus) {
        this.close();
        return;
      }
      if (!update.docChanged && !update.selectionSet) return;
      this.sync();
    }

    destroy(): void {
      this.close();
    }

    /** 键位入口（由 slashMenuExtension 的 domEventHandlers 调用）。 */
    handleKey(event: KeyboardEvent): boolean {
      const menu = this.menu;
      if (!menu) return false;
      // IME 组词期间的 Enter/方向键属于输入法，不能抢
      if (this.view.composing || event.isComposing || event.keyCode === 229) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!menu.visible.length) return false;
        event.preventDefault();
        event.stopPropagation();
        if (menu.index < 0) this.select(event.key === "ArrowDown" ? 0 : menu.visible.length - 1);
        else this.select(menu.index + (event.key === "ArrowDown" ? 1 : -1));
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        // 未选中任何项：让路给正常换行/缩进，`/查询词` 原样保留
        if (menu.index < 0) return false;
        const item = menu.visible[menu.index];
        if (!item) return false;
        event.preventDefault();
        event.stopPropagation();
        this.apply(item.id);
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close();
        return true;
      }
      return false;
    }

    private sync(): void {
      const view = this.view;
      const state = view.state;
      if (!state.facet(EditorView.editable)) {
        this.close();
        return;
      }
      if (state.selection.ranges.length > 1) {
        this.close();
        return;
      }
      const sel = state.selection.main;
      if (!sel.empty) {
        this.close();
        return;
      }
      const line = state.doc.lineAt(sel.head);
      const hit = slashAnchorAt(line.text, sel.head - line.from);
      if (!hit) {
        this.close();
        return;
      }
      ensureSyntaxTree(state, sel.head, 80);
      if (slashBlockedAt(state, sel.head)) {
        this.close();
        return;
      }
      if (!this.menu) this.open(line.from + hit.slashOffset, sel.head, hit.query);
      else this.refresh(line.from + hit.slashOffset, sel.head, hit.query);
    }

    private open(from: number, to: number, query: string): void {
      const el = document.createElement("div");
      el.className = "qn-slash-menu";
      el.setAttribute("role", "listbox");
      el.setAttribute("aria-label", "插入功能");
      const scroll = document.createElement("div");
      scroll.className = "qn-slash-scroll";
      let html = "";
      let lastGroup = "";
      for (const item of SLASH_ITEMS) {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          html += `<div class="qn-slash-group" data-group="${item.group}">${item.group}</div>`;
        }
        html +=
          `<div class="qn-slash-item" role="option" data-id="${item.id}" data-group="${item.group}">` +
          `<span class="qn-slash-ico">${item.glyph}</span>` +
          `<span class="qn-slash-label">${item.label}</span>` +
          `<span class="qn-slash-desc">${item.desc}</span></div>`;
      }
      html += '<div class="qn-slash-empty">没有匹配的功能</div>';
      scroll.innerHTML = html;
      el.appendChild(scroll);
      // 定位要等下一帧（见 schedulePosition），在那之前先藏起来避免左上角闪烁
      el.style.visibility = "hidden";
      // mousedown 必须 preventDefault：否则编辑器失焦/选区塌缩，应用时坐标失效
      el.addEventListener("mousedown", (event) => event.preventDefault());
      el.addEventListener("click", (event) => {
        const node = (event.target as HTMLElement | null)?.closest<HTMLElement>(".qn-slash-item");
        if (!node) return;
        this.apply(node.dataset.id ?? "");
      });
      el.addEventListener("mousemove", (event) => {
        const menu = this.menu;
        if (!menu) return;
        const node = (event.target as HTMLElement | null)?.closest<HTMLElement>(".qn-slash-item");
        if (!node) return;
        const index = menu.visible.findIndex((item) => item.id === node.dataset.id);
        if (index >= 0 && index !== menu.index) this.select(index);
      });
      document.body.appendChild(el);
      document.addEventListener("mousedown", this.onDocDown, true);
      this.view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      window.addEventListener("resize", this.onResize);
      this.menu = { el, from, to, query, visible: [], index: -1 };
      this.filter();
    }

    private refresh(from: number, to: number, query: string): void {
      const menu = this.menu;
      if (!menu) return;
      menu.from = from;
      menu.to = to;
      if (menu.query !== query) {
        menu.query = query;
        // 查询词变了，之前的高亮作废——否则 Enter 可能应用到过滤结果里
        // 「恰好同位置的另一项」，与用户看到的选中不符
        menu.index = -1;
        this.filter();
      } else {
        this.schedulePosition();
      }
    }

    /** 按当前查询词过滤 DOM 项并重排高亮。 */
    private filter(): void {
      const menu = this.menu;
      if (!menu) return;
      const visible = filterSlashItems(menu.query);
      menu.visible = visible;
      if (menu.index >= visible.length) menu.index = -1;
      const ids = new Set(visible.map((item) => item.id));
      const groups = new Set<string>();
      for (const node of menu.el.querySelectorAll<HTMLElement>(".qn-slash-item")) {
        const on = ids.has(node.dataset.id ?? "");
        node.style.display = on ? "" : "none";
        if (on) groups.add(node.dataset.group ?? "");
      }
      for (const node of menu.el.querySelectorAll<HTMLElement>(".qn-slash-group")) {
        node.style.display = groups.has(node.dataset.group ?? "") ? "" : "none";
      }
      const empty = menu.el.querySelector<HTMLElement>(".qn-slash-empty");
      if (empty) empty.style.display = visible.length ? "none" : "";
      this.paintSelection();
      this.schedulePosition();
    }

    /**
     * 合帧定位。**不能**在 update 循环里直接 coordsAtPos：CodeMirror 在
     * ViewPlugin.update 期间 measureStatus=0，readMeasured 会抛
     * 「Reading the editor layout isn't allowed during an update」，整个
     * 插件链随之中断（0.39.56 冒烟实锤菜单开不出来）。rAF 后布局已刷新。
     */
    private schedulePosition(): void {
      if (this.positionRaf) return;
      this.positionRaf = requestAnimationFrame(() => {
        this.positionRaf = 0;
        this.position();
      });
    }

    private select(index: number): void {
      const menu = this.menu;
      if (!menu || !menu.visible.length) return;
      const len = menu.visible.length;
      menu.index = ((index % len) + len) % len;
      this.paintSelection();
      this.scrollSelectedIntoView();
    }

    private paintSelection(): void {
      const menu = this.menu;
      if (!menu) return;
      const nodes = [...menu.el.querySelectorAll<HTMLElement>(".qn-slash-item")].filter(
        (node) => node.style.display !== "none",
      );
      nodes.forEach((node, i) => node.classList.toggle("is-active", i === menu.index));
    }

    private scrollSelectedIntoView(): void {
      const menu = this.menu;
      if (!menu || menu.index < 0) return;
      const nodes = [...menu.el.querySelectorAll<HTMLElement>(".qn-slash-item")].filter(
        (node) => node.style.display !== "none",
      );
      nodes[menu.index]?.scrollIntoView({ block: "nearest" });
    }

    /** 面板跟随 `/` 的屏幕坐标；底部放不下时向上翻转，右侧越界时夹回。 */
    private position(): void {
      const menu = this.menu;
      if (!menu) return;
      const coords = this.view.coordsAtPos(menu.from);
      if (!coords) {
        this.close();
        return;
      }
      const rect = menu.el.getBoundingClientRect();
      const margin = 8;
      const width = rect.width || 288;
      const height = rect.height || 320;
      let left = coords.left;
      if (left + width > window.innerWidth - margin) left = window.innerWidth - margin - width;
      left = Math.max(margin, left);
      let top = coords.bottom + 6;
      if (top + height > window.innerHeight - margin) top = coords.top - 6 - height;
      top = Math.max(margin, top);
      menu.el.style.left = `${Math.round(left)}px`;
      menu.el.style.top = `${Math.round(top)}px`;
      menu.el.style.visibility = "";
    }

    private apply(id: string): void {
      const menu = this.menu;
      if (!menu) return;
      const state = this.view.state;
      const line = state.doc.lineAt(menu.from);
      const result = slashCommandChanges(
        state.sliceDoc(line.from, line.to),
        line.from,
        line.to,
        menu.from,
        menu.to,
        id,
      );
      this.close();
      if (!result) return;
      this.view.dispatch({
        changes: result.changes,
        selection: EditorSelection.range(result.anchor, result.head),
        scrollIntoView: true,
        userEvent: "input.complete",
      });
      this.view.focus();
    }

    private close(): void {
      const menu = this.menu;
      if (!menu) return;
      this.menu = null;
      if (this.positionRaf) {
        cancelAnimationFrame(this.positionRaf);
        this.positionRaf = 0;
      }
      menu.el.remove();
      document.removeEventListener("mousedown", this.onDocDown, true);
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      window.removeEventListener("resize", this.onResize);
    }
  },
);

/** 编辑器 slash 菜单扩展（仅 markdown 语言挂载；见 createEditorState）。 */
export function slashMenuExtension(): Extension {
  return [
    slashMenuPlugin,
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (event, view) => {
          const plugin = view.plugin(slashMenuPlugin);
          return plugin ? plugin.handleKey(event) : false;
        },
      }),
    ),
  ];
}
