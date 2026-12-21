/**
 * 业务领域工具执行器（0.40.9）：语句库 / 工时记录 / 标签 / 单词本 / 待办。
 *
 * 这里只做**参数校验、目标定位、纯逻辑合并与输出格式化**（不依赖 Tauri/React，
 * verify-ai-agent 可直接加载断言）；真正的读写由 App 通过 `runtime.domains`
 * 注入，复用现有落盘通道（语句库保存/编辑/删除、工时表格写回、标签三态编辑、
 * 单词本账户文件、每日待办 controller）。
 */

import { normalizeTagName } from "../tags.ts";
import {
  parseWorklogDateLabel,
  sortWorklogDays,
  sumWorklogHours,
  todayWorklogLabel,
  worklogContentToLines,
  worklogDayHours,
  worklogLinesToContent,
  worklogSearchText,
  worklogWeekday,
} from "../worklog.ts";
import { clipText, normalizeVaultPath } from "./paths.ts";
import type {
  AgentDomainRuntime,
  AgentLibraryEntry,
  AgentLibraryKind,
  AgentTodoRow,
  AgentWorklogDay,
  AgentWorklogItem,
  ToolDef,
  ToolResult,
  ToolRuntime,
} from "./types.ts";

const DOMAIN_LABELS: Record<keyof AgentDomainRuntime, string> = {
  library: "语句库",
  worklog: "工时记录",
  tags: "标签",
  vocab: "单词本",
  todos: "待办",
};

function getDomain<K extends keyof AgentDomainRuntime>(
  runtime: ToolRuntime,
  key: K,
): AgentDomainRuntime[K] {
  const domain = runtime.domains?.[key];
  if (!domain) throw new Error(`当前环境未接入${DOMAIN_LABELS[key]}工具`);
  return domain as AgentDomainRuntime[K];
}

function errorResult(summary: string, error: string): ToolResult {
  return { ok: false, summary, error };
}

function okResult(summary: string, data?: string, path?: string): ToolResult {
  return { ok: true, summary, data, path };
}

// ------------------------------------------------------------------ 参数校验

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} 不能为空`);
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} 需要是字符串`);
  return value.trim();
}

function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} 需要是数字`);
  if (value < min) throw new Error(`${key} 不能小于 ${min}`);
  if (max !== undefined && value > max) throw new Error(`${key} 不能大于 ${max}`);
  return value;
}

function optionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${key} 需要是整数`);
  }
  if (value < min) throw new Error(`${key} 不能小于 ${min}`);
  if (max !== undefined && value > max) throw new Error(`${key} 不能大于 ${max}`);
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} 需要是布尔值`);
  return value;
}

/** 笔记标签（#标签 语法）：按 normalizeTagName 归一，非法标签直接报错。 */
function parseNoteTags(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${key} 需要是标签字符串数组`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error(`${key} 需要是标签字符串数组`);
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const tag = normalizeTagName(trimmed);
    if (!tag) throw new Error(`标签「${trimmed}」不合法（只能包含汉字、字母、数字、_、-、/）`);
    const lower = tag.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(tag);
  }
  return out;
}

/** 语句库标签（@tags 行）：允许空格/斜杠等，按库内 parseTagList 口径清洗去重。 */
function parseLibraryTags(value: unknown, key: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${key} 需要是标签字符串数组`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error(`${key} 需要是标签字符串数组`);
    const name = raw
      .replace(/[\r\n,，、]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^#+\s*/, "")
      .trim();
    if (!name) continue;
    if (name.length > 100) throw new Error(`标签「${name.slice(0, 20)}…」过长（最多 100 字符）`);
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(name);
  }
  return out;
}

// ------------------------------------------------------------------ 语句库

function renderLibraryEntry(entry: AgentLibraryEntry, index: number): string[] {
  const lang = entry.kind === "ddl" ? "sql" : "java";
  const keyHint =
    entry.key.trim().toLowerCase() !== entry.name.trim().toLowerCase() ? ` · 键=${entry.key}` : "";
  const lines = [
    `${index}. [${entry.kind}] ${entry.name}${keyHint} · occurrence=${entry.occurrence} · 项目=${
      entry.project || "未分组"
    } · 标签=${entry.tags.length ? entry.tags.join(" / ") : "无"}${
      entry.time ? ` · 收录=${entry.time}` : ""
    }`,
  ];
  if (entry.comment) lines.push(`   注释：${entry.comment.replace(/\s+/g, " ").slice(0, 200)}`);
  lines.push(`   \`\`\`${lang}`);
  const ddl = clipText(entry.ddl.trim(), 1600);
  for (const row of ddl.split(/\r?\n/)) lines.push(`   ${row}`);
  lines.push("   ```");
  return lines;
}

async function searchLibrary(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const query = optionalString(args, "query") ?? "";
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  let kindFilter: AgentLibraryKind | "all" = "all";
  if (args.kind !== undefined && args.kind !== null) {
    if (args.kind !== "ddl" && args.kind !== "java" && args.kind !== "all") {
      throw new Error("kind 只能是 ddl、java 或 all");
    }
    kindFilter = args.kind;
  }
  let tagFilter: string | null = null;
  if (args.tag !== undefined && args.tag !== null) {
    if (typeof args.tag !== "string") throw new Error("tag 需要是字符串");
    const trimmed = args.tag.trim().replace(/^#+\s*/, "");
    if (trimmed) tagFilter = trimmed.toLowerCase();
  }
  const limit = optionalInt(args, "limit", 1, 100) ?? 30;
  const all = await getDomain(runtime, "library").list();
  const filtered = all.filter((entry) => {
    if (kindFilter !== "all" && entry.kind !== kindFilter) return false;
    if (tagFilter && !entry.tags.some((tag) => tag.trim().toLowerCase() === tagFilter)) {
      return false;
    }
    if (tokens.length > 0) {
      const hay = [
        entry.kind,
        entry.key,
        entry.name,
        entry.project,
        entry.tags.join(" "),
        entry.time ?? "",
        entry.comment ?? "",
        entry.ddl,
      ]
        .join("\n")
        .toLowerCase();
      if (!tokens.every((token) => hay.includes(token))) return false;
    }
    return true;
  });
  filtered.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "en") ||
      a.kind.localeCompare(b.kind) ||
      a.project.localeCompare(b.project) ||
      a.occurrence - b.occurrence,
  );
  const shown = filtered.slice(0, limit);
  if (all.length === 0) {
    return okResult("语句库还没有收录任何语句", "语句库为空（DDL 库与 Java 实体库都没有语句）。");
  }
  const lines = [
    `语句库共 ${all.length} 条，匹配 ${filtered.length} 条，显示 ${shown.length} 条：`,
    "",
  ];
  for (let index = 0; index < shown.length; index += 1) {
    lines.push(...renderLibraryEntry(shown[index], index + 1));
    lines.push("");
  }
  const data = clipText(lines.join("\n").trimEnd(), def.maxOutputChars);
  const hasFilter = tokens.length > 0 || tagFilter !== null || kindFilter !== "all";
  if (filtered.length === 0) return okResult("语句库没有匹配的条目", data);
  return okResult(
    hasFilter
      ? `语句库命中 ${filtered.length} 条（显示 ${shown.length} 条）`
      : `语句库共 ${all.length} 条（显示 ${shown.length} 条）`,
    data,
  );
}

async function addLibraryEntry(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const rawText = args.text;
  if (typeof rawText !== "string" || rawText.trim() === "") throw new Error("text 不能为空");
  const text = rawText.trim();
  const tags = args.tags === undefined || args.tags === null ? [] : parseLibraryTags(args.tags, "tags");
  let mode: "append" | "replace" = "append";
  if (args.mode !== undefined && args.mode !== null) {
    if (args.mode !== "append" && args.mode !== "replace") {
      throw new Error("mode 只能是 append 或 replace");
    }
    mode = args.mode;
  }
  const message = await getDomain(runtime, "library").add({ text, tags, mode });
  const lines = [
    message,
    `方式：${mode === "append" ? "新增同名语句" : "替换同名语句"}`,
    `标签：${tags.length ? tags.join(" / ") : "无"}`,
  ];
  return okResult(message, lines.join("\n"));
}

function describeLibraryTarget(entry: AgentLibraryEntry): string {
  return `[${entry.kind}] ${entry.name}（项目=${entry.project || "未分组"}，occurrence=${
    entry.occurrence
  }）`;
}

/** 按 kind + name 定位语句库目标；同名多份时必须靠 occurrence（可选 project）消歧。 */
async function resolveLibraryTarget(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<AgentLibraryEntry> {
  const kindRaw = requireString(args, "kind").toLowerCase();
  if (kindRaw !== "ddl" && kindRaw !== "java") throw new Error("kind 只能是 ddl 或 java");
  const kind = kindRaw as AgentLibraryKind;
  const name = requireString(args, "name");
  const occurrence = optionalInt(args, "occurrence", 0);
  const project = optionalString(args, "project");
  const all = await getDomain(runtime, "library").list();
  const query = name.replace(/`/g, "").trim().toLowerCase();
  const matched = all.filter((entry) => {
    if (entry.kind !== kind) return false;
    if (project !== undefined && entry.project !== project) return false;
    const entryName = entry.name.replace(/`/g, "").trim().toLowerCase();
    const entryKey = entry.key.trim().toLowerCase();
    return entryName === query || entryKey === query || entryName.split(".").pop() === query;
  });
  const candidates =
    occurrence === undefined
      ? matched
      : matched.filter((entry) => entry.occurrence === occurrence);
  if (candidates.length === 0) {
    if (occurrence !== undefined && matched.length > 0) {
      throw new Error(
        `没有找到 ${kind}「${name}」的 occurrence=${occurrence}（匹配到：${matched
          .map(describeLibraryTarget)
          .join("、")}）；先用 search_library 确认`,
      );
    }
    throw new Error(
      `语句库里没有找到 ${kind}「${name}」${
        project !== undefined ? `（项目=${project || "未分组"}）` : ""
      }；先用 search_library 查询`,
    );
  }
  if (candidates.length > 1) {
    throw new Error(
      `找到多条匹配 ${kind}「${name}」：${candidates
        .map(describeLibraryTarget)
        .join("、")}；请传 occurrence 或 project 精确定位`,
    );
  }
  return candidates[0];
}

async function updateLibraryEntry(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const target = await resolveLibraryTarget(args, runtime);
  let text: string | undefined;
  if (args.text !== undefined && args.text !== null) {
    if (typeof args.text !== "string" || args.text.trim() === "") {
      throw new Error("text 不能为空字符串（至少保留语句正文）");
    }
    text = args.text;
  }
  let tags: string[] | undefined;
  if (args.tags !== undefined && args.tags !== null) tags = parseLibraryTags(args.tags, "tags");
  if (text === undefined && tags === undefined) throw new Error("text 与 tags 至少传一个");
  const message = await getDomain(runtime, "library").update({ target, text, tags });
  const lines = [
    message,
    `目标：${describeLibraryTarget(target)}`,
    ...(tags !== undefined ? [`标签：${tags.length ? tags.join(" / ") : "无（已清空）"}`] : []),
  ];
  return okResult(message, lines.join("\n"));
}

async function deleteLibraryEntry(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const target = await resolveLibraryTarget(args, runtime);
  const message = await getDomain(runtime, "library").remove(target);
  return okResult(message, `${message}\n目标：${describeLibraryTarget(target)}`);
}

// ------------------------------------------------------------------ 工时记录

function roundHours(value: number): number {
  return Math.round(value * 100) / 100;
}

function worklogDateArg(raw: unknown, key: string): { label: string; key: number } {
  if (typeof raw !== "string" || raw.trim() === "") throw new Error(`${key} 不能为空`);
  const parsed = parseWorklogDateLabel(raw);
  if (!parsed) throw new Error(`${key} 需要 M.D 格式（如 12.22），收到「${raw.trim()}」`);
  return { label: `${parsed.month}.${parsed.day}`, key: parsed.month * 100 + parsed.day };
}

function worklogDateKeyOf(label: string): number | null {
  const parsed = parseWorklogDateLabel(label);
  return parsed ? parsed.month * 100 + parsed.day : null;
}

function parseWorklogItems(raw: unknown): AgentWorklogItem[] {
  if (!Array.isArray(raw)) throw new Error("items 需要是数组");
  if (raw.length > 200) throw new Error("items 一次最多 200 条");
  const items: AgentWorklogItem[] = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`items[${index}] 需要是对象`);
    }
    const record = entry as Record<string, unknown>;
    let hours: number | null = null;
    if (record.hours !== undefined && record.hours !== null) {
      if (typeof record.hours !== "number" || !Number.isFinite(record.hours) || record.hours < 0) {
        throw new Error(`items[${index}].hours 需要是非负数字`);
      }
      hours = roundHours(record.hours);
    }
    if (typeof record.content !== "string") {
      throw new Error(`items[${index}].content 需要是字符串`);
    }
    const contentText = record.content.replace(/\r\n?/g, "\n").trim();
    if (contentText === "" && hours == null) {
      throw new Error(`items[${index}].content 不能为空（除非同时填了 hours）`);
    }
    items.push({ hours, content: worklogLinesToContent(contentText) });
  });
  return items;
}

function sumItemHours(items: AgentWorklogItem[]): number | null {
  const values = items
    .map((item) => item.hours)
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  return roundHours(values.reduce((total, value) => total + value, 0));
}

function renderWorklogDay(day: AgentWorklogDay, todayLabel: string): string[] {
  const weekday = worklogWeekday(day.date);
  const effective = worklogDayHours(day);
  const meta = [weekday, day.date === todayLabel ? "今天" : ""].filter(Boolean).join(" · ");
  const totalText =
    day.hours != null
      ? `合计 ${roundHours(day.hours)} 小时`
      : effective != null
        ? `按条目合计 ${roundHours(effective)} 小时`
        : "工时未填";
  const lines = [
    `${day.date}${meta ? `（${meta}）` : ""} · ${day.items.length} 条 · ${totalText}`,
  ];
  if (day.items.length === 0) lines.push("  （无条目）");
  for (const item of day.items) {
    const contentLines = worklogContentToLines(item.content).split(/\r?\n/);
    const first = contentLines[0] ?? "";
    lines.push(`  - ${item.hours != null ? `[${roundHours(item.hours)} 小时] ` : ""}${first}`);
    for (const rest of contentLines.slice(1)) lines.push(`    ${rest}`);
  }
  return lines;
}

async function readWorklog(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  let fromKey: number | null = null;
  let toKey: number | null = null;
  let fromLabel = "";
  let toLabel = "";
  if (args.from !== undefined && args.from !== null) {
    const parsed = worklogDateArg(args.from, "from");
    fromKey = parsed.key;
    fromLabel = parsed.label;
  }
  if (args.to !== undefined && args.to !== null) {
    const parsed = worklogDateArg(args.to, "to");
    toKey = parsed.key;
    toLabel = parsed.label;
  }
  if (fromKey != null && toKey != null && fromKey > toKey) throw new Error("from 不能晚于 to");
  let tokens: string[] = [];
  if (args.query !== undefined && args.query !== null) {
    if (typeof args.query !== "string") throw new Error("query 需要是字符串");
    tokens = args.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  }
  const limit = optionalInt(args, "limit", 1, 200) ?? 30;
  const { path, exists, days } = await getDomain(runtime, "worklog").read();
  const filtered = days.filter((day) => {
    const key = worklogDateKeyOf(day.date);
    if (fromKey != null && (key == null || key < fromKey)) return false;
    if (toKey != null && (key == null || key > toKey)) return false;
    if (tokens.length > 0) {
      const hay = worklogSearchText(day);
      if (!tokens.every((token) => hay.includes(token))) return false;
    }
    return true;
  });
  const sorted = sortWorklogDays(filtered, "newest");
  const shown = sorted.slice(0, limit);
  const header = `工时记录：${path}${exists ? "" : "（文件不存在，可用 write_worklog_day 创建）"}`;
  if (days.length === 0) {
    return okResult(
      exists ? "工时记录还没有任何记录" : "工时记录文件不存在",
      `${header}\n还没有任何工时记录。`,
      path,
    );
  }
  const total = sumWorklogHours(days);
  const todayLabel = todayWorklogLabel();
  const lines = [
    header,
    `共 ${days.length} 天，合计 ${roundHours(total)} 小时；匹配 ${sorted.length} 天，显示 ${shown.length} 天（按日期从新到旧）：`,
    "",
    ...(shown.length === 0
      ? ["没有匹配指定条件的工时记录。"]
      : shown.flatMap((day) => [...renderWorklogDay(day, todayLabel), ""])),
  ];
  const rangeText =
    fromLabel || toLabel ? `（${fromLabel || "最早"} ~ ${toLabel || "最新"}）` : "";
  const data = clipText(lines.join("\n").trimEnd(), def.maxOutputChars);
  if (sorted.length === 0) return okResult("没有匹配的工时记录", data, path);
  return okResult(
    `工时记录 ${days.length} 天，匹配 ${sorted.length} 天（显示 ${shown.length} 天）${rangeText}`,
    data,
    path,
  );
}

async function writeWorklogDay(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const dateArg = worklogDateArg(args.date, "date");
  let mode: "replace" | "append" = "replace";
  if (args.mode !== undefined && args.mode !== null) {
    if (args.mode !== "replace" && args.mode !== "append") {
      throw new Error("mode 只能是 replace 或 append");
    }
    mode = args.mode;
  }
  const hoursRaw = optionalNumber(args, "hours", 0);
  const itemsRaw =
    args.items === undefined || args.items === null ? undefined : parseWorklogItems(args.items);
  const domain = getDomain(runtime, "worklog");
  const current = await domain.read();
  const days: AgentWorklogDay[] = current.days.map((day) => ({
    date: day.date,
    hours: day.hours,
    items: day.items.map((item) => ({ hours: item.hours, content: item.content })),
  }));
  const index = days.findIndex((day) => worklogDateKeyOf(day.date) === dateArg.key);
  const todayLabel = todayWorklogLabel();

  if (mode === "append" && index >= 0) {
    const base = days[index];
    const added = itemsRaw ?? [];
    if (added.length === 0 && hoursRaw === undefined) {
      return okResult(
        `没有变化：${base.date} 的条目与工时未填写`,
        [`${base.date} 保持原样：`, ...renderWorklogDay(base, todayLabel)].join("\n"),
        current.path,
      );
    }
    const combined = [...base.items, ...added];
    const nextHours =
      hoursRaw !== undefined
        ? roundHours(hoursRaw)
        : base.hours !== null
          ? base.hours
          : sumItemHours(combined);
    const nextDay: AgentWorklogDay = { date: base.date, hours: nextHours, items: combined };
    days[index] = nextDay;
    const saved = await domain.saveDays(days);
    return okResult(
      `已追加工时记录：${nextDay.date} → ${saved.path}`,
      [saved.message, ...renderWorklogDay(nextDay, todayLabel)].join("\n"),
      saved.path,
    );
  }

  const items = itemsRaw ?? [];
  const nextHours = hoursRaw !== undefined ? roundHours(hoursRaw) : sumItemHours(items);
  const nextDay: AgentWorklogDay = {
    date: index >= 0 ? days[index].date : dateArg.label,
    hours: nextHours,
    items,
  };
  if (index >= 0) days[index] = nextDay;
  else days.push(nextDay);
  const saved = await domain.saveDays(days);
  return okResult(
    `${index >= 0 ? "已更新" : "已新增"}工时记录：${nextDay.date} → ${saved.path}`,
    [saved.message, ...renderWorklogDay(nextDay, todayLabel)].join("\n"),
    saved.path,
  );
}

async function deleteWorklogDay(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const dateArg = worklogDateArg(args.date, "date");
  const domain = getDomain(runtime, "worklog");
  const current = await domain.read();
  const index = current.days.findIndex((day) => worklogDateKeyOf(day.date) === dateArg.key);
  if (index < 0) throw new Error(`工时记录里没有日期「${dateArg.label}」（先用 read_worklog 查看）`);
  const removed = current.days[index];
  const days: AgentWorklogDay[] = current.days
    .filter((_, position) => position !== index)
    .map((day) => ({
      date: day.date,
      hours: day.hours,
      items: day.items.map((item) => ({ hours: item.hours, content: item.content })),
    }));
  const saved = await domain.saveDays(days);
  const totalText =
    removed.hours != null
      ? `${roundHours(removed.hours)} 小时`
      : worklogDayHours(removed) != null
        ? `按条目 ${roundHours(worklogDayHours(removed) as number)} 小时`
        : "工时未填";
  return okResult(
    `已删除工时记录：${removed.date} → ${saved.path}`,
    [
      saved.message,
      `已删除 ${removed.date}（${removed.items.length} 条，${totalText}）`,
      `剩余 ${days.length} 天`,
    ].join("\n"),
    saved.path,
  );
}

// ------------------------------------------------------------------ 标签

async function listTags(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const pathRaw = args.path;
  const tagRaw = args.tag;
  if (pathRaw !== undefined && tagRaw !== undefined) throw new Error("path 与 tag 只能传一个");
  const query = optionalString(args, "query") ?? "";
  const limit = optionalInt(args, "limit", 1, 200);
  const domain = getDomain(runtime, "tags");
  if (pathRaw !== undefined && pathRaw !== null) {
    if (typeof pathRaw !== "string") throw new Error("path 需要是字符串");
    const path = normalizeVaultPath(pathRaw);
    if (!path) throw new Error("path 需要是仓库内相对路径（使用 / 分隔，不能是绝对路径或含 ..）");
    const got = await domain.get(path);
    if (got.tags.length === 0) {
      return okResult(`${got.path} 没有标签`, `${got.path} 没有任何标签。`, got.path);
    }
    const data = `${got.path} 的标签（${got.tags.length} 个）：\n${got.tags
      .map((tag) => `- #${tag}`)
      .join("\n")}`;
    return okResult(
      `${got.path} 有 ${got.tags.length} 个标签：${got.tags.map((tag) => `#${tag}`).join(" ")}`,
      data,
      got.path,
    );
  }
  if (tagRaw !== undefined && tagRaw !== null) {
    if (typeof tagRaw !== "string") throw new Error("tag 需要是字符串");
    const normalized = tagRaw.trim().replace(/^#+\s*/, "");
    if (!normalized) throw new Error("tag 不能为空");
    const all = await domain.list();
    const info = all.find((item) => item.name.toLowerCase() === normalized.toLowerCase());
    if (!info) return okResult(`仓库里没有标签 #${normalized}`, `没有找到标签 #${normalized}。`);
    const cap = limit ?? 50;
    const shown = info.notes.slice(0, cap);
    const lines = [
      `标签 #${info.name} 出现在 ${info.notes.length} 篇笔记：`,
      ...shown.map((note, index) => `${index + 1}. ${note}`),
    ];
    if (info.notes.length > shown.length) {
      lines.push(`…（还有 ${info.notes.length - shown.length} 篇，可用 limit 查看更多）`);
    }
    return okResult(
      `标签 #${info.name} 出现在 ${info.notes.length} 篇笔记`,
      clipText(lines.join("\n"), def.maxOutputChars),
    );
  }
  const all = await domain.list();
  if (all.length === 0) return okResult("仓库里还没有标签", "仓库里还没有任何标签。");
  const needle = query.trim().toLowerCase();
  const filtered = all.filter((item) => !needle || item.name.toLowerCase().includes(needle));
  const sorted = [...filtered].sort(
    (a, b) => b.notes.length - a.notes.length || a.name.localeCompare(b.name, "zh"),
  );
  if (sorted.length === 0) {
    return okResult(`没有匹配「${query.trim()}」的标签`, `没有匹配「${query.trim()}」的标签。`);
  }
  const cap = limit ?? 100;
  const shown = sorted.slice(0, cap);
  const lines = [`仓库共 ${all.length} 个标签，匹配 ${sorted.length} 个，显示 ${shown.length} 个：`];
  shown.forEach((item, index) => {
    const sample = item.notes.slice(0, 3).join("、");
    const more = item.notes.length > 3 ? " …" : "";
    lines.push(
      `${index + 1}. #${item.name}（${item.notes.length} 篇）${sample ? `：${sample}${more}` : ""}`,
    );
  });
  return okResult(
    `列出 ${shown.length} 个标签（共 ${all.length} 个）`,
    clipText(lines.join("\n"), def.maxOutputChars),
  );
}

async function editNoteTags(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const pathRaw = requireString(args, "path");
  const path = normalizeVaultPath(pathRaw);
  if (!path) throw new Error("path 需要是仓库内相对路径（使用 / 分隔，不能是绝对路径或含 ..）");
  const add = args.add === undefined || args.add === null ? [] : parseNoteTags(args.add, "add");
  const remove =
    args.remove === undefined || args.remove === null ? [] : parseNoteTags(args.remove, "remove");
  if (add.length === 0 && remove.length === 0) {
    throw new Error("add 与 remove 至少传一个非空标签数组");
  }
  const addLower = new Set(add.map((tag) => tag.toLowerCase()));
  const overlap = remove.filter((tag) => addLower.has(tag.toLowerCase()));
  if (overlap.length > 0) {
    throw new Error(`同一个标签不能同时添加和移除：${overlap.join("、")}`);
  }
  const result = await getDomain(runtime, "tags").edit({ path, add, remove });
  const data = [
    result.message,
    `路径：${result.path}`,
    `当前标签：${result.tags.length ? result.tags.map((tag) => `#${tag}`).join(" ") : "无"}`,
  ].join("\n");
  return okResult(result.message, data, result.path);
}

// ------------------------------------------------------------------ 单词本

function vocabWordArg(args: Record<string, unknown>): string {
  const raw = requireString(args, "word");
  if (/[\r\n|]/.test(raw)) throw new Error("word 不能包含换行或 |");
  return raw.toLowerCase();
}

function optionalFieldText(value: unknown, key: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} 需要是字符串`);
  return value.trim();
}

async function listVocabulary(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const query = optionalString(args, "query") ?? "";
  const learned = optionalBoolean(args, "learned");
  const limit = optionalInt(args, "limit", 1, 500) ?? 100;
  const all = await getDomain(runtime, "vocab").list();
  if (all.length === 0) return okResult("单词本还是空的", "单词本里还没有词条。");
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = all.filter((entry) => {
    if (learned !== undefined && entry.learned !== learned) return false;
    if (tokens.length > 0) {
      const hay = [entry.word, entry.meaning, entry.note, entry.phonetic, entry.meta]
        .join("\n")
        .toLowerCase();
      if (!tokens.every((token) => hay.includes(token))) return false;
    }
    return true;
  });
  const done = all.filter((entry) => entry.learned).length;
  const header = `单词本共 ${all.length} 词（待学习 ${all.length - done} / 已掌握 ${done}），匹配 ${
    filtered.length
  } 条，显示 ${Math.min(filtered.length, limit)} 条：`;
  if (filtered.length === 0) return okResult("单词本没有匹配的词条", header);
  const shown = filtered.slice(0, limit);
  const lines = [header, ""];
  shown.forEach((entry, index) => {
    lines.push(
      `${index + 1}. ${entry.word}${entry.learned ? "（已掌握）" : "（待学习）"}${
        entry.phonetic ? ` ${entry.phonetic}` : ""
      }`,
    );
    if (entry.meaning) lines.push(`   释义：${entry.meaning}`);
    if (entry.note) lines.push(`   备注：${entry.note}`);
    if (entry.meta) lines.push(`   记录：${entry.meta}`);
  });
  return okResult(
    `单词本匹配 ${filtered.length} 条（显示 ${shown.length} 条）`,
    clipText(lines.join("\n"), def.maxOutputChars),
  );
}

async function addVocabularyWord(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const word = vocabWordArg(args);
  const meaning = optionalFieldText(args.meaning, "meaning");
  const note = optionalFieldText(args.note, "note");
  const phonetic = optionalFieldText(args.phonetic, "phonetic");
  const result = await getDomain(runtime, "vocab").add({ word, meaning, note, phonetic });
  if (!result.added) {
    return errorResult(
      "单词本里已有该词",
      `单词本里已经有「${result.word}」，没有重复添加；要修改请用 update_vocabulary_word。`,
    );
  }
  const lines = [
    result.message,
    ...(meaning ? [`释义：${meaning}`] : []),
    ...(note ? [`备注：${note}`] : []),
    ...(phonetic ? [`音标：${phonetic}`] : []),
  ];
  return okResult(`已加入单词本：${result.word}`, lines.join("\n"));
}

async function updateVocabularyWord(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const word = vocabWordArg(args);
  const meaning = optionalFieldText(args.meaning, "meaning");
  const note = optionalFieldText(args.note, "note");
  const phonetic = optionalFieldText(args.phonetic, "phonetic");
  const learned = optionalBoolean(args, "learned");
  if (meaning === undefined && note === undefined && phonetic === undefined && learned === undefined) {
    throw new Error("meaning、note、phonetic、learned 至少传一个");
  }
  const result = await getDomain(runtime, "vocab").update({
    word,
    meaning,
    note,
    phonetic,
    learned,
  });
  return okResult(result.message, result.message);
}

async function removeVocabularyWord(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const word = vocabWordArg(args);
  const result = await getDomain(runtime, "vocab").remove({ word });
  return okResult(result.message, result.message);
}

// ------------------------------------------------------------------ 待办

function optionalTodoDate(args: Record<string, unknown>): string | undefined {
  const raw = args.date;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error("date 需要 YYYY-MM-DD 格式字符串");
  const text = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`date 需要 YYYY-MM-DD 格式（省略=今天），收到「${raw}」`);
  }
  return text;
}

function requireTodoIndex(args: Record<string, unknown>): number {
  const raw = args.index;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error("index 必须是来自 list_todos 的非负整数");
  }
  return raw;
}

function formatTodoRow(row: AgentTodoRow, marker = "-"): string {
  return `${marker} ${row.done ? "[x]" : "[ ]"} #${row.index} ${row.text}`;
}

async function listTodos(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const date = optionalTodoDate(args);
  const allOpen = optionalBoolean(args, "allOpen") === true;
  const includeDone = optionalBoolean(args, "includeDone") === true;
  const result = await getDomain(runtime, "todos").list({ date, allOpen, includeDone });
  if (allOpen) {
    const groups = result.groups ?? [];
    const total = groups.reduce((count, group) => count + group.items.length, 0);
    if (total === 0) return okResult("没有未完成的待办", "所有日期都没有未完成的待办。");
    const lines = [`所有未完成的待办：${groups.length} 个日期，共 ${total} 条（按日期从新到旧）：`, ""];
    for (const group of groups) {
      lines.push(
        `## ${group.date}${group.date === result.today ? "（今天）" : ""}（${group.items.length} 条）`,
      );
      for (const row of group.items) lines.push(formatTodoRow(row));
      lines.push("");
    }
    return okResult(
      `共有 ${total} 条未完成待办（${groups.length} 个日期）`,
      clipText(lines.join("\n").trimEnd(), def.maxOutputChars),
    );
  }
  const items = result.items;
  const doneCount = items.filter((row) => row.done).length;
  const heading = `待办 ${result.date}${result.date === result.today ? "（今天）" : ""}：${
    items.length
  } 条${includeDone && doneCount > 0 ? `（已完成 ${doneCount}）` : ""}`;
  if (items.length === 0) {
    return okResult(
      `${result.date} 没有待办`,
      `${heading}\n这一天没有${includeDone ? "" : "未完成的"}待办。`,
    );
  }
  const lines = [heading, ...items.map((row, index) => formatTodoRow(row, `${index + 1}.`))];
  return okResult(
    `待办 ${result.date}：${items.length} 条${includeDone && doneCount > 0 ? `（已完成 ${doneCount}）` : ""}`,
    clipText(lines.join("\n"), def.maxOutputChars),
  );
}

async function addTodo(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const text = requireString(args, "text");
  const date = optionalTodoDate(args);
  const result = await getDomain(runtime, "todos").add({ text, date });
  return okResult(result.message, result.message);
}

async function updateTodo(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const index = requireTodoIndex(args);
  const date = optionalTodoDate(args);
  let text: string | undefined;
  if (args.text !== undefined && args.text !== null) {
    if (typeof args.text !== "string" || args.text.trim() === "") throw new Error("text 不能为空字符串");
    text = args.text.trim();
  }
  const done = optionalBoolean(args, "done");
  if (text === undefined && done === undefined) throw new Error("text 与 done 至少传一个");
  const result = await getDomain(runtime, "todos").update({ date, index, text, done });
  return okResult(result.message, result.message);
}

async function deleteTodo(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const index = requireTodoIndex(args);
  const date = optionalTodoDate(args);
  const result = await getDomain(runtime, "todos").remove({ date, index });
  return okResult(result.message, result.message);
}

// ------------------------------------------------------------------ 摘要与分发

function labelText(value: unknown, max = 60): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function tagListLabel(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .join(" ");
}

export function describeDomainToolCall(
  name: string,
  args: Record<string, unknown>,
): string | null {
  switch (name) {
    case "search_library": {
      const query = labelText(args.query, 80);
      const kind = labelText(args.kind);
      const tag = labelText(args.tag).replace(/^#+\s*/, "");
      const filters = [
        query ? `「${query}」` : "",
        kind && kind !== "all" ? `（${kind}）` : "",
        tag ? `标签 #${tag}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return filters ? `搜索语句库 ${filters}` : "列出语句库";
    }
    case "add_library_entry": {
      const text = typeof args.text === "string" ? args.text : "";
      const mode = args.mode === "replace" ? "替换" : "新增";
      return `收录语句到语句库（${mode}，${text.length} 字符）`;
    }
    case "update_library_entry": {
      const kind = labelText(args.kind) || "ddl";
      const name = labelText(args.name, 80);
      const occurrence =
        typeof args.occurrence === "number" ? ` #${args.occurrence}` : "";
      return `编辑语句库 ${kind} ${name}${occurrence}`;
    }
    case "delete_library_entry": {
      const kind = labelText(args.kind) || "ddl";
      const name = labelText(args.name, 80);
      const occurrence =
        typeof args.occurrence === "number" ? ` #${args.occurrence}` : "";
      return `删除语句库 ${kind} ${name}${occurrence}`;
    }
    case "read_worklog": {
      const query = labelText(args.query, 60);
      const from = labelText(args.from);
      const to = labelText(args.to);
      const range = from || to ? `（${from || "最早"} ~ ${to || "最新"}）` : "";
      return `读取工时记录${range}${query ? `「${query}」` : ""}`;
    }
    case "write_worklog_day": {
      const date = labelText(args.date);
      const mode = args.mode === "append" ? "追加" : "保存";
      const items = Array.isArray(args.items) ? args.items.length : 0;
      return `${mode}工时记录 ${date}${items ? `（${items} 条）` : ""}`;
    }
    case "delete_worklog_day":
      return `删除工时记录 ${labelText(args.date)}`;
    case "list_tags": {
      if (args.path !== undefined && args.path !== null) {
        return `查看 ${labelText(args.path, 80)} 的标签`;
      }
      if (args.tag !== undefined && args.tag !== null) {
        return `查看标签 #${labelText(args.tag).replace(/^#+\s*/, "")} 的笔记`;
      }
      const query = labelText(args.query, 60);
      return query ? `列出标签（过滤「${query}」）` : "列出仓库标签";
    }
    case "edit_note_tags": {
      const path = labelText(args.path, 80);
      const add = tagListLabel(args.add);
      const remove = tagListLabel(args.remove);
      const parts = [add ? `+${add}` : "", remove ? `-${remove}` : ""].filter(Boolean).join(" ");
      return `修改 ${path} 的标签${parts ? `（${parts}）` : ""}`;
    }
    case "list_vocabulary": {
      const query = labelText(args.query, 60);
      const filter =
        args.learned === true ? "已掌握" : args.learned === false ? "待学习" : "";
      return `查看单词本${filter ? `（${filter}）` : ""}${query ? `「${query}」` : ""}`;
    }
    case "add_vocabulary_word":
      return `添加单词 ${labelText(args.word, 60)}`;
    case "update_vocabulary_word":
      return `修改单词 ${labelText(args.word, 60)}`;
    case "remove_vocabulary_word":
      return `删除单词 ${labelText(args.word, 60)}`;
    case "list_todos": {
      if (args.allOpen === true) return "查看所有未完成待办";
      const date = labelText(args.date);
      return date ? `查看 ${date} 待办` : "查看今天待办";
    }
    case "add_todo": {
      const date = labelText(args.date);
      return `添加待办${date ? `（${date}）` : ""}：${labelText(args.text, 80)}`;
    }
    case "update_todo": {
      const date = labelText(args.date);
      const index = typeof args.index === "number" ? ` #${args.index}` : "";
      return `修改待办${index}${date ? `（${date}）` : ""}`;
    }
    case "delete_todo": {
      const date = labelText(args.date);
      const index = typeof args.index === "number" ? ` #${args.index}` : "";
      return `删除待办${index}${date ? `（${date}）` : ""}`;
    }
    default:
      return null;
  }
}

/** 执行领域工具；未知工具返回 null（由 executors 兜底报「没有实现」）。 */
export async function runDomainTool(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult | null> {
  try {
    switch (def.name) {
      case "search_library":
        return await searchLibrary(def, args, runtime);
      case "add_library_entry":
        return await addLibraryEntry(args, runtime);
      case "update_library_entry":
        return await updateLibraryEntry(args, runtime);
      case "delete_library_entry":
        return await deleteLibraryEntry(args, runtime);
      case "read_worklog":
        return await readWorklog(def, args, runtime);
      case "write_worklog_day":
        return await writeWorklogDay(args, runtime);
      case "delete_worklog_day":
        return await deleteWorklogDay(args, runtime);
      case "list_tags":
        return await listTags(def, args, runtime);
      case "edit_note_tags":
        return await editNoteTags(args, runtime);
      case "list_vocabulary":
        return await listVocabulary(def, args, runtime);
      case "add_vocabulary_word":
        return await addVocabularyWord(args, runtime);
      case "update_vocabulary_word":
        return await updateVocabularyWord(args, runtime);
      case "remove_vocabulary_word":
        return await removeVocabularyWord(args, runtime);
      case "list_todos":
        return await listTodos(def, args, runtime);
      case "add_todo":
        return await addTodo(args, runtime);
      case "update_todo":
        return await updateTodo(args, runtime);
      case "delete_todo":
        return await deleteTodo(args, runtime);
      default:
        return null;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResult(`${def.name} 失败`, message);
  }
}
