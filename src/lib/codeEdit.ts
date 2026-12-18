/**
 * 行内代码 / 代码块的快捷切换（对齐 Obsidian 的「切换行内代码」「切换代码块」命令）。
 *
 * 两层结构：
 * - 纯函数（`inlineCodeToggleAt` / `codeBlockPadding`）只算"在哪删、在哪插"，
 *   不碰 DOM，可以在 Node 里断言；
 * - EditorView 入口（`toggleInlineCode` / `toggleCodeBlock`）负责取状态、派发变更。
 *
 * 键位绑定在 `hotkeys.ts` 的 COMMAND_KEYS（设置面板可改），由 `editor.ts` 的
 * keydown 分发调用。
 */

import { EditorSelection, type SelectionRange, type EditorState } from "@codemirror/state";
import { indentLess, indentMore } from "@codemirror/commands";
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { EditorView } from "@codemirror/view";
import { isInsideFence } from "./paste.ts";
import { detectLanguage } from "./languageDetect.ts";

// ---------------------------------------------------------------- 行内代码

/**
 * 计算行内代码切换在**一行文本内**的编辑动作。
 *
 * 入参：`lineText` 是本行文本，`fromCol`/`toCol` 是选区在本行内的列（空选区时相等）。
 * 返回：
 * - `{ remove: [起, 止], text }`：成对反引号连同内容的区间，`text` 是剥掉标记后
 *   应该留下的内容（取消=整段替换回纯文本）；
 * - `{ wrap: [左插位, 右插位] }`：两侧各插一个反引号（包裹成行内代码）；
 * - `null`：此选区没法做行内代码切换（跨行、内容里已有反引号等），调用方跳过。
 *
 * 判定顺序（对齐 Obsidian 的手感）：
 * 1. 选区本身就裹着反引号 → 取消；
 * 2. 选区/光标落在一对反引号里 → 取消那一对；
 * 3. 其余 → 包裹。
 */
export function inlineCodeToggleAt(
  lineText: string,
  fromCol: number,
  toCol: number,
): { remove: [number, number]; text: string } | { wrap: [number, number] } | null {
  const selected = lineText.slice(fromCol, toCol);
  // 1) 选区自带反引号（`选中 \`code\`` 这种）：去掉两侧
  if (selected.length >= 2 && selected.startsWith("`") && selected.endsWith("`")) {
    const inner = selected.slice(1, -1);
    if (!inner.includes("`")) return { remove: [fromCol, toCol], text: inner };
    return null;
  }

  // 2) 找选区/光标所在的一对反引号：左取前面最近的 `，右取后面最近的 `，
  //    中间不能再有 `（否则就是跨了别的代码段，宁可不当它存在）。
  const leftAt = fromCol > 0 ? lineText.lastIndexOf("`", fromCol - 1) : -1;
  const rightAt = lineText.indexOf("`", toCol);
  if (leftAt >= 0 && rightAt > leftAt) {
    const inner = lineText.slice(leftAt + 1, rightAt);
    if (!inner.includes("`") && fromCol >= leftAt + 1 && toCol <= rightAt) {
      return { remove: [leftAt, rightAt + 1], text: inner };
    }
  }

  // 3) 包裹。内容里已有反引号的不再包（会拆出错误的代码段边界）。
  if (selected.includes("`")) return null;
  return { wrap: [fromCol, toCol] };
}

/** 把 {@link inlineCodeToggleAt} 的动作应用到整个编辑器（多选区从后往前，位置不漂移）。 */
export function toggleInlineCode(view: EditorView): boolean {
  const { state } = view;
  const changes: Array<{ from: number; to?: number; insert?: string }> = [];
  // 与原选区一一对应：能切换的换成新选区，切不了的（跨行等）原地保留
  const ranges: SelectionRange[] = [];

  for (const range of state.selection.ranges) {
    const line = state.doc.lineAt(range.from);
    // 行内代码不跨行：跨行选区直接跳过（代码块走另一个命令）
    if (state.doc.lineAt(range.to).number !== line.number) {
      ranges.push(range);
      continue;
    }
    const action = inlineCodeToggleAt(
      line.text,
      range.from - line.from,
      range.to - line.from,
    );
    if (!action) {
      ranges.push(range);
      continue;
    }
    if ("remove" in action) {
      const [a, b] = action.remove;
      // 取消=整段替换回剥掉标记的内容。此前 insert: "" 连代码文字一起删——
      // 光标在 `code` 里按 Ctrl+` 会把代码清掉（0.35.1 修，纯函数补了 text 字段）
      changes.push({ from: line.from + a, to: line.from + b, insert: action.text });
      ranges.push(
        EditorSelection.range(line.from + a, line.from + a + action.text.length),
      );
    } else {
      const [a, b] = action.wrap;
      changes.push({ from: line.from + a, insert: "`" });
      changes.push({ from: line.from + b, insert: "`" });
      ranges.push(EditorSelection.range(line.from + a + 1, line.from + b + 1));
    }
  }
  if (changes.length === 0) return false;

  view.dispatch({
    changes,
    selection: EditorSelection.create(ranges),
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

// ---------------------------------------------------------------- 代码块

/**
 * 块级插入前后的补位换行（支持选区跨行）。
 *
 * 与 `paste.ts` 的 blockInsertPadding 同一套规则，但前后界各看各的：
 * 选区前的文字决定 prefix、选区后的文字决定 suffix，选区跨多少行无所谓。
 */
export function codeBlockPadding(
  lines: string[],
  fromLine: number,
  fromCol: number,
  toLine: number,
  toCol: number,
): { prefix: string; suffix: string } {
  const before = (lines[fromLine] ?? "").slice(0, fromCol).trim();
  const after = (lines[toLine] ?? "").slice(toCol).trim();
  const prev = fromLine > 0 ? (lines[fromLine - 1] ?? "").trim() : "";
  const next = (lines[toLine + 1] ?? "").trim();
  return {
    prefix: before ? "\n\n" : prev ? "\n" : "",
    suffix: after ? "\n\n" : next ? "\n" : "",
  };
}

/** 代码块切换的编辑器入口。光标已在围栏内时不动作（粘贴规则里也如此）。 */
export function toggleCodeBlock(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  const fromLine = state.doc.lineAt(range.from);
  const toLine = state.doc.lineAt(range.to);
  const lines = state.doc.toString().split("\n");

  // 已在围栏代码块内：命令管"进代码块"，不管"出"——离开靠删围栏或光标操作
  if (isInsideFence(lines, fromLine.number - 1)) return false;

  const selected = state.sliceDoc(range.from, range.to);
  const { prefix, suffix } = codeBlockPadding(
    lines,
    fromLine.number - 1,
    range.from - fromLine.from,
    toLine.number - 1,
    range.to - toLine.from,
  );
  // 围栏语言：选区能识别出来就用识别结果，识别不出来（含空选区）一律 text——
  // 无语言围栏在一些渲染器里按容错处理不一致，text 永远是安全的"纯文本"声明
  const lang = detectLanguage(selected, selected.includes("\n")) ?? "text";
  const fence = `\`\`\`${lang}`;
  const text = `${prefix}${fence}\n${selected}\n\`\`\`${suffix}`;
  // 围栏开始（"```xxx\n"）之后、正文之前的位置
  const bodyFrom = range.from + prefix.length + fence.length + 1;

  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: bodyFrom, head: bodyFrom + selected.length },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

// ---------------------------------------------------------------- 标题

/**
 * 计算某一行应用「设置标题 N」后的新行文本与光标列（对齐 Obsidian 的同名命令）。
 *
 * - 行已是 N 级标题 → 取消标题（去掉 `#` 前缀）；
 * - 行是其他级别的标题 → 直接换级别（保留正文）；
 * - 行不是标题 → 前缀 `# `.repeat(N)。
 *
 * 返回 `null` 表示没有可做的变换。光标列按新文本收尾，尽量停在原字符上。
 */
export function headingToggleAt(
  lineText: string,
  level: number,
  headCol: number,
): { text: string; headCol: number } | null {
  // 只认「缩进 + # 1..6 个 + 空白或行尾」——`#标签` 这种行内标签不算标题，
  // 免得给它换级别时把标签文字改坏
  const match = /^(\s*)(#{1,6})(\s|$)/.exec(lineText);
  const hashes = "#".repeat(level);

  if (!match) {
    const text = `${hashes} ${lineText}`;
    // 光标挪到前缀之后；原光标在行首时也一样，方便接着打标题
    return { text, headCol: Math.max(headCol + level + 1, level + 1) };
  }

  const indent = match[1];
  const oldHashes = match[2];
  const after = lineText.slice(indent.length + oldHashes.length);
  const prefixLen = indent.length + level;

  if (oldHashes.length === level) {
    // 取消标题：去掉 `#` 前缀与其后的空白
    const text = indent + after.replace(/^\s+/, "");
    const removed = lineText.length - text.length;
    return { text, headCol: Math.max(headCol - removed, indent.length) };
  }

  // 换级别：保留缩进与正文，只替换井号
  const text = indent + hashes + after;
  const delta = level - oldHashes.length;
  return {
    text,
    headCol: Math.min(Math.max(headCol + delta, prefixLen + 1), text.length),
  };
}

/** 标题切换的编辑器入口：作用于光标所在行；围栏代码块内不动作。 */
export function toggleHeading(view: EditorView, level: number): boolean {
  const { state } = view;
  const range = state.selection.main;
  const line = state.doc.lineAt(range.head);
  const lines = state.doc.toString().split("\n");
  if (isInsideFence(lines, line.number - 1)) return false;

  const result = headingToggleAt(line.text, level, range.head - line.from);
  if (!result) return false;

  view.dispatch({
    changes: { from: line.from, to: line.to, insert: result.text },
    selection: { anchor: line.from + Math.min(result.headCol, result.text.length) },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/**
 * 「选区标题归一」的纯计算：给一行文本与目标级别，返回只替换井号串的编辑。
 * 与 headingToggleAt 的标题识别口径一致（`#标签` 不算标题）。
 */
function headingRebaseAt(
  lineText: string,
  newLevel: number,
): { from: number; to: number } | null {
  const match = /^(\s*)(#{1,6})(\s|$)/.exec(lineText);
  if (!match || match[2].length === newLevel) return null;
  return { from: match[1].length, to: match[1].length + match[2].length };
}

/**
 * 选区标题归一：把选区内**最高级**标题（# 最少）设为 N 级，其余标题按同一
 * 差值平移——层级关系原样保留，只是整体抬升/压到目标级别（6 级封顶钳住）。
 * 空选区时作用于全文；围栏代码块内的行不参与。没有标题或已是目标级别时不动。
 */
export function clampHeadings(view: EditorView, level: number): boolean {
  const { state } = view;
  const range = state.selection.main;
  const lines = state.doc.toString().split("\n");
  const fromNumber = range.empty ? 1 : state.doc.lineAt(range.from).number;
  const toNumber = range.empty ? state.doc.lines : state.doc.lineAt(range.to).number;

  const targets: { number: number; oldLevel: number }[] = [];
  for (let number = fromNumber; number <= toNumber; number += 1) {
    if (isInsideFence(lines, number - 1)) continue;
    const match = /^(\s*)(#{1,6})(\s|$)/.exec(state.doc.line(number).text);
    if (match) targets.push({ number, oldLevel: match[2].length });
  }
  if (targets.length === 0) return false;
  const minLevel = Math.min(...targets.map((target) => target.oldLevel));
  const delta = level - minLevel;
  if (delta === 0) return false;

  const changes: Array<{ from: number; to: number; insert: string }> = [];
  for (const { number, oldLevel } of targets) {
    // 平移后钳回 1..6：目标级别离两端太远时层级会并级，这是标题只有 6 级的物理上限
    const newLevel = Math.min(6, Math.max(1, oldLevel + delta));
    const line = state.doc.line(number);
    const span = headingRebaseAt(line.text, newLevel);
    if (!span) continue;
    changes.push({
      from: line.from + span.from,
      to: line.from + span.to,
      insert: "#".repeat(newLevel),
    });
  }
  if (changes.length === 0) return false;

  view.dispatch({ changes, scrollIntoView: true });
  view.focus();
  return true;
}

/**
 * 0.39.48（12-04 用户反馈「使用 ctrl+n 粘贴内容会出现这个」）：系统剪贴板
 * 文本带 CRLF，`navigator.clipboard.readText()` 拿到的 \r 直接进 CM 文档会
 * 被 specialChars 画成「CR」记号。原生 Ctrl+V 由 CM 自己规整，Mod-N 这条
 * 自写通道必须在插入前统一成 \n（clampHeadingText 内部按原 EOL 处理，不能
 * 指望它替我们改行尾）。
 */
export function normalizePastedNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * 文本级标题钳制（0.39.46「Ctrl+N 粘贴并规范标题」）：与 clampHeadings 同一
 * 口径，但作用于**一段还没插入的文本**——把文本内最高级标题设为 level 级，
 * 其余标题按同一差值平移（6 级封顶），围栏代码块内的行不参与。没有标题或
 * 已是目标级别时原样返回；保留原文换行风格（\r\n 原样拼回）。
 */
export function clampHeadingText(text: string, level: number): string {
  const target = Math.min(6, Math.max(1, Math.round(level)));
  const lines = text.split(/\r?\n/);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const headingLevels: number[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inBlock = !inBlock;
      continue;
    }
    if (inBlock) continue;
    const match = /^(\s*)(#{1,6})(\s|$)/.exec(line);
    if (match) headingLevels.push(match[2].length);
  }
  if (headingLevels.length === 0) return text;
  const delta = target - Math.min(...headingLevels);
  if (delta === 0) return text;

  inBlock = false;
  const out = lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inBlock = !inBlock;
      return line;
    }
    if (inBlock) return line;
    const match = /^(\s*)(#{1,6})(\s|$)/.exec(line);
    if (!match) return line;
    const newLevel = Math.min(6, Math.max(1, match[2].length + delta));
    return `${match[1]}${"#".repeat(newLevel)}${line.slice(match[1].length + match[2].length)}`;
  });
  return out.join(eol);
}

// ---------------------------------------------------------------- 列表

/** 列表项行：缩进 + 标记（`-`/`*`/`+` 或 `1.`/`1)`）+ 空白 + 内容。 */
const LIST_ITEM_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(.*)$/;
/** 任务列表勾选框（列表项内容开头的 `[ ]`/`[x]`）。 */
const TASK_BOX_RE = /^\[[ xX]\]([ \t]+|$)/;

export type ListKind = "bullet" | "ordered";

export interface ListMarkerInfo {
  indent: string;
  kind: ListKind;
  /** 标记总长（缩进之后、内容之前，含标记后空白）。 */
  markerLen: number;
  content: string;
}

/** 解析一行的列表标记；不是列表项返回 null。 */
export function listMarkerOf(lineText: string): ListMarkerInfo | null {
  const match = LIST_ITEM_RE.exec(lineText);
  if (!match) return null;
  const marker = match[2] ?? `${match[3]}${match[4]}`;
  return {
    indent: match[1],
    kind: match[2] !== undefined ? "bullet" : "ordered",
    markerLen: marker.length + match[5].length,
    content: match[6],
  };
}

/**
 * 对一行应用「切换列表」的变换（纯函数）。
 *
 * - `add`：非列表行加标记（保留原缩进）；已是另一种列表的换标记
 *   （`1. 内容` ↔ `- 内容`，任务勾选框原样保留）；
 * - `remove`：列表行摘掉标记；任务项连勾选框一起摘——标记与框是一体的，
 *   只留一个孤零零的 `[ ]` 反而像没删干净。
 * - 有序列表的 `add` 可传 `orderedMarker`（如 `"2. "`）：改写/新增的行用它，
 *   让多行选区写出递增序号、已有序号一并归一（渲染端按位置算号，源码也
 *   保持所见即所得）。
 *
 * 返回 `null` 表示此行没有可做的变换（非列表行删标记、已是目标类型且序号
 * 无需归一化等），调用方跳过。`spans` 是**行内局部坐标**的手术式改动段
 * （0.39.12）：调用方换算成文档坐标后逐段替换——绝不能整行替换，整行替换
 * 会把 CM 的位置映射全部吸到替换起点，显式光标永远落不准（用户实测光标
 * 跑到行首/「序号后第 1、2 字符中间」的根因）。
 */
export function listToggleLine(
  lineText: string,
  kind: ListKind,
  mode: "add" | "remove",
  orderedMarker?: string,
): {
  text: string;
  delta: number;
  /** 新文本里内容的起点（光标落点/钳制下沿）。 */
  contentStart: number;
  /** 行内局部坐标的替换段（from==to=纯插入）。 */
  spans: { from: number; to: number; insert: string }[];
} | null {
  const item = listMarkerOf(lineText);
  if (mode === "remove") {
    if (!item) return null;
    const indentEnd = item.indent.length;
    const markerEnd = indentEnd + item.markerLen;
    let content = item.content;
    const spans = [{ from: indentEnd, to: markerEnd, insert: "" }];
    if (item.kind === "bullet") {
      const box = TASK_BOX_RE.exec(content);
      if (box) {
        content = content.slice(box[0].length);
        // 勾选框紧挨在标记段之后（TASK_BOX_RE 锚定内容开头）
        spans.push({ from: markerEnd, to: markerEnd + box[0].length, insert: "" });
      }
    }
    const text = item.indent + content;
    return { text, delta: text.length - lineText.length, contentStart: indentEnd, spans };
  }
  const marker = orderedMarker ?? (kind === "bullet" ? "- " : "1. ");
  if (item) {
    const indentEnd = item.indent.length;
    if (item.kind === kind) {
      // 同类型：有序列表带序号归一时要改写（如全 1. 归一成 1. 2. 3.）
      if (!(kind === "ordered" && orderedMarker)) return null;
      const text = `${item.indent}${orderedMarker}${item.content}`;
      if (text === lineText) return null;
      return {
        text,
        delta: text.length - lineText.length,
        contentStart: indentEnd + orderedMarker.length,
        spans: [{ from: indentEnd, to: indentEnd + item.markerLen, insert: orderedMarker }],
      };
    }
    const text = `${item.indent}${marker}${item.content}`;
    return {
      text,
      delta: text.length - lineText.length,
      contentStart: indentEnd + marker.length,
      spans: [{ from: indentEnd, to: indentEnd + item.markerLen, insert: marker }],
    };
  }
  const indent = /^[ \t]*/.exec(lineText)?.[0] ?? "";
  const text = `${indent}${marker}${lineText.slice(indent.length)}`;
  return {
    text,
    delta: marker.length,
    contentStart: indent.length + marker.length,
    spans: [{ from: indent.length, to: indent.length, insert: marker }],
  };
}

/**
 * 「切换无序/有序列表」：作用于选区覆盖的**所有行**（选中多段一次设/去序号）。
 *
 * 方向自动：选区内每个非空行都已是目标类型的列表 → 整体取消；否则整体添加/换类型。
 * 与标题切换一样，围栏代码块内不动作。
 */
export function toggleList(view: EditorView, kind: ListKind): boolean {
  const { state } = view;
  const range = state.selection.main;
  const fromLine = state.doc.lineAt(range.from);
  const toLine = state.doc.lineAt(range.to);
  const lines = state.doc.toString().split("\n");
  if (isInsideFence(lines, fromLine.number - 1) || isInsideFence(lines, toLine.number - 1)) {
    return false;
  }

  const target = state.doc.lineAt(range.head);
  // 0.39.19：选区跨多行时加/去序号光标原地不动（显式 selection 不给，交给
  // CM 自然映射）；单行/空选区仍按 0.39.12 的规则定位
  const multiLine = fromLine.number !== toLine.number;
  const keepCursor = () => !(multiLine && !range.empty);
  const targets: { line: ReturnType<typeof state.doc.line>; text: string }[] = [];
  for (let number = fromLine.number; number <= toLine.number; number += 1) {
    const line = state.doc.line(number);
    targets.push({ line, text: line.text });
  }
  const nonEmpty = targets.filter(({ text }) => text.trim() !== "");
  // 空选区/选区全空行时只处理光标所在行；多行选区中的空行不插标记
  // （在选中的段落间留白是排版，不是列表项）
  const scope =
    nonEmpty.length > 0
      ? nonEmpty
      : [targets.find(({ line }) => line === target) ?? targets[0]];
  const allKind = scope.length > 0 && scope.every(({ text }) => listMarkerOf(text)?.kind === kind);
  const mode = allKind ? "remove" : "add";

  const changes: Array<{ from: number; to: number; insert: string }> = [];
  /** 显式光标：**新文档坐标**（CM 对 spec.selection 原样生效不做映射）。 */
  let headAnchor: number | null = null;
  // 有序 add：序号按位置递增。起始值取选区内第一个有序项的源码序号（4. 开头
  // 仍从 4 数起）；已有项也推进计数（占号），这样「1. a / b / c」会归一成
  // 「1. a / 2. b / 3. c」而不是跳号。
  let seq: number | null = null;
  /** 目标行之前所有改动行的净长度变化合计（把行内新坐标平移成新文档坐标）。 */
  let deltaBefore = 0;
  for (const { line, text } of scope) {
    const item = listMarkerOf(text);
    let orderedMarker: string | undefined;
    if (mode === "add" && kind === "ordered") {
      if (seq === null) {
        seq = item?.kind === "ordered" ? Number(/^\s*(\d{1,9})/.exec(text)?.[1] ?? 1) : 1;
      }
      orderedMarker = `${seq}. `;
      seq += 1;
    }
    const result = listToggleLine(text, kind, mode, orderedMarker);
    if (!result) continue;
    // 手术式改动：只动标记段。整行替换会把 CM 的位置映射全部吸到替换起点，
    // 光标怎么算都落不准（0.39.12 根因）
    for (const span of result.spans) {
      changes.push({ from: line.from + span.from, to: line.from + span.to, insert: span.insert });
    }
    if (line.number === target.number && keepCursor()) {
      // 光标规则（0.39.12 + 0.39.19）：
      // - **多行选区：光标原地不动**（0.39.19 用户反馈「选中多行文字…设置
      //   无需序号…正常应该是不移动光标」）——不给显式 selection，选区随
      //   内容自然平移，加/去序号都一样；
      // - 空选区添加：光标紧跟标记（0.39.12：不落到行首标记前）；
      // - 单行非空选区添加：光标落内容起点（0.39.12：不再卡在「序号后第 1、2
      //   字符中间」）；
      // - 其余（空选区/单行去序号）：CM 自然映射，原文本位置不动。
      const headCol = Math.max(range.head - line.from, 0);
      const base = line.from + deltaBefore;
      headAnchor = range.empty
        ? base + Math.min(Math.max(headCol + result.delta, result.contentStart), result.text.length)
        : base + result.contentStart;
    }
    deltaBefore += result.delta;
  }
  if (changes.length === 0) return false;

  view.dispatch({
    changes,
    selection: headAnchor === null ? undefined : { anchor: headAnchor },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/** 切换无序列表（`- `）的编辑器入口。 */
export function toggleBulletList(view: EditorView): boolean {
  return toggleList(view, "bullet");
}

/** 切换有序列表（`1. `）的编辑器入口。 */
export function toggleNumberList(view: EditorView): boolean {
  return toggleList(view, "ordered");
}

// ---------------------------------------------------------------- 松散列表回车（0.35.3）

/** 列表项的「头部」：缩进 + 标记 + 可选任务框（不含内容）。 */
export interface ListHead {
  indent: string;
  /** 标记本体：`-` / `*` / `+` / `12.` / `3)`。 */
  marker: string;
  /** 任务框原文（` [x]` 含前导空格）；无任务框是空串。 */
  task: string;
}

/**
 * 解析一行的列表头部；不是列表项返回 null（`-没有空格` 也不算）。
 * 与 listMarkerOf 的差别：空项（`- ` 标记后没内容）也认——回车接管需要它。
 */
export function listHeadOf(lineText: string): ListHead | null {
  const match = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+\[[xX ]\])?[ \t]+/.exec(lineText);
  if (!match) return null;
  return {
    indent: match[1],
    marker: match[3] !== undefined ? `${match[3]}${match[4]}` : match[2]!,
    task: match[5] ?? "",
  };
}

/**
 * 松散列表回车决策（0.35.3 用户反馈「当前序号和上一个序号中间空了一行及以上，
 * 回车时，会自动空一行生成一个序号」——lang-markdown 的续行会复制「空行 + 新
 * 序号」来维持松散列表，隔空行的序号列表越按越散）。
 *
 * 入参：`lineText` 是光标行全文；`prevLines` 是从紧邻上一行**向上**收集的行
 * 文本（调用方收集到遇到首个非空行为止，含那一行，到文档头自然截断）。
 * 接管条件：光标行是列表项、上方首个非空行是**同缩进**的列表项、两者之间隔
 * 了至少一个空行（=松散延续，正是内置命令会"维持松散"的场景）。
 *
 * 返回：
 * - `{ action: "exit", indent }`：松散延续的空项回车 → 删标记退出列表；
 * - `{ action: "continue", insert }`：非空项回车 → 紧凑续行，`insert` 是要
 *   插入的文本（`\n` + 缩进 + 下一标记 + 空格，有序号自动 +1，任务框新项未勾选）；
 * - null：不接管（紧凑列表/跨缩进/非列表），交给内置命令与既有空项退出逻辑。
 */
export function looseListEnterAt(
  lineText: string,
  prevLines: string[],
): { action: "exit"; indent: string } | { action: "continue"; insert: string } | null {
  const head = listHeadOf(lineText);
  if (!head) return null;
  let sawBlank = false;
  let sibling: ListHead | null = null;
  for (const text of prevLines) {
    if (text.trim() === "") {
      sawBlank = true;
      continue;
    }
    const prevHead = listHeadOf(text);
    if (prevHead && prevHead.indent === head.indent) sibling = prevHead;
    break;
  }
  if (!sibling || !sawBlank) return null;
  const rest = lineText
    .slice(head.indent.length + head.marker.length + head.task.length)
    .trim();
  if (rest === "") return { action: "exit", indent: head.indent };
  let marker = head.marker;
  const ordered = /^(\d+)([.)])$/.exec(head.marker);
  if (ordered) {
    marker = `${Math.min(parseInt(ordered[1], 10) + 1, 999999999)}${ordered[2]}`;
  }
  // 任务框的新项一律未勾选（`[x]` 上续行给 `[ ]`）
  const task = head.task ? " [ ]" : "";
  return { action: "continue", insert: `\n${head.indent}${marker}${task} ` };
}

// ---------------------------------------------------------------- 有序列表序号同步（0.40.4）

/** 有序列表的一个条目：源码里写的数字 + 按位置渲染的序号。 */
export interface OrderedListItem {
  /** ListMark 节点起止（`1.` 这种，含可能的前导空白）。 */
  markFrom: number;
  markTo: number;
  /** 源码数字区间（重排时**只改这段**，保留 `.` / `)` 分隔符）。 */
  digitsFrom: number;
  digitsTo: number;
  /** 源码数字。 */
  number: number;
  /** 按位置渲染的序号：列表起始值 + 前面 ListItem 的个数（与 OrderedMarkWidget 同口径）。 */
  rendered: number;
}

export interface OrderedListInfo {
  from: number;
  to: number;
  items: OrderedListItem[];
}

function orderedListInfoOf(state: EditorState, node: SyntaxNode): OrderedListInfo {
  const items: OrderedListItem[] = [];
  let start = 1;
  let index = 0;
  let first = true;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "ListItem") continue;
    const mark = child.getChild("ListMark");
    const text = mark ? state.sliceDoc(mark.from, mark.to) : "";
    const parsed = /^(\s*)(\d{1,9})([.)])/.exec(text);
    if (first) {
      first = false;
      if (parsed) start = Number(parsed[2]);
    }
    if (mark && parsed) {
      const digitsFrom = mark.from + parsed[1].length;
      items.push({
        markFrom: mark.from,
        markTo: mark.to,
        digitsFrom,
        digitsTo: digitsFrom + parsed[2].length,
        number: Number(parsed[2]),
        rendered: start + index,
      });
    }
    index += 1;
  }
  return { from: node.from, to: node.to, items };
}

/**
 * 光标/位置所在的有序列表，近的在前（嵌套列表 → 外层祖先列表）。
 *
 * 用语法树定位（`ensureSyntaxTree` 覆盖到 pos；解析超时又超出已解析范围时返回
 * 空数组，宁可不重排也不阻塞编辑/猜错列表）。注意用 `resolve` 而不是
 * `resolveInner`——增量重解析后 `resolveInner` 会返回错误节点（0.39.57 实锤）。
 */
export function orderedListsAt(state: EditorState, pos: number): OrderedListInfo[] {
  const limit = Math.min(state.doc.length, Math.max(0, pos));
  const parsed = ensureSyntaxTree(state, limit, 80);
  const tree = parsed ?? syntaxTree(state);
  if (!tree || tree.length < limit) return [];
  const lists: OrderedListInfo[] = [];
  const seen = new Set<SyntaxNode>();
  for (const side of [-1, 1] as const) {
    let node: SyntaxNode | null = tree.resolve(pos, side);
    while (node) {
      if (node.name === "OrderedList" && !seen.has(node)) {
        seen.add(node);
        lists.push(orderedListInfoOf(state, node));
      }
      node = node.parent;
    }
    if (lists.length > 0) break;
  }
  return lists;
}

/**
 * 把源码序号对齐到渲染序号的替换列表（只收不一致的条目）。
 *
 * `shiftAfter`：在该 ListMark 位置之后的条目序号整体 +1（回车插入新项后，
 * 后面的项渲染序号都会后移一位）。
 */
export function orderedListRenumberChanges(
  list: OrderedListInfo,
  options: { shiftAfter?: number } = {},
): { from: number; to: number; insert: string }[] {
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const item of list.items) {
    const expected =
      item.rendered +
      (options.shiftAfter !== undefined && item.markFrom > options.shiftAfter ? 1 : 0);
    if (expected > 999999999) continue;
    if (item.number !== expected) {
      changes.push({ from: item.digitsFrom, to: item.digitsTo, insert: String(expected) });
    }
  }
  return changes;
}

// ---------------------------------------------------------------- Tab 缩进

/** 行首是列表标记（有序 `1.` / 无序 `- * +`）；Tab 走整行缩进（列表降级）。 */
const LIST_ITEM_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])\s/;

/**
 * Tab（Obsidian 式）：光标处插入缩进单位；有选区时缩进所选行。
 *
 * 此前编辑器没有绑定裸 Tab，按键会按浏览器默认行为把焦点移出编辑器
 * （表现为"按 Tab 跳到别的控件"）。表格内的 Tab 仍由更早的键位处理。
 */
export function editorTab(view: EditorView): boolean {
  const ranges = view.state.selection.ranges;
  if (!ranges.every((range) => range.empty)) {
    return indentMore(view);
  }
  // 0.39.42 用户需求「光标所在序号按下 tab 键，自动将当前序号降级（类似
  // obsidian 的效果，有序序号相同处理）」：光标在列表项行内（有序/无序/任务
  // 同一口径）时，Tab 把**整行**缩进一级（嵌套子项），不再在光标处插缩进字符。
  if (ranges.every((range) => LIST_ITEM_LINE_RE.test(view.state.doc.lineAt(range.from).text))) {
    return indentMore(view);
  }
  // 空选区：在每个光标处插入缩进单位（replaceSelection 原生支持多光标）
  view.dispatch(view.state.replaceSelection(view.state.facet(indentUnit)), {
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/** Shift+Tab（Obsidian 式）：反缩进光标所在行 / 所选行。 */
export function editorShiftTab(view: EditorView): boolean {
  return indentLess(view);
}

// ---------------------------------------------------------------- 任务列表 / 粗体（移动端工具栏）

/**
 * 对一行应用「切换任务列表」的变换（纯函数，独立于 listToggleLine——任务框的
 * 语义差异足够大：bullet 带框算任务行、去框连 `-` 一起去、add 时框跟 `-` 一体）。
 * 返回 null 表示无变换可做。
 */
export function taskToggleLine(
  lineText: string,
  mode: "add" | "remove",
): {
  text: string;
  delta: number;
  /** 新文本里内容的起点（光标落点/钳制下沿）。 */
  contentStart: number;
  /** 行内局部坐标的替换段（from==to=纯插入），见 listToggleLine 的说明。 */
  spans: { from: number; to: number; insert: string }[];
} | null {
  const item = listMarkerOf(lineText);
  if (mode === "remove") {
    if (!item) return null;
    if (item.kind === "ordered") return null;
    const box = TASK_BOX_RE.exec(item.content);
    if (!box) return null; // 普通 bullet 不动（那是无序列表命令的领地）
    const indentEnd = item.indent.length;
    const markerEnd = indentEnd + item.markerLen;
    const text = item.indent + item.content.slice(box[0].length);
    return {
      text,
      delta: text.length - lineText.length,
      contentStart: indentEnd,
      spans: [
        { from: indentEnd, to: markerEnd, insert: "" },
        { from: markerEnd, to: markerEnd + box[0].length, insert: "" },
      ],
    };
  }
  // 已是任务行：无变换（调用方的 all-task 判定会走 remove）
  if (item && item.kind === "bullet" && TASK_BOX_RE.exec(item.content)) return null;
  if (item) {
    // 列表项换任务框：整段标记（含原序号/圆点+空白）换成 `- [ ] `
    if (item.content.trim() === "") return null;
    const indentEnd = item.indent.length;
    const text = `${item.indent}- [ ] ${item.content}`;
    return {
      text,
      delta: text.length - lineText.length,
      contentStart: indentEnd + 6,
      spans: [{ from: indentEnd, to: indentEnd + item.markerLen, insert: "- [ ] " }],
    };
  }
  // 普通行：只在首个非空白字符前插 `- [ ] `（手术式，尾部空白原样保留）
  const leading = /^[ \t]*/.exec(lineText)?.[0] ?? "";
  const body = lineText.slice(leading.length);
  if (body.trim() === "") return null; // 空行不插标记（与列表命令同一取舍）
  const text = `${leading}- [ ] ${body}`;
  return {
    text,
    delta: 6,
    contentStart: leading.length + 6,
    spans: [{ from: leading.length, to: leading.length, insert: "- [ ] " }],
  };
}

/** 切换任务列表（`- [ ] `）的编辑器入口：选区全部是任务行时移除，否则添加。 */
export function toggleTaskList(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  const fromLine = state.doc.lineAt(range.from);
  const toLine = state.doc.lineAt(range.to);
  const lines = state.doc.toString().split("\n");
  if (isInsideFence(lines, fromLine.number - 1) || isInsideFence(lines, toLine.number - 1)) {
    return false;
  }
  const targets: { line: ReturnType<typeof state.doc.line>; text: string }[] = [];
  for (let number = fromLine.number; number <= toLine.number; number += 1) {
    const line = state.doc.line(number);
    targets.push({ line, text: line.text });
  }
  const nonEmpty = targets.filter(({ text }) => text.trim() !== "");
  const target = state.doc.lineAt(range.head);
  const scope =
    nonEmpty.length > 0
      ? nonEmpty
      : [targets.find(({ line }) => line === target) ?? targets[0]];
  const isTaskLine = (text: string) => {
    const item = listMarkerOf(text);
    return item?.kind === "bullet" && TASK_BOX_RE.exec(item.content) !== null;
  };
  const mode = scope.length > 0 && scope.every(({ text }) => isTaskLine(text)) ? "remove" : "add";
  // 0.39.19：多行选区加/去复选框光标原地不动（同 toggleList 的新规则）
  const taskMultiLine = fromLine.number !== toLine.number;
  const taskKeepCursor = () => !(taskMultiLine && !range.empty);

  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let headAnchor: number | null = null; // 新文档坐标（显式 selection 原样生效，不做映射）
  let deltaBefore = 0; // 目标行之前改动行的净长度变化（同 toggleList）
  for (const { line, text } of scope) {
    const result = taskToggleLine(text, mode);
    if (!result) continue;
    // 手术式改动 + 显式光标：与 toggleList 同一套 0.39.12 规则
    for (const span of result.spans) {
      changes.push({ from: line.from + span.from, to: line.from + span.to, insert: span.insert });
    }
    if (line.number === target.number && taskKeepCursor()) {
      // 光标规则同 toggleList（0.39.12 显式 selection 按新文档坐标给；
      // 0.39.19 多行选区不移动）
      const headCol = Math.max(range.head - line.from, 0);
      const base = line.from + deltaBefore;
      headAnchor = range.empty
        ? base + Math.min(Math.max(headCol + result.delta, result.contentStart), result.text.length)
        : base + result.contentStart;
    }
    deltaBefore += result.delta;
  }
  if (changes.length === 0) return false;
  view.dispatch({
    changes,
    selection: headAnchor === null ? undefined : { anchor: headAnchor },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/**
 * 包裹/取消选区的成对标记（`**粗体**` 等）。行为对齐 autoPairs 的选中包裹语义：
 * 有选区时包裹，选区恰被同款标记包裹时取消包裹；无选区时在光标处插入一对并居中。
 */
export function wrapSelection(view: EditorView, marker: string): boolean {
  const { state } = view;
  const range = state.selection.main;
  const selected = state.sliceDoc(range.from, range.to);
  const len = marker.length;
  if (selected.length >= len * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(len, -len);
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: inner },
      selection: { anchor: range.from, head: range.from + inner.length },
      scrollIntoView: true,
    });
    view.focus();
    return true;
  }
  const text = `${marker}${selected}${marker}`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: range.empty
      ? { anchor: range.from + len }
      : { anchor: range.from + len, head: range.from + len + selected.length },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/** 切换粗体（`**`）。 */
export function toggleBold(view: EditorView): boolean {
  return wrapSelection(view, "**");
}

// ---------------------------------------------------------------- 内部链接

/**
 * wiki 链接里「该还原成哪段纯文本」：显示文本——有别名取别名，别名空取目标。
 * 取消链接时把用户看到过的文字留下来（与行内代码取消=保留 code 同一原则），
 * `[[目标|别名]]` 整段剥括号只会剩 "目标|别名" 的杂交串，不是任何人要的。
 */
function wikiDisplayTextOf(inner: string): string {
  const pipe = inner.indexOf("|");
  if (pipe < 0) return inner;
  return inner.slice(pipe + 1) || inner.slice(0, pipe);
}

/**
 * 计算内部链接（wiki 语法 `[[目标|别名]]`）切换在**一行文本内**的动作。
 *
 * 三段判定与 {@link inlineCodeToggleAt} 同构：
 * 1. 选区自带括号（含 `![[` 嵌入形态）→ 取消；
 * 2. 选区/光标落在同一对括号里（中间不许再出现括号，跨了别的链接宁可不当
 *    它存在）→ 取消那一对（`!` 一起剥）；
 * 3. 其余 → 包裹。
 */
export function wikiLinkToggleAt(
  lineText: string,
  fromCol: number,
  toCol: number,
): { remove: [number, number]; text: string } | { wrap: [number, number] } | null {
  const selected = lineText.slice(fromCol, toCol);
  // 1) 选区自带括号
  if (selected.length >= 4 && selected.endsWith("]]")) {
    const head = selected.startsWith("![[") ? 3 : selected.startsWith("[[") ? 2 : 0;
    if (head > 0) {
      const inner = selected.slice(head, -2);
      if (!inner.includes("[[") && !inner.includes("]]")) {
        return { remove: [fromCol, toCol], text: wikiDisplayTextOf(inner) };
      }
    }
  }

  // 2) 选区/光标所在的一对括号
  const leftAt = fromCol > 0 ? lineText.lastIndexOf("[[", fromCol - 1) : -1;
  const rightAt = lineText.indexOf("]]", toCol);
  if (leftAt >= 0 && rightAt > leftAt) {
    const inner = lineText.slice(leftAt + 2, rightAt);
    if (!inner.includes("[[") && !inner.includes("]]") && fromCol >= leftAt + 2 && toCol <= rightAt) {
      const embed = leftAt > 0 && lineText[leftAt - 1] === "!";
      return { remove: [embed ? leftAt - 1 : leftAt, rightAt + 2], text: wikiDisplayTextOf(inner) };
    }
  }

  // 3) 包裹。选区里已有链接语法的不包（会拆出错误的边界）。
  if (selected.includes("[[") || selected.includes("]]")) return null;
  return { wrap: [fromCol, toCol] };
}

/**
 * 内部链接切换（0.35.1 用户反馈「快捷添加链接的快捷键」）：
 *
 * - 选区/光标已在链接里 → 取消，还原显示文本（{@link wikiLinkToggleAt}）；
 * - 空选区 → 插入 `[[]]`，光标落中间；
 * - 非空选区按内容分流（Obsidian Ctrl+K「选区=显示文字、光标进目标位」同思路）：
 *   选区恰好是库内笔记名（noteIndex 能按名解析）或含 `/` 的路径 → 当**目标**，
 *   包成 `[[文本]]`、光标贴文本末尾便于续打补全；
 *   否则当**别名**，包成 `[[|文本]]`、光标停在前面的目标槽位——正是
 *   `[[长笔记名.md|(10.28)]]` 这种「短别名 + 长目标」的书写顺序，打完目标即可。
 *
 * 跨行选区没法包（wiki 语法单行）返回 false，由调用方提示。
 */
export function toggleWikiLink(
  view: EditorView,
  noteIndex: { has(name: string): boolean },
): boolean {
  const { state } = view;
  const range = state.selection.main;
  const line = state.doc.lineAt(range.from);
  // 行内链接不跨行：跨行选区直接不做（调用方给提示）
  if (state.doc.lineAt(range.to).number !== line.number) return false;
  const action = wikiLinkToggleAt(line.text, range.from - line.from, range.to - line.from);
  if (!action) return false;

  if ("remove" in action) {
    const [a, b] = action.remove;
    view.dispatch({
      changes: { from: line.from + a, to: line.from + b, insert: action.text },
      selection: { anchor: line.from + a },
      scrollIntoView: true,
    });
    view.focus();
    return true;
  }

  const [a, b] = action.wrap;
  const selected = line.text.slice(a, b);
  // 目标判定与 resolveWikiRelative 的索引通道同口径：纯名字查索引，含 / 按路径
  const asTarget =
    range.empty || selected.includes("/") || noteIndex.has(selected.trim().toLowerCase());
  const insert = asTarget ? `[[${selected}]]` : `[[|${selected}]]`;
  const targetSlot = line.from + a + 2;
  view.dispatch({
    changes: { from: line.from + a, to: line.from + b, insert },
    selection: { anchor: asTarget && !range.empty ? targetSlot + selected.length : targetSlot },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/**
 * 光标处的代码内容（0.21 用户反馈：快捷复制行内代码/代码块）。
 *
 * 从语法树反查：落在 InlineCode 里 → 剥反引号的内文；落在 FencedCode 里 →
 * 去掉首尾围栏行的代码体。都没有返回 null（调用方提示"光标不在代码里"）。
 * 实时/源码两种模式通用（装饰只影响显示，语法树不变）。
 */
export function codeAtCursor(state: EditorState): { text: string; kind: "inline" | "block" } | null {
  const pos = state.selection.main.head;
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
  while (node) {
    if (node.name === "InlineCode") {
      const code = state.doc
        .sliceString(node.from, node.to)
        .replace(/^`+/, "")
        .replace(/`+$/, "");
      return code ? { text: code, kind: "inline" } : null;
    }
    if (node.name === "FencedCode") {
      const lines = state.doc.sliceString(node.from, node.to).split("\n");
      // 首行是围栏开头（可能带 ```lang），末行是收口围栏；未收口的块最后没有围栏
      const closed = /^\s*`+\s*$/.test(lines[lines.length - 1] ?? "");
      const body = lines.slice(1, closed ? lines.length - 1 : undefined).join("\n");
      return body ? { text: body, kind: "block" } : null;
    }
    node = node.parent;
  }
  return null;
}

// ---------------------------------------------------------------- 三击选行不吞换行（0.39.29）

/**
 * 三击选行的「吞换行」钳制（0.39.29 用户反馈「双击代码块中的行，选中整行
 * 内容，发现会多出一个换行，这就是导致光标移动到下面一行开头位置的原因」）。
 *
 * CM6 对多击（click detail≥3，单击+双击连着点也会走到）的选行是 `from=行首、
 * to=line.to`，且 **`to == line.to` 时 to++ 把行尾换行也选进选区**
 * （@codemirror/view 的 rangeForClick 三击分支）——随后粘贴/输入落在下一行
 * 行首，代码行整行复制再粘贴时尤其烦。这里识别「恰好=整行+一个换行」的
 * 选区形状，返回掐掉换行的区间；其它形状（拖选、跨行、wrapped 视觉行片段）
 * 一律不动。纯 doc 判断，可在 Node 里断言。
 */
export function clampLineBreakSelection(
  doc: { lineAt(pos: number): { from: number; to: number } ; length: number },
  from: number,
  to: number,
): { from: number; to: number } | null {
  if (to <= from) return null;
  const line = doc.lineAt(from);
  if (from !== line.from) return null;
  // 恰好多吃一个行尾换行才钳（to 落在下一行行首；文档末行没有换行可吞）
  if (line.to + 1 !== to || to >= doc.length) return null;
  return { from, to: line.to };
}

/** 三击不接管的目标：表格单元格（contenteditable 自管选区）、浮层与代码块头部按钮。 */
const TRIPLE_CLICK_SKIP = ".cm-lp-tablewrap, .cm-lp-mermaid, .cm-tooltip, .cm-lp-codehead";

/**
 * 编辑器入口：三击（多击）选中整行时**不含行尾换行**。
 *
 * 0.39.32 用户反馈「选中序号内容整行时，光标会跳转到下一行开头位置」——
 * 0.39.29 的同款钳制只挂了围栏代码块，普通正文/列表行同样会吞掉行尾换行
 * 让光标落到下一行行首。这里去掉围栏门槛，全文档接管；表格单元格/浮层里
 * 有各自的交互宿主，不接管。返回 true 表示已接管（拦住 CM6 原生 mouseSelection）。
 */
export function lineTripleClick(view: EditorView, event: MouseEvent): boolean {
  if (event.button !== 0 || event.detail < 3) return false;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.(TRIPLE_CLICK_SKIP)) return false;
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (pos == null) return false;
  const line = view.state.doc.lineAt(pos);
  event.preventDefault();
  view.dispatch({
    selection: EditorSelection.range(line.from, line.to),
    userEvent: "select.pointer",
  });
  view.focus();
  return true;
}
