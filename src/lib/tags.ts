/**
 * 笔记标签：纯文本层面的解析与增删。
 *
 * 标签的存储格式就是正文里的 `#标签`（Obsidian 兼容）：不引入 frontmatter，
 * 文件保持纯 Markdown，同步/外部编辑器都不需要特殊理解。
 * 「笔记的标签行」约定为**第 3 行**——第 1 行是标题、第 2 行可能是日记天气，
 * 标签行紧跟其后，新建笔记的自动「待整理」标签也落在这条线上。
 */

import { findTags } from "./inlineSyntax.ts";

/**
 * 代码区间的偏移范围：围栏代码块 + 行内代码（0.28 用户反馈：代码块里的
 * `#文件识别内容` 被当成标签，标签面板里多出一堆代码片段）。
 *
 * 标签是正文语义，代码里的 `#` 是字符。索引、添加、删除、重命名共用这一份
 * 判定——索引里能看到的标签，删除/重命名才动得到，反之亦然。
 *
 * 只处理围栏（``` / ~~~）与反引号行内代码：缩进代码块与列表缩进在文本层面
 * 无法可靠区分，宁可把缩进里的 `#` 当标签，也不误杀正常的列表内容。
 */
export function codeExcludedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const lines = text.split("\n");
  let offset = 0;
  let fence: { char: string; length: number; start: number } | null = null;
  for (const line of lines) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        fence = { char: open[1][0], length: open[1].length, start: offset };
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        ranges.push([fence.start, offset + line.length]);
        fence = null;
      }
    }
    offset += line.length + 1;
  }
  if (fence) ranges.push([fence.start, text.length]);

  // 行内代码：成对的反引号（长度相同的开闭串），可以跨行。
  // 围栏代码块内部已整段排除，这里只在围栏之外找。
  const outside = (index: number) =>
    ranges.every(([from, to]) => index < from || index >= to);
  let cursor = 0;
  while (cursor < text.length) {
    if (!outside(cursor)) {
      const covering = ranges.find(([from, to]) => cursor >= from && cursor < to);
      cursor = covering ? covering[1] : cursor + 1;
      continue;
    }
    const open = text.indexOf("`", cursor);
    if (open < 0) break;
    let openEnd = open;
    while (text[openEnd] === "`") openEnd += 1;
    const length = openEnd - open;
    let scan = openEnd;
    let closed = -1;
    while (scan < text.length) {
      const next = text.indexOf("`", scan);
      if (next < 0) break;
      let runEnd = next;
      while (text[runEnd] === "`") runEnd += 1;
      if (runEnd - next === length && outside(next)) {
        closed = runEnd;
        break;
      }
      scan = runEnd;
    }
    if (closed >= 0) {
      ranges.push([open, closed]);
      cursor = closed;
    } else {
      cursor = openEnd;
    }
  }
  return ranges;
}

/**
 * 正文里的标签（跳过代码块与行内代码），按出现顺序去重。
 *
 * `headLines > 0` 时只扫文件顶部这么多行（0.39.51，12-08 用户需求「只扫描文件
 * 顶部几行中定义的标签，如果全文扫描的话，会将文件中的不相关的内容当作标签」）。
 * 调用方负责传设置值；标签增删等内部操作仍按全文（默认 0），避免漏判已存在的标签。
 */
export function noteTags(text: string, headLines = 0): string[] {
  let source = text;
  if (headLines > 0) {
    let offset = 0;
    for (let line = 0; line < headLines; line += 1) {
      const next = text.indexOf("\n", offset);
      if (next < 0) {
        offset = text.length;
        break;
      }
      offset = next + 1;
    }
    source = text.slice(0, offset);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of findTags(source, 0, codeExcludedRanges(source))) {
    if (!seen.has(item.name)) {
      seen.add(item.name);
      out.push(item.name);
    }
  }
  return out;
}

/** 规范化用户输入：去掉 # 与首尾空白；保留中文/字母/数字/下划线/连字符/斜杠。 */
export function normalizeTagName(input: string): string | null {
  const name = input.trim().replace(/^#+/, "").trim();
  // 0.39.28 首字符放宽到数字（工单号类纯数字标签，用户实锤 #127736 解析不出）
  return /^[\p{L}\p{N}_][\p{L}\p{N}_/-]*$/u.test(name) ? name : null;
}

/** 一行去掉首尾空白后是否只由标签序列构成（即「标签行」）。 */
export function isTagLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  const rest = trimmed
    .replace(/(^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_/-]*/gu, "")
    // 尾部孤立的裸 `#`（用户手滑留下的尾巴，0.39.28 实锤 `#127736 #`）不算非标签内容，
    // 否则标签行判定为假，后续加标签会错位插行
    .replace(/(^|\s)#$/, "$1");
  return rest.trim() === "";
}

export interface TagEdit {
  /** 插入/删除位置（文档偏移）。 */
  at: number;
  /** 插入内容（删除时为空串）。 */
  insert: string;
  /** 删除区间的终点（插入时等于 at）。 */
  to: number;
}

/**
 * 计算添加标签的编辑：标签行固定放第 3 行（标题/天气之后），已是标签行就并入
 * 行尾，否则在那一行新起一条；有 frontmatter 时顺延到闭合 `---` 之后。
 * 文本里已有同名标签时返回 null（不动文档）。
 */
export function tagAddEdit(text: string, tag: string, lineBreak: string): TagEdit | null {
  if (noteTags(text).includes(tag)) return null;
  // 结构分析按 \n（doc.toString() 的口径）；lineBreak 只用于要插入的分隔符
  const lines = text.split("\n");
  // 标签行落点：默认索引 2（第 3 行）；有 frontmatter 则挪到其闭合 --- 的下一行
  let index = 2;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i]?.trim() === "---") {
        index = i + 1;
        break;
      }
    }
  }
  // 落点已是标签行：并入行尾
  if (lines[index] !== undefined && isTagLine(lines[index])) {
    const at = lines.slice(0, index + 1).join("\n").length;
    return { at, insert: ` #${tag}`, to: at };
  }
  // 落点在文档内：在该行位置插入一条标签行（带尾随换行，把原行顶下去）
  if (index < lines.length) {
    const at = lines.slice(0, index).join("\n").length + (index > 0 ? 1 : 0);
    return { at, insert: `#${tag}${lineBreak}`, to: at };
  }
  // 落点越界（文档行数不足）：按行数**补空行**把标签顶到约定的行上（0.39.3
  // 用户反馈「文件第二行没内容时，第一个标签落到第二行」——「标题 + 尾随空行」
  // 两行的文件旧逻辑直接追加文末，标签接在空行上=第 2 行）。空文档例外：
  // 不造前导空行，标签放第 1 行。
  const at = text.length;
  if (text.length === 0) {
    return { at, insert: `#${tag}`, to: at };
  }
  // 缺几个行边界就补几个换行：文本以换行结尾时末行是空行（已占一行），不以
  // 换行结尾时第一个换行同时把末行收口——两种情况需要的换行数相同
  const breaks = index + 1 - lines.length;
  return { at, insert: `${lineBreak.repeat(breaks)}#${tag}`, to: at };
}

/**
 * 计算移除标签的编辑：删掉第一个 `#标签`（连同前面贴着的单个空格）。
 * 删空了文末标签行时把整行收掉，不留一条空尾巴。
 */
export function tagRemoveEdit(text: string, tag: string): TagEdit | null {
  const span = findTags(text, 0, codeExcludedRanges(text)).find((item) => item.name === tag);
  if (!span) return null;
  let from = span.from;
  let to = span.to;
  if (from > 0 && text[from - 1] === " " && (from < 2 || /[\p{L}\p{N}_/-]/u.test(text[from - 2]))) {
    from -= 1;
  } else {
    // 删的是行内首个标签：吃掉后面贴着的空格，避免留下 " #b" 的行首空格
    const lineStart = text.lastIndexOf("\n", from - 1) + 1;
    if (from === lineStart && to < text.length && text[to] === " ") to += 1;
  }
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  const lineEndIndex = text.indexOf("\n", span.to);
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  const line = text.slice(lineStart, lineEnd);
  // 整行只剩这个标签（考虑首行无前导换行的情形）→ 连行带换行一起删
  if (isTagLine(line) && line.replace(/(^|\s)#[\p{L}\p{N}_][\p{L}\p{N}_/-]*/gu, "").trim() === "") {
    const only = noteTags(line);
    if (only.length === 1 && only[0] === tag && lineEnd < text.length) {
      // 整行收掉；这同时是文档最后一行时，连前面的换行一起吃掉，避免留空尾巴
      if (lineEnd + 1 >= text.length && lineStart > 0 && text[lineStart - 1] === "\n") {
        return { at: lineStart - 1, insert: "", to: lineEnd + 1 };
      }
      return { at: lineStart, insert: "", to: lineEnd + 1 };
    }
  }
  return { at: from, insert: "", to };
}

/**
 * 计算重命名标签的编辑集：把全文里 `#from` 的每一次出现替换成 `#to`（0.27
 * 标签列表重命名用）。span 来自与索引同一个扫描器（findTags），因此「索引里
 * 数到的」与「重命名改到的」严格一致——代码块/行内代码里的 `#` 是否算标签，
 * 两边同一条判定。编辑按出现顺序升序；应用到文档时多区间一次提交（一步撤销）。
 */
export function tagRenameEdits(text: string, from: string, to: string): TagEdit[] {
  if (from === to) return [];
  return findTags(text, 0, codeExcludedRanges(text))
    .filter((item) => item.name === from)
    .map((item) => ({ at: item.from, insert: `#${to}`, to: item.to }));
}
