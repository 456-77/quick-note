/**
 * Live Preview 装饰层——Obsidian 式「富文本」观感的实现。
 *
 * 核心机制：文档缓冲区始终是 Markdown 原文，装饰层只做两件事——
 *   1. 用 `Decoration.replace` 把语法标记（`**`、`#`、`` ` ``、`](url)` 等）藏起来；
 *   2. 用 `Decoration.mark` / `Decoration.line` 给内容加样式。
 *
 * 光标所在的那一行（或选区覆盖到的行）不做隐藏，直接显示源码，方便就地修改语法。
 *
 * 之所以把 `buildLivePreviewDecorations` 写成不依赖 EditorView 的纯函数：
 * 装饰计算是这套方案里最容易出错的部分，纯函数可以直接在 Node 里单测，
 * 不必启动 GUI。见 scripts/verify-livepreview.mjs。
 *
 * 节点名不是猜的，来自 `node scripts/dump-markdown-tree.mjs` 的实际输出。
 */

import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import type { EditorState, Range } from "@codemirror/state";
import { StateEffect, StateField } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { startCompletion } from "@codemirror/autocomplete";
import type { SyntaxNode } from "@lezer/common";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  deleteColumn,
  deleteRow,
  formatTable,
  insertColumn,
  insertRow,
  normalizeColumns,
  parseTableBlock,
  tableBlockToCsv,
  type TableBlock,
} from "./table.ts";
import { renderEmbeddedNote } from "./embed.ts";
import { openLightbox } from "./lightbox.ts";
import { bracketRainbowMarks } from "./bracketRainbow.ts";
import { buildKnownNameRegex, knownNamesVersion, splitKnownNames } from "./knownNames.ts";
import { orderedListRenumberChanges, orderedListsAt } from "./codeEdit.ts";
import { isMobile } from "./platform.ts";
import { getSettings } from "./settings.ts";
import { bindingFor, comboOf, isCapturing, isHotkeyEnabled } from "./hotkeys.ts";
import {
  findComments,
  findHighlights,
  findInlineHtml,
  findInlineMath,
  findTags,
  parseCalloutLine,
  splitHighlight,
} from "./inlineSyntax.ts";
import { CalloutLabelWidget, HtmlWidget, isExternalUrl, mathWidgetFor } from "./markdownExtras.ts";
import { searchNavSelection, tableSearchHighlight } from "./searchPanel.ts";
import {
  EMPTY_CONTEXT,
  IMAGE_EXT,
  livePreviewContext,
  localAbsolutePath,
  resolveResource,
  resolveResourceRelative,
  resolveWikiRelative,
  resolveWikiTarget,
  type LivePreviewContext,
} from "./paths.ts";
/** 单元格里的一段文字及其行内样式。

    把嵌套样式拍平成「带标记的文本段」，好处是可直接序列化，widget 的 eq 比较
    只需比 JSON，不必处理 DOM 树。 */
interface TextRun {
  text: string;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  /** 链接目标（0.39.32）：表格单元格里的链接要能点开——渲染成 span 时写进
   *  data-md-link，App 的 document 级委托据此跟随；非链接段没有这个字段。 */
  href?: string;
  /** `==高亮==`：GFM 不认识，语法树里没有节点，靠 splitHighlight 切出来。 */
  highlight: boolean;
}

const EMPTY_FLAGS = { bold: false, italic: false, strike: false, code: false, link: false, highlight: false };

/** 表格解析结果。rows 是三层结构：行 → 单元格 → 文本段；raw 是单元格的原文。 */
interface ParsedTable {
  rows: TextRun[][][];
  align: (null | "left" | "center" | "right")[];
  /** 每个单元格的**原文**（渲染态就地编辑写回时用）。 */
  raw: string[][];
  /** 分隔行的原文（写回时原样保留用户的对齐标记与间距）。 */
  delimiterLine: string;
}

/**
 * 把一个语法节点的内容拍平成带样式的文本段。
 *
 * 行内标记节点（名字以 Mark 结尾的，如 EmphasisMark / CodeMark）只是定界符，
 * 跳过即可——标记之间的正文在语法树里没有独立节点，靠位置差取出。
 */
function flattenInline(
  state: EditorState,
  parent: SyntaxNode,
  flags: Omit<TextRun, "text">,
  resources?: LivePreviewContext,
): TextRun[] {
  const doc = state.doc;
  const runs: TextRun[] = [];
  let pos = parent.from;

  const push = (text: string) => {
    if (text) runs.push({ text, ...flags });
  };

  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.name.endsWith("Mark")) {
      // 定界符：先把它之前的正文取出，再跳过它。
      // 必须推进 pos——否则循环结束后 `pos < parent.to` 会把整段（含标记）
      // 当成一段文本推出去，表现为单元格里显示 `**粗体**`。
      if (child.from > pos) push(doc.sliceString(pos, child.from));
      pos = child.to;
      continue;
    }
    if (child.from > pos) push(doc.sliceString(pos, child.from));

    let consumedTo = child.to;
    switch (child.name) {
      case "StrongEmphasis":
        runs.push(...flattenInline(state, child, { ...flags, bold: true }, resources));
        break;
      case "Emphasis":
        runs.push(...flattenInline(state, child, { ...flags, italic: true }, resources));
        break;
      case "Strikethrough":
        runs.push(...flattenInline(state, child, { ...flags, strike: true }, resources));
        break;
      case "InlineCode":
        runs.push(...flattenInline(state, child, { ...flags, code: true }, resources));
        break;
      case "Link": {
        // 链接只取可见文字，丢掉 `](url)`；目标单独存 href，渲染时写进
        // data-md-link 供 App 的点击委托跟随（0.39.32 用户反馈「本地链接文件
        // 为什么不支持打开」——表格单元格里的链接此前完全没有目标信息）。
        const open = child.firstChild;
        // 0.39.36：标签带行内代码/加粗时，`]` 前一个子节点不是 LinkMark，
        // 按名字扫描配对（正文 Link 分支同口径）。
        let close: SyntaxNode | null = null;
        if (open?.name === "LinkMark") {
          for (let c = open.nextSibling; c; c = c.nextSibling) {
            if (c.name === "LinkMark" && doc.sliceString(c.from, c.to) === "]") {
              close = c;
              break;
            }
          }
        }
        let text =
          open && close
            ? doc.sliceString(open.to, close.from)
            : doc.sliceString(child.from, child.to);
        // 标签是行内代码（`` `名字` ``）时去掉反引号，单元格里显示纯文字
        const codeLabel = /^(`+)([\s\S]*?)\1$/.exec(text);
        if (codeLabel) text = codeLabel[2];
        let url = "";
        const urlNode = child.getChild("URL");
        if (urlNode) {
          url = doc.sliceString(urlNode.from, urlNode.to).trim();
        } else if (close) {
          // 0.35.1 同款宽松吸收（0.39.32 补空格）：`[文字] (D:\a\b.java)` 这种
          // `]` 与 `(` 之间带空格的写法，lezer 只把 `[文字]` 解析成无 URL 的
          // Link，目标以字面文本留在单元格尾巴上——吸收进 href 并一起吞掉。
          const tail = doc.sliceString(close.to, parent.to);
          const loose = /^[ \t]*\(([^()\n]+)\)/.exec(tail);
          if (loose) {
            url = loose[1].trim();
            consumedTo = close.to + loose[0].length;
          }
        }
        url = cleanLinkDestination(url);
        runs.push({ text, ...flags, link: true, href: url === "" ? undefined : linkHrefOf(resources, url) });
        break;
      }
      default:
        if (child.firstChild) runs.push(...flattenInline(state, child, flags, resources));
        else push(doc.sliceString(child.from, child.to));
    }
    pos = Math.max(child.to, consumedTo);
  }

  if (pos < parent.to) push(doc.sliceString(pos, parent.to));
  // GFM 不认识 `==`：高亮段在语法树里只是普通文本，按正则切开标上 flag
  // （0.31 表格单元格高亮渲染；code/link 段不切，与正文排除口径一致）。
  return expandHighlights(runs);
}

/**
 * 链接目标清洗：剥掉 CommonMark 逃生尖括号与外层反引号。
 *
 * 反引号是现实里最常见的坏写法（`[名字](`D:\a\b.java#L58`)`，AI 生成），
 * 不清洗会一路带着反引号进 localAbsolutePath，链接永远点不开。
 */
function cleanLinkDestination(url: string): string {
  let next = url.trim();
  if (next.length > 1 && next.startsWith("<") && next.endsWith(">")) next = next.slice(1, -1).trim();
  if (next.length > 1 && next.startsWith("`") && next.endsWith("`")) next = next.slice(1, -1).trim();
  return next;
}

/**
 * 链接目标 → 点击跟随用的地址（0.39.32）。
 *
 * 绝对本地路径（盘符/UNC/file://）原样保留——交给系统默认程序打开；
 * 其余按仓库相对路径解析（与正文链接装饰同一条 resolveWikiRelative），
 * 解析不出来就保留原文（由 App 决定错误提示）。
 */
function linkHrefOf(resources: LivePreviewContext | undefined, url: string): string {
  const abs = localAbsolutePath(cleanLinkDestination(url));
  if (abs) return abs;
  return (resources ? resolveWikiRelative(resources, cleanLinkDestination(url)) : null) ?? cleanLinkDestination(url);
}

/**
 * 把 runs 里的 `==高亮==` 从纯文本段里切出来（0.31）。
 *
 * 正文的高亮由 markdownExtras 按全文正则画装饰；表格单元格的富文本来自
 * 语法树拍平，两套机制各画各的——这条函数让单元格与正文口径一致。
 */
function expandHighlights(runs: TextRun[]): TextRun[] {
  let touched = false;
  const out: TextRun[] = [];
  for (const run of runs) {
    if (run.code || run.link || !run.text.includes("==")) {
      out.push(run);
      continue;
    }
    const parts = splitHighlight(run.text);
    if (parts.length === 1 && !parts[0].hit) {
      out.push(run);
      continue;
    }
    touched = true;
    for (const part of parts) {
      out.push(part.hit ? { ...run, text: part.text, highlight: true } : { ...run, text: part.text });
    }
  }
  return touched ? out : runs;
}

/** 把文本段渲染进一个元素。knownRe（0.40.30）：表格单元格里给已收录的 DDL 表名 /
 *  Java 实体名套 `.qn-ddl-known`（与正文 ddlMark 同一套名称正则；表格是 widget 自建
 *  DOM，CM 的 mark 装饰进不来）。 */
function appendRuns(target: HTMLElement, runs: TextRun[], knownRe: RegExp | null = null): void {
  const appendKnown = (parent: Node, text: string): void => {
    if (!knownRe) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    for (const part of splitKnownNames(text, knownRe)) {
      if (part.known) {
        const span = document.createElement("span");
        span.className = "qn-ddl-known";
        span.textContent = part.text;
        parent.appendChild(span);
      } else if (part.text) {
        parent.appendChild(document.createTextNode(part.text));
      }
    }
  };
  for (const run of runs) {
    // 12-16 需求：表格单元格内换行（Shift+Enter）在源码里存 `<br>`，渲染态断行
    if (!run.code && !run.link && /<br\s*\/?>/i.test(run.text)) {
      run.text.split(/<br\s*\/?>/i).forEach((part, index) => {
        if (index > 0) target.appendChild(document.createElement("br"));
        if (part) appendRuns(target, [{ ...run, text: part }], knownRe);
      });
      continue;
    }
    let node: Node;
    if (run.code) {
      const code = document.createElement("code");
      code.className = "cm-lp-code";
      appendKnown(code, run.text);
      node = code;
    } else if (run.link) {      const link = document.createElement("span");
      link.className = "cm-lp-link";
      link.textContent = run.text;
      // 0.39.32：表格单元格里的链接也要能点开——目标写进属性，App 的
      // document 捕获委托（[data-md-link]）统一跟随；正文链接走装饰 mark。
      if (run.href) {
        link.setAttribute("data-md-link", run.href);
        link.title = `点击打开：${run.href}`;
      }
      node = link;
    } else {
      const frag = document.createDocumentFragment();
      appendKnown(frag, run.text);
      node = frag;
    }

    if (run.strike) {
      const el = document.createElement("s");
      el.appendChild(node);
      node = el;
    }
    if (run.highlight) {
      const el = document.createElement("mark");
      el.className = "cm-lp-highlight";
      el.appendChild(node);
      node = el;
    }
    if (run.italic) {
      const el = document.createElement("em");
      el.appendChild(node);
      node = el;
    }
    if (run.bold) {
      const el = document.createElement("strong");
      el.appendChild(node);
      node = el;
    }
    target.appendChild(node);
  }
}

/** 当前编辑器状态的已知名称正则（表格渲染/单元格恢复渲染态共用）。 */
function knownReFor(view: EditorView): RegExp | null {
  const ctx = view.state.facet(livePreviewContext);
  return buildKnownNameRegex(ctx.ddlTables, ctx.javaClasses);
}

/** 单元格是否有行内样式渲染出的子元素（排除 0.40.30 的已知名称高亮 span，
 *  它只是纯文本着色，不代表源码里带 `code`/`**` 等标记）。 */
function hasRenderedInline(cell: HTMLElement): boolean {
  for (const child of cell.children) {
    if (!child.classList.contains("qn-ddl-known")) return true;
  }
  return false;
}

/**
 * 把查询命中包进 `<mark class="qn-search-hit">`（0.24）：搜索高亮是文本装饰，
 * 画不进块级 widget，渲染态表格里的命中由 widget 自己标。单元格是渲染后的
 * 富文本（code/strong…），按拼接后的纯文本找命中，再把命中区间映射回各文本
 * 节点切分换包。正则来自 tableSearchHighlight，带 g 标志——用完必须归零
 * lastIndex，否则下次进函数会从残留位置接着扫。
 */
function applySearchHighlight(cell: HTMLElement, re: RegExp): void {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    text += node.nodeValue ?? "";
  }
  if (!text) return;
  re.lastIndex = 0;
  const ranges: Array<[number, number]> = [];
  for (let guard = 0; guard < 500; guard += 1) {
    const match = re.exec(text);
    if (!match) break;
    if (!match[0]) {
      // 空命中（如 a*）会死循环，前进一格重试
      re.lastIndex += 1;
      if (re.lastIndex > text.length) break;
      continue;
    }
    ranges.push([match.index, match.index + match[0].length]);
  }
  re.lastIndex = 0;
  if (ranges.length === 0) return;
  let offset = 0;
  let rangeIndex = 0;
  for (const node of nodes) {
    const value = node.nodeValue ?? "";
    const start = offset;
    const end = start + value.length;
    offset = end;
    while (rangeIndex < ranges.length && ranges[rangeIndex][1] <= start) rangeIndex += 1;
    if (rangeIndex >= ranges.length) break;
    if (ranges[rangeIndex][0] >= end) continue;
    const cuts: Array<[number, number]> = []; // 相对节点内的命中段
    for (let i = rangeIndex; i < ranges.length; i += 1) {
      const [from, to] = ranges[i];
      if (from >= end) break;
      cuts.push([Math.max(from, start) - start, Math.min(to, end) - start]);
    }
    const parent = node.parentNode;
    if (!parent || cuts.length === 0) continue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const [from, to] of cuts) {
      if (from > cursor) frag.appendChild(document.createTextNode(value.slice(cursor, from)));
      const mark = document.createElement("mark");
      mark.className = "qn-search-hit";
      mark.textContent = value.slice(from, to);
      frag.appendChild(mark);
      cursor = to;
    }
    if (cursor < value.length) frag.appendChild(document.createTextNode(value.slice(cursor)));
    parent.replaceChild(frag, node);
  }
}

/** 隐藏语法标记。 */
const HIDE = Decoration.replace({});

const LINE_CLASS: Record<number, Decoration> = {
  1: Decoration.line({ class: "cm-lp-heading cm-lp-h1" }),
  2: Decoration.line({ class: "cm-lp-heading cm-lp-h2" }),
  3: Decoration.line({ class: "cm-lp-heading cm-lp-h3" }),
  4: Decoration.line({ class: "cm-lp-heading cm-lp-h4" }),
  5: Decoration.line({ class: "cm-lp-heading cm-lp-h5" }),
  6: Decoration.line({ class: "cm-lp-heading cm-lp-h6" }),
};

const MARK = {
  strong: Decoration.mark({ class: "cm-lp-strong" }),
  em: Decoration.mark({ class: "cm-lp-em" }),
  strike: Decoration.mark({ class: "cm-lp-strike" }),
  code: Decoration.mark({ class: "cm-lp-code" }),
  link: Decoration.mark({ class: "cm-lp-link" }),
  highlight: Decoration.mark({ class: "cm-lp-highlight" }),
  /** 反斜杠转义里保留的字符：回正文颜色，盖掉 escape 的语法主题色。 */
  plain: Decoration.mark({ class: "cm-lp-plain" }),
};

/** 行内「语法标记 + 内容」型节点的样式映射。 */
const INLINE_MARKS: Record<string, Decoration> = {
  StrongEmphasis: MARK.strong,
  Emphasis: MARK.em,
  Strikethrough: MARK.strike,
  InlineCode: MARK.code,
};

// ---------------------------------------------------------------- 小部件
//
// 注意：这里不能用 TypeScript 的「参数属性」写法（`constructor(readonly x: T)`）。
// 测试脚本用 Node 的类型擦除直接加载本文件，而参数属性需要生成赋值代码，
// 不属于可擦除语法，会导致加载失败。tsconfig 里的 erasableSyntaxOnly 会守住这条。

/** 任务清单复选框：点击直接改写源码里的 `[ ]` / `[x]`。 */
class TaskCheckboxWidget extends WidgetType {
  readonly checked: boolean;
  readonly from: number;
  readonly to: number;

  constructor(checked: boolean, from: number, to: number) {
    super();
    this.checked = checked;
    this.from = from;
    this.to = to;
  }

  eq(other: TaskCheckboxWidget) {
    return other.checked === this.checked && other.from === this.from && other.to === this.to;
  }

  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-lp-task";
    box.checked = this.checked;
    // 阻止 mousedown 的默认行为即可，避免光标被移到本行（否则本行会退回源码、
    // 复选框消失）；但**不能**阻止 click，否则浏览器不会切换勾选状态。
    box.addEventListener("mousedown", (event) => event.preventDefault());
    // 由浏览器完成切换，再把结果写回源码。比自己在 click 里翻转更可靠。
    box.addEventListener("change", () => {
      view.dispatch({
        changes: { from: this.from, to: this.to, insert: box.checked ? "[x]" : "[ ]" },
      });
    });
    return box;
  }
}

/** 无序列表的项目符号：把 `-` / `*` / `+` 显示成圆点。 */
class BulletWidget extends WidgetType {
  eq(other: BulletWidget) {
    return other instanceof BulletWidget;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-bullet";
    span.textContent = "•";
    return span;
  }
}

/**
 * 有序列表的序号：按**位置**计算渲染（CommonMark 语义，Obsidian 同款）。
 *
 * 源码里写全 `1.`（快捷键切换、手工续写都这么写）是合法的，但逐字显示就是
 * 「每行都是 1.」。这里按「列表第几项」渲染真正的序号，起始值取第一项的
 * 源码数字（`4.` 开头就从 4 开始数）。
 */
class OrderedMarkWidget extends WidgetType {
  readonly num: number;

  constructor(num: number) {
    super();
    this.num = num;
  }
  eq(other: OrderedMarkWidget) {
    return other.num === this.num;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-olmark";
    span.textContent = `${this.num}.`;
    return span;
  }
}

/** 分割线。 */
class RuleWidget extends WidgetType {
  eq(other: RuleWidget) {
    return other instanceof RuleWidget;
  }
  toDOM() {
    const hr = document.createElement("hr");
    hr.className = "cm-lp-rule";
    return hr;
  }
}

/**
 * 每个代码块的「自动换行」覆盖（0.39.33 用户反馈：代码块头部的换行按钮）。
 *
 * 默认值跟随设置 codeBlockWrap；点块头的换行按钮只改这一块。键 = 围栏起始行
 * 的文档位置（随文档变更映射）。状态必须放在 StateField 里而不是模块变量：
 * 一份状态可能同时挂在主/分屏视图上（stateStore），模块级 Map 会串台/泄漏。
 */
export const setCodeBlockWrap = StateEffect.define<{ pos: number; wrap: boolean }>();

export const codeBlockWrapField = StateField.define<Map<number, boolean>>({
  create: () => new Map(),
  update(value, tr) {
    let next = value;
    if (tr.docChanged && next.size > 0) {
      const mapped = new Map<number, boolean>();
      for (const [pos, wrap] of next) mapped.set(tr.changes.mapPos(pos, -1), wrap);
      next = mapped;
    }
    for (const effect of tr.effects) {
      if (!effect.is(setCodeBlockWrap)) continue;
      if (next === value) next = new Map(value);
      // 回到默认值就删键：全局设置切换时不会留下过期的块级覆盖
      if (effect.value.wrap === getSettings().codeBlockWrap) next.delete(effect.value.pos);
      else next.set(effect.value.pos, effect.value.wrap);
    }
    return next;
  },
});

/** 该块是否自动换行：块级覆盖优先，否则跟设置。 */
function codeBlockWrapAt(state: EditorState, pos: number): boolean {
  return state.field(codeBlockWrapField, false)?.get(pos) ?? getSettings().codeBlockWrap;
}

/**
 * 围栏代码块的头部条：语言名 + 自动换行开关 + 一键复制。
 *
 * 挂在起始围栏行（```ts 那一行）上，与语言标签同一位置。没有语言名（裸 ```
 * 围栏）时也渲染——用户要求「即使没有设置语言，也应该有复制选项」。裸围栏
 * 没有 CodeInfo 节点，就把开围栏的 CodeMark 整个替换成头部条。
 * 复制/换行按钮在 mousedown 就 preventDefault + stopPropagation——CM 若收到
 * 这个按下事件会把光标放进围栏块，该行随即退回源码、按钮在 click 触发前
 * 就没了（正是要防的竞态）。
 * 点语言签：用 toDOM 传入的 view 把光标送到语言名末尾进编辑态，并立即弹出
 * 语言联想（startCompletion）。位置进 eq——块前的文字改动会让位置漂移，
 * 必须随重建刷新。
 */
class CodeHeaderWidget extends WidgetType {
  readonly info: string;
  readonly code: string;
  readonly infoTo: number;
  readonly blockPos: number;
  readonly blockTo: number;
  readonly wrap: boolean;
  /** 编辑态（光标在块内）：开围栏源码照常可见，头部只留功能钮浮在行尾。 */
  readonly editing: boolean;

  constructor(
    info: string,
    code: string,
    infoTo: number,
    blockPos: number,
    blockTo: number,
    wrap: boolean,
    editing = false,
  ) {
    super();
    this.info = info;
    this.code = code;
    this.infoTo = infoTo;
    this.blockPos = blockPos;
    this.blockTo = blockTo;
    this.wrap = wrap;
    this.editing = editing;
  }

  eq(other: CodeHeaderWidget) {
    return (
      other.info === this.info &&
      other.code === this.code &&
      other.infoTo === this.infoTo &&
      other.blockPos === this.blockPos &&
      other.blockTo === this.blockTo &&
      other.wrap === this.wrap &&
      other.editing === this.editing
    );
  }

  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = `cm-lp-codehead${this.editing ? " is-editing" : ""}`;

    const chip = document.createElement("span");
    chip.className = "cm-lp-codeinfo";
    chip.textContent = this.info || "代码";
    chip.title = "点击修改语言（输入时可联想）";
    chip.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({ selection: { anchor: this.infoTo }, scrollIntoView: true });
      view.focus();
      startCompletion(view);
    });

    const wrap = document.createElement("button");
    wrap.type = "button";
    wrap.className = `cm-lp-codewrap${this.wrap ? " is-on" : " is-off"}`;
    wrap.title = this.wrap ? "自动换行：开（点击关闭本代码块换行）" : "自动换行：关（点击开启本代码块换行）";
    wrap.setAttribute("aria-pressed", String(this.wrap));
    wrap.setAttribute("aria-label", "自动换行");
    // 换行图标（0.39.54，12-09 用户反馈「修改代码块的换行符号」）：原来的
    // 折返箭头容易被读成「返回/撤销」，换成标准的文本折行符号（三行文字、
    // 第二行折回带箭头），与「自动换行」语义一一对应。
    wrap.innerHTML =
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M3 12h12a3 3 0 0 1 0 6h-3"></path><path d="m14 15-3 3 3 3"></path><path d="M3 18h5"></path></svg>';
    wrap.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    wrap.addEventListener("click", (event) => {
      event.stopPropagation();
      view.dispatch({
        effects: [setCodeBlockWrap.of({ pos: this.blockPos, wrap: !this.wrap }), refreshDecorations.of(null)],
      });
    });

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "cm-lp-codecopy";
    copy.textContent = "复制";
    copy.title = "复制代码";
    copy.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    copy.addEventListener("click", (event) => {
      event.stopPropagation();
      void navigator.clipboard.writeText(this.code).then(
        () => {
          copy.textContent = "✓ 已复制";
          copy.classList.add("is-done");
          window.setTimeout(() => {
            copy.textContent = "复制";
            copy.classList.remove("is-done");
          }, 1500);
        },
        () => {
          // 剪贴板不可用（权限等）静默失败，不打断阅读
        },
      );
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "cm-lp-codedel";
    del.textContent = "删除";
    del.title = "删除整个代码块（可撤销）";
    del.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      const doc = view.state.doc;
      const from = Math.min(this.blockPos, doc.length);
      let to = Math.min(this.blockTo, doc.length);
      // 连带吞掉块后的换行，否则原位置会留下一条空行
      if (to < doc.length && doc.sliceString(to, to + 1) === "\n") to += 1;
      if (to <= from) return;
      view.dispatch({ changes: { from, to }, userEvent: "delete" });
      view.focus();
    });

    box.append(...(this.editing ? [] : [chip]), wrap, copy, del);
    return box;
  }
}

/**
 * 日志行 → 级别（log 块阅读优化用）。栈帧跟随行归入 error 语境：
 * `at com.foo.Bar(...)`、`Caused by:` 总是跟在 ERROR 行后面。行首允许
 * `3512133:` 这样的 grep -n 行号前缀（终端记录里栈帧多半是 grep 输出）。
 */
function logLevelOf(text: string): "error" | "warn" | "info" | "debug" | null {
  if (/^\s*(?:\d{1,8}:)?\s*(?:at\s+[\w$./]+\(|Caused by:|\.\.\.\s*\d+\s+more)/.test(text)) return "error";
  if (/\b(?:ERROR|SEVERE|FATAL|CRITICAL)\b/.test(text)) return "error";
  if (/\b(?:WARN|WARNING)\b/.test(text)) return "warn";
  if (/\bINFO\b/.test(text)) return "info";
  if (/\b(?:DEBUG|TRACE)\b/.test(text)) return "debug";
  return null;
}

/**
 * 代码块的语义分类（配合左缘色条与底色，区分「报错栈」与「配置参数」）：
 * - `log`：偏暗红——报错栈。语言是 log 一族天然算数；info 串里写了
 *   「报错/错误/异常/error/exception」的任何块也归这里（```java 报错）。
 * - `config`：深青——配置参数。yaml/ini/nginx 等配置语言；info 里写
 *   「配置/参数/config」也算（```bash 参数）。
 * - 其余返回 null，走默认样式（强调色左缘 + 常规底色）。
 *
 * 只看围栏 info 串，不嗅探内容：内容判断会把普通 Java 代码误判成报错栈，
 * 而且每次渲染都要扫全文，代价与惊喜都不划算。
 */
export function codeBlockVariantOf(info: string): "log" | "config" | null {
  const text = info.trim().toLowerCase();
  if (!text) return null;
  const lang = text.split(/[\s:]+/)[0] ?? "";
  if (/(?:^|\s)(?:报错|错误|异常)/.test(text) || /\b(?:error|exception|stacktrace)\b/.test(text)) {
    return "log";
  }
  if (/(?:^|\s)(?:配置|参数)/.test(text) || /\bconfigs?\b/.test(text)) return "config";
  if (/^(?:log|logback|log4j|maven|gradle)$/.test(lang)) return "log";
  if (/^(?:yaml|yml|toml|ini|properties|conf|cfg|nginx|apache|env|xml)$/.test(lang)) {
    return "config";
  }
  return null;
}

/** Mermaid 的渲染入口（只用到这两个方法，不必依赖它的完整类型定义）。 */
interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, code: string) => Promise<{ svg: string }>;
}

/**
 * mermaid 按需加载。
 *
 * mermaid 是个很重的库（含全部图表类型），绝不能进主包——`import()` 会让打包器
 * 把它切成独立 chunk，只有文档里真的出现 mermaid 围栏块时才加载。
 * 加载后常驻内存（不重复加载），这一点接受。
 */
let mermaidLoader: Promise<MermaidApi> | null = null;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoader) {
    mermaidLoader = import("mermaid").then((mod) => {
      const mermaid = (mod as unknown as { default: MermaidApi }).default;
      mermaid.initialize(mermaidInitOptions());
      return mermaid;
    });
  }
  return mermaidLoader;
}

/** 跟随应用主题的 mermaid 初始化参数（导出物与页面观感一致，文字颜色不再与底色打架）。 */
function mermaidInitOptions(): {
  startOnLoad: false;
  securityLevel: "strict";
  theme: "neutral" | "dark";
  htmlLabels: false;
} {
  return {
    startOnLoad: false,
    // strict 会清洗标签里的 HTML/事件处理器。绝不要用 loose——
    // 笔记内容可能来自别处，loose 等于允许注入。
    securityLevel: "strict",
    theme: document.documentElement.dataset.theme === "dark" ? "dark" : "neutral",
    // 0.34.0：页面渲染也关 htmlLabels（顶层键才生效，理由同下方导出注释）——
    // WebView2 155.0.4283.62 起 foreignObject 排版回归：标签量测出 ~33800 的
    // 虚胖 viewBox、foreignObject 实际 0×0，整张图缩成空卡片（用户可见，桌面
    // 与安卓同中）。htmlLabels:false 走原生 SVG 文本排版，导出路径同配置在
    // 新运行时下已验证正常，顺带页面与导出物观感完全一致。
    htmlLabels: false,
  };
}

/**
 * 主题切换后让后续渲染跟上：重新 initialize 并清掉 SVG 缓存。
 * 已挂载的图保持旧主题，新渲染/翻页重进的图用新主题（强制全部重绘需要重建
 * 装饰，代价大于收益；主题切换不是高频操作）。
 */
export function applyMermaidTheme(): void {
  if (!mermaidLoader) return;
  void mermaidLoader.then((mermaid) => {
    mermaid.initialize(mermaidInitOptions());
    svgCache.clear();
  });
}

/** 已渲染 SVG 的缓存，避免同一张图反复解析渲染。简单的先进先出淘汰。
 *  上限刻意保守：复杂图表的 SVG 标记串每张可达数百 KB，缓存是纯内存开销；
 *  4 张足够覆盖来回翻页的可见范围，多出的图重渲染一次也就几百毫秒。 */
const svgCache = new Map<string, string>();
const SVG_CACHE_LIMIT = 4;

/** 清空 mermaid SVG 缓存（移动端回后台超时的内存治理入口；下次渲染按需重建）。 */
export function clearMermaidCache(): void {
  svgCache.clear();
}

/** 取会话内已渲染的 mermaid SVG（PDF 导出打印视图复用；没有则 null）。 */
export function cachedMermaidSvg(code: string): string | null {
  return svgCache.get(code) ?? null;
}
let mermaidSeq = 0;

/**
 * 判断一个围栏代码块是否为 mermaid 图，是则返回图定义源码。
 *
 * 插件与 StateField 共用这个判断，避免两处各写一份而出现不一致。
 */
function mermaidCode(state: EditorState, fenced: SyntaxNode): string | null {
  let info: string | null = null;
  let code = "";
  for (let child = fenced.firstChild; child; child = child.nextSibling) {
    if (child.name === "CodeInfo") {
      info = state.doc.sliceString(child.from, child.to).trim().toLowerCase();
    } else if (child.name === "CodeText") {
      code = state.doc.sliceString(child.from, child.to);
    }
  }
  return info === "mermaid" ? code : null;
}

/**
 * 把 mermaid 围栏块渲染成图。
 *
 * mermaid 的渲染是异步的，而 widget 的 toDOM 是同步的，所以先占位、后填充。
 * 渲染失败不能让编辑器崩掉——错误信息显示在占位框里，源码仍在（点一下即可编辑）。
 *
 * 0.5 渲染增强（自 quick-daily-note 插件移植）：SVG 插入后包装上工具栏——
 * 缩放（−/百分比/＋/还原）、导出 SVG/PNG（保存进仓库，见 `downloadDiagram`）、
 * 单击放大浮层；双击仍是退回源码编辑（单击有 260ms 延迟，双击会取消它）。
 */
class MermaidWidget extends WidgetType {
  readonly code: string;
  readonly from: number;
  readonly to: number;

  /** 未测量时的估算高度：默认按一行占位，图滚入视口测量后骤增（同 TableWidget）。 */
  get estimatedHeight() {
    return 280;
  }

  constructor(code: string, from: number, to: number) {
    super();
    this.code = code;
    this.from = from;
    this.to = to;
  }

  eq(other: MermaidWidget) {
    return other.code === this.code && other.from === this.from && other.to === this.to;
  }

  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-lp-mermaid";
    box.title = "单击放大 · 双击编辑源码";
    // 单击保持渲染（0.3：与表格一致——图不该一点就消失）。
    // 双击才把光标放进围栏块，退回源码编辑。
    box.addEventListener("dblclick", (event) => {
      event.preventDefault();
      view.dispatch({
        selection: { anchor: Math.min(this.from + 1, view.state.doc.length) },
      });
      view.focus();
    });

    const context = view.state.facet(livePreviewContext);
    const insertSvg = (svg: string) => {
      box.innerHTML = svg;
      const element = box.querySelector("svg");
      if (element)
        enhanceMermaid(
          box,
          element as SVGSVGElement,
          context.vaultPath,
          context.notePath,
          this.code,
        );
      // 渲染后的 SVG 比占位文字高得多：不重测的话 CM 的高度图停在占位尺寸上，
      // 后续所有点击定位/选区/行号都整体错位（选中的行和实际行对不上）。
      // 异步回调跑的时候 widget 可能已被移除，isConnected 守卫一下。
      if (box.isConnected) view.requestMeasure();
    };
    const cached = svgCache.get(this.code);
    if (cached) {
      insertSvg(cached);
      return box;
    }

    box.textContent = "图表渲染中…";
    box.classList.add("is-loading");

    void (async () => {
      try {
        const mermaid = await loadMermaid();
        const { svg } = await mermaid.render(`qn-mermaid-${(mermaidSeq += 1)}`, this.code);
        svgCache.set(this.code, svg);
        if (svgCache.size > SVG_CACHE_LIMIT) {
          const oldest = svgCache.keys().next();
          if (!oldest.done) svgCache.delete(oldest.value);
        }
        // widget 可能已被替换/移除，此时写入不影响任何可见内容。
        box.classList.remove("is-loading");
        insertSvg(svg);
      } catch (error) {
        box.classList.remove("is-loading");
        box.classList.add("is-error");
        const message = error instanceof Error ? error.message : String(error);
        box.textContent = `图表渲染失败：${message.split("\n")[0]}`;
        if (box.isConnected) view.requestMeasure();
      }
    })();

    return box;
  }
}

// ------------------------------------------------------------- mermaid 增强

interface MermaidZoomState {
  naturalW: number;
  naturalH: number;
  /** 当前缩放（fitted 时无意义）。 */
  scale: number;
  /** true = 自适应宽度（高图限高），false = 按像素宽度缩放。 */
  fitted: boolean;
}

/** mermaid 通知通道：默认只写控制台，App 启动时接到界面提示上。 */
let mermaidNotice: (message: string, kind?: "info" | "error") => void = () => {};

export function setMermaidNotice(
  handler: (message: string, kind?: "info" | "error") => void,
): void {
  mermaidNotice = handler;
}

/** 给渲染好的 mermaid SVG 挂上工具栏、缩放与放大浮层。 */
function enhanceMermaid(
  box: HTMLElement,
  svg: SVGSVGElement,
  vaultPath: string | null,
  notePath: string | null,
  /** 图定义源码：导出走「导出专用重渲染」（见 downloadDiagram）。 */
  code: string,
): void {
  // 自然尺寸：viewBox 最可靠（mermaid 开启 useMaxWidth 时 width 属性是 "100%"，
  // 解析成数字会得到 100——按它缩放就全错了）。
  const vb = svg.viewBox.baseVal;
  const rect = svg.getBoundingClientRect();
  const naturalW = vb.width > 0 ? vb.width : rect.width || 300;
  const naturalH = vb.height > 0 ? vb.height : rect.height || 200;
  if (naturalW <= 0 || naturalH <= 0) return;

  const state: MermaidZoomState = { naturalW, naturalH, scale: 1, fitted: true };

  const applyZoom = () => {
    if (state.fitted) {
      // 宽图适应容器宽度（mermaid 内联的 max-width 保留即可）；高图限高，宽度按比例
      if (state.naturalH > state.naturalW) {
        svg.classList.add("me-fit-tall");
        svg.classList.remove("me-zoom-px");
        svg.style.removeProperty("width");
        if (isMobile()) {
          // 0.34.8 用户反馈「图渲染太大，超出屏幕的内容被截断了」：60vh 高按
          // 比例折算出的宽在窄屏上会超出块内容宽（右侧被裁掉，横滑又被抽屉手势
          // 抢走）——按容器可用宽把高再钳一次，图完整落在视口内。桌面不变
          const availW = Math.max(120, box.clientWidth - 24); // 块左右 padding 各 12
          const byWidth = availW * (state.naturalH / state.naturalW);
          svg.style.height = `${Math.round(Math.min(window.innerHeight * 0.6, byWidth))}px`;
        } else {
          svg.style.height = "60vh";
        }
      } else {
        svg.classList.remove("me-fit-tall", "me-zoom-px");
        svg.style.removeProperty("width");
        svg.style.removeProperty("height");
      }
    } else {
      svg.classList.remove("me-fit-tall");
      svg.classList.add("me-zoom-px");
      svg.style.removeProperty("height");
      svg.style.width = `${Math.max(1, Math.round(state.naturalW * state.scale))}px`;
    }
    percent.textContent = state.fitted ? "适应" : `${Math.round(state.scale * 100)}%`;
  };

  const zoomBy = (factor: number) => {
    if (state.fitted) {
      // 从「适应」切到像素缩放：以当前显示比例作起点，切换不平跳
      state.fitted = false;
      const availW = box.clientWidth || state.naturalW;
      state.scale = Math.max(0.05, Math.min(1, availW / state.naturalW));
    }
    state.scale = Math.min(8, Math.max(0.05, state.scale * factor));
    applyZoom();
  };

  const toolbar = document.createElement("div");
  toolbar.className = "qn-mermaid-toolbar";
  const button = (text: string, title: string, onClick: () => void) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "qn-mermaid-btn";
    el.title = title;
    el.textContent = text;
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    toolbar.appendChild(el);
    return el;
  };
  button("−", "缩小", () => zoomBy(1 / 1.25));
  const percent = document.createElement("span");
  percent.className = "qn-mermaid-percent";
  toolbar.appendChild(percent);
  button("＋", "放大", () => zoomBy(1.25));
  button("↺", "还原", () => {
    state.fitted = true;
    state.scale = 1;
    applyZoom();
  });
  button("⬇", "导出 SVG / PNG", () => menu.classList.toggle("me-open"));
  const menu = document.createElement("div");
  menu.className = "qn-mermaid-menu";
  for (const format of ["svg", "png"] as const) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "qn-mermaid-menu-item";
    item.textContent = format.toUpperCase();
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      menu.classList.remove("me-open");
      void downloadDiagram(svg, state, format, vaultPath, notePath, code);
    });
    menu.appendChild(item);
  }
  toolbar.appendChild(menu);
  box.appendChild(toolbar);

  // 单击放大浮层（延迟触发，给双击留出取消窗口）
  let clickTimer: number | null = null;
  svg.addEventListener("click", (event) => {
    event.stopPropagation();
    if (clickTimer !== null) window.clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => {
      clickTimer = null;
      openMermaidOverlay(svg);
    }, 260);
  });
  box.addEventListener("dblclick", () => {
    if (clickTimer !== null) {
      window.clearTimeout(clickTimer);
      clickTimer = null;
    }
  });

  applyZoom();
}

/** 全屏放大浮层：克隆 SVG 铺到视口，点任意处 / Esc 关闭。 */
/**
 * 全屏放大浮层（mermaid 灯箱）。
 *
 * 桌面：**按住左键拖动**移动位置（按下后位移超过 5px 才算拖动，轻点不拖仍然
 * 能选中 SVG 里的节点文字并复制）、滚轮缩放（以指针为锚）、Esc / 点击背景关闭。
 * 缩放平移只改 transform，不影响 SVG 文本的选中。
 *
 * 移动端（0.34.8 用户反馈「点击放大后无法手指滑动缩放；左右滑动会触发抽屉」）：
 * 触摸通道与图片灯箱对齐——双指捏合缩放（以捏合中心为锚）+ 单指拖动平移 +
 * 双击在适应/实际大小间切换 + 点背景关闭；touchmove 一律 preventDefault 拦掉
 * 页面滚动与浏览器手势，浮层另列入 App 抽屉手势监听的排除名单。缩放上限 12
 * （0.34.8 用户反馈「增大点击后缩放支持的最大放大倍数」），密图小字也看得清。
 */
function openMermaidOverlay(svg: SVGSVGElement): void {
  const mobile = isMobile();
  const overlay = document.createElement("div");
  overlay.className = "qn-mermaid-overlay";
  overlay.title = "拖动移动 · 滚轮缩放 · Esc 关闭";
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.classList.remove("me-fit-tall", "me-zoom-px");
  clone.removeAttribute("style");
  clone.style.maxWidth = "92vw";
  clone.style.maxHeight = "86vh";
  clone.style.width = "auto";
  clone.style.height = "auto";
  overlay.appendChild(clone);
  if (mobile) {
    // 操作提示条：复用图片灯箱的样式（overlay 是 fixed，absolute 提示贴其底部）
    const hint = document.createElement("div");
    hint.className = "qn-lightbox-hint";
    hint.textContent = "双指缩放 · 拖动平移 · 双击 适应/实际大小 · 点背景关闭";
    overlay.appendChild(hint);
  }

  // 基准尺寸：首次布局（fit 进 92vw/86vh）后实测。缩放改**实际宽高**而不是
  // transform:scale——foreignObject 里的 HTML 文字按初始尺度光栅化后不再重排，
  // transform 放大只会把糊的位图拉大；改 width/height 走真实布局，文字始终锐利。
  let baseW = 0;
  let scale = 1;
  let x = 0;
  let y = 0;
  const apply = () => {
    if (baseW > 0) {
      clone.style.width = `${Math.max(1, baseW * scale)}px`;
      clone.style.maxWidth = "none";
      clone.style.maxHeight = "none";
    }
    clone.style.transform = `translate(${x}px, ${y}px)`;
  };

  const MAX_SCALE = 12;
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const next = Math.min(MAX_SCALE, Math.max(0.1, scale * factor));
    if (next === scale) return;
    // 以 (cx, cy)（视口坐标）为锚缩放：图上该点保持不动
    const dx = cx - window.innerWidth / 2 - x;
    const dy = cy - window.innerHeight / 2 - y;
    const ratio = next / scale;
    x += dx * (1 - ratio);
    y += dy * (1 - ratio);
    scale = next;
    apply();
  };
  const fit = () => {
    scale = 1;
    x = 0;
    y = 0;
    apply();
  };
  // 实际大小：viewBox 宽 / 适应宽 的比例（fit 时 scale=1 是 92vw 基准）
  const actual = () => {
    const vbW = svg.viewBox.baseVal.width || 0;
    scale = vbW > 0 && baseW > 0 ? Math.min(MAX_SCALE, vbW / baseW) : 2;
    x = 0;
    y = 0;
    apply();
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    zoomAt(event.deltaY < 0 ? 1.15 : 1 / 1.15, event.clientX, event.clientY);
  };
  overlay.addEventListener("wheel", onWheel, { passive: false });

  // 左键拖动：位移超过 5px 才进入拖动态——轻点的按下/抬起留给文字选中
  let dragging = false;
  let moved = false;
  let lastX = 0;
  let lastY = 0;
  const onDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    dragging = true;
    moved = false;
    lastX = event.clientX;
    lastY = event.clientY;
  };
  const onMove = (event: MouseEvent) => {
    if (!dragging) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    if (!moved && Math.hypot(event.clientX - lastX, event.clientY - lastY) < 5) return;
    moved = true;
    x += dx;
    y += dy;
    lastX = event.clientX;
    lastY = event.clientY;
    apply();
  };
  const onUp = () => {
    dragging = false;
  };
  overlay.addEventListener("mousedown", onDown);
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);

  // 移动端触摸（捏合/单指拖/双击），交互口径同图片灯箱（lightbox.ts）
  let lastTapTime = 0;
  let downX = 0;
  let downY = 0;
  let pinchDist = 0;
  let pinchScale = 1;
  const touchDist = (event: TouchEvent) => {
    const a = event.touches[0];
    const b = event.touches[1];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };
  const onTouchStart = (event: TouchEvent) => {
    dragging = false;
    const t = event.touches[0];
    downX = t.clientX;
    downY = t.clientY;
    if (event.touches.length === 2) {
      pinchDist = touchDist(event);
      pinchScale = scale;
    } else if (event.touches.length === 1) {
      lastX = t.clientX;
      lastY = t.clientY;
    }
  };
  const onTouchMove = (event: TouchEvent) => {
    event.preventDefault();
    if (event.touches.length === 2) {
      const dist = touchDist(event);
      if (pinchDist > 0 && dist > 0) {
        const cx = (event.touches[0].clientX + event.touches[1].clientX) / 2;
        const cy = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        zoomAt((pinchScale * (dist / pinchDist)) / scale, cx, cy);
      }
      return;
    }
    if (event.touches.length === 1) {
      const t = event.touches[0];
      x += t.clientX - lastX;
      y += t.clientY - lastY;
      lastX = t.clientX;
      lastY = t.clientY;
      apply();
    }
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (event.touches.length === 1) {
      // 双指收起一根转单指拖动：基准点重置到剩余手指，避免从旧坐标起跳
      const rest = event.touches[0];
      lastX = rest.clientX;
      lastY = rest.clientY;
      return;
    }
    if (event.touches.length > 0) return;
    pinchDist = 0;
    // 轻点判定（位移 <10px 才算 tap）：点背景关闭；图上双击切适应/实际大小
    const t = event.changedTouches[0];
    if (Math.hypot(t.clientX - downX, t.clientY - downY) > 10) return;
    const target = event.target;
    const now = Date.now();
    if (now - lastTapTime < 320 && (target === clone || clone.contains(target as Node))) {
      lastTapTime = 0;
      if (scale > 1.05) fit();
      else actual();
      return;
    }
    lastTapTime = now;
    if (target === overlay) close();
  };
  if (mobile) {
    overlay.addEventListener("touchstart", onTouchStart, { passive: true });
    overlay.addEventListener("touchmove", onTouchMove, { passive: false });
    overlay.addEventListener("touchend", onTouchEnd);
  }

  const close = () => {
    overlay.removeEventListener("wheel", onWheel);
    overlay.removeEventListener("mousedown", onDown);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    if (mobile) {
      overlay.removeEventListener("touchstart", onTouchStart);
      overlay.removeEventListener("touchmove", onTouchMove);
      overlay.removeEventListener("touchend", onTouchEnd);
    }
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  overlay.addEventListener("click", (event) => {
    // 拖动结束的那次 click 不关灯箱；点背景（非图）关闭
    if (moved) return;
    if (event.target === overlay) close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  // 挂进文档后才有布局：实测 fit 尺寸作为缩放基准（量不到就退回 viewBox 宽）
  const fitRect = clone.getBoundingClientRect();
  baseW = fitRect.width > 0 ? fitRect.width : svg.viewBox.baseVal.width || 300;
}

/**
 * 导出图表（自插件的 downloadAsSVG/downloadAsPNG 移植）。
 *
 * 与插件的一处刻意差异：插件走浏览器下载（落到系统下载目录），Quick Note
 * 用 writeBinary 把导出**保存进仓库**（当前笔记同目录，没开笔记就仓库根），
 * 命名 `笔记名-mermaid-N.svg/png`——知识系统的导出物应该跟着库走，而不是散在
 * 下载文件夹里；同时也绕开了 WebView 对 blob 下载支持不确定的问题。
 *
 * 0.24 重做导出源（用户反馈"导出效果不好"：导出的 SVG 一排排空节点、深色节点
 * 配透明底，离开应用就没法看）：页面里渲染的 SVG 文字在 foreignObject 里，
 * 作为 `<img>` 预览/多数查看器根本不渲染它；此前的 foreignObject→`<text>` 换算
 * 依赖离屏实测布局，对多行/富文本标签经常量不到字。导出改为**导出专用重渲染**
 * （flowchart 关 htmlLabels，标签直接以原生 `<text>`/`<tspan>` 输出）并垫一块
 * 主题底色矩形；重渲染失败回退旧换算路径。
 */
async function downloadDiagram(
  svg: SVGSVGElement,
  state: MermaidZoomState,
  format: "svg" | "png",
  vaultPath: string | null,
  notePath: string | null,
  code: string,
): Promise<void> {
  if (!vaultPath) {
    mermaidNotice("尚未打开仓库，无法导出图表", "error");
    return;
  }
  try {
    const base = (notePath ?? "diagram").replace(/\.md$/i, "").split("/").pop() || "diagram";
    const seq = (diagramExportSeq += 1);
    const name = `${base}-mermaid-${seq}.${format}`;
    // 落点：设置里的导出目录（默认仓库根「导出」，与导出 PDF 同一处）；
    // 没配置就退回当前笔记同目录
    const exportFolder = getSettings().exportFolder.trim();
    const dir = exportFolder || (notePath && notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "");
    const target = dir ? `${dir}/${name}` : name;

    const exported = await renderForExport(code);
    const source = exported ?? svg;
    const exportState = exported ? zoomStateOf(exported) : state;

    if (format === "svg") {
      // 重渲染失败时回退旧换算（svgWithTextOnly 内含 cloneForExport 的定尺与清样式）
      let clone = exported ? cloneForExport(source, exportState) : svgWithTextOnly(source, exportState);
      if (clone.querySelector("foreignObject")) {
        // 个别图型对 htmlLabels 不买账：兜底把 foreignObject 换算成 <text>
        clone = svgWithTextOnly(clone, exportState);
      }
      addExportBackground(clone, exportState);
      const xml = new XMLSerializer().serializeToString(clone);
      await writeVaultBinary(vaultPath, target, new TextEncoder().encode(xml));
    } else {
      // PNG 导出（0.27 再修"导出后还是模糊"）：
      // 1) 以 ≤3 倍光栅解码（矢量内部放大，笔画不带插值毛刺）；
      // 2) **自己先把光栅高质量降采样到目标长边**再落盘。此前直接交付 3x 原始
      //    光栅，看图软件把它缩到窗口用的是廉价线性过滤，大图（如几千单位宽的
      //    流程图）缩放比可达 4x，文字全糊。现在由浏览器
      //    imageSmoothingQuality:"high"（Lanczos 一族）一步降到 ~2 倍自然尺寸，
      //    看图软件只剩 ≤2x 的轻缩放，fit-to-window 观感明显更实。
      // 3) 超大图限制光栅上限（边长 12288 / 80MP），避免 canvas 一次性吃几百 MB。
      const rasterScale = exportRasterScale(exportState);
      const finalScale = exportFinalScale(exportState, rasterScale);
      const url = svgToBlobUrl(source, exportState, rasterScale);
      try {
        const image = new Image();
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error("SVG 加载失败"));
          image.src = url;
        });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(exportState.naturalW * finalScale));
        canvas.height = Math.max(1, Math.round(exportState.naturalH * finalScale));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 不可用");
        ctx.fillStyle = themeBackgroundColor();
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) throw new Error("PNG 生成失败");
        await writeVaultBinary(vaultPath, target, new Uint8Array(await blob.arrayBuffer()));
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    mermaidNotice(`已导出图表：${target}`);
  } catch (error) {
    mermaidNotice(`导出图表失败：${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

let diagramExportSeq = 0;
let exportRenderSeq = 0;

/** PNG 导出的光栅倍率：默认 3x，超大图按边长/像素上限逐步回落，防 canvas 爆内存。 */
function exportRasterScale(state: MermaidZoomState): number {
  let scale = 3;
  while (
    scale > 1 &&
    (Math.max(state.naturalW, state.naturalH) * scale > 12288 ||
      state.naturalW * state.naturalH * scale * scale > 80_000_000)
  ) {
    scale -= 0.5;
  }
  return scale;
}

/**
 * PNG 导出的最终倍率：目标长边 = 自然长边的 2 倍（给查看时的缩放留余量），
 * 下限 2200（小图也保证有足够像素），上限 9600。
 *
 * 0.29 修「内容很多的大图导出后模糊」（用户反馈：大图"按默认尺寸导出，并没有
 * 放大"）：上限 5600 时代，自然长边 ≥2800 的图放大倍率就掉到 2x 以下，≥5600
 * 的图干脆按 ≤1x 导出——内容越多的图越不放大，查看器里一放大就糊。放宽到
 * 9600 后大图仍按 ~2x 走（9600×4800 ≈ 46MP canvas，一次性开销可接受）；
 * 光栅护栏同步放宽（边长 12288 / 80MP）保证光栅始终喂得饱最终倍率。
 */
function exportFinalScale(state: MermaidZoomState, rasterScale: number): number {
  const longSide = Math.max(state.naturalW, state.naturalH);
  if (longSide <= 0) return rasterScale;
  const targetLong = Math.min(9600, Math.max(2200, longSide * 2));
  return Math.min(rasterScale, targetLong / longSide);
}

/**
 * 导出专用重渲染（0.24）：关掉 htmlLabels，标签以原生 SVG 文本输出，导出物在
 * 任何查看器里都一致。注意配置键是**顶层** htmlLabels——`flowchart.htmlLabels`
 * 在 mermaid 11 里经 initialize 传入时实测被忽略（探针验证：顶层键 fo=0，
 * flowchart 键 fo=3）。mermaid 的 initialize 是全局的——渲染完在 finally 里
 * 恢复页面配置，页面内的渲染观感不变。失败返回 null，调用方回退到对页面 SVG
 * 做换算的旧路径。
 */
async function renderForExport(code: string): Promise<SVGSVGElement | null> {
  try {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      ...mermaidInitOptions(),
      htmlLabels: false,
      flowchart: { htmlLabels: false },
    });
    try {
      const { svg } = await mermaid.render(`qn-mermaid-export-${(exportRenderSeq += 1)}`, code);
      const holder = document.createElement("div");
      holder.innerHTML = svg;
      const element = holder.querySelector("svg");
      return element;
    } finally {
      mermaid.initialize(mermaidInitOptions());
    }
  } catch {
    return null;
  }
}

/** 由 SVG 自身的 viewBox 算自然尺寸（导出重渲染件没有 enhanceMermaid 的 state）。 */
function zoomStateOf(svg: SVGSVGElement): MermaidZoomState {
  const vb = svg.viewBox.baseVal;
  return {
    naturalW: vb.width > 0 ? vb.width : 300,
    naturalH: vb.height > 0 ? vb.height : 200,
    scale: 1,
    fitted: true,
  };
}

/**
 * 导出物垫一块主题底色矩形：mermaid 默认不画背景，深色主题的图配透明底，
 * 拖进浅色查看器就是一片看不见的深色节点（0.24 用户反馈）。矩形插在最前，
 * 先于一切内容绘制。
 */
function addExportBackground(svg: SVGSVGElement, state: MermaidZoomState): void {
  if (state.naturalW <= 0 || state.naturalH <= 0) return;
  const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  rect.setAttribute("x", "0");
  rect.setAttribute("y", "0");
  rect.setAttribute("width", String(state.naturalW));
  rect.setAttribute("height", String(state.naturalH));
  rect.setAttribute("fill", themeBackgroundColor());
  svg.insertBefore(rect, svg.firstChild);
}

/** 写入库内二进制（导出用）；动态 import，让纯逻辑测试不必碰 Tauri API。 */
async function writeVaultBinary(vault: string, path: string, bytes: Uint8Array): Promise<void> {
  const { writeBinary } = await import("./api.ts");
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  await writeBinary(vault, path, btoa(binary));
}

/** 导出用克隆：定死自然尺寸、清掉运行时样式。 */
function cloneForExport(svg: SVGSVGElement, state: MermaidZoomState): SVGSVGElement {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("width", String(state.naturalW));
  clone.setAttribute("height", String(state.naturalH));
  clone.removeAttribute("style");
  clone.classList.remove("me-fit-tall", "me-zoom-px");
  return clone;
}

/**
 * 把克隆里所有 foreignObject（HTML 文字）换算成普通 `<text>`，返回换算后的克隆。
 *
 * 0.24 起是**回退路径**：导出优先走 renderForExport 的原生文本重渲染；重渲染
 * 失败（mermaid 异常等）才用这步对页面 SVG 兜底，行为与 0.20-0.23 一致。
 *
 * 0.20 引入时的两个坑（PNG 的换算直接量**原位** DOM，而原位 svg 处于
 * fitted/max-width 约束下，视口宽高比与 viewBox 不一致时换算坐标整体错位、
 * 字号漂移，部分标签直接量不到文字就静默消失；SVG 导出干脆不换算，文字以
 * foreignObject 原样带出去，脱离页面后放大即糊）依然由这里的做法规避：
 * 把克隆以**自然尺寸**挂到文档外缘（position:fixed 离屏、visibility:hidden）
 * 测一次布局——此时宽高比与 viewBox 严格一致，坐标 1:1 落回自然坐标系；
 * 文字、字号、颜色、对齐全部来自克隆自身的实时布局与 computed style。
 */
function svgWithTextOnly(svg: SVGSVGElement, state: MermaidZoomState): SVGSVGElement {
  const clone = cloneForExport(svg, state);
  const cloneFos = Array.from(clone.querySelectorAll("foreignObject"));
  if (cloneFos.length === 0) return clone;

  const stage = document.createElement("div");
  stage.style.cssText =
    "position:fixed;left:-99999px;top:0;margin:0;padding:0;border:0;" +
    `width:${state.naturalW}px;height:${state.naturalH}px;visibility:hidden;`;
  stage.appendChild(clone);
  document.body.appendChild(stage);
  try {
    const ns = "http://www.w3.org/2000/svg";
    const stageRect = stage.getBoundingClientRect();
    for (const cloneFo of cloneFos) {
      const holder = cloneFo.querySelector("div, span") as HTMLElement | null;
      const text = holder ? flattenLabelText(holder).trim() : "";
      if (!holder || !text) {
        cloneFo.remove();
        continue;
      }
      const rect = holder.getBoundingClientRect();
      const style = getComputedStyle(holder);
      const fontSize = parseFloat(style.fontSize) || 16;
      const lineHeight = fontSize * 1.25;
      const centerX = rect.left + rect.width / 2 - stageRect.left;
      const topY = rect.top - stageRect.top;
      const anchor = style.textAlign === "left" ? "start" : "middle";
      text.split("\n").forEach((lineText, lineIndex) => {
        if (!lineText.trim()) return;
        const el = document.createElementNS(ns, "text");
        el.setAttribute("x", String(anchor === "middle" ? centerX : rect.left - stageRect.left));
        el.setAttribute("y", String(topY + fontSize + lineIndex * lineHeight));
        el.setAttribute("font-size", `${fontSize}px`);
        el.setAttribute("font-family", style.fontFamily || "inherit");
        el.setAttribute("font-weight", style.fontWeight || "normal");
        el.setAttribute("text-anchor", anchor);
        el.setAttribute("fill", style.color || "#000");
        el.textContent = lineText;
        cloneFo.parentElement?.insertBefore(el, cloneFo);
      });
      cloneFo.remove();
    }
  } finally {
    stage.remove();
  }
  return clone;
}

/**
 * 序列化 SVG 为 Blob URL（PNG 导出用）：foreignObject 全部换成 `<text>`，
 * 作为 <img> 加载时文字不再丢失。`scale` 是目标放大倍率——width/height 设成
 * 放大后的尺寸（viewBox 不变），<img> 解码时矢量内部放大，导出才不发糊。
 */
function svgToBlobUrl(svg: SVGSVGElement, state: MermaidZoomState, scale = 1): string {
  const clone = svgWithTextOnly(svg, state);
  if (scale !== 1) {
    clone.setAttribute("width", String(Math.round(state.naturalW * scale)));
    clone.setAttribute("height", String(Math.round(state.naturalH * scale)));
  }
  const xml = new XMLSerializer().serializeToString(clone);
  return URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
}

/** 提取 label 文本并保留 <br/> 换行（遍历子节点，不做 innerHTML 拼接）。 */
function flattenLabelText(el: HTMLElement): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeName === "BR") out += "\n";
    else if (node.nodeType === Node.TEXT_NODE) out += node.textContent ?? "";
    else if (node.nodeType === Node.ELEMENT_NODE) out += flattenLabelText(node as HTMLElement);
  }
  return out;
}

/** 当前主题的底色，作为 PNG 画布底色（透明底在浅色查看器里会看不见白线）。 */
function themeBackgroundColor(): string {
  const bg = getComputedStyle(document.body).backgroundColor;
  if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
  return document.documentElement.dataset.theme === "dark" ? "#1e1e28" : "#ffffff";
}

/**
 * 表格渲染成真正的 `<table>`，单元格可选中、可就地编辑（Obsidian 式，0.4）。
 *
 * 每个单元格是 `contenteditable="plaintext-only"`：点击即进入编辑、可拖选复制，
 * 编辑结束时（blur / Enter / Tab / Esc）把单元格文本写回源码——走 table.ts 的
 * 结构化变换整块替换，管道顺带重新对齐。提交时机刻意放在「编辑结束」而不是
 * 每次键入：逐键写回会让 StateField 判定内容变化、重建 widget，输入焦点随之丢失。
 *
 * 结构操作（＋行 / ＋列）走 document 级委托；点击前先把正在编辑的单元格冲刷掉，
 * 否则结构变换读的是旧源码，刚敲的字就丢了。双击单元格之外的区域退回源码。
 *
 * 单元格按"肉眼可见的管道"解析，转义 `\|` 与行内代码里的 `|` 不支持——与
 * Obsidian 的表格编辑器同一条边界。所以单元格输入里的竖线被直接拦下。
 */
class TableWidget extends WidgetType {
  readonly rows: TextRun[][][];
  readonly align: (null | "left" | "center" | "right")[];
  /** 每个单元格的源码原文（含 `code`、**粗体** 等标记）。点击单元格切换到原文编辑用。 */
  readonly rawRows: string[][];
  readonly from: number;
  readonly to: number;
  /** 搜索命中高亮（0.24）：面板开着时把当前查询画进渲染单元格；null = 不画。 */
  readonly hl: RegExp | null;
  /** eq 比较键：正则实例不便直接比较，用 source+flags 串代替。 */
  readonly hlKey: string;
  /** 已知名称库版本（0.40.30）：DDL/实体库更新后重建表格 DOM 以刷新表名高亮。 */
  readonly knownVersion: number;

  /**
   * 未测量时的估算高度（12-17 反馈「向上滚动跳到开头」）：CM6 对块级 widget
   * 的默认 estimatedHeight 是 -1，高度图上只按「一行」占位——长表在视口外只有
   * 一行高，滚回来一测量实际高度骤增几百像素，向上滚动时高度图连续补偿造成
   * 视口突跳。按行数 × 单行高 + 外壳 padding 估一个近似值（测量后仍以实测为准）。
   */
  get estimatedHeight() {
    return 18 + Math.max(1, this.rows.length) * 40;
  }

  constructor(
    rows: TextRun[][][],
    align: (null | "left" | "center" | "right")[],
    rawRows: string[][],
    from: number,
    to: number,
    hl: RegExp | null = null,
    knownVersion = 0,
  ) {
    super();
    this.rows = rows;
    this.align = align;
    this.rawRows = rawRows;
    this.from = from;
    this.to = to;
    this.hl = hl;
    this.hlKey = hl ? `${hl.source}\u0000${hl.flags}` : "";
    this.knownVersion = knownVersion;
  }

  eq(other: TableWidget) {
    return (
      other.from === this.from &&
      other.to === this.to &&
      other.hlKey === this.hlKey &&
      other.knownVersion === this.knownVersion &&
      JSON.stringify(other.rows) === JSON.stringify(this.rows) &&
      JSON.stringify(other.align) === JSON.stringify(this.align) &&
      JSON.stringify(other.rawRows) === JSON.stringify(this.rawRows)
    );
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-tablewrap";
    // 0.40.30：表格单元格是 widget 自建 DOM，CM 的 mark 装饰进不来——渲染时直接按
    // 当前 DDL/Java 实体库给已收录名称套 .qn-ddl-known（库更新时 knownVersion 变、
    // eq 判不等重建 DOM 刷新高亮）。
    const knownRe = knownReFor(view);
    // 0.33.1 用户反馈：阅读态点表格会进源码+弹表格工具栏——阅读态（移动端
    // 默认）整张表是纯展示：单元格不可编辑、无＋行/＋列、点击不进结构菜单，
    // 但保留原生文字选择（复制仍可用）
    const editable = view.state.facet(EditorView.editable);
    // 块起点随单元格写回不变，重建后凭它找回同一张表（导航聚焦、提交前冲刷都用它）
    wrap.dataset.tblFrom = String(this.from);

    const table = document.createElement("table");
    table.className = "cm-lp-table";

    // 列数取"分隔行管道段数"与各行单元格数的最大值：
    // lezer 对**只含空格的末尾单元格**不产出 TableCell 节点——不加这一步，
    // 「＋ 列」新加的空列会在渲染里隐形（实测 th 一直是 3）。
    const columnCount = Math.max(
      this.align.length,
      ...this.rows.map((row) => row.length),
      1,
    );

    const buildRow = (cells: TextRun[][], cellTag: "th" | "td", rowIndex: number) => {
      const tr = document.createElement("tr");
      tr.dataset.row = String(rowIndex);
      for (let index = 0; index < columnCount; index += 1) {
        const el = document.createElement(cellTag);
        const runs = cells[index];
        if (runs) appendRuns(el, runs, knownRe);
        if (runs && this.hl) applySearchHighlight(el, this.hl);
        const align = this.align[index];
        if (align) el.style.textAlign = align;
        // 就地编辑：contenteditable="true"（12-16 起不挂 plaintext-only——它禁掉
        // 子元素，Shift+Enter 无法插入 `<br>` 换行；粘贴在 paste 监听里手工转纯文本）。
        // 阅读态关掉编辑宿主（纯展示）
        el.contentEditable = editable ? "true" : "false";
        el.spellcheck = false;
        // 右键结构菜单的委托靠这个类识别单元格
        el.classList.add(TABLE_CELL_CLASS);
        // 坐标随行走：写回时按它定位 (row, col)。曾把所有数据行都写成 1——
        // 编辑任何一行都会覆盖第一行，加行/加列后的编辑全军覆没
        el.dataset.row = String(rowIndex);
        el.dataset.col = String(index);
        // 单元格源码原文：聚焦含行内样式的单元格时切换到原文编辑（见 attachCellEvents）
        el.dataset.raw = this.rawRows[rowIndex]?.[index] ?? "";
        if (runs) cellRuns.set(el, runs);
        if (editable) attachCellEvents(view, wrap, el);
        tr.appendChild(el);
      }
      return tr;
    };

    if (this.rows.length > 0) {
      const thead = document.createElement("thead");
      thead.appendChild(buildRow(this.rows[0], "th", 0));
      table.appendChild(thead);

      if (this.rows.length > 1) {
        const tbody = document.createElement("tbody");
        this.rows
          .slice(1)
          .forEach((row, index) => tbody.appendChild(buildRow(row, "td", index + 1)));
        table.appendChild(tbody);
      }
    }

    // Ctrl+A 两段式全选：第一次全选本格，第二次升级为**整表选中态**。
    // 跨格拖选在「单元格各自独立编辑宿主」的模型下会被浏览器钳在单格里
    // （Obsidian 用自研表格模型才做得到跨格选区），用两段式全选代替；
    // 单元格保持独立编辑宿主——表格宿主一旦 contenteditable，Chromium 会把
    // 焦点给表格而不是单元格，整套就地编辑就失效了（实测）。
    // 两段都手动 Range 并 preventDefault：原生的 Ctrl+A 选区会被 CM 的
    // DOM 观察者按文档选区重置掉（实测），靠不住。
    // 第二段的「整表」不能再放 DOM 选区：跨 contenteditable 单元格的选区会被
    // 浏览器归一化（锚点被拉回文档正文，随即被 CM 按文档选区清空，实测）。
    // 改挂视觉选中态（is-table-selected），copy/cut 按该态序列化整表源码。
    const setTableSelected = (on: boolean) => table.classList.toggle("is-table-selected", on);
    table.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && table.classList.contains("is-table-selected")) {
        setTableSelected(false);
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "a") return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      // 锚点可能是格内文本（parentElement 即 td），也可能是格元素本身——
      // 本格选区是我们用 selectNodeContents(cell) 手工设的，anchorNode 就是 td，
      // 从 td.parentElement（tr）往上 closest 永远找不到格，第二次 Ctrl+A 会
      // 直接早退放行原生全选（实测；旧实现就坏在这里）。
      const anchor = selection.anchorNode;
      const anchorEl = anchor?.nodeType === 1 ? (anchor as HTMLElement) : anchor?.parentElement ?? null;
      const cell = anchorEl?.closest<HTMLElement>("td,th");
      if (!cell || !table.contains(cell)) return;
      event.preventDefault();
      event.stopPropagation();
      // 已处于整表选中态 → 收掉，回到本格（三段循环）
      if (table.classList.contains("is-table-selected")) {
        setTableSelected(false);
        const range = document.createRange();
        range.selectNodeContents(cell);
        selection.removeAllRanges();
        selection.addRange(range);
        return;
      }
      const current = selection.getRangeAt(0);
      const cellRange = document.createRange();
      cellRange.selectNodeContents(cell);
      // 已全选本格（且本格非空）→ 升级为整表；否则全选本格
      const coversCell =
        current.toString() === cellRange.toString() && current.toString().trim() !== "";
      if (coversCell) {
        setTableSelected(true);
        selection.removeAllRanges();
      } else {
        const range = document.createRange();
        range.selectNodeContents(cell);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    });
    // 整表选中态的收尾：光标/选区离开这张表（点别处、CM 重置选区）即解除。
    // listener 挂在 document 上但随 widget 销毁自摘，不会累积。
    // 空选区（anchorNode 为 null）不算离开——整表选中态本身就把选区收掉了，
    // 一进监听就摘类等于自杀（实测踩过）。
    const onDocSelectionChange = () => {
      if (!table.isConnected) {
        document.removeEventListener("selectionchange", onDocSelectionChange);
        return;
      }
      if (!table.classList.contains("is-table-selected")) return;
      const anchor = window.getSelection()?.anchorNode ?? null;
      if (anchor === null) return;
      if (!table.contains(anchor)) setTableSelected(false);
    };
    document.addEventListener("selectionchange", onDocSelectionChange);
    // 整表选择被复制时以选中文本为准——CM 的 copy 处理会按**文档选区**序列化源码，
    // widget 内部的 DOM 选区对它是没有意义的位置
    table.addEventListener("copy", (event) => {
      // 整表选中态：直接放**表格的 markdown 源码**（粘贴回来是可编辑的表格）
      if (table.classList.contains("is-table-selected")) {
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData?.setData("text/plain", view.state.sliceDoc(this.from, this.to).trimEnd());
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!table.contains(range.commonAncestorContainer)) return;
      // 单格内的复制交给原生（plaintext-only 已经是纯文本）
      if (range.commonAncestorContainer.parentElement?.closest("td,th")) return;
      event.preventDefault();
      event.stopPropagation();
      event.clipboardData?.setData("text/plain", selection.toString());
    });
    // 与 copy 同一套：跨格选区的剪切 = 复制 + 删除选中内容。原生 cut 只能删一格内
    // 文本，跨格选区删不掉。含行内样式的单元格（dataset.raw 存在）不做 DOM 删除——
    // 渲染文本删掉的字符映射不回源码，强删会丢 `**`/`` ` `` 标记；这类格子保持
    // 原样（内容已进剪贴板）。纯文本格子删完直接按新文本写回源码。
    table.addEventListener("cut", (event) => {
      // 整表选中态：复制源码 + 整块删除（含末行行尾，不留空行）
      if (table.classList.contains("is-table-selected")) {
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData?.setData("text/plain", view.state.sliceDoc(this.from, this.to).trimEnd());
        const lastLine = view.state.doc.lineAt(this.to);
        const end = lastLine.to < view.state.doc.length ? lastLine.to + 1 : lastLine.to;
        view.dispatch({ changes: { from: this.from, to: end } });
        setTableSelected(false);
        return;
      }
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!table.contains(range.commonAncestorContainer)) return;
      if (range.commonAncestorContainer.parentElement?.closest("td,th")) return; // 单格内：原生剪切
      event.preventDefault();
      event.stopPropagation();
      event.clipboardData?.setData("text/plain", selection.toString());
      const touched = [...table.querySelectorAll("td,th")].filter(
        (c) =>
          !(c as HTMLElement).dataset.raw &&
          (range.intersectsNode(c) || c.contains(range.startContainer)),
      );
      range.deleteContents();
      for (const c of touched) {
        const raw = (c as HTMLElement).innerText.replace(/\r?\n/g, " ").replace(/\|/g, "").trim();
        const row = Number((c as HTMLElement).dataset.row ?? "0");
        const col = Number((c as HTMLElement).dataset.col ?? "0");
        replaceTableCell(view, wrap, (block) => {
          const normalized = normalizeColumns(block);
          if (row === 0) normalized.header[col] = raw;
          else if (normalized.rows[row - 1]) normalized.rows[row - 1][col] = raw;
          return formatTable(normalized);
        });
      }
    });

    // 0.33.1：阅读态**也必须拦**——放行会让 CM 把光标放进表格范围，块级装饰
    // 退回源码 + 表格工具栏弹出（真机实测）；代价是阅读态表格文字不能划选。
    // 触摸路径走 pointerdown（capture）：取消 pointerdown 会一并抑制合成
    // mousedown/click，触摸滚动（touch-action）不受影响；鼠标路径走 mousedown
    const swallowPointer = (event: PointerEvent) => {
      if (event.altKey || editable) return;
      // 0.39.32：链接要能点开——取消 pointerdown 会连合成 mousedown 一起掐掉，
      // App 的 document 点击委托就永远收不到；链接上放行，其余照旧吞掉。
      if ((event.target as HTMLElement | null)?.closest?.("[data-md-link]")) return;
      event.preventDefault();
      event.stopPropagation();
    };
    table.addEventListener("pointerdown", swallowPointer, true);
    wrap.addEventListener("pointerdown", swallowPointer, true);
    table.addEventListener("mousedown", (event) => {
      if (event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
    });
    wrap.addEventListener("mousedown", (event) => {
      if (event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
    });

    // 双击单元格之外的空白退回源码（进阶编辑入口，仅编辑态）；
    // 单元格内的双击是原生选词，不触发
    wrap.addEventListener("dblclick", (event) => {
      if (!editable) {
        event.stopPropagation();
        return;
      }
      if ((event.target as HTMLElement).closest("td,th")) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      view.dispatch({
        selection: { anchor: Math.min(this.from + 1, view.state.doc.length) },
      });
      view.focus();
    });

    // 宽表的横向滚动在内层 .cm-tb-scroll 上——右缘悬挑的「＋ 列」钮绝不能落进
    // 滚动容器，否则它负偏移造成的溢出会让 wrap 常驻一条横向滚动条（实测踩过）。
    const scroll = document.createElement("div");
    scroll.className = "cm-tb-scroll";
    scroll.appendChild(table);
    wrap.appendChild(scroll);

    // 0.39.54（12-09 用户反馈）：撤掉底部「＋ 行」/ 右缘「＋ 列」浮动按钮——
    // 右键表格已有完整的插入/删除行列菜单，浮动按钮既冗余又容易误触。
    // 结构变换仍走 document 级委托（widget 会随结构变化整体重建，挂自身不可靠），
    // tableOps 注册保留给右键菜单定位。
    if (editable) {
      ensureTableOpsDelegate();
      ensureTableContextMenuDelegate();
      tableOps.set(wrap, { view });
    }

    return wrap;
  }
}

/**
 * 表格结构按钮的注册表与 document 级委托。
 *
 * 按钮的 click 监听**不**挂在按钮自身：widget 在结构变化后会整体重建，
 * "重建与点击的竞态"下按钮处理函数会丢事件（实测 +列 按钮点到旧 DOM 的
 * 克隆时处理函数根本不触发）。委托到 document 一份，按钮怎么重建都能命中。
 */
const tableOps = new WeakMap<HTMLElement, { view: EditorView }>();
let tableOpsDelegateInstalled = false;

function ensureTableOpsDelegate(): void {
  if (tableOpsDelegateInstalled || typeof document === "undefined") return;
  tableOpsDelegateInstalled = true;
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const addRowBtn = target.closest(".cm-tb-addrow");
    const addColBtn = target.closest(".cm-tb-addcol");
    if (!addRowBtn && !addColBtn) return;
    const btn = (addRowBtn ?? addColBtn) as HTMLElement;
    const wrap = btn.closest(".cm-lp-tablewrap") as HTMLElement | null;
    const info = wrap ? tableOps.get(wrap) : undefined;
    if (!info) return;
    // 0.33.1：阅读态拦截（存量 widget 的按钮残留在 DOM 里的兜底）
    if (!info.view.state.facet(EditorView.editable)) return;
    event.stopPropagation();
    withFlushedCellEdit(info.view, wrap as HTMLElement, (block) =>
      addRowBtn
        ? insertRow(block, block.rows.length - 1, [])
        : insertColumn(block, block.header.length),
    );
  });
}

/**
 * 表格单元格右键菜单（Obsidian 式）：插入/删除行列。
 *
 * 菜单 DOM 复用文件树右键菜单的 `.context-menu` / `.menu-backdrop`（fixed 定位，
 * z-index 覆盖全界面）。widget 的右键监听同样走 document 委托——重建竞态下依然命中。
 *
 * 行号口径：widget 的 dataset.row 里 0 = 表头，1..N = 数据行；而 table.ts 的
 * insertRow/deleteRow 用「数据行下标」（0 基），换算是 `widgetRow - 1`。
 */
function ensureTableContextMenuDelegate(): void {
  if (tableMenuDelegateInstalled || typeof document === "undefined") return;
  tableMenuDelegateInstalled = true;
  document.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const cell = target.closest("td,th");
    if (!cell || !cell.classList.contains("cm-lp-cell")) return;
    const wrap = cell.closest(".cm-lp-tablewrap") as HTMLElement | null;
    const info = wrap ? tableOps.get(wrap) : undefined;
    if (!info) return;
    event.preventDefault();
    event.stopPropagation();
    openTableMenu(
      event.clientX,
      event.clientY,
      info.view,
      wrap as HTMLElement,
      Number((cell as HTMLElement).dataset.row ?? "0"),
      Number((cell as HTMLElement).dataset.col ?? "0"),
    );
  });
}

let tableMenuDelegateInstalled = false;

/** 单元格挂上统一的类名，供右键委托识别（td/th 本身没有专属类）。 */
const TABLE_CELL_CLASS = "cm-lp-cell";

function openTableMenu(
  x: number,
  y: number,
  view: EditorView,
  wrap: HTMLElement,
  widgetRow: number,
  column: number,
): void {
  closeTableMenu();
  const dataRow = Math.max(widgetRow - 1, -1); // 数据行下标；表头行 → -1（插到最前）

  const backdrop = document.createElement("div");
  backdrop.className = "menu-backdrop";
  const menu = document.createElement("div");
  menu.className = "context-menu";

  const item = (label: string, danger: boolean, run: (block: TableBlock) => string[]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    if (danger) btn.className = "danger";
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTableMenu();
      withFlushedCellEdit(view, wrap, run);
    });
    menu.appendChild(btn);
  };

  item("在上方插入行", false, (block) => insertRow(block, dataRow - 1, []));
  item("在下方插入行", false, (block) => insertRow(block, dataRow, []));
  const delRow = menu.appendChild(document.createElement("button"));
  delRow.type = "button";
  delRow.textContent = "删除行";
  delRow.className = "danger";
  if (widgetRow < 1) delRow.disabled = true; // 表头行没有可删的数据行
  delRow.addEventListener("mousedown", (e) => e.preventDefault());
  delRow.addEventListener("click", (e) => {
    e.stopPropagation();
    closeTableMenu();
    withFlushedCellEdit(view, wrap, (block) => deleteRow(block, dataRow));
  });
  item("在左侧插入列", false, (block) => insertColumn(block, column));
  item("在右侧插入列", false, (block) => insertColumn(block, column + 1));
  const delCol = menu.appendChild(document.createElement("button"));
  delCol.type = "button";
  delCol.textContent = "删除列";
  delCol.className = "danger";
  // 只剩一列时删无可删（deleteColumn 对此也是空操作，这里把入口置灰更清楚）
  const columnCount = wrap.querySelector("tr")?.children.length ?? 1;
  if (columnCount <= 1) delCol.disabled = true;
  delCol.addEventListener("mousedown", (e) => e.preventDefault());
  delCol.addEventListener("click", (e) => {
    e.stopPropagation();
    closeTableMenu();
    withFlushedCellEdit(view, wrap, (block) => deleteColumn(block, column));
  });
  // 12-16 需求「右键表格添加导出功能」：导出 CSV 到导出目录（同图片导出规则）
  const exportRow = menu.appendChild(document.createElement("button"));
  exportRow.type = "button";
  exportRow.textContent = "导出为 CSV";
  exportRow.addEventListener("mousedown", (e) => e.preventDefault());
  exportRow.addEventListener("click", (e) => {
    e.stopPropagation();
    closeTableMenu();
    void exportTableCsv(view, wrap);
  });

  backdrop.addEventListener("mousedown", closeTableMenu);
  backdrop.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    closeTableMenu();
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeTableMenu();
    }
  };
  document.addEventListener("keydown", onKey, true);
  tableMenuCleanup = () => {
    document.removeEventListener("keydown", onKey, true);
  };

  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  tableMenuElements = [backdrop, menu];
  document.body.append(backdrop, menu);
  // 贴近视口右缘/下缘时往回收，避免菜单被裁掉
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 8) menu.style.left = `${Math.max(8, x - rect.width)}px`;
  if (rect.bottom > window.innerHeight - 8) menu.style.top = `${Math.max(8, y - rect.height)}px`;
}

let tableMenuCleanup: (() => void) | null = null;
let tableMenuElements: HTMLElement[] | null = null;

function closeTableMenu(): void {
  if (tableMenuElements) {
    for (const el of tableMenuElements) el.remove();
    tableMenuElements = null;
  }
  tableMenuCleanup?.();
  tableMenuCleanup = null;
}

let tableExportSeq = 0;

/**
 * 导出当前表格为 CSV 文件（12-16 需求「右键表格添加导出功能」）：
 * 落到导出目录（设置 exportFolder；没配置则当前笔记同目录），文件名
 * `笔记名-表格-N.csv`（同 mermaid 导出命名规则），带 UTF-8 BOM 方便 Excel 直接
 * 打开。正在编辑的单元格先提交，保证导出的是最新内容。
 */
async function exportTableCsv(view: EditorView, wrap: HTMLElement): Promise<void> {
  try {
    const ctx = view.state.facet(livePreviewContext);
    const vaultPath = ctx.vaultPath;
    if (!vaultPath) {
      mermaidNotice("尚未打开仓库，无法导出表格", "error");
      return;
    }
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (active.tagName === "TD" || active.tagName === "TH") &&
      wrap.contains(active)
    ) {
      commitCellEdit(view, wrap, active);
      // 提交会重建 widget：换上重建后的新 wrap 再读块（拿不到就退回旧节点）
      const key = wrap.dataset.tblFrom;
      const fresh = key
        ? (view.dom.querySelector(`.cm-lp-tablewrap[data-tbl-from="${key}"]`) as HTMLElement | null)
        : null;
      if (fresh) wrap = fresh;
    }
    let pos: number;
    try {
      pos = view.posAtDOM(wrap);
    } catch {
      mermaidNotice("导出表格失败：表格已不在视图中", "error");
      return;
    }
    const first = view.state.doc.lineAt(pos);
    const lines: string[] = [first.text];
    let lineNo = first.number;
    while (lineNo < view.state.doc.lines) {
      const next = view.state.doc.line(lineNo + 1);
      if (!isTableLineText(next.text)) break;
      lines.push(next.text);
      lineNo += 1;
    }
    const block = parseTableBlock(lines);
    if (!block) {
      mermaidNotice("导出表格失败：无法解析表格", "error");
      return;
    }
    const csv = tableBlockToCsv(block);
    const notePath = ctx.notePath;
    const base = (notePath ?? "table").replace(/\.md$/i, "").split("/").pop() || "table";
    const seq = (tableExportSeq += 1);
    const name = `${base}-表格-${seq}.csv`;
    const exportFolder = getSettings().exportFolder.trim();
    const dir =
      exportFolder || (notePath && notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "");
    const target = dir ? `${dir}/${name}` : name;
    // write_binary 不建父目录（mermaid 导出依赖「导出」已存在；新仓库会失败）：
    // 导出前幂等建目录
    if (dir) {
      const { ensureVaultDir } = await import("./api.ts");
      await ensureVaultDir(vaultPath, dir).catch(() => undefined);
    }
    // UTF-8 BOM：Excel 直接双击打开中文 CSV 不乱码
    await writeVaultBinary(vaultPath, target, new TextEncoder().encode(`\uFEFF${csv}`));
    mermaidNotice(`已导出表格：${target}`);
  } catch (error) {
    mermaidNotice(`导出表格失败：${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

// ---------------------------------------------------------------- 单元格就地编辑

/** 本轮编辑已提交过的单元格：blur 与程序性导航会让提交触发两次。 */
const committedCells = new WeakSet<HTMLElement>();

/** 每个单元格的渲染 runs：Esc 取消编辑时恢复渲染态（切原文后 innerText 已是原文）。 */
const cellRuns = new WeakMap<HTMLElement, TextRun[]>();

/**
 * 单元格的事件：聚焦记原文，keydown 处理导航与非法字符，失焦提交。
 *
 * mousedown 只 stopPropagation 不 preventDefault——前者拦住 CodeMirror 的
 * 选区处理（否则选区落进被替换区间，整张表退回源码），后者保留浏览器
 * 自己放光标、拖选的能力。Alt+点击例外：要冒泡到 contentDOM 上的
 * altClickHandler，单元格里的行内代码靠它做「快捷复制」。
 */
function attachCellEvents(view: EditorView, wrap: HTMLElement, cell: HTMLElement): void {
  cell.addEventListener("paste", (event) => {
    // contenteditable="true" 会带格式粘贴（此前 plaintext-only 自动去格式）：
    // 统一改成纯文本插入；多行按 <br> 断行（提交时 normalize 回 `<br>`）。
    event.preventDefault();
    event.stopPropagation();
    const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\|/g, "");
    if (!text) return;
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    lines.forEach((line, index) => {
      if (index > 0) document.execCommand("insertLineBreak");
      if (line) document.execCommand("insertText", false, line);
    });
  });

  cell.addEventListener("mousedown", (event) => {
    if (event.altKey) {
      // 单元格内行内代码的「快捷复制」就地完成（0.31）：此前靠放行冒泡到
      // contentDOM 上的 altClickHandler，但单元格是独立 contenteditable 宿主，
      // 沿途任何一环拦掉就永远复制不了——干脆在 cell 上直接命中 .cm-lp-code，
      // stopPropagation 防止 altClickHandler 二次复制同一份。
      if (
        event.button === 0 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        const chip = (event.target as HTMLElement).closest?.(".cm-lp-code");
        if (chip) {
          event.preventDefault();
          event.stopPropagation();
          view.state
            .facet(livePreviewContext)
            .altActions?.copyText(chip.textContent ?? "");
          return;
        }
        // 0.40.23（12-30 用户反馈「选中单元格内容是……同时也无法触发 alter+左键
        // 快捷复制」）：聚焦/选中单元格后格子切成原文文本（rawMode），渲染态的
        // <code class="cm-lp-code"> 元素已被移除——上面找不到 chip 时按点击坐标在
        // 原文里找包裹该词的反引号对，同样复制其内容。
        const code = cellCodeAtPoint(cell, event.clientX, event.clientY);
        if (code !== null) {
          event.preventDefault();
          event.stopPropagation();
          view.state.facet(livePreviewContext).altActions?.copyText(code);
          return;
        }
      }
      return;
    }
    // 0.39.32：链接点击交给 App 的 document 捕获委托打开——这里不抢焦点、
    // 也不 stopPropagation（让外层 mousedown 继续 preventDefault，CM 不会把
    // 光标放进表格翻成源码）。单元格其余区域仍是「点击进入编辑」。
    if ((event.target as HTMLElement | null)?.closest?.("[data-md-link]")) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
  });

  cell.addEventListener("focus", () => {
    // 新一轮编辑：清掉上一轮的提交标记，否则改过的内容在 blur 时不会写回
    committedCells.delete(cell);
    // 含行内样式的单元格（`code`、**粗体** 等被渲染成了元素）先切到**原文**编辑：
    // 直接以渲染态的 innerText 写回会把 `` ` `` / `**` 丢掉（等于静默破坏语法）。
    // 纯文本单元格 raw 与显示一致，交换是无感的。
    if (hasRenderedInline(cell) && cell.dataset.raw) {
      // 记录光标在显示文本中的偏移，切原文后按偏移落位（近似映射）
      let offset = 0;
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && cell.contains(sel.anchorNode)) {
        const probe = document.createRange();
        probe.selectNodeContents(cell);
        probe.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
        offset = probe.toString().length;
      }
      // 12-16：切原文并把源码里的 `<br>`（单元格内换行）还原成真实 `<br>` 元素，
      // 编辑态即断行显示（同时避开 plaintext-only 的换行文本光标错位）
      cell.textContent = "";
      cell.dataset.rawMode = "1";
      cell.dataset.raw.split(/<br\s*\/?>/i).forEach((part, index) => {
        if (index > 0) cell.appendChild(document.createElement("br"));
        if (part) cell.appendChild(document.createTextNode(part));
      });
      reselectCellRange(cell, offset, offset);
    }
    cell.dataset.orig = cell.innerText;
  });

  cell.addEventListener("keydown", (event) => {
    // 输入法组词期间按键的 key 是 "Process"、Enter 是"确认候选"——都不是编辑指令，
    // 必须放行给 IME，否则中文输入打到一半回车会变成"提交并跳格"。
    if (event.isComposing || event.keyCode === 229) return;
    // 竖线会破坏源码里的表格结构（本表格模型不支持转义），直接拦下。
    // 换行由 Shift+Enter 写入（源码存 `<br>`，见下方 Enter 分支）。
    if (event.key === "|") {
      event.preventDefault();
      return;
    }
    // Ctrl+`：对选中文字切换行内代码（正文里走 CM keymap，单元格是独立编辑宿主
    // 收不到，这里补上同一行为）。无选区时插一对 ``。
    if (event.key === "`" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      toggleCellInlineCode(cell);
      return;
    }
    // 快捷复制行内代码（0.31）：copyCode 的 CM keymap 挂在 contentDOM 上且要求
    // view.hasFocus，焦点落在单元格（独立宿主）时永远进不去——在单元格自己的
    // keydown 里对齐同一键位，光标处的行内代码就地复制。
    if (!isCapturing() && isHotkeyEnabled("copyCode") && bindingFor("copyCode").includes(comboOf(event))) {
      event.preventDefault();
      event.stopPropagation();
      const got = copyCellCodeAtCaret(cell);
      const actions = view.state.facet(livePreviewContext).altActions;
      if (got !== null && actions) actions.copyText(got);
      else
        window.dispatchEvent(
          new CustomEvent("qn-notice", {
            detail: { message: "光标不在行内代码里", kind: "error" },
          }),
        );
      return;
    }
    // 有选区时输入包裹字符（` * _ ~ = %）：包住选中文字而不是替换它——
    // 单元格是独立 contenteditable 宿主，不走编辑器的 autoPairs inputHandler，
    // 原生行为是选区被覆盖（用户反馈的"输入 ` 直接把内容覆盖了"）。
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const wrapPair = CELL_WRAP_KEYS[event.key];
      if (wrapPair && wrapCellSelection(cell, wrapPair[0], wrapPair[1])) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === "Enter") {
      // 12-16 需求：Shift+Enter 单元格内容换行；Enter 仍提交并进入下一行同列。
      // contenteditable=true 下 InsertLineBreak 命令插入 `<br>` 元素（光标自然
      // 落在其后，后续输入不会错位；plaintext-only 的 \n 文本节点会）。
      if (event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        document.execCommand("insertLineBreak");
        return;
      }
      event.preventDefault();
      commitCellEdit(view, wrap, cell);
      const row = Number(cell.dataset.row ?? "0");
      const col = cell.dataset.col ?? "0";
      // 下方有格就跳过去；没有就在原位（重建后凭坐标找回）
      const below = findCell(wrap, row + 1, col) ? row + 1 : row;
      refocusAfterCommit(view, wrap, String(below), col);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const step = event.shiftKey ? -1 : 1;
      const next = stepCell(wrap, cell, step);
      commitCellEdit(view, wrap, cell);
      if (next) {
        refocusAfterCommit(view, wrap, next.dataset.row ?? "0", next.dataset.col ?? "0");
      } else {
        // 最后一个单元格再 Tab：停在原位（Obsidian 会加行，这里保守一点）
        refocusAfterCommit(view, wrap, cell.dataset.row ?? "0", cell.dataset.col ?? "0");
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (cell.dataset.orig !== undefined) {
        // 恢复**渲染态**：切原文后 orig 存的是原文，直接写回会让格子停在原文显示
        const runs = cellRuns.get(cell);
        if (runs) {
          cell.textContent = "";
          appendRuns(cell, runs, knownReFor(view));
        } else {
          cell.innerText = cell.dataset.orig;
        }
      }
      // 标记为已提交：Esc 的语义是「放弃编辑」，但恢复渲染态后 innerText 是
      // 渲染文本、与源码原文不等——紧随其后的 blur 会把标记吃掉变成一次提交，
      // 把 `**粗体**` 写成粗体。先占住 committedCells，blur 就不会再走提交。
      committedCells.add(cell);
      cell.blur();
    }
  });

  cell.addEventListener("blur", () => commitCellEdit(view, wrap, cell));
}

/** 单元格内支持「选中包裹」的字符 → [前缀, 后缀]（与正文 autoPairs 的 WRAP_MAP 对齐）。 */
const CELL_WRAP_KEYS: Record<string, [string, string]> = {
  "`": ["`", "`"],
  "*": ["*", "*"],
  _: ["_", "_"],
  "~": ["~~", "~~"],
  "=": ["==", "=="],
  "%": ["%%", "%%"],
  $: ["$", "$"],
};

/** 选区起点/终点在 cell 纯文本中的偏移；不在 cell 内时返回 null。 */
function cellSelectionOffsets(cell: HTMLElement): [number, number, string] | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!cell.contains(range.startContainer) || !cell.contains(range.endContainer)) return null;
  const full = document.createRange();
  full.selectNodeContents(cell);
  full.setEnd(range.startContainer, range.startOffset);
  const start = full.toString().length;
  const end = start + range.toString().length;
  return [start, end, cell.innerText];
}

/** 把 cell 内 [start,end) 文本范围重新设为选区。 */
function reselectCellRange(cell: HTMLElement, start: number, end: number): void {
  const sel = window.getSelection();
  if (!sel) return;
  const full = document.createRange();
  full.selectNodeContents(cell);
  const scan = (target: number): [Node, number] => {
    let remaining = target;
    const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    let node = walk.nextNode();
    while (node) {
      const len = (node.textContent ?? "").length;
      if (remaining <= len) return [node, remaining];
      remaining -= len;
      node = walk.nextNode();
    }
    const last = cell.lastChild;
    return last ? [last, last.textContent?.length ?? 0] : [cell, 0];
  };
  const [sn, so] = scan(start);
  const [en, eo] = scan(end);
  const range = document.createRange();
  try {
    range.setStart(sn, so);
    range.setEnd(en, eo);
  } catch {
    range.selectNodeContents(cell);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

/**
 * 单元格内把选中文字包裹成 opener+text+closer（contenteditable 里用 execCommand
 * insertText 一次写入，插入点天然落尾部），再重新选中中间的 text——连续按两次
 * 同字符即成长为双层包裹，与正文一致。没有选区或选区跨格时返回 false（放行默认）。
 */
function wrapCellSelection(cell: HTMLElement, opener: string, closer: string): boolean {
  const got = cellSelectionOffsets(cell);
  if (!got) return false;
  const [start, end, text] = got;
  if (end <= start) return false;
  const selected = text.slice(start, end);
  const unit = opener.length;
  // 已带同字符包裹（`text`）→ 成长为双层（``text``）：整段替换再重选中间
  const before = text.slice(start - unit, start);
  const after = text.slice(end, end + unit);
  if (start >= unit && before === opener && after === closer) {
    reselectCellRange(cell, start - unit, end + unit);
    document.execCommand("insertText", false, opener + opener + selected + closer + closer);
    reselectCellRange(cell, start + unit, start + unit + selected.length);
    return true;
  }
  document.execCommand("insertText", false, `${opener}${selected}${closer}`);
  reselectCellRange(cell, start + opener.length, start + opener.length + selected.length);
  return true;
}

/**
 * 单元格内光标处的行内代码内容（0.31 快捷复制）。
 *
 * 两种显示态都要照顾：渲染态里 `<code class="cm-lp-code">` 是现成元素，按 DOM
 * 选区取祖先；原文编辑态（focus 后整格换成了带反引号的源码）没有元素可找，
 * 在纯文本里按光标偏移找包裹它的那对反引号。都不在代码里返回 null。
 */
function copyCellCodeAtCaret(cell: HTMLElement): string | null {
  const sel = window.getSelection();
  const anchor = sel?.anchorNode;
  if (anchor && cell.contains(anchor)) {
    const chip =
      anchor.nodeType === Node.ELEMENT_NODE
        ? (anchor as HTMLElement).closest(".cm-lp-code")
        : (anchor.parentElement?.closest(".cm-lp-code") ?? null);
    if (chip?.textContent) return chip.textContent;
  }
  // 原文态：光标偏移两侧最近的反引号对
  const got = cellSelectionOffsets(cell);
  if (!got) return null;
  const [start, , text] = got;
  const before = text.lastIndexOf("`", start - 1);
  const after = text.indexOf("`", start);
  if (before < 0 || after < 0 || before + 1 >= after) return null;
  return text.slice(before + 1, after) || null;
}

/**
 * 单元格编辑态（原文 rawMode）里点击坐标处的行内代码内容（0.40.23 12-30 用户反馈
 * 「选中单元格内容时……同时也无法触发 alter+左键快捷复制」）。
 * 聚焦后单元格切成纯文本原文（反引号可见、.cm-lp-code 元素已被移除），Alt+左键
 * 找不到 chip 就不复制。按点击坐标取文本节点与偏移，校验指针真压在该词上（caret
 * 在空白会吸附最近文本，与 ddlHover.cellWordAtPoint 同一几何校验），再要求词的
 * 紧邻两侧都是反引号——命中返回反引号内内容。渲染态仍走 .cm-lp-code 元素分支。
 */
function cellCodeAtPoint(cell: HTMLElement, x: number, y: number): string | null {
  const doc = cell.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => { startContainer: Node; startOffset: number } | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(x, y);
    if (position) {
      node = position.offsetNode;
      offset = position.offset;
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !cell.contains(node)) return null;
  const text = node.nodeValue ?? "";
  const isWord = (ch: string | undefined) => !!ch && /[A-Za-z0-9_$#.]/.test(ch);
  let at = Math.min(offset, text.length);
  // caretRangeFromPoint 在词右边缘给出的是词尾偏移（该处不是词字符）
  if (!isWord(text[at]) && isWord(text[at - 1])) at -= 1;
  if (!isWord(text[at])) return null;
  let from = at;
  let to = at;
  while (from > 0 && isWord(text[from - 1])) from -= 1;
  while (to < text.length && isWord(text[to])) to += 1;
  if (text[from - 1] !== "`" || text[to] !== "`") return null;
  // 指针必须真压在词的范围上（空白处 caret 吸附到最近词不算）
  const probe = doc.createRange();
  probe.setStart(node, from);
  probe.setEnd(node, to);
  const rects = probe.getClientRects();
  let onText = false;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) {
      onText = true;
      break;
    }
  }
  if (!onText) return null;
  return text.slice(from, to) || null;
}

/** 单元格内 Ctrl+`：选中文字切行内代码（已包裹则剥掉），无选区插一对 ``。 */
function toggleCellInlineCode(cell: HTMLElement): void {  const got = cellSelectionOffsets(cell);
  if (!got) {
    document.execCommand("insertText", false, "``");
    return;
  }
  const [start, end, text] = got;
  if (end > start) {
    const before = text.slice(start - 1, start);
    const after = text.slice(end, end + 1);
    if (before === "`" && after === "`") {
      // 已包裹：剥掉两侧反引号，保持文字选中
      const inner = text.slice(start, end);
      // 用整格替换最稳：``inner`` → inner
      const replaceStart = start - 1;
      const replaceEnd = end + 1;
      reselectCellRange(cell, replaceStart, replaceEnd);
      document.execCommand("insertText", false, inner);
      reselectCellRange(cell, replaceStart, replaceStart + inner.length);
      return;
    }
    // 0.34.13 用户反馈「选中[]所包含内容按 Ctrl+` 会把格子里其他内容一起带进来」：
    // insertText 只替换**选区**，包裹串里却放了整格文本 text——选区是格子一部分时
    // 选区外的内容跟着重复了一份。只包选中的那一段（与 wrapCellSelection 同一口径）。
    const selected = text.slice(start, end);
    document.execCommand("insertText", false, `\`${selected}\``);
    reselectCellRange(cell, start + 1, end + 1);
    return;
  }
  // 无选区：光标在成对 `` 中间则跳出，否则插一对
  const before = text.slice(start - 1, start);
  const after = text.slice(start, start + 1);
  if (before === "`" && after === "`") {
    reselectCellRange(cell, start + 1, start + 1);
    return;
  }
  document.execCommand("insertText", false, "``");
  reselectCellRange(cell, start + 1, start + 1);
}

/** 单元格文本归一化：编辑态的换行（\n）写回源码是 `<br>`（GFM 表格单元格是单行的），
 *  去掉竖线；尾部连续 `<br>` 是 contenteditable 在行尾换行留下的占位（Chromium
 *  会插两个 br 保持新行可见），没有任何内容意义，一并去掉。 */
function normalizeCellRaw(text: string): string {
  return text
    .replace(/\r?\n|\u2028|\u2029/g, "<br>")
    .replace(/\|/g, "")
    .replace(/(<br>\s*)+$/i, "")
    .trim();
}

/** 把编辑后的单元格写回源码（整块替换、管道重新对齐）。没改或已提交过就跳过。 */
function commitCellEdit(view: EditorView, wrap: HTMLElement, cell: HTMLElement): void {
  if (committedCells.has(cell)) return;
  committedCells.add(cell);

  const orig = normalizeCellRaw(cell.dataset.orig ?? "");
  const raw = normalizeCellRaw(cell.innerText);
  if (raw === orig) {
    // 切到原文编辑后没改就失焦：把渲染态恢复回来，否则格子会一直停在
    // `**粗体**` 这样的源码显示（widget 不重建，没人替它换回去）。
    const runs = cellRuns.get(cell);
    if (runs && (!hasRenderedInline(cell) || cell.dataset.rawMode === "1")) {
      cell.textContent = "";
      appendRuns(cell, runs, knownReFor(view));
    }
    delete cell.dataset.rawMode;
    return; // 没改：不动文档，widget 也就不用重建
  }

  const row = Number(cell.dataset.row ?? "0");
  const col = Number(cell.dataset.col ?? "0");
  replaceTableCell(view, wrap, (block) => {
    const normalized = normalizeColumns(block);
    if (row === 0) normalized.header[col] = raw;
    else if (normalized.rows[row - 1]) normalized.rows[row - 1][col] = raw;
    return formatTable(normalized);
  });
}

/**
 * 冲刷正在编辑的单元格后，对同一张表执行一次整块结构替换。
 *
 * 顺序很重要：先提交单元格（一次 dispatch，widget 同步重建），再对**新**的
 * wrap 定位做结构变换（第二次 dispatch）——结构变换若读旧源码，刚敲的字就丢了。
 */
function withFlushedCellEdit(
  view: EditorView,
  wrap: HTMLElement,
  transform: (block: TableBlock) => string[],
): void {
  const active = document.activeElement;
  // 只冲刷**单元格**。表格宿主本身也是 contentEditable（跨格选区用），
  // 焦点落在宿主上时没有"正在编辑的单元格"可言
  const editing =
    active instanceof HTMLElement &&
    (active.tagName === "TD" || active.tagName === "TH") &&
    wrap.contains(active)
      ? active
      : null;
  if (editing) commitCellEdit(view, wrap, editing);
  // 提交已触发重建：换上重建后的 wrap（凭块起点找回），拿不到就退回旧的
  const fromKey = wrap.dataset.tblFrom;
  const fresh = fromKey
    ? (view.dom.querySelector(`.cm-lp-tablewrap[data-tbl-from="${fromKey}"]`) as HTMLElement | null)
    : null;
  replaceTableCell(view, fresh ?? wrap, transform);
}

/** 对 widget 覆盖的表格块执行一次整块替换。起点从当前 DOM 位置取，避免陈旧的 from。 */
function replaceTableCell(
  view: EditorView,
  wrap: HTMLElement,
  transform: (block: TableBlock) => string[],
): void {
  let pos: number;
  try {
    pos = view.posAtDOM(wrap);
  } catch {
    return; // widget 已被替换/移除，无从写回
  }

  const first = view.state.doc.lineAt(pos);
  let last = first;
  for (;;) {
    if (last.number >= view.state.doc.lines) break;
    const next = view.state.doc.line(last.number + 1);
    if (!isTableLineText(next.text)) break;
    last = next;
  }
  const lines: string[] = [];
  for (let n = first.number; n <= last.number; n += 1) lines.push(view.state.doc.line(n).text);
  const block = parseTableBlock(lines);
  if (!block) return;
  const newLines = transform(block);
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: newLines.join(view.state.lineBreak) },
  });
}

function isTableLineText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1;
}

/** 按坐标找单元格（th/td 都算）。 */
function findCell(wrap: HTMLElement, row: number, col: string | number): HTMLElement | null {
  return wrap.querySelector(`[data-row="${row}"][data-col="${col}"]`);
}

/** 行主序的下一个/上一个单元格（DOM 顺序即行主序）。 */
function stepCell(wrap: HTMLElement, cell: HTMLElement, delta: 1 | -1): HTMLElement | null {
  const cells = Array.from(wrap.querySelectorAll("td,th")) as HTMLElement[];
  const index = cells.indexOf(cell);
  return cells[index + delta] ?? null;
}

/** 聚焦单元格并全选内容：Tab 跳格后直接输入即可覆盖，与 Obsidian 一致。 */
function focusCell(cell: HTMLElement | null): void {
  if (!cell) return;
  cell.focus();
  const range = document.createRange();
  range.selectNodeContents(cell);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/**
 * 提交会触发 widget 重建、旧 DOM（连同其中的焦点）被丢弃；这里在重建完成后
 * 凭「块起点 + 单元格坐标」找回新 DOM 里的目标单元格并聚焦。
 */
function refocusAfterCommit(
  view: EditorView,
  wrap: HTMLElement,
  row: string,
  col: string,
): void {
  const fromKey = wrap.dataset.tblFrom;
  requestAnimationFrame(() => {
    if (!fromKey) return;
    const fresh = view.dom.querySelector(
      `.cm-lp-tablewrap[data-tbl-from="${fromKey}"] [data-row="${row}"][data-col="${col}"]`,
    );
    focusCell(fresh as HTMLElement | null);
  });
}

/** 从 Table 语法节点提取表格内容与对齐方式。 */
function parseTable(
  state: EditorState,
  table: SyntaxNode,
  resources: LivePreviewContext,
): ParsedTable {
  const rows: TextRun[][][] = [];
  const raw: string[][] = [];
  let align: (null | "left" | "center" | "right")[] = [];
  let delimiterLine = "";

  /**
   * 单元格列号 = 行首到该单元格之间可见管道的个数 - 1（行首管道不算列）。
   *
   * 0.39.32 用户反馈「表格头第一个为空时，渲染结果有问题」：lezer 对**空单元格**
   * （`| | fileOcr |` 的第一格、`| a | | b |` 的中间格）不产出 TableCell 节点，
   * 直接按 push 顺序排列会让后续单元格整体左移一列、与分隔行/表体错位。
   * 按管道计数落位，缺口自然留出空数组——渲染时就是空格子。
   */
  const columnOf = (parent: SyntaxNode, child: SyntaxNode): number => {
    const before = state.doc.sliceString(parent.from, child.from);
    let pipes = 0;
    for (let i = 0; i < before.length; i += 1) if (before[i] === "|") pipes += 1;
    return Math.max(0, pipes - 1);
  };

  const cellsOf = (parent: SyntaxNode): TextRun[][] => {
    const out: TextRun[][] = [];
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.name === "TableCell") {
        out[columnOf(parent, child)] = flattenInline(state, child, EMPTY_FLAGS, resources);
      }
    }
    return out;
  };

  const rawCellsOf = (parent: SyntaxNode): string[] => {
    const out: string[] = [];
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.name === "TableCell") {
        out[columnOf(parent, child)] = state.doc.sliceString(child.from, child.to).trim();
      }
    }
    return out;
  };

  for (let child = table.firstChild; child; child = child.nextSibling) {
    if (child.name === "TableHeader") {
      rows.push(cellsOf(child));
      raw.push(rawCellsOf(child));
    } else if (child.name === "TableRow") {
      rows.push(cellsOf(child));
      raw.push(rawCellsOf(child));
    } else if (child.name === "TableDelimiter") {
      // 分隔行是 Table 的直接子节点，整行一个节点，从中读对齐方式。
      delimiterLine = state.doc.sliceString(child.from, child.to);
      // 分隔行的**全部**内部段都算列（含空段=无对齐的新列）——
      // 只数非空段会让"＋ 列"新增的空列在渲染里隐形
      const segments = delimiterLine.split("|").slice(1, -1).map((cell) => cell.trim());
      align = segments.map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        if (left && right) return "center";
        if (left) return "left";
        if (right) return "right";
        return null;
      });
    }
  }

  return { rows, align, raw, delimiterLine };
}

/** 图片加载不出来时的降级显示。 */
function imageChip(alt: string, target: string): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "cm-lp-image-chip";
  chip.textContent = `🖼 ${alt || target}`;
  chip.title = target;
  return chip;
}

/** 外部链接的 mark 装饰：带 title 提示，便于发现 Ctrl+点击的用法。 */
function externalLinkMark(url: string): Decoration {
  return Decoration.mark({
    class: "cm-lp-link",
    attributes: { title: `Ctrl+点击用系统浏览器打开：${url}` },
  });
}

/** 一段 Obsidian wiki 语法的匹配结果。 */
interface WikiMatch {
  from: number;
  to: number;
  /** `![[...]]` 为 true，`[[...]]` 为 false。 */
  embed: boolean;
  target: string;
  /** `|` 之后的部分：链接的别名，或图片的宽度数字。 */
  label: string;
}

/**
 * 找出范围内的 Obsidian wiki 语法。
 *
 * lezer 的 Markdown 解析器不认识 `[[...]]`，会把它拆成奇怪的嵌套——`![[x.png]]`
 * 会变成一个**目标为空**的 Image 节点（这正是"图片显示成 `[Pasted image ...]`
 * 占位标签"的原因）。所以这类语法必须自己用正则找，并屏蔽解析器为它生成的节点，
 * 否则会被两套逻辑重复处理。
 *
 * 行内代码与代码块里的 `[[...]]` 不算语法。
 */
function findWikiSyntax(
  doc: { sliceString(from: number, to: number): string },
  from: number,
  to: number,
  excluded: Array<[number, number]>,
): WikiMatch[] {
  const text = doc.sliceString(from, to);
  const pattern = /(!?)\[\[([^\]\n]+?)\]\]/g;
  const out: WikiMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = from + match.index;
    const end = start + match[0].length;
    if (excluded.some(([a, b]) => start < b && end > a)) continue;
    const [target, ...rest] = match[2].split("|");
    out.push({
      from: start,
      to: end,
      embed: match[1] === "!",
      target: target.trim(),
      label: rest.join("|").trim(),
    });
  }
  return out;
}

/** `笔记#小节` → `笔记 › 小节`，用于嵌入标签的显示。 */
function wikiDisplayText(target: string): string {
  const cleaned = target.replace(/\^[^\s]*$/, "");
  const hash = cleaned.indexOf("#");
  if (hash < 0) return cleaned;
  const note = cleaned.slice(0, hash);
  // 前导 # 剥掉（0.35.3：`[[笔记### 标题]]` 的宽容写法会带着 "## " 进显示文本）
  const section = cleaned.slice(hash + 1).replace(/^#+\s*/, "");
  return section ? `${note} › ${section}` : note;
}

/** 内联图片。
 *
 * `local` 是本地绝对路径（仓库内），渲染时才转成 asset URL——`convertFileSrc`
 * 依赖 `window`，不能在装饰计算阶段调用（那样单元测试就没法在 Node 里跑）。
 * 文件缺失或目录未授权时 `error` 事件会把它降级成标签，避免留一个破图。
 *
 * 0.5 渲染增强：本地图悬停出工具栏（复制/裁剪/重命名/删除，动作由 App 经上下文
 * 注入）；`epoch` 参与相等性判断，裁剪覆写文件后靠它强制重建 <img> 绕过缓存。
 */
let imageEpoch = 0;

/** 二进制文件被覆写（裁剪）后调用：所有已渲染图片按新文件重载。 */
export function bumpImageEpoch(): void {
  imageEpoch += 1;
}

class ImageWidget extends WidgetType {
  readonly remote: string | null;
  readonly local: string | null;
  readonly alt: string;
  readonly target: string;
  /** `![[图.png|200]]` 里的宽度（像素）；没有就是 null。 */
  readonly width: number | null;
  /** 仓库相对路径；远程资源或解析不出时为 null（此时不挂工具栏）。 */
  readonly relativePath: string | null;

  constructor(
    remote: string | null,
    local: string | null,
    alt: string,
    target: string,
    width: number | null = null,
    relativePath: string | null = null,
  ) {
    super();
    this.remote = remote;
    this.local = local;
    this.alt = alt;
    this.target = target;
    this.width = width;
    this.relativePath = relativePath;
  }

  eq(other: ImageWidget) {
    return (
      other.remote === this.remote &&
      other.local === this.local &&
      other.alt === this.alt &&
      other.target === this.target &&
      other.width === this.width &&
      other.relativePath === this.relativePath &&
      other.epoch === this.epoch
    );
  }

  get epoch() {
    return imageEpoch;
  }

  toDOM(view: EditorView) {
    // 根节点用容器固定下来，只替换它的子节点。
    // 不能在 error 里替换 widget 的根节点——CM6 持有该节点的引用，
    // 换掉它会让 CM6 的 DOM 记账失效（表现为降级标签根本不出现）。
    const box = document.createElement("span");
    const source = this.local ? convertFileSrc(this.local) : this.remote;
    if (!source) {
      box.appendChild(imageChip(this.alt, this.target));
      return box;
    }

    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.alt = this.alt;
    img.title = this.target;
    if (this.width !== null) img.style.width = `${this.width}px`;
    // 图片从 0 高涨到真实高度：必须通知 CM 重新测量，否则高度图停在第 0 帧上，
    // 下方的行号、点击落点、选区全部按旧几何算——整体往下漂移。error 分支
    // （降级成标签）高度同样会变，一并重测。isConnected 守卫：事件触发时
    // widget 可能已被移除。
    img.addEventListener("load", () => {
      if (box.isConnected) view.requestMeasure();
    });
    // 文件不存在或目录未授权时退化成标签，避免留一个破图。
    img.addEventListener("error", () => {
      box.replaceChildren(imageChip(this.alt, this.target));
      if (box.isConnected) view.requestMeasure();
    });
    // asset 协议按完整 URL 缓存：带上代际，裁剪覆写后立刻看到新图
    img.src = this.local ? `${source}?v=${imageEpoch}` : source;
    box.appendChild(img);

    const actions = view.state.facet(livePreviewContext).imageActions;
    if (actions && this.relativePath && this.local) {
      box.classList.add("cm-lp-imgbox");
      const bar = document.createElement("div");
      bar.className = "qn-img-toolbar";
      const mk = (text: string, title: string, run: () => void) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "qn-img-btn";
        btn.title = title;
        btn.textContent = text;
        // 工具栏点击不能落进编辑器（否则光标跳动、本行退回源码）
        btn.addEventListener("mousedown", (event) => event.preventDefault());
        btn.addEventListener("click", (event) => {
          event.stopPropagation();
          run();
        });
        bar.appendChild(btn);
      };
      mk("⤢", "放大查看", () => openLightbox(img.src, this.alt));
      mk("⧉", "复制图片到剪贴板", () => actions.copy(this.relativePath!));
      mk("✂", "裁剪图片", () => actions.crop(this.relativePath!));
      mk("✎", "重命名（同步更新引用）", () => actions.rename(this.relativePath!));
      mk("🗑", "删除（并清理笔记里的引用）", () => actions.remove(this.relativePath!));
      box.appendChild(bar);
    }
    return box;
  }
}

/**
 * `![[某笔记]]`：把目标笔记的内容渲染进来（内容嵌入 / transclusion）。
 *
 * 渲染是异步的（要读文件、按需加载 markdown-it），所以先占位再填充——与 mermaid 同一套路。
 * `generation` 参与 `eq`：索引或文件内容变化后旧 widget 会被判定为"不等"，CM6 重建 DOM
 * 并重新渲染；否则目标笔记改了、界面上还是旧内容。
 */
class NoteEmbedWidget extends WidgetType {
  readonly text: string;
  readonly target: string;
  readonly generation: number;

  constructor(text: string, target: string, generation: number) {
    super();
    this.text = text;
    this.target = target;
    this.generation = generation;
  }

  eq(other: NoteEmbedWidget) {
    return (
      other.text === this.text &&
      other.target === this.target &&
      other.generation === this.generation
    );
  }

  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-lp-embed is-loading";
    // 目标写在属性上：调试与自动化测试都要靠它区分同一篇笔记的不同嵌入方式
    box.dataset.embedTarget = this.target;
    box.textContent = `正在嵌入「${this.text}」…`;

    // 点击回到源码编辑：把光标放到嵌入语法的位置，本行随即显示源码
    box.addEventListener("mousedown", (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(box) } });
      view.focus();
    });

    void renderEmbeddedNote(view.state.facet(livePreviewContext), this.target).then((html) => {
      box.classList.remove("is-loading");
      box.innerHTML = html;
      // 嵌入内容比占位文字高得多：重测高度，别让下方行的几何停在占位尺寸上
      if (box.isConnected) view.requestMeasure();
      // 嵌入渲染出的 HTML 里可能带图片：加载完成还会再变一次高度
      for (const image of Array.from(box.querySelectorAll("img"))) {
        image.addEventListener("load", () => {
          if (box.isConnected) view.requestMeasure();
        });
      }
    }).catch(() => {
      // 渲染管线抛错（正常错误会走错误 HTML 不进这里）：至少把加载态退掉并重测，
      // 别让高度图停在占位尺寸上
      box.classList.remove("is-loading");
      if (box.isConnected) view.requestMeasure();
    });

    return box;
  }
}

// ---------------------------------------------------------------- 装饰计算

interface BuildContext {
  state: EditorState;
  /** 选区覆盖到的行号，这些行显示源码不做隐藏。 */
  activeLines: Set<number>;
  /** 选区是否触及 [from, to]（按位置而非行——标题标记只在光标真落在标记区时显形）。 */
  touched: (from: number, to: number) => boolean;
  /**
   * 光标（折叠选区）是否落在 [from, to] 内。行内元素（粗体、行内代码、链接…）
   * 的源码显隐用它：曾经按「光标在本行」判断，点行内代码会把**整行**的
   * `**`、`` ` `` 全部恢复成源码——Obsidian 只展开光标所在的那个元素。
   */
  cursorIn: (from: number, to: number) => boolean;
  /**
   * 非空选区是否与 [from, to] 相交。与 cursorIn（只认折叠光标）互补：
   * 拖选/双击选中=明确的编辑意图，此时没有"空光标"，链接必须保持源码态，
   * 否则选着选着整条链接翻成渲染态、要改的目标/别名直接消失
   * （0.35.1 用户反馈「选中链接源码进行修改时变成渲染态」）。
   */
  selected: (from: number, to: number) => boolean;
}

/** 节点是否与当前选区同处一行（同行则显示源码）。 */
function isActive(ctx: BuildContext, from: number, to: number): boolean {
  const doc = ctx.state.doc;
  const startLine = doc.lineAt(from).number;
  const endLine = doc.lineAt(to).number;
  for (let n = startLine; n <= endLine; n += 1) {
    if (ctx.activeLines.has(n)) return true;
  }
  return false;
}

/**
 * 计算整个（或视口范围内的）装饰集。
 *
 * 纯函数，不触碰 DOM，可直接单测。
 */
export function buildLivePreviewDecorations(
  state: EditorState,
  from: number,
  to: number,
  resources: LivePreviewContext = EMPTY_CONTEXT,
): DecorationSet {
  // 0.33.0 批C：阅读态（EditorView.editable=false，移动端默认）永远不显示
  // 行内源码——点击放光标不是"编辑意图"，被点的行不该退化成 Markdown 原文
  // （用户实测：阅读态点链接，整行裸露 [文字](url)）。editable=false 时视为
  // 没有任何活动行/光标。
  const editing = state.facet(EditorView.editable);
  const activeLines = new Set<number>();
  if (editing) {
    for (const range of state.selection.ranges) {
      const a = state.doc.lineAt(range.from).number;
      const b = state.doc.lineAt(range.to).number;
      for (let n = a; n <= b; n += 1) activeLines.add(n);
    }
  }
  const ctx: BuildContext = {
    state,
    activeLines,
    touched: (from, to) =>
      editing && state.selection.ranges.some((range) => range.from <= to && range.to >= from),
    cursorIn: (from, to) =>
      editing &&
      state.selection.ranges.some((range) => range.empty && range.from >= from && range.to <= to),
    selected: (from, to) =>
      editing &&
      state.selection.ranges.some((range) => !range.empty && range.from < to && range.to > from),
  };

  const marks: Range<Decoration>[] = [];
  const replaces: Range<Decoration>[] = [];

  const hide = (from: number, to: number) => {
    if (to > from) replaces.push(HIDE.range(from, to));
  };
  const replaceWith = (from: number, to: number, widget: WidgetType) => {
    if (to > from) replaces.push(Decoration.replace({ widget }).range(from, to));
  };

  const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
  const doc = state.doc;

  // 先收集"不要把里面的东西当语法"的区域：代码块、行内代码，以及手写 HTML 块。
  // HTML 块里的 `[[...]]`、`$...$` 也不该被解析——那不是 Markdown。
  const excluded: Array<[number, number]> = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (
        node.name === "FencedCode" ||
        node.name === "InlineCode" ||
        node.name === "CodeBlock" ||
        node.name === "HTMLBlock"
      ) {
        excluded.push([node.from, node.to]);
        return false;
      }
      return undefined;
    },
  });

  const slice = doc.sliceString(from, to);

  // 手写 HTML 最先注册：它是最外层的结构，重叠时应当由它接管
  // （例如 `<font color=red>[[某笔记]]</font>` 整段归 HTML）。
  // 成对标签内含 Markdown 语法时（`<span>[[引用]]</span>`、`<span>![图](url)</span>`），
  // 交给 HtmlWidget 走 Markdown 管线渲染内层——原样输出会把 `[[..]]`、`![..](..)` 暴露成文字。
  const htmlSpans = findInlineHtml(slice, from, excluded);
  for (const item of htmlSpans) {
    if (ctx.cursorIn(item.from, item.to)) continue; // 光标在该元素内才显示源码
    const looksMarkdown = /\[\[|!\[|\*\*|`|\$[^$\n]+\$/.test(item.inner);
    const inner = looksMarkdown
      ? item.inner.replace(/^<[^<>]+>/, "").replace(/<[^<>]+>$/, "")
      : item.inner;
    replaceWith(item.from, item.to, new HtmlWidget(inner, false, looksMarkdown));
  }

  // Obsidian 的 `[[...]]` / `![[...]]` 解析器不认识，得自己找。
  const wiki = findWikiSyntax(doc, from, to, excluded);
  const inWiki = (a: number, b: number) => wiki.some((w) => a < w.to && b > w.from);

  // wiki 语法先注册：去重时它要优先于解析器为它生成的那些节点。
  for (const item of wiki) {
    // 光标或非空选区落在链接里（**整段**）就显出源码。曾经只认括号区（0.23：
    // 点链接文字保持渲染，免得括号弹出来文字横移）——但点击委托在 mousedown
    // 就 preventDefault，鼠标根本放不进光标，能落到文字中间的光标只来自
    // 键盘/拖选=编辑意图；只认括号区的代价是目标区打到一半就翻渲染态、
    // 后续字符不可见（盲打）。与 Markdown Link 分支（本来就是整段判定）拉齐。
    // 非空选区相交同理=编辑意图（0.35.1 用户反馈「选中链接源码进行修改时
    // 变成渲染态」）。
    const showSource = ctx.selected(item.from, item.to) || ctx.cursorIn(item.from, item.to);
    if (showSource) continue; // 光标在该元素内才显示源码

    if (item.embed) {
      if (IMAGE_EXT.test(item.target)) {
        const { remote, local } = resolveWikiTarget(resources, item.target);
        const relative = resolveWikiRelative(resources, item.target);
        // `![[图.png|200]]` 里的数字是宽度，不是说明文字
        const numeric = /^\d+$/.test(item.label);
        replaceWith(
          item.from,
          item.to,
          new ImageWidget(
            remote,
            local,
            numeric ? "" : item.label,
            item.target,
            numeric ? Number(item.label) : null,
            relative,
          ),
        );
      } else {
        // 笔记嵌入：把目标笔记的内容渲染进来
        replaceWith(
          item.from,
          item.to,
          new NoteEmbedWidget(wikiDisplayText(item.target), item.target, resources.generation),
        );
      }
      continue;
    }

    // wiki 链接：只隐藏方括号，文字保留为可编辑文本（比换成 widget 更贴近 Obsidian）
    const source = doc.sliceString(item.from, item.to);
    const pipe = item.label ? source.indexOf("|") : -1;
    const textFrom = item.from + (pipe >= 0 ? pipe + 1 : 2);
    const textTo = item.to - 2;
    if (textTo > textFrom) {
      hide(item.from, textFrom);
      hide(textTo, item.to);
      // 带 data-wiki-target：Alt+点击在资源管理器中定位目标文件
      marks.push(
        Decoration.mark({
          class: "cm-lp-link",
          attributes: { "data-wiki-target": item.target, title: "Alt+点击在资源管理器中定位文件" },
        }).range(textFrom, textTo),
      );
    }
  }

  // 行内公式 `$...$`（21% 的笔记里都有，见 docs/M1-实现说明.md 的统计）
  // 后续扫描器要跳过已被 HTML / wiki 语法接管的区间：那些内容整体被替换掉了，
  // 里面的 `$`、`#` 都不是语法（例如 <font color="#c00"> 里的 "#c00"）。
  const taken: Array<[number, number]> = [
    ...excluded,
    ...htmlSpans.map((item) => [item.from, item.to] as [number, number]),
    ...wiki.map((item) => [item.from, item.to] as [number, number]),
  ];

  for (const item of findInlineMath(slice, from, taken)) {
    if (ctx.cursorIn(item.from, item.to)) continue;
    replaceWith(item.from, item.to, mathWidgetFor(item));
  }

  // 高亮 `==文字==`：藏掉两侧的 `==`，给文字加底色
  for (const item of findHighlights(slice, from, taken)) {
    if (ctx.cursorIn(item.from, item.to)) continue;
    hide(item.from, item.from + 2);
    hide(item.to - 2, item.to);
    if (item.to - 2 > item.from + 2) {
      marks.push(MARK.highlight.range(item.from + 2, item.to - 2));
    }
  }

  // 注释 `%%...%%`：整段隐藏（只处理单行——跨行替换换行符是插件不允许的）。
  // 光标移到本行时会显示源码，所以不会"找不回"。
  for (const item of findComments(slice, from, taken)) {
    if (ctx.cursorIn(item.from, item.to)) continue;
    hide(item.from, item.to);
  }

  // 标签 `#标签`：加个弱化的底色，与正文区分（点击跳转尚未实现）
  for (const item of findTags(slice, from, taken)) {
    if (ctx.cursorIn(item.from, item.to)) continue;
    marks.push(
      Decoration.mark({
        class: "cm-lp-tag",
        attributes: { title: `标签 #${item.name}` },
      }).range(item.from, item.to),
    );
  }

  // 当前正在下沉的 callout 块（内层在外）。QuoteMark 用它判断要不要让路，
  // Link 用它识别 `[!type]` 标记；按范围比对，leave 时弹栈。
  const calloutStack: Array<{ from: number; to: number }> = [];
  const inCallout = () => calloutStack.length > 0;

  tree.iterate({
    from,
    to,
    enter: (node) => {
      const name = node.name;
      const hidden = (a: number, b: number) => {
        if (!isActive(ctx, node.from, node.to)) hide(a, b);
      };

      // 行内「标记+内容」：把两侧标记藏起来，给内容加样式。
      // 定界符取「第一个与最后一个 Mark 子节点」而不是第1、2个子节点：
      // **加粗 `代码`** 的第二个子节点是 InlineCode，旧判断会整体失灵，
      // `**` 直接露出（实测踩过）。处理完定界符后继续下沉子节点，
      // 嵌套的行内代码仍会走自己的分支。光标落在哪个元素，就只展开哪个元素。
      const inlineMark = INLINE_MARKS[name];
      if (inlineMark) {
        const firstMark =
          node.node.firstChild?.name.endsWith("Mark") ? node.node.firstChild : null;
        let lastMark: SyntaxNode | null = null;
        for (let c = node.node.lastChild; c; c = c.prevSibling) {
          if (c.name.endsWith("Mark")) {
            lastMark = c;
            break;
          }
        }
        if (firstMark && lastMark && lastMark.from > firstMark.to && !ctx.cursorIn(node.from, node.to)) {
          hide(firstMark.from, firstMark.to);
          hide(lastMark.from, lastMark.to);
          if (lastMark.from > firstMark.to) marks.push(inlineMark.range(firstMark.to, lastMark.from));
        }
        return undefined;
      }

      switch (name) {
        case "ATXHeading1":
        case "ATXHeading2":
        case "ATXHeading3":
        case "ATXHeading4":
        case "ATXHeading5":
        case "ATXHeading6": {
          const level = Number(name.slice(-1));
          const line = doc.lineAt(node.from);
          marks.push(LINE_CLASS[level].range(line.from));
          const headerMark = node.node.firstChild;
          if (headerMark?.name === "HeaderMark") {
            // 连同标记后的一个空格一起隐藏，否则标题会残留一个缩进。
            let end = headerMark.to;
            if (doc.sliceString(end, end + 1) === " ") end += 1;
            // 标记只在光标真的落在标记区时显形（按位置判断；行级判断会让
            // 光标一进标题行 `#### ` 就冒出来、整行文字右移，拖选/双击锚点
            // 全部错位——表现成「标题选不中」。Obsidian 的标题在光标行保持渲染。）
            if (!ctx.touched(headerMark.from, end)) hide(headerMark.from, end);
          }
          // 继续下沉：标题里的行内代码/粗体/链接也要走各自的渲染分支
          // （曾经 return false 挡住子节点，标题内的 `code` 一直以原文示人）。
          return undefined;
        }

        case "Link": {
          // `[[笔记]]` 会被解析器拆成一个内层 Link，这里不处理，交给 wiki 分支。
          if (inWiki(node.from, node.to)) return false;
          // callout 的 `[!type]` 标记也会被解析成（无 URL 的）Link，但标签替换
          // 归 Blockquote 的 callout 分支管；这里再藏括号会跟 widget 替换抢区间。
          if (inCallout() && /^\s*\[![a-zA-Z][a-zA-Z0-9-]*\]\s*$/.test(doc.sliceString(node.from, node.to))) {
            return false;
          }
          const open = node.node.firstChild;
          if (open?.name !== "LinkMark") return false;
          // 0.39.36 用户反馈「这个文件链接为什么会失效」：链接文字本身带行内代码
          // （`[`code`](D:\a.java#L58)`，AI 常这么写）或加粗时，`]` 的前一个子节点
          // 不是 LinkMark 而是 InlineCode/StrongEmphasis——旧逻辑要求
          // `open.nextSibling` 是 LinkMark，整条链接因此被放弃：反引号裸露、点击
          // 没有任何反应。配对 `]` 改成按名字扫描（跳过文字的格式节点）。
          let close: SyntaxNode | null = null;
          for (let c = open.nextSibling; c; c = c.nextSibling) {
            if (c.name === "LinkMark" && doc.sliceString(c.from, c.to) === "]") {
              close = c;
              break;
            }
          }
          if (close) {
            const urlNode = node.node.getChild("URL");
            let url = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : "";
            // 藏到哪：默认整个 Link 节点末尾（覆盖 `](url)`）。
            let showTo = node.to;
            // 0.35.1 用户反馈「链接笔记失效了，是地址有空格的原因吗」：CommonMark
            // 不允许裸目标含空格，`[文本](2026-10-28 海亮.md)` 会被 lezer 拆成
            // 无 URL 的快捷链接 + 字面 `(…)`——链接点不动、括号内容裸露成死文本。
            // 放宽：Link 没解析出 URL 且同行紧跟 `(...)`（无嵌套括号）时，把括号
            // 整体当作链接目标；与 wiki 语法重叠时不接管（那归 wiki 分支）。
            if (!urlNode) {
              const lineTo = doc.lineAt(node.to).to;
              // 0.39.32 用户反馈的本地链接写法是 `[文字] (D:\a\b.java)`——`]`
              // 与 `(` 之间有一个空格。放宽吸收的目标：空格一并藏掉。
              const loose = /^[ \t]*\(([^()\n]+)\)/.exec(doc.sliceString(node.to, lineTo));
              if (loose && loose[1].trim() && !inWiki(node.to, node.to + loose[0].length)) {
                url = loose[1].trim();
                showTo = node.to + loose[0].length;
              }
            }
            url = cleanLinkDestination(url);
            // 光标或非空选区落在链接（含放宽吸收的目标区）内=编辑意图，显示源码
            if (!ctx.cursorIn(node.from, showTo) && !ctx.selected(node.from, showTo)) {
              hide(open.from, open.to);
              // 从 `]` 一路藏到节点（或放宽吸收的目标）末尾，覆盖 `](url)`。
              hide(close.from, showTo);
              if (close.from > open.to) {
                marks.push(
                  isExternalUrl(url)
                    ? externalLinkMark(url).range(open.to, close.from)
                    // 内部链接（含 `#锚点`）：带 data-md-link 供 App 的 document
                    // 委托点击跟随（0.23 用户反馈：链接文件的语法支持）。属性里放
                    // **解析后的仓库相对路径**（embed 渲染的同名属性同理）——点击
                    // 处理就不用再关心相对路径是相对哪篇笔记。
                    : Decoration.mark({
                        class: "cm-lp-link",
                        attributes: {
                          "data-md-link": linkHrefOf(resources, url),
                        },
                      }).range(open.to, close.from),
                );
              }
            }
            // 标签里带格式（行内代码/加粗）：继续下沉子节点让它们渲染样式；
            // 纯文字标签的下沉也无副作用（LinkMark/URL 子节点不产生装饰）。
            return undefined;
          }
          return false;
        }

        case "URL": {
          // 裸链接（GFM 自动链接）：`https://…` 直接出现在正文里。
          // Link 内部的 URL 由上面那个分支一起处理，这里跳过。
          if (node.node.parent?.name === "Link") return false;
          if (ctx.cursorIn(node.from, node.to)) return false;
          const bare = doc.sliceString(node.from, node.to);
          if (!isExternalUrl(bare)) return false;
          marks.push(externalLinkMark(bare).range(node.from, node.to));
          return false;
        }

        case "SetextHeading1":
        case "SetextHeading2": {
          // setext 标题：正文在上一行，`=====` / `-----` 是下一行的 HeaderMark
          const level = name === "SetextHeading1" ? 1 : 2;
          const textLine = doc.lineAt(node.from);
          const headerMark = node.node.firstChild;
          // 0.39.31 用户反馈「分割线上面一行文字会渲染成标题」：CommonMark 把
          // 「正文 + `---`」解析成 setext H2，用户却把 `---` 当分隔线用。这里把
          // 全连字符下划线按 HorizontalRule 渲染（上面一行保持正文），只有
          // `===` 下划线才继续按 H1 标题处理。
          const underline =
            headerMark?.name === "HeaderMark"
              ? doc.sliceString(headerMark.from, headerMark.to).trim()
              : "";
          if (headerMark?.name === "HeaderMark" && /^-+$/.test(underline)) {
            // 光标/选区落在下划线上=编辑意图，露出源码（与 HorizontalRule 同口径）
            if (!ctx.touched(headerMark.from, headerMark.to)) {
              replaceWith(headerMark.from, headerMark.to, new RuleWidget());
            }
            return undefined;
          }
          marks.push(LINE_CLASS[level].range(textLine.from));
          // 下划线行只在光标真的落在那一行（按位置判断）时显形，与 ATX 同理
          if (
            headerMark?.name === "HeaderMark" &&
            !ctx.touched(headerMark.from, headerMark.to)
          ) {
            hide(headerMark.from, headerMark.to);
            // 下划线独占一行，藏掉文字后还要把行高压掉，否则留一条空行
            marks.push(
              Decoration.line({ class: "cm-lp-collapsed" }).range(doc.lineAt(headerMark.from).from),
            );
          }
          return undefined;
        }

        case "Blockquote": {
          const firstLine = doc.lineAt(node.from);
          const info = parseCalloutLine(
            doc.sliceString(firstLine.from, firstLine.to),
            firstLine.from,
          );
          if (!info) return undefined; // 普通引用：交给下面的 QuoteMark 分支

          // 整块加容器样式（按类型区分颜色）。这是逐行装饰：行级 margin/圆角会把
          // 多行 callout 拆成一摞小方块（行间缝 + 每行圆角缺口），所以外边距与
          // 圆角只挂在首尾行（cm-lp-callout-first/last，CSS 见 styles.css）。
          const lastLineNumber = doc.lineAt(node.to).number;
          for (let n = firstLine.number; n <= lastLineNumber; n += 1) {
            const edge =
              n === firstLine.number
                ? " cm-lp-callout-first"
                : n === lastLineNumber
                  ? " cm-lp-callout-last"
                  : "";
            marks.push(
              Decoration.line({ class: `cm-lp-callout cm-lp-callout-${info.type}${edge}` }).range(
                doc.line(n).from,
              ),
            );
          }

          // 标签只在光标落到**首行**时显源码（逐行揭示，对齐 Obsidian）：
          // 光标在正文行时标签保持渲染，其余行照常显示。
          if (!isActive(ctx, info.markerFrom, info.markerTo)) {
            replaceWith(
              info.markerFrom,
              info.markerTo,
              new CalloutLabelWidget(info.type, info.title),
            );
            if (info.titleTo > info.titleFrom) {
              marks.push(
                Decoration.mark({ class: "cm-lp-callout-title" }).range(info.titleFrom, info.titleTo),
              );
            }
          }

          // 记入 callout 栈并**继续下沉子节点**：callout 里同样要渲染列表（序号、
          // 任务框）、行内样式。`>` 标记仍由 QuoteMark 分支藏，但它要据此让路——
          // 不再叠加 cm-lp-quote 引用样式（否则同一行两套容器样式打架）。
          calloutStack.push({ from: node.from, to: node.to });
          return undefined;
        }

        case "Image": {
          // `![[图.png]]` 是 wiki 嵌入，由上面的 wiki 分支处理（解析器给它的目标是空的）。
          if (inWiki(node.from, node.to)) return false;
          if (ctx.cursorIn(node.from, node.to)) return false;
          const alt = doc.sliceString(node.from, node.to);
          const urlNode = node.node.getChild("URL");
          const target = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : "";
          const altText = alt.replace(/^!\[/, "").split("]")[0] ?? "";
          const { remote, local } = resolveResource(resources, target);
          const relative = resolveResourceRelative(resources, target);
          replaceWith(
            node.from,
            node.to,
            new ImageWidget(remote, local, altText, target, null, relative),
          );
          return false;
        }

        case "HorizontalRule": {
          if (isActive(ctx, node.from, node.to)) return false;
          // 只替换 `---` 本身，保留行尾换行——该行渲染出来就是一个 <hr>。
          //
          // 这里**不能**用块级替换：CM6 禁止插件产生块级装饰
          // （"Block decorations may not be specified via plugins"），
          // 一旦使用会让整个装饰集抛异常、编辑器直接空白。
          replaceWith(node.from, node.to, new RuleWidget());
          return false;
        }

        case "ListMark": {
          const item = node.node.parent;
          if (!item) return false;
          const grand = item.parent;
          const hasTask = item.getChild("Task") !== null;
          if (hasTask) {
            // 任务项由复选框代表，项目符号隐藏。
            hidden(node.from, node.to);
          } else if (grand?.name === "BulletList") {
            if (!isActive(ctx, node.from, node.to)) {
              replaceWith(node.from, node.to, new BulletWidget());
            }
          } else if (grand?.name === "OrderedList" && !ctx.touched(node.from, node.to)) {
            // 序号按位置计算渲染：源码写全 1. 也显示成 1. 2. 3.…（CommonMark 渲染语义）。
            // 起始数字取列表第一项的源码序号（`4.` 开头就从 4 起），任务项占号不显示标记。
            // 注意节点名：lezer-markdown 里有序/无序列表的条目都叫 ListItem，
            // 不存在 OrderedItem——按那个名字数兄弟节点永远数出 0，全部渲染成「1.」。
            // 0.40.4（12-18 用户反馈「自动生成的有序序号对应的值实际是行号，不应该和
            // 渲染的保持一致吗」）：编辑态不再因为「光标在本行」就露出源码里的旧序号
            // （比如删过中间项后残留的 `3.`），只有光标/选区**真的落在序号标记上**
            //（要改序号本身）时才显示源码，其余时候与渲染态一样用位置算出的序号。
            let index = 0;
            for (let sibling = item.prevSibling; sibling; sibling = sibling.prevSibling) {
              if (sibling.name === "ListItem") index += 1;
            }
            let start = 1;
            let first = grand.firstChild;
            while (first && first.name !== "ListItem") first = first.nextSibling;
            if (first) {
              const firstMark = first.getChild("ListMark");
              const parsed = firstMark
                ? /^\s*(\d{1,9})[.)]/.exec(doc.sliceString(firstMark.from, firstMark.to))
                : null;
              if (parsed) start = Number(parsed[1]);
            }
            replaceWith(node.from, node.to, new OrderedMarkWidget(start + index));
          }
          return false;
        }

        case "TaskMarker": {
          const checked = /\[[xX]\]/.test(doc.sliceString(node.from, node.to));
          // 复选框始终显示（即使光标在本行），这样才点得到。
          replaceWith(node.from, node.to, new TaskCheckboxWidget(checked, node.from, node.to));
          return false;
        }

        case "QuoteMark": {
          hidden(node.from, node.to + (doc.sliceString(node.to, node.to + 1) === " " ? 1 : 0));
          // callout 已经给整行上了自己的容器样式，`>` 的隐藏归它管、引用样式要让路
          //（callout 现在下沉子节点，行内/列表都靠这条通道渲染）。
          if (!inCallout()) {
            const line = doc.lineAt(node.from);
            marks.push(Decoration.line({ class: "cm-lp-quote" }).range(line.from));
          }
          return false;
        }

        case "Escape": {
          // `\*`、`\$` 这类反斜杠转义（Obsidian 同款写法）：渲染态藏掉反斜杠、
          // 保留被转义的字符，并用普通正文色盖掉 escape 的语法主题色（否则 `\$`
          // 会带着橙色 escape 配色露出来）。光标在本行时显出源码，方便编辑。
          // 只有「反斜杠 + 1 个字符」才是转义；行尾孤反斜杠不归这里管。
          if (node.to > node.from + 1 && !isActive(ctx, node.from, node.to)) {
            hide(node.from, node.from + 1);
            marks.push(MARK.plain.range(node.from + 1, node.to));
          }
          return false;
        }

        case "FencedCode": {
          const active = isActive(ctx, node.from, node.to);
          // mermaid 图由 StateField 整块替换成图。被替换时这里必须一个装饰都不产生——
          // 行装饰与块级替换落在同一行会冲突。光标进入该块（active）时则按普通代码块
          // 处理，方便直接改图定义。
          if (!active && mermaidCode(state, node.node) !== null) return false;
          // 子节点一次收集齐：语义色、头部条、收尾围栏、行尾占位与底部滑杆都要用
          const codeMarks: { from: number; to: number }[] = [];
          let codeInfo: { from: number; to: number; text: string } | null = null;
          let codeText = "";
          let codeTextNode: SyntaxNode | null = null;
          for (let child = node.node.firstChild; child; child = child.nextSibling) {
            if (child.name === "CodeMark") {
              codeMarks.push({ from: child.from, to: child.to });
            } else if (child.name === "CodeInfo") {
              codeInfo = { from: child.from, to: child.to, text: doc.sliceString(child.from, child.to) };
            } else if (child.name === "CodeText") {
              codeTextNode = child;
              codeText = doc.sliceString(child.from, child.to);
            }
          }
          const variant = codeBlockVariantOf(codeInfo?.text ?? "");
          const blockClass = `cm-lp-codeblock${variant ? ` cm-lp-codeblock-${variant}` : ""}`;
          // 0.39.34 用户反馈「点击取消自动换行时，只有当前代码块取消换行，并且这个
          // 代码块底部有滑杆左右移动，而不是整个文件页面都取消换行」：
          // 横向滚动完全在行内做，页面级横滚仍被 .cm-scroller overflow-x:hidden
          // 禁令挡住。
          // 0.39.40 用户反馈「点击代码块中内容，或者编辑代码块内容时，点击取消
          // 自动换行，代码块内内容也需要取消自动换行，当前情况是始终是自动换行」：
          // 不折行在编辑态（active）同样生效——光标跟随由 ensureCodeCursorVisible
          // 把行内 scrollLeft 拉到光标可见处，否则裁剪区外的光标会看不见。
          const wrap = codeBlockWrapAt(state, node.from);
          const codeWrapOff = !wrap;
          // 收尾围栏（有语言名的未闭合块只有一个 CodeMark，它也是收尾）
          const closing =
            codeMarks.length >= 2 || (codeInfo && codeMarks.length === 1)
              ? codeMarks[codeMarks.length - 1]
              : null;
          // 整块加底色，包含被隐藏的围栏行，视觉上才连续。
          // 圆角只挂首尾行（行级圆角会把多行块拆成一摞小格子），CSS 见
          // .cm-lp-codeblock-first/-last；单行块两者叠加。
          const firstLine = doc.lineAt(node.from).number;
          const lastLine = doc.lineAt(node.to).number;
          const scrollRowLine =
            codeWrapOff && !active && closing ? doc.lineAt(closing.from).number : null;
          for (let n = firstLine; n <= lastLine; n += 1) {
            let cls = blockClass;
            if (codeWrapOff) cls += " cm-lp-codewrap-off";
            if (n === firstLine) cls += " cm-lp-codeblock-first";
            if (n === lastLine) cls += " cm-lp-codeblock-last";
            if (n === scrollRowLine) cls += " cm-lp-scrollrow";
            marks.push(
              Decoration.line({
                class: cls,
                // 行内滚动同步用块起点做分组键。必须走装饰 attributes——
                // 外部 setAttribute 会被 CM 的 MutationObserver 清掉。
                attributes: codeWrapOff ? { "data-codewrap": String(node.from) } : undefined,
              }).range(doc.line(n).from),
            );
          }
          if (!active) {
            // 头部条挂载点：有语言名用 CodeInfo；裸围栏（``` 后面什么都没有）
            // 没有 CodeInfo 节点（0.39.33 用户反馈「没有设置语言也应该有复制
            // 按钮」），改用开围栏的 CodeMark 整段替换。
            const headerRange = codeInfo ?? codeMarks[0] ?? null;
            if (headerRange) {
              replaceWith(
                headerRange.from,
                headerRange.to,
                new CodeHeaderWidget(
                  codeInfo?.text ?? "",
                  codeText,
                  headerRange.to,
                  node.from,
                  node.to,
                  wrap,
                ),
              );
            }
            // 除被头部条/底部滑杆吃掉的标记外，其余围栏标记照旧隐藏
            const closingRange = codeWrapOff ? closing : null;
            for (const mark of codeMarks) {
              if (headerRange && mark.from === headerRange.from && mark.to === headerRange.to) continue;
              if (closingRange && mark.from === closingRange.from && mark.to === closingRange.to) continue;
              hide(mark.from, mark.to);
            }
            if (closing) {
              const line = doc.lineAt(closing.from);
              if (line.from === closing.from && line.to === closing.to) {
                if (codeWrapOff) {
                  // 收尾围栏行改挂底部滑杆（行高由 widget 撑起，见 .cm-lp-scrollrow）
                  replaceWith(closing.from, closing.to, new CodeScrollBarWidget(node.from, codeText));
                } else {
                  // 收尾围栏被藏掉后，那一行就空了。若它只剩围栏本身，就把行高压掉，
                  // 否则每个代码块底部都会多出一条空行。
                  marks.push(Decoration.line({ class: "cm-lp-fence" }).range(line.from));
                }
              }
            }
          } else {
            // 0.39.36 用户反馈「点击代码块中内容或者编辑时，这些功能选项不要
            // 消失」：编辑态开围栏源码照常显示，头部功能钮作为行内 widget 挂到
            // 开围栏行尾（float:right 贴右上角）——不占额外行、不打断编辑。
            const openLine = doc.lineAt(node.from);
            marks.push(
              Decoration.widget({
                widget: new CodeHeaderWidget(
                  codeInfo?.text ?? "",
                  codeText,
                  openLine.to,
                  node.from,
                  node.to,
                  wrap,
                  true,
                ),
                side: 1,
              }).range(openLine.to),
            );
            // 0.39.40：编辑态不折行时，底部滑杆挂到收尾围栏行尾（源码 ``` 保留，
            // 不替换不掉行）——点了头的换行钮后仍能直接拖动横移。
            if (codeWrapOff && closing) {
              const closeLine = doc.lineAt(closing.from);
              if (closeLine.from === closing.from && closeLine.to === closing.to) {
                marks.push(
                  Decoration.widget({
                    widget: new CodeScrollBarWidget(node.from, codeText, true),
                    side: 1,
                  }).range(closing.to),
                );
              }
            }
          }
          // 不折行块：给每个代码行尾塞超宽占位，让短行也能和长行等量平移
          if (codeWrapOff && codeTextNode && codeTextNode.to > codeTextNode.from) {
            const pad = new CodeScrollPadWidget();
            const startNo = doc.lineAt(codeTextNode.from).number;
            const stopNo = closing
              ? doc.lineAt(closing.from).number - 1
              : doc.lineAt(codeTextNode.to).number;
            for (let n = startNo; n <= stopNo; n += 1) {
              marks.push(Decoration.widget({ widget: pad, side: 1 }).range(doc.line(n).to));
            }
          }
          // 括号彩虹嵌套（0.39.19 用户反馈「代码块中的{}或者[]…多重嵌套…改成
          // 嵌套时显示不同颜色，成对的颜色要相同」）：按深度给 {} [] () 上
          // 6 色循环档。log 块的 [线程]/[级别] 括号有自己的语义色，不掺和；
          // mermaid 块在前面的分支已经 return。
          if (variant !== "log" && codeTextNode) {
            for (const mark of bracketRainbowMarks(codeText)) {
              marks.push(
                Decoration.mark({ class: `qn-bracket-${mark.level}` }).range(
                  codeTextNode.from + mark.from,
                  codeTextNode.from + mark.to,
                ),
              );
            }
          }
          // log 块的行级级别条：只加左缘色条（box-shadow），不改背景，且
          // **编辑态同样生效**——token 级着色（时间戳/级别词/提示符/线程括号）
          // 由 logLang.ts 的 StreamLanguage 负责，本来就随编辑态保留；行级也
          // 不退场，光标在块内外观感完全一致。
          // 终端提示符行（[user@host dir]$）与裸命令行（grep/awk 等开头，手抄
          // 终端记录时提示符经常丢）跳过级别判定：`grep -n "ERROR" x.log`
          // 这类命令行不该被当成错误行染红。
          {
            if (/^log\b/i.test((codeInfo?.text ?? "").trim())) {
              for (let n = firstLine + 1; n < lastLine; n += 1) {
                const line = doc.line(n);
                const text = line.text;
                if (/^\s*\[[^\]]+\][#$]/.test(text)) continue;
                if (
                  /^\s*(?:grep|awk|sed|cat|tail|head|less|more|vim?|nano|cd|ls|ll|curl|wget|find|chmod|chown|tar|unzip|systemctl|journalctl|docker|kubectl|echo|export)\b/.test(
                    text,
                  )
                ) {
                  continue;
                }
                const level = logLevelOf(text);
                if (level) {
                  marks.push(
                    Decoration.line({ class: `cm-lp-log cm-lp-log-${level}` }).range(line.from),
                  );
                }
              }
            }
          }
          return false;
        }

        case "Table": {
          // 表格由 StateField 做块级替换（插件不允许块级装饰）。
          // 被替换时内部内容根本不渲染，此时必须跳过子节点——否则单元格里的
          // 行内装饰会与块级替换重叠，CM6 会直接抛异常。
          // 光标在表格内时是源码视图，正常处理子节点。
          return isActive(ctx, node.from, node.to) ? undefined : false;
        }

        default:
          return undefined;
      }
    },
    leave: (node) => {
      // callout 块的所有后代都处理完了，弹出栈顶，兄弟节点不再受它影响
      const top = calloutStack[calloutStack.length - 1];
      if (top && top.from === node.from && top.to === node.to) calloutStack.pop();
    },
  });

  // CM6 遇到重叠的 replace 装饰会抛异常，整个编辑器会挂掉。
  // 手工构造的装饰在嵌套语法下可能重叠，这里按起点排序后丢弃被包含的项。
  replaces.sort((a, b) => a.from - b.from || b.to - a.to);
  const kept: Range<Decoration>[] = [];
  let reach = -1;
  for (const r of replaces) {
    if (r.from < reach) continue;
    kept.push(r);
    reach = r.to;
  }

  const all = [...kept, ...marks].sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(all, true);
}

/**
 * 请求重算装饰。
 *
 * 用途：资源索引（文件名 → 路径）在后台刷新后，编辑器需要重新解析图片路径。
 * 装饰只在文档/选区/视口变化时重算，索引变化不在其中，所以得显式通知一次。
 */
export const refreshDecorations = StateEffect.define<null>();

/** 让编辑器立刻按最新的资源上下文重算装饰。 */
export function requestDecorationRefresh(view: EditorView): void {
  view.dispatch({ effects: refreshDecorations.of(null) });
}

/** 从状态里取出资源上下文并计算视口内的装饰。 */
function decorationsFor(view: EditorView): DecorationSet {
  return buildLivePreviewDecorations(
    view.state,
    view.viewport.from,
    view.viewport.to,
    view.state.facet(livePreviewContext),
  );
}

/**
 * 行号 ↔ 内容对齐：把行号数字对到每行**第一个文本行**的视觉中心。
 *
 * CM 的行号盒与内容行等高、数字顶对齐——普通行与 wrap 的长段落（行号停第一行，
 * Obsidian 式）这正是想要的位置；但标题行带着上下 padding，数字就吊在文字上方
 * 一大截。纯 CSS 无法感知「这个行号盒对应的是不是标题行」（两列是平级子树），
 * 这里在 CM 的测量阶段逐行配对：标题行把它计算出的 paddingTop + 半个行距差
 * 补到行号盒上，非标题行清掉补丁（CM 会复用行号 DOM，不清会串行）。
 *
 * 无条件注册（不进 live 的 Compartment）：源码模式没有标题类，read 阶段什么都
 * 配不上，顺手把残留补丁清干净。
 */
export function gutterNumberAlign(): Extension {
  return ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        requestGutterAlign(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.geometryChanged) {
          requestGutterAlign(update.view);
        }
      }
    },
  );
}

interface GutterPadPlan {
  el: HTMLElement;
  pad: number;
}

/** 测量并落盘行号盒的 paddingTop 补偿（read 只读，write 统一改样式）。 */
function requestGutterAlign(view: EditorView): void {
  view.requestMeasure({
    read(): GutterPadPlan[] {
      const gutters = Array.from(
        view.scrollDOM.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement"),
      );
      const lines = Array.from(
        view.scrollDOM.querySelectorAll<HTMLElement>(".cm-content > .cm-line"),
      );
      const tops = lines.map((el) => el.getBoundingClientRect().top);
      const plan: GutterPadPlan[] = [];
      gutters.forEach((el, index) => {
        // 首个元素是 CM 的测量占位（"999"），没有对应内容行
        if (index === 0) return;
        const top = el.getBoundingClientRect().top;
        let best = -1;
        let bestDist = 5;
        for (let j = 0; j < lines.length; j += 1) {
          const dist = Math.abs(tops[j] - top);
          if (dist < bestDist) {
            bestDist = dist;
            best = j;
          }
        }
        const heading = best >= 0 && /\bcm-lp-h[1-6]\b/.test(lines[best].className);
        if (!heading) {
          if (el.style.paddingTop) plan.push({ el, pad: 0 });
          return;
        }
        const lineStyle = getComputedStyle(lines[best]);
        const padTop = parseFloat(lineStyle.paddingTop) || 0;
        const rowHeight = parseFloat(lineStyle.lineHeight) || 0;
        const numHeight = parseFloat(getComputedStyle(el).lineHeight) || 0;
        const pad = Math.max(0, Math.round(padTop + (rowHeight - numHeight) / 2));
        const current = parseFloat(el.style.paddingTop || "0") || 0;
        if (Math.abs(current - pad) > 0.5) plan.push({ el, pad });
      });
      return plan;
    },
    write(plan) {
      for (const { el, pad } of plan) {
        if (pad > 0) el.style.paddingTop = `${pad}px`;
        else el.style.paddingTop = "";
      }
    },
  });
}

/** Live Preview 扩展。装饰只在视口内计算，长文档不会因全量装饰而变慢。 */
/**
 * 代码块「不自动换行」的块内横向滚动（0.39.34 用户反馈：关掉换行后只有当前
 * 代码块内部可以左右滑动，页面本身不能整体横移）。
 *
 * 约束：
 *  - 页面级横滚是硬禁令（.cm-scroller overflow-x: hidden）——0.39.32/33 让
 *    scroller 出横滑杆的方案会把整页内容一起拖动，用户明确否决；
 *  - 代码块是行级装饰框架（逐行 .cm-line），没有现成的块级容器可用来做
 *    overflow 滚动。
 *
 * 做法：每行自己是隐藏滚动容器（overflow hidden + white-space pre），JS 同步
 * 各行的 scrollLeft；行尾塞一个超宽的行内占位（.cm-lp-codepad），让短行也有
 * 足够的可滚动宽度，所有行才能等量平移、列不错位。底部滑杆是收尾围栏行里的
 * 自绘 widget（拖动/点轨道都直接写各行的 scrollLeft）。
 *
 * 注意坑：
 *  - 行 DOM 的属性和 style 由 CM 管理（MutationObserver 会把外部写入清掉），
 *    所以横向偏移只能写 scrollLeft（不是属性），data-codewrap 必须来自
 *    Decoration.line 的 attributes；
 *  - .cm-content 必须允许收缩（min-width:0，见 styles.css）——否则内容宽 =
 *    最长行宽，行内滚动容器永远没有溢出，滑杆无效。
 */

/** 行尾超宽占位：给短行补出与长行相同的可滚动宽度。 */
class CodeScrollPadWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-codepad";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

interface CodeScrollMetrics {
  /** 行内可见的内容宽度（不含左右 padding）。 */
  contentWidth: number;
  /** 代码最长一行的自然宽度（canvas 量）。 */
  maxTextWidth: number;
  /** 最大可滚动偏移。 */
  maxOffset: number;
}

interface CodeScrollInfo {
  blockPos: number;
  code: string;
}

const codeScrollOffsets = new WeakMap<EditorView, Map<number, number>>();
const codeScrollMetrics = new WeakMap<EditorView, Map<number, CodeScrollMetrics>>();
/** 滑杆 DOM → 所属代码块（位置 + 代码全文，量宽/重算用）。 */
const codeScrollInfos = new WeakMap<HTMLElement, CodeScrollInfo>();
const codeScrollRefreshPending = new WeakMap<EditorView, number>();
const codeTextWidthCache = new Map<string, number>();
let codeMeasureCanvas: HTMLCanvasElement | null = null;

function codeScrollOffsetsOf(view: EditorView): Map<number, number> {
  let map = codeScrollOffsets.get(view);
  if (!map) {
    map = new Map();
    codeScrollOffsets.set(view, map);
  }
  return map;
}

function codeScrollBarOf(view: EditorView, blockPos: number): HTMLElement | null {
  return view.contentDOM.querySelector<HTMLElement>(`.cm-lp-codescroll[data-codewrap="${blockPos}"]`);
}

/**
 * 代码块最长一行的自然宽度。用 canvas + 行的实际计算字体量（逐行 measureText，
 * 比在 DOM 里塞测量节点便宜，也不受虚拟化影响——最长行可能不在视口里）。
 */
function measureCodeMaxWidth(fontSource: HTMLElement, code: string): number {
  const cs = getComputedStyle(fontSource);
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const key = `${font}\u0000${code}`;
  const cached = codeTextWidthCache.get(key);
  if (cached !== undefined) return cached;
  if (!codeMeasureCanvas) codeMeasureCanvas = document.createElement("canvas");
  const ctx = codeMeasureCanvas.getContext("2d");
  if (!ctx) return 0;
  ctx.font = font;
  const tabSize = Math.max(1, Number.parseInt(cs.tabSize || "8", 10) || 8);
  let max = 0;
  for (const rawLine of code.split(/\r\n|\r|\n/)) {
    const text = rawLine.includes("\t") ? rawLine.replace(/\t/g, " ".repeat(tabSize)) : rawLine;
    const width = ctx.measureText(text).width;
    if (width > max) max = width;
  }
  if (codeTextWidthCache.size > 40) codeTextWidthCache.clear();
  codeTextWidthCache.set(key, max);
  return max;
}

function codeScrollMetricsOf(view: EditorView, bar: HTMLElement): CodeScrollMetrics | null {
  const info = codeScrollInfos.get(bar);
  if (!info) return null;
  return codeScrollMetricsForBlock(view, info.blockPos, info.code);
}

/** 从语法树取某个代码块的全文（滑杆不在视口里时也要能量宽）。 */
function codeTextAt(state: EditorState, blockPos: number): string | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(blockPos, 1);
  while (node && node.name !== "FencedCode") node = node.parent;
  if (!node) return null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "CodeText") return state.sliceDoc(child.from, child.to);
  }
  return "";
}

/**
 * 取某块的滚动指标：优先缓存；没有缓存时用**可见代码行**的实际字体量
 * （长块滚到中段时底部滑杆行不在 DOM 里，之前只认滑杆导致横向滚轮/偏移
 * 同步整个失效——0.39.34 实测）。
 */
function codeScrollMetricsForBlock(
  view: EditorView,
  blockPos: number,
  codeHint?: string,
): CodeScrollMetrics | null {
  const cached = codeScrollMetrics.get(view)?.get(blockPos);
  if (cached) return cached;
  const anyLine = view.contentDOM.querySelector<HTMLElement>(
    `.cm-line.cm-lp-codewrap-off[data-codewrap="${blockPos}"]`,
  );
  if (!anyLine) return null;
  const code = codeHint ?? codeTextAt(view.state, blockPos);
  if (code === null) return null;
  const maxTextWidth = measureCodeMaxWidth(anyLine, code);
  const cs = getComputedStyle(anyLine);
  const paddingLeft = Number.parseFloat(cs.paddingLeft) || 0;
  const paddingRight = Number.parseFloat(cs.paddingRight) || 0;
  const contentWidth = Math.max(1, anyLine.clientWidth - paddingLeft - paddingRight);
  const maxOffset = Math.max(0, Math.ceil(maxTextWidth - contentWidth));
  const metrics: CodeScrollMetrics = { contentWidth, maxTextWidth, maxOffset };
  let map = codeScrollMetrics.get(view);
  if (!map) {
    map = new Map();
    codeScrollMetrics.set(view, map);
  }
  map.set(blockPos, metrics);
  return metrics;
}

/** 滑杆可见比例（拇指宽 / 轨道宽）。 */
function codeScrollThumbWidth(metrics: CodeScrollMetrics, trackWidth: number): number {
  if (trackWidth <= 0) return 0;
  const ratio = metrics.maxTextWidth > 0 ? metrics.contentWidth / metrics.maxTextWidth : 1;
  return Math.max(24, Math.min(trackWidth, Math.round(trackWidth * ratio)));
}

function updateCodeScrollThumb(view: EditorView, blockPos: number, offset: number, metrics: CodeScrollMetrics): void {
  const bar = codeScrollBarOf(view, blockPos);
  if (!bar) return;
  const track = bar.querySelector<HTMLElement>(".cm-lp-codescroll-track");
  const thumb = bar.querySelector<HTMLElement>(".cm-lp-codescroll-thumb");
  if (!track || !thumb) return;
  const trackWidth = track.clientWidth;
  if (trackWidth <= 0) return;
  const thumbWidth = codeScrollThumbWidth(metrics, trackWidth);
  const usable = Math.max(0, trackWidth - thumbWidth);
  const left = metrics.maxOffset > 0 ? Math.round((offset / metrics.maxOffset) * usable) : 0;
  thumb.style.width = `${thumbWidth}px`;
  thumb.style.transform = `translateX(${left}px)`;
  bar.classList.toggle("is-idle", metrics.maxOffset <= 0);
  bar.dataset.maxOffset = String(metrics.maxOffset);
}

function currentCodeScroll(view: EditorView, blockPos: number): number {
  return codeScrollOffsetsOf(view).get(blockPos) ?? 0;
}

/** 设定偏移并同步到该块所有行的 scrollLeft（短行靠占位 widget 不截断）。 */
function applyCodeScroll(view: EditorView, blockPos: number, value: number): void {
  const metrics = codeScrollMetricsForBlock(view, blockPos);
  if (!metrics) return;
  const offset = Math.max(0, Math.min(metrics.maxOffset, Math.round(value)));
  codeScrollOffsetsOf(view).set(blockPos, offset);
  for (const line of view.contentDOM.querySelectorAll<HTMLElement>(`.cm-lp-codewrap-off[data-codewrap="${blockPos}"]`)) {
    line.scrollLeft = offset;
  }
  updateCodeScrollThumb(view, blockPos, offset, metrics);
}

/**
 * 视口/装饰重建后把各块当前偏移重新落到新的行 DOM 上并更新滑杆。
 * 行 DOM 会被 CM 复用/重建，scrollLeft 不是文档状态，必须每次补。
 */
function refreshCodeScrollbars(view: EditorView): void {
  let metricsMap = codeScrollMetrics.get(view);
  if (!metricsMap) {
    metricsMap = new Map();
    codeScrollMetrics.set(view, metricsMap);
  }
  const seen = new Set<number>();
  for (const bar of view.contentDOM.querySelectorAll<HTMLElement>(".cm-lp-codescroll")) {
    const info = codeScrollInfos.get(bar);
    if (!info) continue;
    const metrics = codeScrollMetricsOf(view, bar);
    if (!metrics) continue;
    metricsMap.set(info.blockPos, metrics);
    seen.add(info.blockPos);
    applyCodeScroll(view, info.blockPos, currentCodeScroll(view, info.blockPos));
  }
  // 滑杆行不在视口里（块很长时）也要把偏移补到可见的行上
  for (const [blockPos, offset] of codeScrollOffsetsOf(view)) {
    for (const line of view.contentDOM.querySelectorAll<HTMLElement>(`.cm-lp-codewrap-off[data-codewrap="${blockPos}"]`)) {
      if (line.scrollLeft !== offset) line.scrollLeft = offset;
    }
  }
  // 位置漂移后旧缓存会误命中别的块：只保留本视口在用的
  for (const key of [...metricsMap.keys()]) if (!seen.has(key)) metricsMap.delete(key);
}

function scheduleCodeScrollRefresh(view: EditorView): void {
  if (codeScrollRefreshPending.has(view)) return;
  const handle = window.requestAnimationFrame(() => {
    codeScrollRefreshPending.delete(view);
    refreshCodeScrollbars(view);
  });
  codeScrollRefreshPending.set(view, handle);
}

/**
 * 0.39.40：编辑态不折行时的光标跟随——每行是独立的 overflow-x:hidden 容器，
 * 浏览器不会替我们把光标滚进可见区。取光标所在行（data-codewrap 归属块）、
 * 与行盒左右内边距比较横坐标，把该块的行内偏移移动到光标可见。
 */
const codeCursorFollowPending = new WeakMap<EditorView, number>();

function scheduleCodeCursorFollow(view: EditorView): void {
  if (codeCursorFollowPending.has(view)) return;
  const handle = window.requestAnimationFrame(() => {
    codeCursorFollowPending.delete(view);
    ensureCodeCursorVisible(view);
  });
  codeCursorFollowPending.set(view, handle);
}

function ensureCodeCursorVisible(view: EditorView): void {
  const sel = view.state.selection.main;
  let domAt: { node: Node; offset: number } | null = null;
  try {
    domAt = view.domAtPos(sel.head);
  } catch {
    return;
  }
  if (!domAt) return;
  const node = domAt.node;
  const base = node instanceof HTMLElement ? node : node.parentElement;
  const line = base?.closest?.(".cm-line[data-codewrap]") as HTMLElement | null;
  if (!line) return;
  const raw = line.dataset.codewrap;
  if (raw === undefined) return;
  const blockPos = Number(raw);
  if (!Number.isFinite(blockPos)) return;
  const metrics = codeScrollMetricsForBlock(view, blockPos);
  if (!metrics || metrics.maxOffset <= 0) return;
  const coords = view.coordsAtPos(sel.head);
  if (!coords) return;
  const rect = line.getBoundingClientRect();
  const cs = getComputedStyle(line);
  const padLeft = Number.parseFloat(cs.paddingLeft) || 0;
  const padRight = Number.parseFloat(cs.paddingRight) || 0;
  const margin = 6;
  const left = rect.left + padLeft + margin;
  const right = rect.right - padRight - margin;
  let offset = currentCodeScroll(view, blockPos);
  if (coords.left > right) offset += Math.ceil(coords.left - right);
  else if (coords.left < left) offset -= Math.ceil(left - coords.left);
  else return;
  applyCodeScroll(view, blockPos, offset);
}

/**
 * 0.39.48（12-04 用户反馈「取消自动换行后，选中整行，还是会出现图中现象」）：
 * 非空选区时不跟随光标。三击选中整行后光标在行尾，ensureCodeCursorVisible 会
 * 把行内偏移拉到行尾——行首被裁到左侧外，而 CM 的选区层不随行内 scrollLeft
 * 平移，蓝底与文本错位（截图中行首内容消失、高亮从行外开始）。此时把该块的
 * 行内偏移归零，让选区高亮从行首与文本对齐；用户要看行尾可以再拖滑杆。
 */
function alignCodeScrollForSelection(view: EditorView): void {
  const sel = view.state.selection.main;
  let domAt: { node: Node; offset: number } | null = null;
  try {
    domAt = view.domAtPos(sel.head);
  } catch {
    return;
  }
  if (!domAt) return;
  const node = domAt.node;
  const base = node instanceof HTMLElement ? node : node.parentElement;
  const line = base?.closest?.(".cm-line[data-codewrap]") as HTMLElement | null;
  const raw = line?.dataset.codewrap;
  if (raw === undefined) return;
  const blockPos = Number(raw);
  if (!Number.isFinite(blockPos)) return;
  if (currentCodeScroll(view, blockPos) === 0) return;
  applyCodeScroll(view, blockPos, 0);
}

/**
 * 0.39.48（12-04 用户反馈「取消自动换行后，选中整行，还是会出现图中现象」）：
 * 选区完整落在同一个「不折行」代码块内时，挂 qn-code-select 隐藏 CM 的
 * selectionLayer（整行矩形，行长超出可视宽度时会溢出代码块、与文本错位），
 * 改用代码块既有的原生 ::selection（精确包住文本、随行内滚动裁剪）。
 * 跨代码块/正文的选区不挂——那时正文行仍需 CM 选区层。
 */
function fencedCodeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  while (node) {
    if (node.name === "FencedCode") return { from: node.from, to: node.to };
    node = node.parent;
  }
  return null;
}

function updateCodeSelectionClass(view: EditorView): void {
  const sel = view.state.selection.main;
  let inside = false;
  if (!sel.empty) {
    const fromCode = fencedCodeAt(view.state, sel.from);
    const toCode = fencedCodeAt(view.state, sel.to);
    if (fromCode && toCode && fromCode.from === toCode.from) {
      inside = !codeBlockWrapAt(view.state, fromCode.from);
    }
  }
  view.dom.classList.toggle("qn-code-select", inside);
}

/** 横向滚轮/Shift+滚轮：只在代码块（或滑杆）上接管，纵向滚动照旧。 */
function handleCodeScrollWheel(view: EditorView, event: WheelEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  const line = target.closest?.(".cm-lp-codewrap-off[data-codewrap]") as HTMLElement | null;
  const bar = target.closest?.(".cm-lp-codescroll") as HTMLElement | null;
  const raw = line?.dataset.codewrap ?? bar?.dataset.codewrap;
  if (raw === undefined) return;
  const blockPos = Number(raw);
  if (!Number.isFinite(blockPos)) return;
  let delta = 0;
  if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) delta = event.deltaX;
  else if (event.shiftKey) delta = event.deltaY;
  if (!delta) return;
  event.preventDefault();
  if (event.deltaMode === 1) delta *= 16;
  else if (event.deltaMode === 2) delta *= Math.max(240, view.contentDOM.clientWidth);
  applyCodeScroll(view, blockPos, currentCodeScroll(view, blockPos) + delta);
}

/** 代码块底部滑杆：轨道点按 + 拇指拖动，全部直接写各行的 scrollLeft。 */
class CodeScrollBarWidget extends WidgetType {
  readonly blockPos: number;
  readonly code: string;
  /** 编辑态：挂在收尾围栏行尾的源码行内（不替换围栏、不压行高）。 */
  readonly inline: boolean;

  constructor(blockPos: number, code: string, inline = false) {
    super();
    this.blockPos = blockPos;
    this.code = code;
    this.inline = inline;
  }

  eq(other: CodeScrollBarWidget) {
    return other.blockPos === this.blockPos && other.code === this.code && other.inline === this.inline;
  }

  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = `cm-lp-codescroll${this.inline ? " is-inline" : ""}`;
    box.dataset.codewrap = String(this.blockPos);
    box.setAttribute("aria-hidden", "true");

    const track = document.createElement("span");
    track.className = "cm-lp-codescroll-track";
    const thumb = document.createElement("span");
    thumb.className = "cm-lp-codescroll-thumb";
    track.append(thumb);
    box.append(track);
    codeScrollInfos.set(box, { blockPos: this.blockPos, code: this.code });

    let dragging = false;
    let startX = 0;
    let startOffset = 0;
    thumb.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      dragging = true;
      startX = event.clientX;
      startOffset = currentCodeScroll(view, this.blockPos);
      thumb.setPointerCapture(event.pointerId);
      thumb.classList.add("is-dragging");
    });
    thumb.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      event.preventDefault();
      event.stopPropagation();
      const bar = codeScrollBarOf(view, this.blockPos);
      if (!bar) return;
      const metrics = codeScrollMetricsOf(view, bar);
      const currentTrack = bar.querySelector<HTMLElement>(".cm-lp-codescroll-track");
      if (!metrics || !currentTrack) return;
      const trackWidth = currentTrack.clientWidth;
      const usable = trackWidth - codeScrollThumbWidth(metrics, trackWidth);
      if (usable <= 0) return;
      const delta = ((event.clientX - startX) / usable) * metrics.maxOffset;
      applyCodeScroll(view, this.blockPos, startOffset + delta);
    });
    const endDrag = (event: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      thumb.classList.remove("is-dragging");
      try {
        thumb.releasePointerCapture(event.pointerId);
      } catch {
        // 指针已释放
      }
    };
    thumb.addEventListener("pointerup", endDrag);
    thumb.addEventListener("pointercancel", endDrag);
    track.addEventListener("pointerdown", (event) => {
      if (event.target === thumb) return;
      event.preventDefault();
      event.stopPropagation();
      const bar = codeScrollBarOf(view, this.blockPos);
      if (!bar) return;
      const metrics = codeScrollMetricsOf(view, bar);
      if (!metrics || metrics.maxOffset <= 0) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      applyCodeScroll(view, this.blockPos, ratio * metrics.maxOffset);
    });

    scheduleCodeScrollRefresh(view);
    return box;
  }
}

export function livePreviewExtension() {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        private view: EditorView;
        private onWheel: (event: WheelEvent) => void;

        constructor(view: EditorView) {
          this.view = view;
          this.decorations = decorationsFor(view);
          // setState 换文档（切标签/分屏换文件）：旧文档的位置偏移全部作废，
          // 否则新文档里同位置的块会继承上一条笔记的横向位置
          codeScrollOffsets.delete(view);
          codeScrollMetrics.delete(view);
          this.onWheel = (event: WheelEvent) => handleCodeScrollWheel(view, event);
          // 非被动：横向滚轮要 preventDefault；纵向照旧交给编辑器滚动
          view.contentDOM.addEventListener("wheel", this.onWheel, { passive: false });
          scheduleCodeScrollRefresh(view);
          updateCodeSelectionClass(view);
        }

        update(update: ViewUpdate) {
          const forced = update.transactions.some((tr) =>
            tr.effects.some((effect) => effect.is(refreshDecorations)),
          );
          // editable 切换（0.33.0 批C 阅读/编辑分离）不带 doc/selection 变化，
          // 但行内源码显隐完全依赖它——不补这一条，进出阅读态后装饰停留在旧形态
          const editableFlipped =
            update.startState.facet(EditorView.editable) !==
            update.state.facet(EditorView.editable);
          if (update.docChanged) {
            // 0.39.40：编辑态不折行时打字会连续 docChanged——旧逻辑把偏移整个
            // 扔掉，每敲一个字就跳回左端。位置按每笔事务的 changes 映射
            //（块内编辑块起点不变，块前插字也不会串到别的块）；指标（内容宽）
            // 随内容变化必须重算。
            const offsets = codeScrollOffsets.get(update.view);
            if (offsets && offsets.size > 0) {
              const next = new Map<number, number>();
              for (const [pos, value] of offsets) {
                let mapped = pos;
                for (const tr of update.transactions) mapped = tr.changes.mapPos(mapped, -1);
                next.set(mapped, value);
              }
              codeScrollOffsets.set(update.view, next);
            }
            codeScrollMetrics.delete(update.view);
          } else if (update.geometryChanged) {
            // 视口宽度/字号变了：指标（可见内容宽）要重算，偏移由 refresh 夹取
            codeScrollMetrics.delete(update.view);
          }
          if (
            update.docChanged ||
            update.selectionSet ||
            update.viewportChanged ||
            update.geometryChanged ||
            forced ||
            editableFlipped
          ) {
            this.decorations = decorationsFor(update.view);
            scheduleCodeScrollRefresh(update.view);
            // 0.39.40：编辑态不折行——光标移出裁剪区时把行内偏移拉过去（方向键/
            // 鼠标点击/打字后的光标都走这里）。0.39.48：非空选区不跟随光标
            // （三击整行会把偏移拉到行尾，行首被裁且选区高亮与文本错位），
            // 改为归零对齐。
            if (update.state.selection.main.empty) {
              if (update.selectionSet || update.docChanged) scheduleCodeCursorFollow(update.view);
            } else if (update.selectionSet) {
              alignCodeScrollForSelection(update.view);
            }
            // 0.39.48：选区全在不折行代码块内时隐藏 CM 选区层（改原生 ::selection）
            updateCodeSelectionClass(update.view);
          }
        }

        destroy() {
          // setState 也会走 destroy（随后新插件重建）：滚动监听成对装卸
          this.view.contentDOM.removeEventListener("wheel", this.onWheel);
          this.view.dom.classList.remove("qn-code-select");
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
    // 跟踪「鼠标拖选」窗口期：mousedown 起步、mouseup/失焦收尾。期间 blockWidgetsField
    // 冻结翻转（见其 update），收尾时重算一次按最终选区定渲染态。
    // wiki 引用的点击跟随不在 CM 事件流里做（CM 对 widget 内事件的处理时机不可控），
    // 由 App 在 document 捕获阶段统一委托（见 App 的 wiki-click 委托）。
    EditorView.domEventHandlers({
      mousedown: (_event, view) => {
        endMouseSelection();
        mouseSelecting = true;
        const release = () => {
          window.removeEventListener("mouseup", release);
          window.removeEventListener("blur", release);
          if (releaseMouseSelection === release) releaseMouseSelection = null;
          if (!mouseSelecting) return;
          mouseSelecting = false;
          // 冻结期间攒下的选区变化在这里一次性结算：该退源码的退源码
          requestDecorationRefresh(view);
        };
        releaseMouseSelection = release;
        window.addEventListener("mouseup", release);
        window.addEventListener("blur", release);
        return false;
      },
    }),
    // 点击行号（gutter）切换所在块的「渲染 / 源码」形态（0.21 用户反馈）。
    // 只在实时模式下挂载（本扩展经 Compartment 切换），源码模式不受影响。
    gutterSourceToggle(),
    // 有序列表源码序号自动跟渲染序号对齐（0.40.4，12-18 用户反馈）。
    orderedListSyncPlugin(),
  ];
}

/**
 * 有序列表源码序号自动跟渲染序号对齐（0.40.4，12-18 用户反馈）。
 *
 * 渲染端按位置算序号（OrderedMarkWidget，源码写全 1. 也显示 1. 2. 3.…），
 * 但源码里删过条目/改过标记后可能残留旧数字（1. 3.）：点进这行编辑时露出的
 * 是旧数字，和渲染序号不一致。这里在文档/选区变化后（下一微任务，避开 IME
 * 组合与拖选过程）把光标所在（及祖先）有序列表的源码数字对齐到渲染口径；
 * 光标正落在某条目的序号标记上（用户在改序号本身）时跳过该条目。
 * 只改源码数字、不改 `.`/`)` 分隔符，也不动列表首项（首项数字决定起始值）。
 */
function orderedListSyncPlugin(): Extension {
  return ViewPlugin.fromClass(
    class {
      private view: EditorView;
      private alive = true;
      private scheduled = false;

      constructor(view: EditorView) {
        this.view = view;
      }

      update(update: ViewUpdate) {
        if (!update.docChanged && !update.selectionSet) return;
        if (update.view.composing) return;
        this.schedule();
      }

      private schedule() {
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
          this.scheduled = false;
          this.sync();
        });
      }

      private sync() {
        if (!this.alive) return;
        const view = this.view;
        const state = view.state;
        if (!state.facet(EditorView.editable) || view.composing) return;
        const ranges = state.selection.ranges;
        if (!ranges.every((range) => range.empty)) return;
        const changes: { from: number; to: number; insert: string }[] = [];
        const seen = new Set<number>();
        for (const range of ranges) {
          for (const list of orderedListsAt(state, range.head)) {
            for (const change of orderedListRenumberChanges(list)) {
              if (seen.has(change.from)) continue;
              const item = list.items.find((entry) => entry.digitsFrom === change.from);
              // 光标正落在该条目自己的标记上（可能正在改序号）→ 不动这一项
              if (item && range.head >= item.markFrom && range.head <= item.markTo) continue;
              seen.add(change.from);
              changes.push(change);
            }
          }
        }
        if (changes.length === 0) return;
        changes.sort((a, b) => a.from - b.from);
        view.dispatch({ changes });
      }

      destroy() {
        this.alive = false;
      }
    },
  );
}

/**
 * 点击行号切换块形态（0.21 用户反馈：表格/图片/mermaid 的两种形态切换难控制）。
 *
 * 实时模式下光标进块 = 显示源码、出块 = 恢复渲染，鼠标点击 widget 很难精确把
 * 光标放到"块里"。行号是现成的块定位器：点块内任意一行的行号 → 光标进块（源码）；
 * 块处于源码态时再点行号 → 光标跳出（渲染）。非块行不拦截，行为与原先一致。
 *
 * 注意：gutter（.cm-gutters）**不在** contentDOM 里，EditorView.domEventHandlers
 * 收不到 gutter 上的事件（CM 把它们挂在 contentDOM 上）——必须在 view.dom 上
 * 自己挂监听（ViewPlugin 的构造/销毁成对装卸）。
 */
function gutterSourceToggle(): Extension {
  return ViewPlugin.fromClass(
    class {
      private view: EditorView;
      private onDown: (event: MouseEvent) => void;

      constructor(view: EditorView) {
        this.view = view;
        this.onDown = (event: MouseEvent) => {
          if (event.button !== 0) return;
          const target = event.target as HTMLElement | null;
          if (!target?.closest(".cm-gutters")) return;
          // gutter 在内容区左侧，posAtCoords 对内容区外的 x 不可靠；且表格被整块
          // widget 替换后那些行在 gutter 里没有行号元素，posAtCoords 在替换块边界
          // 上的取值也不稳定（可能给 to 边界 → 解析到表格外）。改用按高度定位：
          // lineBlockAtHeight 对 widget 行返回整块替换区间、普通行返回该行，
          // from+1 必然严格落在块内部（toggleableBlockAt 只认块内位置）。
          const scroller = view.scrollDOM;
          const height = event.clientY - scroller.getBoundingClientRect().top + scroller.scrollTop;
          const info = view.lineBlockAtHeight(height);
          const pos = info ? Math.min(info.from + 1, view.state.doc.length) : null;
          if (pos === null) return;
          const block = toggleableBlockAt(view.state, pos);
          if (!block) return;
          event.preventDefault();
          const sel = view.state.selection.main;
          const inside = sel.from >= block.from && sel.to <= block.to;
          const doc = view.state.doc;
          let anchor: number;
          if (inside) {
            // 源码态 → 渲染：光标挪到块外（块首在文档开头就挪到块尾之后）
            anchor = block.from > 0 ? block.from - 1 : Math.min(block.to + 1, doc.length);
          } else {
            // 渲染态 → 源码：光标放进块内
            anchor = Math.min(block.from + 1, block.to);
          }
          anchor = Math.min(Math.max(anchor, 0), doc.length);
          view.dispatch({
            selection: { anchor },
            effects: EditorView.scrollIntoView(anchor, { y: "nearest" }),
          });
          view.focus();
        };
        view.dom.addEventListener("mousedown", this.onDown);
      }

      destroy() {
        this.view.dom.removeEventListener("mousedown", this.onDown);
      }
    },
  );
}

/** 光标位置所在的"可切换形态"块：表格 / mermaid 围栏 / HTML 块 / 独立图片行。 */
export function toggleableBlockAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
  while (node) {
    if (node.name === "Table" || node.name === "HTMLBlock") return { from: node.from, to: node.to };
    if (node.name === "FencedCode" && mermaidCode(state, node) !== null) {
      return { from: node.from, to: node.to };
    }
    node = node.parent;
  }
  // 独立图片行（整行只有一个嵌入语法）：光标上该行即显示源码
  const line = state.doc.lineAt(pos);
  const text = line.text;
  if (/^\s*!\[\[[^\]\n]*\]\]\s*$/.test(text) || /^\s*!\[[^\]\n]*\]\([^)\n]*\)\s*$/.test(text)) {
    return { from: line.from, to: line.to };
  }
  return null;
}

/** 是否处于鼠标拖选窗口期（模块级：编辑器实例全局只有一份）。 */
let mouseSelecting = false;
let releaseMouseSelection: (() => void) | null = null;

/** 提前结束拖选窗口（视图销毁等场景兜底，避免冻结卡死）。 */
function endMouseSelection(): void {
  if (releaseMouseSelection) releaseMouseSelection();
}

/**
 * 需要整块替换的装饰（表格、mermaid 图）。
 *
 * 必须由 StateField 提供：CM6 不允许**插件**产生块级装饰
 * （"Block decorations may not be specified via plugins"），违反会让整个装饰集
 * 抛异常、编辑器渲染成空白。
 *
 * 代价：StateField 拿不到 `view.viewport`，只能按全文档扫描。这里只遍历语法树找
 * `Table` 与 `FencedCode` 节点，且 CM6 的语法树是增量维护的，`ensureSyntaxTree`
 * 在树已完整时立即返回，因此常态开销只是遍历节点，不涉及重新解析。
 *
 * 光标落在被替换的块内时不替换——退回源码，方便直接改语法。
 */
export function computeBlockDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const selections = state.selection.ranges;
  // 搜索导航的落点不算「触碰」（0.24 用户反馈）：Ctrl+F 定位到表格/图表里的
  // 命中时选区恰好等于命中区间，照常判触碰会把整块翻成源码。此时块保持渲染
  // 态，命中高亮由 widget 自己画（TableWidget 的 hl，mermaid 是图无文字可标）。
  const searchNav = searchNavSelection(state);
  const touched = (from: number, to: number) =>
    !searchNav && selections.some((range) => range.from <= to && range.to >= from);

  const tree = ensureSyntaxTree(state, doc.length, 500) ?? syntaxTree(state);
  const ranges: Range<Decoration>[] = [];

  /** 块级替换必须覆盖完整的行（含行尾换行），否则会与行装饰冲突或残留空行。 */
  const wholeLines = (from: number, to: number): [number, number] => {
    const firstLine = doc.lineAt(from);
    const lastLine = doc.lineAt(to);
    return [firstLine.from, lastLine.to < doc.length ? lastLine.to + 1 : lastLine.to];
  };

  tree.iterate({
    enter: (node) => {
      // 手写 HTML 块：清洗后整块渲染（清洗只作用于显示，原文不动）
      if (node.name === "HTMLBlock") {
        if (touched(node.from, node.to)) return false;
        const html = doc.sliceString(node.from, node.to);
        if (!html.trim()) return false;
        const [from, to] = wholeLines(node.from, node.to);
        ranges.push(
          Decoration.replace({
            widget: new HtmlWidget(html, true),
            block: true,
          }).range(from, to),
        );
        return false;
      }

      if (node.name === "FencedCode") {
        const code = mermaidCode(state, node.node);
        if (code === null) return undefined; // 普通代码块交给装饰插件
        if (touched(node.from, node.to)) return false;

        const [from, to] = wholeLines(node.from, node.to);
        ranges.push(
          Decoration.replace({
            widget: new MermaidWidget(code, node.from, node.to),
            block: true,
          }).range(from, to),
        );
        return false;
      }

      if (node.name !== "Table") return undefined;
      if (touched(node.from, node.to)) return false;

      const parsed = parseTable(state, node.node, state.facet(livePreviewContext));
      if (parsed.rows.length === 0) return false;

      const [from, to] = wholeLines(node.from, node.to);
      ranges.push(
        Decoration.replace({
          widget: new TableWidget(
            parsed.rows,
            parsed.align,
            parsed.raw,
            node.from,
            node.to,
            tableSearchHighlight(),
            knownNamesVersion(),
          ),
          block: true,
        }).range(from, to),
      );
      return false;
    },
  });

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  return Decoration.set(ranges, true);
}

/** 整块替换装饰的提供者。见 computeBlockDecorations 的说明。 */
export const blockWidgetsField = StateField.define<DecorationSet>({
  create: (state) => computeBlockDecorations(state),
  // 选区变化也要重算：光标进出表格/图表决定「渲染」还是「显示源码」。
  update: (value, tr) => {
    // 鼠标拖选进行中且文档未变：沿用现有装饰。选区一掠过表格/图表就把渲染块换成
    // 源码行，高度骤变会让正在进行的拖选在新布局下命中不同的文本——选区一变又
    // 触发重算、再翻回来……反复横跳就是用户看到的「选中表格源码时抖动」。
    // 松手后由 mousedown 处的收尾逻辑按最终选区重算一次。
    if (mouseSelecting && !tr.docChanged) return value;
    return computeBlockDecorations(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});
