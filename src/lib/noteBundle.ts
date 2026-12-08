/**
 * 笔记附件整理与打包导出（0.39.50，12-07 用户需求）。
 *
 * 两件事共用一套「引用扫描」：
 * 1. 右键「整理附件到附件目录」：把笔记里引用的图片/文件移进库内附件目录
 *    （`pastedImageFolder`，与日记贴图同一个目录），并改写正文里的引用；
 * 2. 右键「导出 Markdown 压缩包」：md + 引用到的图片/附件打成 zip。
 *
 * 扫描是**纯函数**（不碰 DOM/文件系统），解析结果由调用方按仓库实际文件列表
 * 过滤——这样单元测试能覆盖围栏、行内代码、<> 包裹、URL 编码等边界。
 *
 * 只认 Markdown 行内写法与 Obsidian wiki 写法：
 * - `![alt](图片和附件/image%201.png)` / `[文件.pdf](files/a.pdf)`
 * - `![[attachments/a.png]]` / `[[x.pdf]]`
 * 围栏代码块与行内代码里的「引用」不算（那是示例文本，移动会误伤）。
 */

import { isMarkdownPath } from "./fileTypes.ts";
import {
  IMAGE_EXT,
  localAbsolutePath,
  REMOTE_SCHEME,
  resolveResourceRelative,
  resolveWikiRelative,
  type LivePreviewContext,
} from "./paths.ts";

/** 扫描出的原始引用（未解析成仓库路径）。 */
export interface RawNoteRef {
  kind: "md-image" | "md-link" | "wiki-embed" | "wiki-link";
  /** 引用目标在正文中的区间（md 含 `<>` 包裹；wiki 只含路径部分，不含 #标题/|别名）。 */
  start: number;
  end: number;
  /** 整个引用语法的区间（wiki 含 `![[…]]` 与别名；导出转标准 Markdown 时整体替换）。 */
  fullStart: number;
  fullEnd: number;
  /** 目标原文（md 去掉 `<>`；wiki 去掉 `#`/`|` 后缀）。 */
  target: string;
  /** md 目标是否被 `<>` 包裹。 */
  wrapped: boolean;
  /** wiki 的 `|别名`（导出时作为链接文字/图片 alt）。 */
  alias?: string;
}

/** 已解析出仓库相对路径的附件引用。 */
export interface NoteAttachmentRef extends RawNoteRef {
  /** 仓库内相对路径（`/` 分隔）。 */
  source: string;
}

/** 一处目标文本的替换。 */
export interface RefEdit {
  start: number;
  end: number;
  text: string;
}

/** 行内代码区间（反引号成对，允许 ` `` ` 多反引号）。 */
function inlineCodeRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /(`+)([\s\S]*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line))) {
    ranges.push([match.index, match.index + match[0].length]);
    // 空串/零宽匹配保护（理论上不会发生，避免死循环）
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return ranges;
}

function inRanges(index: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** 逐行回调；跳过围栏代码块（``` / ~~~，闭合要求同字符且不短于开围栏）。 */
function eachContentLine(
  content: string,
  visit: (line: string, offset: number) => void,
): void {
  let offset = 0;
  let fence: { char: string; len: number } | null = null;
  for (const line of content.split("\n")) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len) {
        fence = null;
      }
      offset += line.length + 1;
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
      offset += line.length + 1;
      continue;
    }
    visit(line, offset);
    offset += line.length + 1;
  }
}

/**
 * 扫描正文里的附件引用（语法层，不判断文件是否存在）。
 *
 * 结果按出现顺序返回；同一处文本只会命中一种写法。
 */
export function scanNoteRefs(content: string): RawNoteRef[] {
  const refs: RawNoteRef[] = [];
  eachContentLine(content, (line, offset) => {
    const code = inlineCodeRanges(line);

    // wiki：![[路径#标题|别名]] / [[路径]]
    const wikiRe = /(!?)\[\[([^\]\n]+)\]\]/g;
    let wiki: RegExpExecArray | null;
    while ((wiki = wikiRe.exec(line))) {
      if (inRanges(wiki.index, code)) continue;
      const inner = wiki[2];
      // 路径部分截止到第一个 # 或 |
      const cut = inner.search(/[|#]/);
      const rawPart = cut < 0 ? inner : inner.slice(0, cut);
      const pathPart = rawPart.trim();
      if (!pathPart) continue;
      const innerStart = offset + wiki.index + (wiki[1] ? 3 : 2);
      // 前导空格不算目标（区间只包住路径本身）
      const lead = rawPart.length - rawPart.trimStart().length;
      const fullStart = offset + wiki.index;
      const pipe = inner.indexOf("|");
      refs.push({
        kind: wiki[1] ? "wiki-embed" : "wiki-link",
        start: innerStart + lead,
        end: innerStart + lead + pathPart.length,
        fullStart,
        fullEnd: fullStart + wiki[0].length,
        target: pathPart,
        wrapped: false,
        alias: pipe >= 0 ? inner.slice(pipe + 1).trim() : undefined,
      });
    }

    // Markdown 行内链接/图片：![alt](dest "title") / [text] (dest)
    // （0.39.32 起允许 ] 与 ( 之间有空格；<> 包裹的目标里允许括号，不能用
    //   一个正则吃到 `)`，这里拆成「找头部 + 手扫目标」两步）
    const mdHead = /(!?)\[([^\]\n]*)\][ \t]*\(/g;
    let md: RegExpExecArray | null;
    while ((md = mdHead.exec(line))) {
      if (inRanges(md.index, code)) continue;
      let cursor = md.index + md[0].length;
      while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
      if (line[cursor] === "<") {
        const close = line.indexOf(">", cursor + 1);
        if (close < 0) continue;
        const target = line.slice(cursor + 1, close);
        if (!target) continue;
        refs.push({
          kind: md[1] ? "md-image" : "md-link",
          start: offset + cursor,
          end: offset + close + 1,
          fullStart: offset + cursor,
          fullEnd: offset + close + 1,
          target,
          wrapped: true,
        });
        mdHead.lastIndex = close + 1;
        continue;
      }
      const close = line.indexOf(")", cursor);
      if (close < 0) continue;
      const inner = line.slice(cursor, close);
      // 去首尾空白；空白之后是可选 title，不参与替换
      const trimmed = inner.trim();
      if (!trimmed) continue;
      const target = trimmed.split(/\s/)[0];
      if (!target) continue;
      const lead = inner.length - inner.trimStart().length;
      refs.push({
        kind: md[1] ? "md-image" : "md-link",
        start: offset + cursor + lead,
        end: offset + cursor + lead + target.length,
        fullStart: offset + cursor + lead,
        fullEnd: offset + cursor + lead + target.length,
        target,
        wrapped: false,
      });
      mdHead.lastIndex = close + 1;
    }
  });
  return refs;
}

/**
 * 扫描并解析出**真实存在的附件**（笔记 / 目录 / 远程地址都不算）。
 *
 * `isFile` 由调用方给（App 里是仓库 entries 的文件集合）。
 */
export function collectNoteAttachments(
  content: string,
  notePath: string,
  ctx: LivePreviewContext,
  isFile: (path: string) => boolean,
): NoteAttachmentRef[] {
  const localCtx: LivePreviewContext = { ...ctx, notePath };
  const out: NoteAttachmentRef[] = [];
  for (const ref of scanNoteRefs(content)) {
    const target = ref.target.trim();
    if (!target) continue;
    if (REMOTE_SCHEME.test(target)) continue;
    if (localAbsolutePath(target)) continue;
    const relative =
      ref.kind === "wiki-embed" || ref.kind === "wiki-link"
        ? resolveWikiRelative(localCtx, target)
        : resolveResourceRelative(localCtx, target);
    if (!relative) continue;
    if (relative === notePath) continue;
    if (isMarkdownPath(relative)) continue;
    if (!isFile(relative)) continue;
    out.push({ ...ref, target, source: relative });
  }
  return out;
}

/** 附件目录归一化（用户可能填反斜杠/首尾斜杠）。 */
export function normalizeAttachmentFolder(folder: string): string {
  return folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/** 是否已经在附件目录里（空目录 = 仓库根）。 */
export function isInsideAttachmentFolder(path: string, folder: string): boolean {
  return folder ? path.startsWith(`${folder}/`) : !path.includes("/");
}

/** 需要移动的附件（去重、保持首次引用顺序；已在附件目录的跳过）。 */
export function attachmentsToMove(refs: NoteAttachmentRef[], folder: string): string[] {
  const clean = normalizeAttachmentFolder(folder);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of refs) {
    if (seen.has(ref.source)) continue;
    seen.add(ref.source);
    if (isInsideAttachmentFolder(ref.source, clean)) continue;
    out.push(ref.source);
  }
  return out;
}

export function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** 仓库相对目标路径 → 从「笔记所在目录」出发的相对路径（`../` 回退）。 */
export function relativeVaultPath(notePath: string, targetPath: string): string {
  const from = folderOf(notePath) ? folderOf(notePath).split("/") : [];
  const to = targetPath.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) {
    common += 1;
  }
  const up = new Array(from.length - common).fill("..");
  return [...up, ...to.slice(common)].join("/");
}

/**
 * Markdown 链接目标的编码：空格/`#`/`?`/`%` 转义，含括号时用 `<>` 包裹。
 *
 * 与库里已有写法一致（Obsidian 也是 `%20` + `<>`），Live Preview 侧走
 * `safeDecode` 还原，中文段保持原样可读。
 */
export function formatMarkdownDest(relative: string): string {
  const encoded = relative
    .split("/")
    .map((segment) =>
      segment
        .replace(/%/g, "%25")
        .replace(/ /g, "%20")
        .replace(/#/g, "%23")
        .replace(/\?/g, "%3F"),
    )
    .join("/");
  return /[()<>]/.test(encoded) ? `<${encoded}>` : encoded;
}

/** 整理附件时改写引用：md 改成相对新位置的路径，wiki 用新文件名（Obsidian 按名解析）。 */
export function buildMovedRefEdits(
  refs: NoteAttachmentRef[],
  moved: Map<string, string>,
  notePath: string,
): RefEdit[] {
  const edits: RefEdit[] = [];
  for (const ref of refs) {
    const next = moved.get(ref.source);
    if (!next) continue;
    const text =
      ref.kind === "wiki-embed" || ref.kind === "wiki-link"
        ? baseNameOf(next)
        : formatMarkdownDest(relativeVaultPath(notePath, next));
    edits.push({ start: ref.start, end: ref.end, text });
  }
  return edits;
}

/**
 * 给导出的附件分配包内唯一文件名（`attachments/原名.png`，重名加序号）。
 * 返回 原仓库路径 → 文件名。
 */
export function bundleAttachmentNames(sources: string[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const source of sources) {
    const base = baseNameOf(source) || "附件";
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let name = base;
    let index = 2;
    while (used.has(name.toLowerCase())) {
      name = `${stem} ${index}${ext}`;
      index += 1;
    }
    used.add(name.toLowerCase());
    out.set(source, name);
  }
  return out;
}

/** 导出包内引用改写：md 与 wiki 都指向 `attachments/` 下（笔记在包根）。
 *
 * 0.39.51（12-08 用户反馈「图片链接是 obsidian 格式，很多软件不支持，转成通用的」）：
 * wiki 引用整体换成标准 Markdown —— 图片 `![alt](path)`，其它附件 `[名称](path)`。
 */
export function buildBundleRefEdits(
  refs: NoteAttachmentRef[],
  names: Map<string, string>,
): RefEdit[] {
  const edits: RefEdit[] = [];
  for (const ref of refs) {
    const name = names.get(ref.source);
    if (!name) continue;
    const target = formatMarkdownDest(`attachments/${name}`);
    if (ref.kind === "wiki-embed" || ref.kind === "wiki-link") {
      const text =
        ref.kind === "wiki-embed" && IMAGE_EXT.test(name)
          ? `![${ref.alias ?? ""}](${target})`
          : `[${ref.alias || baseNameOf(name)}](${target})`;
      // wiki 用整段语法区间：别名/尖括号一起换掉，不残留 `|别名]]`
      edits.push({ start: ref.fullStart, end: ref.fullEnd, text });
    } else {
      edits.push({ start: ref.start, end: ref.end, text: target });
    }
  }
  return edits;
}

/** 应用替换（从后往前，避免偏移失效；越界编辑直接跳过，不抛错）。 */
export function applyRefEdits(content: string, edits: RefEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = content;
  for (const edit of sorted) {
    if (edit.start < 0 || edit.end > out.length || edit.end < edit.start) continue;
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}
