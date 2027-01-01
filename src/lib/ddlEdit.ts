/**
 * DDL 表结构编辑（0.40.29，01-01 需求「ddl 这个结构表添加编辑功能」）：
 * 结构视图里改列名/类型/可空/默认值/注释、增删列、切换主键后，把改动
 * 外科手术式写回原始 CREATE TABLE 文本——只改受影响的列段与相关附属语句
 * （表级 PRIMARY KEY 列清单、COMMENT ON COLUMN、内联 COMMENT / DEFAULT /
 * NOT NULL），其余 DDL（缩进、注释、索引、其他列、表选项）原样保留。
 *
 * 纯函数模块（不碰 DOM），Node 侧 scripts/verify-ddl-progress.mjs 直接断言。
 */

import { parseDdlColumns, type DdlColumn } from "./ddl.ts";

type QuoteStyle = "double" | "backtick" | "bracket" | "bare";

const IDENT_HEAD_RE = /^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$#]*))/;
const IDENT_SRC = "(?:`[^`]+`|\"[^\"]+\"|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$#]*)";
const QUALIFIED_SRC = `${IDENT_SRC}(?:\\s*\\.\\s*${IDENT_SRC})*`;
const CREATE_HEAD = new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(${QUALIFIED_SRC})`, "i");
const KEY_SEGMENT_RE =
  /^(?:constraint|primary\s+key|unique|foreign\s+key|key|index|fulltext|spatial|check|period|like)\b/i;
const COL_CONSTRAINT_RE =
  /^(?:not\s+null\b|null\b|default\b|primary\s+key\b|unique\b|check\b|references\b|constraint\b|comment\b|enable\b|disable\b|generated\b|auto_increment\b|autoincrement\b|on\s+update\b|collate\b|character\s+set\b|charset\b|visible\b|invisible\b|identity\b|storage\b|encrypt\b)/i;

// ---------------------------------------------------------------- 扫描基础

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$#]/.test(ch);
}

/** 跳过 SQL 单引号字符串（'' 转义），返回闭合引号之后的位置。 */
function skipSqlString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === "'") {
      if (text[j + 1] === "'") {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return text.length;
}

/** 跳过 "…" / `…` / […] 包裹标识符，返回之后的位置。 */
function skipQuoted(text: string, i: number): number {
  const ch = text[i];
  if (ch === '"' || ch === "`") {
    const close = text.indexOf(ch, i + 1);
    return close < 0 ? text.length : close + 1;
  }
  if (ch === "[") {
    const close = text.indexOf("]", i + 1);
    return close < 0 ? text.length : close + 1;
  }
  return i + 1;
}

function skipBlockComment(text: string, i: number): number {
  const close = text.indexOf("*/", i + 2);
  return close < 0 ? text.length : close + 2;
}

function skipLineComment(text: string, i: number): number {
  const nl = text.indexOf("\n", i + 2);
  return nl < 0 ? text.length : nl + 1;
}

interface KwHit {
  at: number;
  len: number;
  matched: string;
}

/**
 * 从 from 起找第一个顶层（括号外、跳过字符串/引号/方括号/注释）且位于词首的
 * re 匹配；re 必须以 ^ 开头。找不到返回 null。
 */
function findTopLevelKeyword(text: string, from: number, re: RegExp): KwHit | null {
  let depth = 0;
  let i = from;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "'") {
      i = skipSqlString(text, i);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      i = skipLineComment(text, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      if (i === 0 || !isWordChar(text[i - 1])) {
        const m = re.exec(text.slice(i, i + 64));
        if (m) return { at: i, len: m[0].length, matched: m[0] };
      }
      while (i < n && isWordChar(text[i])) i += 1;
      continue;
    }
    i += 1;
  }
  return null;
}

/** 注释按空位剥掉（与 ddl.ts splitColumnDefs 同口径，用于段分类对齐）。 */
function stripComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "'") {
      const end = skipSqlString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      const end = skipQuoted(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i);
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 一段外层 text 去掉首尾空白后的区间。 */
function trimRange(text: string, start: number, end: number): { start: number; end: number } {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s])) s += 1;
  while (e > s && /\s/.test(text[e - 1])) e -= 1;
  return { start: s, end: e };
}

function identStyle(raw: string): QuoteStyle {
  if (raw.startsWith('"')) return "double";
  if (raw.startsWith("`")) return "backtick";
  if (raw.startsWith("[")) return "bracket";
  return "bare";
}

function quoteName(name: string, style: QuoteStyle): string {
  switch (style) {
    case "double":
      return `"${name.replace(/"/g, '""')}"`;
    case "backtick":
      return "`" + name.replace(/`/g, "``") + "`";
    case "bracket":
      return `[${name.replace(/\]/g, "]]")}]`;
    default:
      return /^[A-Za-z_][A-Za-z0-9_$#]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
  }
}

/** 标识符原文（去包裹符、小写）。 */
function rawIdentBare(raw: string): string {
  const m = IDENT_HEAD_RE.exec(raw.trim());
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4] ?? "").toLowerCase();
}

/** 限定名 → 裸表名（小写，同 ddl.ts baseTableName 口径）。 */
function tableBareOf(raw: string): string {
  const parts = raw
    .split(".")
    .map((p) => p.trim().replace(/^[`"\[]+/, "").replace(/[`"\]]+$/, ""))
    .filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

// ---------------------------------------------------------------- CREATE TABLE 段扫描

interface RawSeg {
  start: number;
  end: number;
  text: string;
}

interface BodyScan {
  open: number;
  close: number;
  tableRaw: string;
  tableBare: string;
  segs: RawSeg[];
}

/** 定位 CREATE TABLE 括号体与顶层逗号切出的各段（保留偏移）。 */
function scanBodySegments(ddl: string): BodyScan | null {
  const m = CREATE_HEAD.exec(ddl);
  if (!m) return null;
  const tableRaw = m[1];
  let open = m.index + m[0].length;
  while (open < ddl.length && ddl[open] !== "(") {
    if (ddl[open] === ";") return null;
    if (ddl[open] === "'") {
      open = skipSqlString(ddl, open);
      continue;
    }
    if (ddl[open] === '"' || ddl[open] === "`" || ddl[open] === "[") {
      open = skipQuoted(ddl, open);
      continue;
    }
    open += 1;
  }
  if (open >= ddl.length) return null;
  // 找匹配右括号
  let depth = 0;
  let close = -1;
  let i = open;
  while (i < ddl.length) {
    const ch = ddl[i];
    if (ch === "'") {
      i = skipSqlString(ddl, i);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      i = skipQuoted(ddl, i);
      continue;
    }
    if (ch === "-" && ddl[i + 1] === "-") {
      i = skipLineComment(ddl, i);
      continue;
    }
    if (ch === "/" && ddl[i + 1] === "*") {
      i = skipBlockComment(ddl, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  if (close < 0) return null;
  // 顶层逗号切段
  const segs: RawSeg[] = [];
  const pushSeg = (a: number, b: number) => {
    const r = trimRange(ddl, a, b);
    if (r.end > r.start) segs.push({ start: r.start, end: r.end, text: ddl.slice(r.start, r.end) });
  };
  let segStart = open + 1;
  depth = 0;
  i = open + 1;
  while (i < close) {
    const ch = ddl[i];
    if (ch === "'") {
      i = skipSqlString(ddl, i);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      i = skipQuoted(ddl, i);
      continue;
    }
    if (ch === "-" && ddl[i + 1] === "-") {
      i = skipLineComment(ddl, i);
      continue;
    }
    if (ch === "/" && ddl[i + 1] === "*") {
      i = skipBlockComment(ddl, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      pushSeg(segStart, i);
      segStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  pushSeg(segStart, close);
  return { open, close, tableRaw, tableBare: tableBareOf(tableRaw), segs };
}

interface SegInfo extends RawSeg {
  kind: "key" | "column" | "other";
  columnIndex?: number;
}

/** 给每段分类并与 parseDdlColumns 的列顺序对齐（列段顺序 = before 数组顺序）。 */
function classifySegments(segs: RawSeg[]): SegInfo[] {
  let colIdx = 0;
  return segs.map((seg) => {
    const stripped = stripComments(seg.text).trim();
    if (KEY_SEGMENT_RE.test(stripped)) return { ...seg, kind: "key" as const };
    const head = IDENT_HEAD_RE.exec(stripped);
    if (!head) return { ...seg, kind: "other" as const };
    const rest = stripped.slice(head[0].length).trimStart();
    const cut = findTopLevelKeyword(rest, 0, COL_CONSTRAINT_RE);
    const type = (cut ? rest.slice(0, cut.at) : rest).trim();
    if (!type) return { ...seg, kind: "other" as const };
    return { ...seg, kind: "column" as const, columnIndex: colIdx++ };
  });
}

// ---------------------------------------------------------------- 表级主键约束

interface PkSegmentInfo {
  /** 段文本里 PRIMARY KEY (...) 的列清单区间。 */
  innerStart: number;
  innerEnd: number;
  items: string[];
}

function scanPkSegment(text: string): PkSegmentInfo | null {
  const m = /\bprimary\s+key\s*\(/i.exec(text);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      i = skipSqlString(text, i);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const inner = text.slice(open + 1, i);
        return {
          innerStart: open + 1,
          innerEnd: i,
          items: splitTopLevelComma(inner).map((s) => s.trim()).filter(Boolean),
        };
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return null;
}

/** 顶层逗号切分（跳过括号/字符串/引号/注释）。 */
function splitTopLevelComma(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      i = skipSqlString(text, i);
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      i = skipLineComment(text, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (start <= text.length) out.push(text.slice(start));
  return out;
}

function itemBare(item: string): string {
  const trimmed = item.trim();
  return rawIdentBare(trimmed);
}

/** 主键列清单里第一项的标识符原文（决定新加项的引号风格）。 */
function firstItemIdentRaw(items: string[]): string | null {
  for (const item of items) {
    const m = IDENT_HEAD_RE.exec(item.trim());
    if (m) return m[0];
  }
  return null;
}

// ---------------------------------------------------------------- 列约束子句

type ClauseKind = "not null" | "null" | "default" | "primary key" | "comment" | "state" | "other";

interface Clause {
  kind: ClauseKind;
  raw: string;
}

function classifyClause(matched: string): ClauseKind {
  const l = matched.toLowerCase().replace(/\s+/g, " ");
  if (l.startsWith("not null")) return "not null";
  if (l === "null") return "null";
  if (l.startsWith("default")) return "default";
  if (l.startsWith("primary key")) return "primary key";
  if (l.startsWith("comment")) return "comment";
  if (l === "enable" || l === "disable") return "state";
  return "other";
}

/** 收集约束文本里顶层关键字起点；`DEFAULT NULL` 的 NULL 并入 DEFAULT 子句。 */
function collectClauseStarts(cs: string): KwHit[] {
  const starts: KwHit[] = [];
  let pos = 0;
  while (pos < cs.length) {
    const hit = findTopLevelKeyword(cs, pos, COL_CONSTRAINT_RE);
    if (!hit) break;
    const lower = hit.matched.toLowerCase().replace(/\s+/g, " ");
    if (lower === "null" && starts.length > 0) {
      const prev = starts[starts.length - 1];
      const prevLower = prev.matched.toLowerCase().replace(/\s+/g, " ");
      if (prevLower === "default" && /^\s*$/.test(cs.slice(prev.at + prev.len, hit.at))) {
        pos = hit.at + Math.max(1, hit.len);
        continue;
      }
    }
    starts.push(hit);
    pos = hit.at + Math.max(1, hit.len);
  }
  return starts;
}

function parseClauses(cs: string): { lead: string; clauses: Clause[] } {
  const starts = collectClauseStarts(cs);
  if (starts.length === 0) return { lead: cs, clauses: [] };
  const lead = cs.slice(0, starts[0].at);
  const clauses: Clause[] = starts.map((s, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].at : cs.length;
    return { kind: classifyClause(s.matched), raw: cs.slice(s.at, end).trim() };
  });
  return { lead, clauses };
}

function rebuildClauses(lead: string, clauses: Clause[]): string {
  const parts: string[] = [];
  const leadText = lead.trim();
  if (leadText) parts.push(leadText);
  for (const clause of clauses) {
    const raw = clause.raw.trim();
    if (raw) parts.push(raw);
  }
  return parts.join(" ");
}

function setNullable(clauses: Clause[], nullable: boolean, notNullSuffix: string): boolean {
  let changed = false;
  if (nullable) {
    for (let i = clauses.length - 1; i >= 0; i -= 1) {
      if (clauses[i].kind === "not null") {
        clauses.splice(i, 1);
        if (i < clauses.length && clauses[i].kind === "state") clauses.splice(i, 1);
        changed = true;
      }
    }
    return changed;
  }
  if (clauses.some((c) => c.kind === "not null")) return false;
  const raw = `NOT NULL${notNullSuffix}`;
  const nullIdx = clauses.findIndex((c) => c.kind === "null");
  if (nullIdx >= 0) {
    clauses[nullIdx] = { kind: "not null", raw };
    return true;
  }
  let insertAt = clauses.findIndex((c) => c.kind === "comment");
  if (insertAt < 0) insertAt = clauses.length;
  clauses.splice(insertAt, 0, { kind: "not null", raw });
  return true;
}

function setDefault(clauses: Clause[], value: string | null): boolean {
  const desired = value && value.trim() ? `DEFAULT ${value.trim()}` : null;
  const idxs: number[] = [];
  clauses.forEach((c, i) => {
    if (c.kind === "default") idxs.push(i);
  });
  if (!desired) {
    if (idxs.length === 0) return false;
    for (let i = idxs.length - 1; i >= 0; i -= 1) clauses.splice(idxs[i], 1);
    return true;
  }
  if (idxs.length > 0) {
    clauses[idxs[0]] = { kind: "default", raw: desired };
    for (let i = idxs.length - 1; i >= 1; i -= 1) clauses.splice(idxs[i], 1);
    return true;
  }
  clauses.unshift({ kind: "default", raw: desired });
  return true;
}

function setInlineComment(clauses: Clause[], comment: string | null): boolean {
  const idx = clauses.findIndex((c) => c.kind === "comment");
  const raw = comment !== null && comment !== "" ? `COMMENT '${comment.replace(/'/g, "''")}'` : null;
  if (raw === null) {
    if (idx < 0) return false;
    clauses.splice(idx, 1);
    return true;
  }
  if (idx >= 0) clauses[idx] = { kind: "comment", raw };
  else clauses.push({ kind: "comment", raw });
  return true;
}

function stripInlinePkClause(clauses: Clause[]): boolean {
  let changed = false;
  for (let i = clauses.length - 1; i >= 0; i -= 1) {
    if (clauses[i].kind === "primary key") {
      clauses.splice(i, 1);
      if (i < clauses.length && clauses[i].kind === "state") clauses.splice(i, 1);
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------- 列段重写

/** 把段开头的空白/注释与核心文本分开（核心从列名标识符开始）。 */
function splitLeadingTrivia(text: string): { trivia: string; core: string } {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] === "-" && text[i + 1] === "-") {
      i = skipLineComment(text, i);
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i);
      continue;
    }
    break;
  }
  return { trivia: text.slice(0, i), core: text.slice(i) };
}

interface RewriteColumnOpts {
  stripInlinePk: boolean;
  inlineComment: boolean;
  notNullSuffix: string;
}

/** 重写单列定义段（保留开头注释/缩进与未改动的约束）。 */
function rewriteColumnSegment(
  rawSeg: string,
  oldCol: DdlColumn,
  newCol: DdlColumn,
  opts: RewriteColumnOpts,
): string {
  const { trivia, core } = splitLeadingTrivia(rawSeg);
  const head = IDENT_HEAD_RE.exec(core);
  if (!head) return rawSeg;
  const nameRaw = head[0];
  const afterName = core.slice(nameRaw.length);
  const wsMatch = /^\s*/.exec(afterName);
  const ws = wsMatch ? wsMatch[0] : "";
  const cut = findTopLevelKeyword(afterName, ws.length, COL_CONSTRAINT_RE);
  const typeEnd = cut ? cut.at : afterName.length;
  const typeRaw = afterName.slice(ws.length, typeEnd);
  const typeCore = typeRaw.trimEnd();
  const trailingGap = typeRaw.slice(typeCore.length);
  const constraintsRaw = cut ? afterName.slice(cut.at) : "";
  const nameNew = newCol.name !== oldCol.name ? quoteName(newCol.name, identStyle(nameRaw)) : nameRaw;
  const typeNew = newCol.type !== oldCol.type ? newCol.type : typeCore;
  let clauses: Clause[] = [];
  let lead = "";
  if (constraintsRaw) {
    const parsed = parseClauses(constraintsRaw);
    lead = parsed.lead;
    clauses = parsed.clauses;
  }
  let touched = false;
  if (opts.stripInlinePk && stripInlinePkClause(clauses)) touched = true;
  if (newCol.nullable !== oldCol.nullable && setNullable(clauses, newCol.nullable, opts.notNullSuffix)) {
    touched = true;
  }
  if ((newCol.defaultValue ?? null) !== (oldCol.defaultValue ?? null) && setDefault(clauses, newCol.defaultValue)) {
    touched = true;
  }
  if (
    opts.inlineComment &&
    (newCol.comment ?? null) !== (oldCol.comment ?? null) &&
    setInlineComment(clauses, newCol.comment)
  ) {
    touched = true;
  }
  const constraintsOut = touched ? rebuildClauses(lead, clauses) : constraintsRaw.trim();
  const gap = constraintsOut ? (trailingGap && /\s/.test(trailingGap) ? trailingGap : " ") : "";
  return `${trivia}${nameNew}${ws}${typeNew}${gap}${constraintsOut}`;
}

// ---------------------------------------------------------------- COMMENT ON COLUMN 语句

interface NameSegSpan {
  raw: string;
  bare: string;
  start: number;
  end: number;
}

/** 读一个 SQL 限定标识符（含每段的原文与偏移）。 */
function readQualifiedNameSpans(
  text: string,
  pos: number,
): { end: number; segments: NameSegSpan[] } | null {
  let i = pos;
  const segments: NameSegSpan[] = [];
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    const start = i;
    const ch = text[i];
    let bare = "";
    if (ch === '"' || ch === "`") {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) return null;
      bare = text.slice(i + 1, close);
      i = close + 1;
    } else if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) return null;
      bare = text.slice(i + 1, close);
      i = close + 1;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_$#]*/.exec(text.slice(i, i + 128));
      if (!m) return null;
      bare = m[0];
      i += m[0].length;
    }
    segments.push({ raw: text.slice(start, i), bare, start, end: i });
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    if (text[j] === ".") {
      i = j + 1;
      continue;
    }
    break;
  }
  return segments.length > 0 ? { end: i, segments } : null;
}

interface CommentStmt {
  start: number;
  colSeg: NameSegSpan;
  colBare: string;
  tableBare: string | null;
  strStart: number;
  strEnd: number;
  stmtEnd: number;
}

/** 扫描顶层 COMMENT ON COLUMN <table>.<col> IS '…' 语句（含字符串起止偏移）。 */
function scanCommentOnColumn(text: string): CommentStmt[] {
  const out: CommentStmt[] = [];
  const headRe = /^comment\s+on\s+column\b/i;
  let pos = 0;
  while (pos < text.length) {
    const hit = findTopLevelKeyword(text, pos, headRe);
    if (!hit) break;
    const kwEnd = hit.at + hit.len;
    const name = readQualifiedNameSpans(text, kwEnd);
    if (!name) {
      pos = kwEnd;
      continue;
    }
    let j = name.end;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    if (!/^is\b/i.test(text.slice(j, j + 4))) {
      pos = Math.max(j, kwEnd);
      continue;
    }
    j += 2;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    if (text[j] !== "'") {
      pos = Math.max(j, kwEnd);
      continue;
    }
    const strEnd = skipSqlString(text, j);
    let stmtEnd = strEnd;
    let k = strEnd;
    while (k < text.length && /[ \t]/.test(text[k])) k += 1;
    if (text[k] === ";") stmtEnd = k + 1;
    else if (text[k] === "\r" || text[k] === "\n") stmtEnd = k;
    // 分号与字符串之间可能有空白：删除时把它一并算进语句范围
    if (text[k] === ";") {
      // keep stmtEnd after ';'
    }
    const last = name.segments[name.segments.length - 1];
    const tableSeg = name.segments.length >= 2 ? name.segments[name.segments.length - 2] : null;
    out.push({
      start: hit.at,
      colSeg: last,
      colBare: last.bare.toLowerCase(),
      tableBare: tableSeg ? tableSeg.bare.toLowerCase() : null,
      strStart: j,
      strEnd,
      stmtEnd,
    });
    pos = Math.max(stmtEnd, kwEnd);
  }
  return out;
}

/** 语句删除范围：连同所在行的缩进与行尾换行一起吃掉（避免留空行）。 */
function stmtRemovalRange(text: string, start: number, stmtEnd: number): { start: number; end: number } {
  let s = start;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, start))) s = lineStart;
  let e = stmtEnd;
  while (e < text.length && /[ \t]/.test(text[e])) e += 1;
  if (text[e] === "\r" && text[e + 1] === "\n") e += 2;
  else if (text[e] === "\n") e += 1;
  else if (e === text.length) {
    // 最后一行（无尾换行）：把行前换行也吃掉
    if (s > 0 && text[s - 1] === "\n") {
      s -= 1;
      if (s > 0 && text[s - 1] === "\r") s -= 1;
    }
  }
  return { start: s, end: e };
}

// ---------------------------------------------------------------- 差异计算

function columnsEqual(a: DdlColumn, b: DdlColumn): boolean {
  return (
    a.name === b.name &&
    a.type === b.type &&
    a.nullable === b.nullable &&
    (a.defaultValue ?? null) === (b.defaultValue ?? null) &&
    (a.comment ?? null) === (b.comment ?? null) &&
    a.primaryKey === b.primaryKey
  );
}

interface ColumnChange {
  index: number;
  old: DdlColumn;
  next: DdlColumn;
}

interface ColumnDiff {
  updates: ColumnChange[];
  added: { at: number; column: DdlColumn } | null;
  deleted: { at: number; column: DdlColumn } | null;
}

/** 支持「若干列更新」/「插入一列」/「删一列」三种单步操作（UI 每次只做一步）。 */
function computeColumnDiff(before: DdlColumn[], after: DdlColumn[]): ColumnDiff | null {
  if (before.length === after.length) {
    const updates: ColumnChange[] = [];
    for (let i = 0; i < before.length; i += 1) {
      if (!columnsEqual(before[i], after[i])) updates.push({ index: i, old: before[i], next: after[i] });
    }
    return updates.length > 0 ? { updates, added: null, deleted: null } : null;
  }
  let prefix = 0;
  while (prefix < Math.min(before.length, after.length) && columnsEqual(before[prefix], after[prefix])) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < Math.min(before.length, after.length) - prefix &&
    columnsEqual(before[before.length - 1 - suffix], after[after.length - 1 - suffix])
  ) {
    suffix += 1;
  }
  if (after.length === before.length + 1 && prefix + suffix === before.length) {
    return { updates: [], added: { at: prefix, column: after[prefix] }, deleted: null };
  }
  if (before.length === after.length + 1 && prefix + suffix === after.length) {
    return { updates: [], added: null, deleted: { at: prefix, column: before[prefix] } };
  }
  return null;
}

// ---------------------------------------------------------------- 表结构风格辅助

/** 是否 Oracle 风格 DDL（COMMENT ON / VARCHAR2 / NUMBER 等）。 */
export function isOracleStyleDdl(ddl: string): boolean {
  if (/\bcomment\s+on\s+(?:table|column)\b/i.test(ddl)) return true;
  return /\b(?:varchar2|nvarchar2|nclob|clob|raw)\b/i.test(ddl);
}

/** 「添加列」时建议的新列名与类型（按现有 DDL 风格与命名习惯推断）。 */
export function suggestNewDdlColumn(ddl: string, existing: DdlColumn[]): DdlColumn {
  const oracle = isOracleStyleDdl(ddl);
  const lowerCount = existing.filter((c) => c.name === c.name.toLowerCase()).length;
  const preferLower = !oracle && existing.length > 0 && lowerCount * 2 >= existing.length;
  const base = preferLower ? "new_column" : "NEW_COLUMN";
  const taken = new Set(existing.map((c) => c.name.toLowerCase()));
  let name = base;
  let n = 2;
  while (taken.has(name.toLowerCase())) {
    name = `${base}_${n}`;
    n += 1;
  }
  return {
    name,
    type: oracle ? "VARCHAR2(200)" : "VARCHAR(255)",
    nullable: true,
    defaultValue: null,
    comment: null,
    primaryKey: false,
  };
}

function newColumnSegment(col: DdlColumn, style: QuoteStyle, oracleStyle: boolean, notNullSuffix: string): string {
  const parts: string[] = [quoteName(col.name, style), col.type];
  if (col.defaultValue && col.defaultValue.trim()) parts.push(`DEFAULT ${col.defaultValue.trim()}`);
  if (!col.nullable && !col.primaryKey) parts.push(`NOT NULL${notNullSuffix}`);
  if (col.comment && !oracleStyle) parts.push(`COMMENT '${col.comment.replace(/'/g, "''")}'`);
  return parts.join(" ");
}

// ---------------------------------------------------------------- 主入口

interface CommentPlan {
  oldName: string;
  renameTo?: string;
  newComment?: string | null;
  removeStmt?: boolean;
}

/**
 * 把 before → after 的列差异写回 DDL 文本（纯函数）。
 * 无法识别 / 不支持的批量变更返回 null（调用方保持原文本并提示）。
 */
export function applyDdlColumnDiff(ddl: string, before: DdlColumn[], after: DdlColumn[]): string | null {
  if (before.length === after.length && before.every((c, i) => columnsEqual(c, after[i]))) return ddl;
  const body = scanBodySegments(ddl);
  if (!body || body.segs.length === 0) return null;
  const segs = classifySegments(body.segs);
  const colSegCount = segs.filter((s) => s.columnIndex !== undefined).length;
  if (colSegCount !== before.length) return null;
  // 与 parseDdlColumns 同口径复核
  const parsedBefore = parseDdlColumns(ddl);
  if (
    parsedBefore.length !== before.length ||
    parsedBefore.some((c, i) => !columnsEqual(c, before[i]))
  ) {
    return null;
  }
  const diff = computeColumnDiff(before, after);
  if (!diff) return null;

  const oracleStyle = isOracleStyleDdl(ddl);
  const notNullMatch = /\bnot\s+null\s+(enable|disable)\b/i.exec(ddl);
  const notNullSuffix = notNullMatch ? ` ${notNullMatch[1].toUpperCase()}` : "";
  const commentStmts = scanCommentOnColumn(ddl).filter(
    (s) => s.tableBare === null || s.tableBare === body.tableBare,
  );
  const columnSegs = segs.filter((s) => s.kind === "column" && s.columnIndex !== undefined);
  const colSegByIndex = new Map<number, SegInfo>();
  for (const s of columnSegs) colSegByIndex.set(s.columnIndex as number, s);
  const segIndexOf = new Map<SegInfo, number>();
  segs.forEach((s, idx) => segIndexOf.set(s, idx));

  // ---- 表级主键约束 ----
  let pkSegInfo: { seg: SegInfo; segIndex: number; parts: PkSegmentInfo } | null = null;
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i].kind !== "key") continue;
    const info = scanPkSegment(segs[i].text);
    if (info) {
      pkSegInfo = { seg: segs[i], segIndex: i, parts: info };
      break;
    }
  }
  const beforeTablePkNames = new Set<string>();
  let pkItems: string[] = [];
  if (pkSegInfo) {
    pkItems = [...pkSegInfo.parts.items];
    for (const item of pkItems) {
      const bare = itemBare(item);
      if (bare) beforeTablePkNames.add(bare);
    }
  }
  const inlinePkCols = before
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c.primaryKey && !beforeTablePkNames.has(c.name.toLowerCase()))
    .map(({ c, i }) => ({ name: c.name, index: i }));
  let pkItemsChanged = false;
  let pkSegmentDeleted = false;
  const pendingStripInlinePk = new Set<number>();
  const pkAddedNames: string[] = [];

  const styleOfColumn = (colIndex: number): QuoteStyle => {
    const seg = colSegByIndex.get(colIndex);
    if (seg) {
      const { core } = splitLeadingTrivia(seg.text);
      const head = IDENT_HEAD_RE.exec(core);
      if (head) return identStyle(head[0]);
    }
    return "bare";
  };
  const defaultColumnStyle: QuoteStyle = before.length > 0 ? styleOfColumn(0) : "bare";

  // 改名：同步表级 PK 清单项
  for (const change of diff.updates) {
    if (change.old.name === change.next.name) continue;
    const oldLower = change.old.name.toLowerCase();
    for (let i = 0; i < pkItems.length; i += 1) {
      if (itemBare(pkItems[i]) !== oldLower) continue;
      const m = IDENT_HEAD_RE.exec(pkItems[i].trim());
      if (!m) continue;
      const rest = pkItems[i].trim().slice(m[0].length);
      pkItems[i] = `${quoteName(change.next.name, identStyle(m[0]))}${rest}`;
      pkItemsChanged = true;
    }
  }

  // 主键开关：更新表级清单 / 处理内联主键转换
  const pkRemovals: Array<{ name: string }> = [];
  const pkAdds: Array<{ name: string; style: QuoteStyle }> = [];
  for (const change of diff.updates) {
    if (change.old.primaryKey === change.next.primaryKey) continue;
    if (change.next.primaryKey) {
      pkAdds.push({ name: change.next.name, style: styleOfColumn(change.index) });
    } else {
      // 若同一更新里还改了名，pkItems 上的项已经同步成新名——按新名匹配移除
      pkRemovals.push({ name: change.next.name });
    }
  }
  if (diff.deleted && diff.deleted.column.primaryKey) {
    pkRemovals.push({ name: diff.deleted.column.name });
  }
  if (diff.added && diff.added.column.primaryKey) {
    const style = defaultColumnStyle;
    pkAdds.push({ name: diff.added.column.name, style });
  }
  // 删列/取消主键：从表级清单移除；内联主键列后面随列一起处理
  if (pkSegInfo) {
    for (const rem of pkRemovals) {
      const lower = rem.name.toLowerCase();
      const nextItems = pkItems.filter((item) => itemBare(item) !== lower);
      if (nextItems.length !== pkItems.length) {
        pkItems = nextItems;
        pkItemsChanged = true;
      }
    }
  } else {
    // 没有表级约束：若取消的是内联主键，给对应列打标 stripInlinePk（由 updates 处理）；
    // 若是删除列，随整段删除
  }
  for (const add of pkAdds) {
    const lower = add.name.toLowerCase();
    if (pkItems.some((item) => itemBare(item) === lower)) continue;
    if (pkSegInfo) {
      const firstRaw = firstItemIdentRaw(pkItems);
      const useStyle: QuoteStyle = firstRaw ? identStyle(firstRaw) : add.style;
      pkItems.push(quoteName(add.name, useStyle));
      pkItemsChanged = true;
    } else {
      pkAddedNames.push(add.name);
    }
  }
  if (pkSegInfo && pkItems.length === 0) pkSegmentDeleted = true;

  // 需要新建表级主键约束：收集 after 里所有主键列（含原内联主键转换）
  let newPkSegmentText: string | null = null;
  if (!pkSegInfo && pkAddedNames.length > 0) {
    const afterPkNames = after.filter((c) => c.primaryKey).map((c) => c.name);
    // 原内联主键列改为表级约束：去掉列段里的内联 PRIMARY KEY
    for (const inline of inlinePkCols) {
      const stillPk = after.some((c) => c.primaryKey && c.name.toLowerCase() === inline.name.toLowerCase());
      if (stillPk) pendingStripInlinePk.add(inline.index);
    }
    const style = inlinePkCols.length > 0 ? styleOfColumn(inlinePkCols[0].index) : defaultColumnStyle;
    newPkSegmentText = `PRIMARY KEY (${afterPkNames.map((n) => quoteName(n, style)).join(", ")})`;
  }
  // 取消内联主键（无表级约束时）
  if (!pkSegInfo) {
    for (const change of diff.updates) {
      if (change.old.primaryKey && !change.next.primaryKey) {
        pendingStripInlinePk.add(change.index);
      }
    }
  }

  // ---- 列段与 COMMENT ON 计划 ----
  const replacedSegs = new Map<number, string>();
  const removedSegIndices = new Set<number>();
  const commentPlans: CommentPlan[] = [];
  const addedCommentStmts: Array<{ colName: string; comment: string }> = [];

  // 对更新列做文字重写
  for (const change of diff.updates) {
    const seg = colSegByIndex.get(change.index);
    if (!seg) return null;
    const segIdx = segIndexOf.get(seg);
    if (segIdx === undefined) return null;
    const oldLower = change.old.name.toLowerCase();
    const hasOnStmt = commentStmts.some((s) => s.colBare === oldLower);
    const oldComment = change.old.comment ?? null;
    const newComment = change.next.comment ?? null;
    const commentChanged = oldComment !== newComment;
    const useOnForComment = hasOnStmt || (oldComment === null && newComment !== null && oracleStyle);
    const stripPk = pendingStripInlinePk.has(change.index);
    const textRelevant =
      change.old.name !== change.next.name ||
      change.old.type !== change.next.type ||
      change.old.nullable !== change.next.nullable ||
      (change.old.defaultValue ?? null) !== (change.next.defaultValue ?? null) ||
      stripPk ||
      (commentChanged && !useOnForComment);
    if (textRelevant) {
      replacedSegs.set(
        segIdx,
        rewriteColumnSegment(seg.text, change.old, change.next, {
          stripInlinePk: stripPk,
          inlineComment: commentChanged && !useOnForComment,
          notNullSuffix,
        }),
      );
    }
    // COMMENT ON 语句侧计划
    const renamed = change.old.name !== change.next.name;
    if (hasOnStmt) {
      if (commentChanged && newComment === null) {
        commentPlans.push({ oldName: oldLower, removeStmt: true });
      } else if (renamed || commentChanged) {
        commentPlans.push({
          oldName: oldLower,
          renameTo: renamed ? change.next.name : undefined,
          newComment: commentChanged ? newComment : undefined,
        });
      }
    } else if (commentChanged && newComment !== null && oracleStyle) {
      addedCommentStmts.push({ colName: change.next.name, comment: newComment });
    }
  }
  // 其他内联主键列被转成表级约束时也要重写（去掉列段里的 PRIMARY KEY）
  for (const idx of pendingStripInlinePk) {
    if (replacedSegs.has(idx)) continue;
    const seg = colSegByIndex.get(idx);
    if (!seg) continue;
    const segIdx = segIndexOf.get(seg);
    if (segIdx === undefined) continue;
    replacedSegs.set(
      segIdx,
      rewriteColumnSegment(seg.text, before[idx], before[idx], {
        stripInlinePk: true,
        inlineComment: false,
        notNullSuffix,
      }),
    );
  }

  // 删除列
  if (diff.deleted) {
    const deleted = diff.deleted;
    const seg = colSegByIndex.get(deleted.at);
    if (!seg) return null;
    const segIdx = segIndexOf.get(seg);
    if (segIdx === undefined) return null;
    removedSegIndices.add(segIdx);
    // 删除该列的 COMMENT ON 语句
    const oldLower = deleted.column.name.toLowerCase();
    const hasOnStmt = commentStmts.some((s) => s.colBare === oldLower);
    if (hasOnStmt) commentPlans.push({ oldName: oldLower, removeStmt: true });
  }

  // 新增列
  let newColSegText: string | null = null;
  if (diff.added) {
    const col = diff.added.column;
    newColSegText = newColumnSegment(col, defaultColumnStyle, oracleStyle, notNullSuffix);
    if (col.comment && oracleStyle) {
      addedCommentStmts.push({ colName: col.name, comment: col.comment });
    }
  }

  // ---- 重写表级主键段 ----
  if (pkSegInfo) {
    const segIdx = pkSegInfo.segIndex;
    if (pkSegmentDeleted) {
      removedSegIndices.add(segIdx);
    } else if (pkItemsChanged) {
      const segText = pkSegInfo.seg.text;
      const parts = pkSegInfo.parts;
      const nextText =
        segText.slice(0, parts.innerStart) + pkItems.join(", ") + segText.slice(parts.innerEnd);
      replacedSegs.set(segIdx, nextText);
    }
  }

  // ---- 重建 CREATE TABLE 括号体 ----
  const items: Array<{ orig: number | null; text: string }> = [];
  const insertBefore = new Map<number, string[]>();
  const pushInsert = (beforeIdx: number, text: string) => {
    const list = insertBefore.get(beforeIdx) ?? [];
    list.push(text);
    insertBefore.set(beforeIdx, list);
  };
  if (diff.added && newColSegText !== null) {
    // 新增列：放在第 at 列之前（at===总列数时放最后一列之后，即第一个非列段之前）
    let beforeSeg = body.segs.length;
    if (diff.added.at < columnSegs.length) {
      const target = columnSegs[diff.added.at];
      const idx = segIndexOf.get(target);
      if (idx !== undefined) beforeSeg = idx;
    } else if (columnSegs.length > 0) {
      const last = columnSegs[columnSegs.length - 1];
      const idx = segIndexOf.get(last);
      if (idx !== undefined) beforeSeg = idx + 1;
    }
    pushInsert(beforeSeg, newColSegText);
  }
  if (newPkSegmentText !== null) pushInsert(body.segs.length, newPkSegmentText);

  for (let i = 0; i <= body.segs.length; i += 1) {
    const ins = insertBefore.get(i);
    if (ins) for (const text of ins) items.push({ orig: null, text });
    if (i === body.segs.length) break;
    if (removedSegIndices.has(i)) continue;
    items.push({ orig: i, text: replacedSegs.get(i) ?? body.segs[i].text });
  }

  const firstOrig = body.segs[0];
  const lastOrig = body.segs[body.segs.length - 1];
  const prefix = ddl.slice(body.open + 1, firstOrig.start);
  const suffix = ddl.slice(lastOrig.end, body.close);
  // 删除后重新拼接用的分隔符：优先沿用原有 ",\n  " 风格
  let generatedSep = ", ";
  for (let i = 0; i + 1 < body.segs.length; i += 1) {
    const sep = ddl.slice(body.segs[i].end, body.segs[i + 1].start);
    const m = /^,([ \t]*\r?\n[ \t]*)/.exec(sep);
    if (m) {
      generatedSep = `,${m[1]}`;
      break;
    }
    const m2 = /^,([ \t]*)/.exec(sep);
    if (m2 && generatedSep === ", ") generatedSep = `,${m2[1]}`;
  }
  if (generatedSep === ", " && body.segs.length > 1) {
    // 原分隔符全是紧凑逗号（如 ", "）——沿用最后一段分隔符的空白
    const lastSep = ddl.slice(body.segs[body.segs.length - 2].end, body.segs[body.segs.length - 1].start);
    const m = /^,([ \t]*)/.exec(lastSep);
    if (m) generatedSep = `,${m[1]}`;
  }
  let bodyNew = "";
  if (items.length === 0) {
    bodyNew = "";
  } else {
    bodyNew = prefix;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (i > 0) {
        const prev = items[i - 1];
        const adjacent =
          prev.orig !== null && item.orig !== null && item.orig === prev.orig + 1;
        if (adjacent) {
          bodyNew += ddl.slice(body.segs[prev.orig as number].end, body.segs[item.orig as number].start);
        } else {
          bodyNew += generatedSep;
        }
      }
      bodyNew += item.text;
    }
    bodyNew += suffix;
  }
  let out = ddl.slice(0, body.open + 1) + bodyNew + ddl.slice(body.close);

  // ---- COMMENT ON COLUMN 语句改写（基于中间结果重新扫描，偏移已变） ----
  const stmts = scanCommentOnColumn(out).filter(
    (s) => s.tableBare === null || s.tableBare === body.tableBare,
  );
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const stmt of stmts) {
    const plan = commentPlans.find((p) => p.oldName === stmt.colBare);
    if (!plan) continue;
    if (plan.removeStmt) {
      const range = stmtRemovalRange(out, stmt.start, stmt.stmtEnd);
      edits.push({ start: range.start, end: range.end, text: "" });
      continue;
    }
    if (plan.renameTo) {
      edits.push({
        start: stmt.colSeg.start,
        end: stmt.colSeg.end,
        text: quoteName(plan.renameTo, identStyle(stmt.colSeg.raw)),
      });
    }
    if (plan.newComment !== undefined && plan.newComment !== null) {
      edits.push({
        start: stmt.strStart + 1,
        end: stmt.strEnd - 1,
        text: plan.newComment.replace(/'/g, "''"),
      });
    }
  }
  edits.sort((a, b) => b.start - a.start);
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  // 追加新的 COMMENT ON COLUMN 语句（Oracle 风格）
  for (const add of addedCommentStmts) {
    const segsInName = body.tableRaw.split(".").map((p) => p.trim()).filter(Boolean);
    const lastRaw = segsInName[segsInName.length - 1] ?? body.tableRaw;
    const lastTableSeg = IDENT_HEAD_RE.exec(lastRaw)?.[0] ?? lastRaw;
    const colStyle = identStyle(lastTableSeg);
    const stmt = `COMMENT ON COLUMN ${body.tableRaw}.${quoteName(add.colName, colStyle)} IS '${add.comment.replace(/'/g, "''")}';`;
    if (out.endsWith("\n")) out += stmt;
    else out += `\n${stmt}`;
  }
  return out;
}
