/**
 * 工时记录（0.40.8 用户需求「类似语句库管理和速记管理页面，添加工时记录页面」）。
 *
 * 数据源是仓库里的 Markdown 笔记（自动查找 `工时记录.md`，或用设置里配置的
 * 仓库内路径）。笔记里的核心是一张表：
 *
 *   | 时间 | 工时 | 内容 |
 *   | ---- | ---- | ---- |
 *   | 12.10 | 8 | 4：国寿：<br>1. 熟悉环境<br>2. ... |
 *   |       |   | 2：学习：<br>... |
 *
 * 语义（按用户现有笔记的口径）：
 * - 一行 = 一个工作条目；首行的「时间」列写日期（`M.D`，如 12.10），后续同一天
 *   的条目日期列留空；
 * - 「工时」列只在每天首行写当天合计；条目内容开头的 `N：` 是条目工时
 *   （4+2+2=8），没有前缀的条目（如 12.9 的「编写…」）只有当天合计；
 * - 单元格内的换行用 `<br>` 表示；条目可以有任意多行（可继续含 `<br>`）。
 *
 * 这里只放**纯逻辑**（解析/写回/日期/统计），不依赖 DOM：Node 测试可直接断言。
 * 写回时用 `table.ts` 的 `formatTable` 做对齐，保留表格前后的其它内容与换行符。
 */

import { formatTable, isDelimiterLine, isTableRowLine } from "./table.ts";

export interface WorklogItem {
  /** 条目工时（来自内容开头 `N：` 前缀）；没有前缀为 null。 */
  hours: number | null;
  /** 条目正文（不含开头的 `N：`；换行以 `<br>` 形式存储）。 */
  content: string;
}

export interface WorklogDay {
  /** 「时间」列原始值（如 `12.10`）。 */
  date: string;
  /** 当天合计工时（首行「工时」列）；空白为 null。 */
  hours: number | null;
  /** 当天的工作条目（按表格行顺序）。 */
  items: WorklogItem[];
  /** 该天首行在笔记中的 0 基行号（解析时填充；保存后重新解析会更新）。 */
  line?: number;
}

export interface WorklogColumns {
  time: number;
  hours: number;
  content: number;
}

export interface WorklogParse {
  hasTable: boolean;
  days: WorklogDay[];
  /** 原表头（无表时为默认表头）。 */
  header: string[];
  /** 原分隔行单元格（无表时为默认 `---`）。 */
  delimiter: string[];
  columns: WorklogColumns;
  /** 表格之前的行（含空串，不含换行符）。 */
  before: string[];
  /** 表格之后的行（含空串）。 */
  after: string[];
  eol: "\n" | "\r\n";
  trailingNewline: boolean;
  /** 表格首个数据行的 0 基行号（无表时为模拟追加后的位置）。 */
  firstDataLine: number;
}

export const WORKLOG_HEADER = ["时间", "工时", "内容"] as const;
export const WORKLOG_DELIMITER = ["---", "---", "---"] as const;

/** 条目开头的小时前缀：`4：` / `2:`（ASCII 冒号后跟数字视为时间 `12:30`，不算）。 */
const ITEM_HOURS_RE = /^\s*(\d+(?:\.\d+)?)\s*(?:：|:(?!\d))\s*([\s\S]*)$/;

/** 拆一行表格（支持 `\|` 转义；返回去空白后的单元格文本）。 */
export function splitWorklogRow(line: string): string[] {
  const trimmed = line.trim();
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/** 单元格写入前转义：换行转 `<br>`、竖线转 `\|`、去首尾空白。 */
function escapeCell(value: string): string {
  return value.replace(/\r\n?|\n/g, "<br>").replace(/\|/g, "\\|").trim();
}

function parseHoursCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+(?:\.\d+)?)/.exec(trimmed);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** 内容单元格 → 条目：拆出开头的 `N：` 小时前缀（没有就 null）。 */
export function parseWorklogItem(raw: string): WorklogItem {
  const match = ITEM_HOURS_RE.exec(raw);
  if (match) {
    const hours = Number(match[1]);
    if (Number.isFinite(hours)) return { hours, content: match[2] };
  }
  return { hours: null, content: raw };
}

/** 条目 → 表格内容单元格（恢复 `N：` 前缀）。 */
export function formatWorklogItem(item: WorklogItem): string {
  if (item.hours == null || !Number.isFinite(item.hours)) return item.content;
  return `${item.hours}：${item.content}`;
}

function detectEol(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function splitLines(text: string): { lines: string[]; eol: "\n" | "\r\n"; trailingNewline: boolean } {
  const eol = detectEol(text);
  const normalized = text.replace(/\r\n/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (trailingNewline) lines.pop();
  else if (lines.length === 1 && lines[0] === "") lines.pop();
  return { lines, eol, trailingNewline };
}

function findColumns(header: string[]): WorklogColumns {
  const find = (names: string[], fallback: number): number => {
    const index = header.findIndex((cell) =>
      names.some((name) => cell.replace(/\s/g, "").includes(name)),
    );
    return index >= 0 ? index : fallback;
  };
  return {
    time: find(["时间"], 0),
    hours: find(["工时"], 1),
    content: find(["内容"], 2),
  };
}

/** 解析工时记录笔记：找表 → 按日期分组 → 拆分条目。找不到表时 hasTable=false。 */
export function parseWorklogNote(text: string): WorklogParse {
  const { lines, eol, trailingNewline } = splitLines(text);
  let tableStart = -1;
  let header: string[] = [];
  let delimiter: string[] = [];
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!isTableRowLine(lines[i]) || !isDelimiterLine(lines[i + 1])) continue;
    const cells = splitWorklogRow(lines[i]);
    const hasTime = cells.some((cell) => cell.replace(/\s/g, "").includes("时间"));
    const hasContent = cells.some((cell) => cell.replace(/\s/g, "").includes("内容"));
    if (hasTime && hasContent) {
      tableStart = i;
      header = cells;
      delimiter = splitWorklogRow(lines[i + 1]);
      break;
    }
  }
  if (tableStart < 0) {
    return {
      hasTable: false,
      days: [],
      header: [...WORKLOG_HEADER],
      delimiter: [...WORKLOG_DELIMITER],
      columns: { time: 0, hours: 1, content: 2 },
      before: lines,
      after: [],
      eol,
      trailingNewline,
      firstDataLine: lines.length + 2,
    };
  }

  const columns = findColumns(header);
  const days: WorklogDay[] = [];
  let end = tableStart + 2;
  while (end < lines.length && isTableRowLine(lines[end])) {
    const cells = splitWorklogRow(lines[end]);
    const dateCell = (cells[columns.time] ?? "").trim();
    const hoursCell = (cells[columns.hours] ?? "").trim();
    const contentCell = cells[columns.content] ?? "";
    if (dateCell !== "") {
      const day: WorklogDay = {
        date: dateCell,
        hours: parseHoursCell(hoursCell),
        items: [],
        line: end,
      };
      if (contentCell.trim() !== "") day.items.push(parseWorklogItem(contentCell));
      days.push(day);
    } else if (days.length > 0 && contentCell.trim() !== "") {
      const current = days[days.length - 1];
      const item = parseWorklogItem(contentCell);
      if (item.hours == null && hoursCell !== "") {
        const cellHours = parseHoursCell(hoursCell);
        if (cellHours != null) item.hours = cellHours;
      }
      current.items.push(item);
    }
    end += 1;
  }

  return {
    hasTable: true,
    days,
    header,
    delimiter,
    columns,
    before: lines.slice(0, tableStart),
    after: lines.slice(end),
    eol,
    trailingNewline,
    firstDataLine: tableStart + 2,
  };
}

export function parseWorklogDays(text: string): WorklogDay[] {
  return parseWorklogNote(text).days;
}

/** 把条目/日期/工时序列化成对齐的 markdown 表格行（不含前后内容）。 */
export function buildWorklogTableLines(
  days: WorklogDay[],
  header: string[] = [...WORKLOG_HEADER],
  delimiter: string[] = [...WORKLOG_DELIMITER],
  columns?: WorklogColumns,
): string[] {
  const cols = columns ?? findColumns(header);
  const columnCount = Math.max(
    header.length,
    delimiter.length,
    cols.time + 1,
    cols.hours + 1,
    cols.content + 1,
    3,
  );
  const padCells = (cells: string[], fallback: string[] = []): string[] => {
    const out: string[] = [];
    for (let i = 0; i < columnCount; i += 1) {
      out.push(cells[i] ?? fallback[i] ?? "");
    }
    return out;
  };
  const rows: string[][] = [];
  for (const day of days) {
    const date = escapeCell(day.date ?? "");
    const hoursCell =
      day.hours != null && Number.isFinite(day.hours) ? String(day.hours) : "";
    if (day.items.length === 0) {
      const cells = new Array<string>(columnCount).fill("");
      cells[cols.time] = date;
      cells[cols.hours] = hoursCell;
      cells[cols.content] = "";
      rows.push(cells);
    } else {
      day.items.forEach((item, index) => {
        const cells = new Array<string>(columnCount).fill("");
        if (index === 0) {
          cells[cols.time] = date;
          cells[cols.hours] = hoursCell;
        }
        cells[cols.content] = escapeCell(formatWorklogItem(item));
        rows.push(cells);
      });
    }
  }
  return formatTable({
    header: padCells(header, [...WORKLOG_HEADER]),
    delimiter: padCells(delimiter, [...WORKLOG_DELIMITER]),
    rows,
  });
}

/** 把新的日期数据写回笔记文本：只替换表格块（保留前后内容与换行符）。 */
export function replaceWorklogTable(text: string, days: WorklogDay[]): string {
  const info = parseWorklogNote(text);
  const tableLines = buildWorklogTableLines(days, info.header, info.delimiter, info.columns);
  if (info.hasTable) {
    const lines = [...info.before, ...tableLines, ...info.after];
    return lines.join(info.eol) + (info.trailingNewline ? info.eol : "");
  }
  const lines = info.before.slice();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length > 0) lines.push("");
  lines.push(...tableLines);
  return lines.join(info.eol) + info.eol;
}

/** 新建工时记录笔记的内容。 */
export function createWorklogNote(): string {
  const table = buildWorklogTableLines([], [...WORKLOG_HEADER], [...WORKLOG_DELIMITER]);
  return `# 工时记录\n\n${table.join("\n")}\n`;
}

/** 当天合计：优先用「工时」列；为空时用条目小时之和兜底（无任何条目小时为 null）。 */
export function worklogDayHours(day: WorklogDay): number | null {
  if (day.hours != null && Number.isFinite(day.hours)) return day.hours;
  const withHours = day.items.filter((item) => item.hours != null);
  if (withHours.length === 0) return null;
  return withHours.reduce((total, item) => total + (item.hours ?? 0), 0);
}

export function sumWorklogHours(days: WorklogDay[]): number {
  return days.reduce((total, day) => total + (worklogDayHours(day) ?? 0), 0);
}

/** 解析 `M.D` / `M-D` / `M/D` 日期标签。 */
export function parseWorklogDateLabel(label: string): { month: number; day: number } | null {
  const match = /^(\d{1,2})\s*[.\-/]\s*(\d{1,2})$/.exec(label.trim());
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { month, day };
}

/** 排序键（月*100+日）；解析不了返回 null。 */
export function worklogSortKey(label: string): number | null {
  const parsed = parseWorklogDateLabel(label);
  return parsed ? parsed.month * 100 + parsed.day : null;
}

/** 日期标签对应的星期（按当前年份推断；跨年场景回退一年）。 */
export function worklogWeekday(label: string, now: Date = new Date()): string {
  const parsed = parseWorklogDateLabel(label);
  if (!parsed) return "";
  let year = now.getFullYear();
  const candidate = new Date(year, parsed.month - 1, parsed.day);
  if (candidate.getTime() - now.getTime() > 60 * 86400000) year -= 1;
  const date = new Date(year, parsed.month - 1, parsed.day);
  return `周${"日一二三四五六"[date.getDay()]}`;
}

/** 今天的日期标签（`M.D`，与笔记里的写法一致）。 */
export function todayWorklogLabel(now: Date = new Date()): string {
  return `${now.getMonth() + 1}.${now.getDate()}`;
}

/** 条目内容（存储态）→ 编辑用多行文本。 */
export function worklogContentToLines(content: string): string {
  return content.replace(/<br\s*\/?>/gi, "\n");
}

/** 编辑用多行文本 → 条目内容（存储态）。 */
export function worklogLinesToContent(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
}

/** 搜索用文本（日期 + 工时 + 内容，换行转空格，小写）。 */
export function worklogSearchText(day: WorklogDay): string {
  const parts = [
    day.date,
    day.hours != null ? String(day.hours) : "",
    ...day.items.flatMap((item) => [
      item.hours != null ? `${item.hours}h` : "",
      worklogContentToLines(item.content),
    ]),
  ];
  return parts.join("\n").toLowerCase();
}

/* ------------------------------------------------------------ 工时标签（0.40.11）
 * 0.40.10 12-22 下午用户需求「工时的话，因为都是打在…上的，所以添加标签。查看的话
 * 可以通过标签分类查看」：标签就是条目正文里的 `#标签`（与笔记标签同一套 Obsidian
 * 兼容语法，`<br>` 分行后行首/空白后的 `#` 才算），不改 Markdown 表格结构——
 * 工时记录.md 在 Obsidian 里也能直接按标签检索。
 * 添加标签时追加到条目正文末尾（`... #海亮 #国寿`），列表/抽屉展示时把标签从正文
 * 里剥出来单独渲染成 chips，点击即可按标签筛选（查看器按「标签分类」过滤天）。
 */

/** 条目正文里的标签名（不含 #，按出现顺序去重；`<br>` 视为换行）。 */
export function worklogTagsOfContent(content: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of content.split(/<br\s*\/?>/gi)) {
    const pattern = /(?<![\S])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
    for (const match of line.matchAll(pattern)) {
      const name = match[1];
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

/** 规范化用户输入的标签名（去 # 与首尾空白；口径同 tags.ts::normalizeTagName）。 */
export function normalizeWorklogTag(input: string): string | null {
  const name = input.trim().replace(/^#+/, "").trim();
  return /^[\p{L}\p{N}_][\p{L}\p{N}_/-]*$/u.test(name) ? name : null;
}

/** 条目正文去掉 `#标签` 后的纯内容（保留 `<br>` 与其余多行文本）。 */
export function stripWorklogTags(content: string): string {
  const parts = content.split(/(<br\s*\/?>)/i);
  const cleaned = parts.map((part, index) => {
    if (index % 2 === 1) return part; // <br> 分割符原样保留
    return part
      .replace(/(?<![\S])#[\p{L}\p{N}_][\p{L}\p{N}_/-]*/gu, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+$/g, "")
      .replace(/^[ \t]+/g, "");
  });
  // 标签被删后可能留下「空行」开头/结尾的 <br> 堆叠：只在两端去掉纯空白噪声
  let joined = cleaned.join("");
  joined = joined.replace(/^(?:<br\s*\/?>)+/i, "").replace(/(?:<br\s*\/?>)+$/i, "");
  return joined.trim();
}

/** 组合条目正文与标签：正文（已剥标签的纯内容）+ 末尾 ` #tag1 #tag2`。 */
export function composeWorklogContent(content: string, tags: string[]): string {
  const base = content.trim();
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of tags) {
    const name = normalizeWorklogTag(raw);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(name);
  }
  if (normalized.length === 0) return base;
  const suffix = normalized.map((name) => `#${name}`).join(" ");
  return base ? `${base} ${suffix}` : suffix;
}

/** 条目正文显示用文本：剥掉标签（标签另起 chips 展示）。没有标签时原样返回。 */
export function worklogItemText(item: WorklogItem): string {
  const tags = worklogTagsOfContent(item.content);
  return tags.length === 0 ? item.content : stripWorklogTags(item.content);
}

/** 一天的标签集合（去重，按条目顺序；按标签分类查看/筛选用）。 */
export function worklogDayTags(day: WorklogDay): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of day.items) {
    for (const tag of worklogTagsOfContent(item.content)) {
      if (!seen.has(tag)) {
        seen.add(tag);
        out.push(tag);
      }
    }
  }
  return out;
}

/** 排序辅助：按日期倒序（最新在前）；不可解析的日期排在后面并保持原顺序。 */
export function sortWorklogDays<T extends WorklogDay>(days: T[], order: "newest" | "oldest"): T[] {
  const keyed = days.map((day, index) => ({ day, index, key: worklogSortKey(day.date) }));
  keyed.sort((a, b) => {
    if (a.key === null && b.key === null) return a.index - b.index;
    if (a.key === null) return 1;
    if (b.key === null) return -1;
    if (a.key === b.key) return a.index - b.index;
    return order === "newest" ? b.key - a.key : a.key - b.key;
  });
  return keyed.map((entry) => entry.day);
}

/* ------------------------------------------------------------ 工时报表（0.40.19）
 * 12-25 需求「工时记录页添加报表选项」（参考 GitHub 的语言占比条）：按条目里的
 * `#标签` 汇总工时并算占比——色条 + 图例（工时最多的在前，未分类殿后）。
 * 口径：
 * - 条目有小时取条目小时；没有（如「编写…」这类没写 `N：` 前缀的条目）用当天
 *   合计减去同日已知条目小时后的余额，按无小时条目数均摊；
 * - 一个条目带多个标签时工时按标签数均分（互斥分类，所有占比之和 = 100%）；
 * - 没有标签的条目（以及只有当天合计、没有条目的天）归「未分类」（tag=null）。
 */
export interface WorklogReportEntry {
  /** 标签名（不含 #）；null = 未分类。 */
  tag: string | null;
  /** 折算工时（多标签均分后的累计）。 */
  hours: number;
  /** 计入的条目数（多标签条目在每个标签下都计 1）。 */
  items: number;
  /** 占总工时的比例 0..1。 */
  ratio: number;
}

export interface WorklogReport {
  /** 报表口径的有效总工时（= 各类合计）。 */
  totalHours: number;
  /** 计入的条目数。 */
  totalItems: number;
  /** 天数（有工时记录的天）。 */
  days: number;
  entries: WorklogReportEntry[];
}

/** 占比（0..1）→ 百分比文案：一位小数，整数不带 .0（49.9% / 50%）。 */
export function formatPercent(ratio: number): string {
  const pct = Math.round(ratio * 1000) / 10;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

/**
 * 每条目的折算工时（与报表同口径）：条目有小时用它；没有 `N：` 前缀的条目
 * 把当天合计（day.hours）减去同日已知条目小时后的余额均摊；负余额按 0。
 */
function worklogItemEffHours(day: WorklogDay): number[] {
  let knownSum = 0;
  let unknownCount = 0;
  for (const item of day.items) {
    if (item.hours != null && Number.isFinite(item.hours)) knownSum += item.hours;
    else unknownCount += 1;
  }
  const dayTarget = day.hours != null && Number.isFinite(day.hours) ? day.hours : knownSum;
  const fallback = unknownCount > 0 ? Math.max(0, dayTarget - knownSum) / unknownCount : 0;
  return day.items.map((item) =>
    item.hours != null && Number.isFinite(item.hours) ? item.hours : fallback,
  );
}

export function buildWorklogReport(days: WorklogDay[]): WorklogReport {
  const tagHours = new Map<string, number>();
  const tagItems = new Map<string, number>();
  let untaggedHours = 0;
  let untaggedItems = 0;
  let totalItems = 0;
  let dayCount = 0;

  for (const day of days) {
    dayCount += 1;
    if (day.items.length === 0) {
      // 只有当天合计没有条目：整笔计入未分类
      const dayHours = day.hours != null && Number.isFinite(day.hours) ? day.hours : 0;
      if (dayHours > 0) untaggedHours += dayHours;
      continue;
    }
    const effs = worklogItemEffHours(day);
    day.items.forEach((item, index) => {
      totalItems += 1;
      const eff = effs[index];
      const tags = worklogTagsOfContent(item.content);
      if (tags.length === 0) {
        untaggedItems += 1;
        untaggedHours += eff;
        return;
      }
      const share = eff / tags.length;
      for (const tag of tags) {
        tagHours.set(tag, (tagHours.get(tag) ?? 0) + share);
        tagItems.set(tag, (tagItems.get(tag) ?? 0) + 1);
      }
    });
  }

  const entries: WorklogReportEntry[] = [];
  for (const [tag, hours] of tagHours) {
    entries.push({ tag, hours, items: tagItems.get(tag) ?? 0, ratio: 0 });
  }
  entries.sort((a, b) => b.hours - a.hours || (a.tag ?? "").localeCompare(b.tag ?? "", "zh"));
  if (untaggedItems > 0 || untaggedHours > 0) {
    entries.push({ tag: null, hours: untaggedHours, items: untaggedItems, ratio: 0 });
  }
  const totalHours = entries.reduce((sum, entry) => sum + entry.hours, 0);
  for (const entry of entries) {
    entry.ratio = totalHours > 0 ? entry.hours / totalHours : 0;
  }
  return { totalHours, totalItems, days: dayCount, entries };
}

/* ------------------------------------------------------------ 报表多维分析（0.40.20）
 * 12-26 用户反馈「报表需要图表形式、多样化分析，展示在页面中而不是弹窗」：
 * 在标签占比之外再加「每日趋势（按标签堆叠）」「条目工时排行」「按星期分布」。
 */

/** 每日趋势的一天（按日期升序）：总工时 + 按标签拆分的堆叠分段。 */
export interface WorklogTimelineDay {
  date: string;
  /** 当天有效工时（条目折算工时之和；无条目时取当天合计）。 */
  hours: number;
  /** 按标签分段（工时降序，未分类殿后；多标签条目均分）。 */
  segments: { tag: string | null; hours: number }[];
}

/** 每日工时趋势（日期升序；日期解析不了的排在最后并保持原顺序）。 */
export function buildWorklogTimeline(days: WorklogDay[]): WorklogTimelineDay[] {
  const sorted = sortWorklogDays(days, "oldest");
  const out: WorklogTimelineDay[] = [];
  for (const day of sorted) {
    if (day.items.length === 0) {
      const hours = day.hours != null && Number.isFinite(day.hours) ? day.hours : 0;
      out.push({
        date: day.date,
        hours,
        segments: hours > 0 ? [{ tag: null, hours }] : [],
      });
      continue;
    }
    const effs = worklogItemEffHours(day);
    const tagHours = new Map<string, number>();
    let untagged = 0;
    let total = 0;
    day.items.forEach((item, index) => {
      const eff = effs[index];
      total += eff;
      if (eff <= 0) return;
      const tags = worklogTagsOfContent(item.content);
      if (tags.length === 0) {
        untagged += eff;
        return;
      }
      for (const tag of tags) {
        tagHours.set(tag, (tagHours.get(tag) ?? 0) + eff / tags.length);
      }
    });
    const segments: { tag: string | null; hours: number }[] = [...tagHours.entries()]
      .map(([tag, hours]) => ({ tag, hours }))
      .sort((a, b) => b.hours - a.hours || a.tag.localeCompare(b.tag, "zh"));
    if (untagged > 0) segments.push({ tag: null, hours: untagged });
    out.push({ date: day.date, hours: total, segments });
  }
  return out;
}

/** 条目工时排行项。 */
export interface WorklogRankItem {
  date: string;
  /** 剥掉 #标签 的单行摘要。 */
  text: string;
  hours: number;
  tags: string[];
}

/** 条目工时排行（有效工时降序；同工时按日期升序/原顺序；取前 limit 条）。 */
export function buildWorklogItemRanks(days: WorklogDay[], limit = 5): WorklogRankItem[] {
  const rows: { item: WorklogRankItem; order: number }[] = [];
  let order = 0;
  for (const day of days) {
    if (day.items.length === 0) continue;
    const effs = worklogItemEffHours(day);
    day.items.forEach((item, index) => {
      const eff = effs[index];
      if (eff > 0) {
        const tags = worklogTagsOfContent(item.content);
        const raw = worklogItemText(item);
        const text = worklogContentToLines(raw).replace(/\s*\n\s*/g, " ").trim();
        rows.push({
          item: { date: day.date, text: text || "（无正文）", hours: eff, tags },
          order: order++,
        });
      }
    });
  }
  rows.sort((a, b) => {
    if (b.item.hours !== a.item.hours) return b.item.hours - a.item.hours;
    const dateCmp = a.item.date.localeCompare(b.item.date);
    if (dateCmp !== 0) return dateCmp;
    return a.order - b.order;
  });
  return rows.slice(0, Math.max(1, limit)).map((row) => row.item);
}

/** 按星期的工时分布（周一..周日固定 7 项；年份推断与 worklogWeekday 同口径）。 */
export interface WorklogWeekdayStat {
  /** 0=周一 … 6=周日。 */
  weekday: number;
  label: string;
  hours: number;
}

export function buildWorklogWeekdayStats(
  days: WorklogDay[],
  now: Date = new Date(),
): WorklogWeekdayStat[] {
  const order = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const hours = new Array<number>(7).fill(0);
  for (const day of days) {
    const parsed = parseWorklogDateLabel(day.date);
    if (!parsed) continue;
    let year = now.getFullYear();
    const candidate = new Date(year, parsed.month - 1, parsed.day);
    if (candidate.getTime() - now.getTime() > 60 * 86400000) year -= 1;
    const jsDay = new Date(year, parsed.month - 1, parsed.day).getDay(); // 0=周日
    const idx = (jsDay + 6) % 7; // 0=周一
    const dayHours =
      day.items.length > 0
        ? worklogItemEffHours(day).reduce((sum, value) => sum + value, 0)
        : day.hours != null && Number.isFinite(day.hours)
          ? day.hours
          : 0;
    hours[idx] += dayHours;
  }
  return order.map((label, weekday) => ({ weekday, label, hours: hours[weekday] }));
}
