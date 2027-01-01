/**
 * 语句库管理（0.39 用户反馈「语句库完全放弃现有页面设计，从零开始复用速记管理
 * 面板」）：整页结构完全照搬 CaptureManager（Inbox）——cm-root 页头（标题/
 * 副标题/统计/搜索/刷新/⋯/关闭）、cm-seg 分段（数据表 / Java 实体）、
 * cm-toolbar（筛选/标签/日期/排序 + active chips + 计数，勾选后原位切批量栏）、
 * cm-list 行（勾选框 + 名字/预览 + 时间/标签/COMMENT meta + 行尾
 * 「定位/标签/⋯」）、cm-empty 空态、cm-hints 快捷提示、cm-drawer 详情抽屉
 * （备注 + 标签 chips + SQL/Java 关键字高亮语句）。
 *
 * 二轮反馈落点：
 * - 「点击行上的标签按钮显示交互逻辑对齐速记」：行上 标签 按钮 = Inbox 同款
 *   行内输入框（Enter 添加并关闭 · Esc 取消 · 失焦也添加），不再是开抽屉；
 * - 「对齐速记的筛选按钮」：工具栏 筛选/标签/日期/排序 四件套同 Inbox；
 * - 「目前 ddl 添加时没有设置时间，类似地给 ddl 也添加时间」：收录时在语句
 *   上方写 `-- @time: YYYY-MM-DD HH:mm`（App 侧 nowStamp），行上显示时间、
 *   日期筛选与「最新收录」排序、按 今天/昨天/更早 分组都吃这个字段；
 * - 「在 ddl 行上显示 comment，点击行进入详情要支持关键字高亮」：行 meta 里
 *   展示表级 COMMENT（lib/ddl.ts 的 tableCommentOf），抽屉语句块用
 *   tokenizeSql/tokenizeJava 上色（与 DDL 悬浮卡同一组 qn-sql-* 类）。
 *
 * 标签语义：一条语句可挂多个标签，落盘是语句上方的 `@tags` 行（没有时回落
 * `## 项目` 段落名）；批量「添加标签」与现有标签取并集，绝不误删。
 * 增删改的落盘都在 App 侧（读盘-改-写盘-重载一条线），组件只管展示与触发。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ddlEntryName,
  entryTimeOf,
  tableCommentOf,
  tokenizeSql,
  type DdlLibrary,
} from "../lib/ddl";
import type { ClassLibrary } from "../lib/javaEntity";
import { tokenizeJava } from "../lib/javaEntity";
import { normalizeTagName } from "../lib/tags";
import { keywordMatchRanges, stepKeywordHit } from "../lib/codeSearch";
import DrawerResizer, { useDrawerWidth } from "./DrawerResizer";
import { IconCalendar, IconListTree, IconRefresh, IconSearch, IconTag, IconX } from "./icons";

export type LibraryKind = "ddl" | "java";

interface LibraryRow {
  /** 库 Map 的键（表名小写 / 类名原名），定位/删除用它。 */
  key: string;
  /** 显示名（表名从语句里反查原大小写；类名即键）。 */
  name: string;
  /** 生效标签（显式 @tags 行；没有该行时=段落名）。 */
  tags: string[];
  /** 语句所在段落（落盘定位/删除/标签的定位键，不直接展示成「项目」）。 */
  project: string;
  /** 收录时间（@time 行；老语句没有=undefined）。 */
  time?: string;
  /** 表级 COMMENT（仅 DDL；行 meta 与抽屉备注展示）。 */
  comment: string | null;
  ddl: string;
  kind: LibraryKind;
  /** 同一（库+键+段落）下的第几条（0 基）：0.39.21 同名新增允许同段多条，
   *  行身份必须带上它，否则重复条目撞 React key、抽屉开错行 */
  occurrence: number;
}

/** 行身份：库 + 键 + 所在段落 + 同段序号（同名语句可在不同段落/同段多份）。 */
function rowIdOf(row: LibraryRow): string {
  return `${row.kind}\u0000${row.key}\u0000${row.project}\u0000${row.occurrence}`;
}

/** 「无标签」筛选的哨兵值。 */
const NO_TAG = "\u0000none";

/** 语句的第一行（行预览用）：剥掉空行与围栏残留。 */
function firstLine(ddl: string): string {
  const line = ddl.split("\n").find((part) => part.trim() !== "") ?? "";
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

type SortKey = "newest" | "oldest" | "nameAsc" | "nameDesc";
type DateRange = "any" | "today" | "yesterday" | "7d" | "30d";

const SORT_LABELS: Record<SortKey, string> = {
  newest: "最新收录",
  oldest: "最早收录",
  nameAsc: "名称 A→Z",
  nameDesc: "名称 Z→A",
};

const DATE_LABELS: Record<Exclude<DateRange, "any">, string> = {
  today: "今天",
  yesterday: "昨天",
  "7d": "最近 7 天",
  "30d": "最近 30 天",
};

/** 本地日期串（YYYY-MM-DD；toISOString 是 UTC，不能用）。 */
function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")}`;
}

/** 行上的时间：今天显示 HH:mm，更早 MM-DD HH:mm（同 Inbox 口径）。 */
function fmtRowTime(time: string | undefined, today: string): string {
  const ts = entryTimeOf(time);
  if (!ts) return "";
  const date = new Date(ts);
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const day = localDate(date);
  return day === today ? hhmm : `${day.slice(5)} ${hhmm}`;
}

/**
 * 抽屉里的语句块：tokenizeSql/tokenizeJava 上色（与 DDL 悬浮卡同一组
 * qn-sql-* 类）；token 之间的空隙按原文穿插普通文本，`pre` 保留换行与缩进。
 *
 * 0.40.11（12-22 下午用户需求「添加关键字搜索功能」）：在原有 token 上色之上叠
 * 关键字高亮——按 keywordMatchRanges 算好的原文区间切分 token/普通文本，命中
 * 包 <mark class="lib-code-hit">，当前命中再带 is-current 并滚动到可视区。
 */
function HighlightedCode({
  code,
  lang,
  query = "",
  activeHit = 0,
}: {
  code: string;
  lang: "sql" | "java";
  query?: string;
  activeHit?: number;
}) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const hits = useMemo(() => keywordMatchRanges(code, query), [code, query]);
  const nodes = useMemo(() => {
    const tokens = lang === "java" ? tokenizeJava(code) : tokenizeSql(code);
    const out: ReactNode[] = [];
    let keySeed = 0;
    const pushPiece = (from: number, to: number, cls: string | null) => {
      if (from >= to) return;
      const pieces: ReactNode[] = [];
      let cursor = from;
      while (cursor < to) {
        const hitIndex = hits.findIndex((hit) => hit.to > cursor && hit.from < to);
        if (hitIndex < 0) {
          pieces.push(code.slice(cursor, to));
          break;
        }
        const hit = hits[hitIndex];
        const start = Math.max(cursor, hit.from);
        if (start > cursor) pieces.push(code.slice(cursor, start));
        const end = Math.min(to, hit.to);
        pieces.push(
          <mark
            key={`h${keySeed++}`}
            className={`lib-code-hit${hitIndex === activeHit ? " is-current" : ""}`}
            data-hit={hitIndex}
          >
            {code.slice(start, end)}
          </mark>,
        );
        cursor = end;
      }
      if (cls) {
        out.push(
          <span key={`t${keySeed++}`} className={cls}>
            {pieces}
          </span>,
        );
      } else {
        out.push(...pieces);
      }
    };
    let cursor = 0;
    for (const token of tokens) {
      if (token.from > cursor) pushPiece(cursor, token.from, null);
      const tokenEnd = token.from + token.text.length;
      pushPiece(token.from, tokenEnd, `qn-sql-${token.cls}`);
      cursor = Math.max(cursor, tokenEnd);
    }
    if (cursor < code.length) pushPiece(cursor, code.length, null);
    return out;
  }, [code, lang, hits, activeHit]);
  useEffect(() => {
    const host = preRef.current;
    if (!host) return;
    const mark = host.querySelector<HTMLElement>(".lib-code-hit.is-current");
    mark?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, query, code]);
  return (
    <pre ref={preRef} className="lib-drawer-code">
      {nodes}
    </pre>
  );
}

type Toast = { text: string; kind: "ok" | "error" } | null;

export default function LibraryManagerDialog({
  onClose,
  tables,
  classes,
  ddlPath,
  javaPath,
  onJump,
  onDelete,
  onEdit,
  onSetTags,
  onBatchDelete,
  onOpenNote,
  onRefresh,
}: {
  onClose: () => void;
  /** 表名（小写键）→ 语句；Java 实体同名用 classes。 */
  tables: DdlLibrary;
  classes: ClassLibrary;
  ddlPath: string;
  /** 实体库笔记路径；空串 = 实体库关闭（隐藏分段）。 */
  javaPath: string;
  /** 落盘定位键 =（名, 所在段落, 同名序）：0.39.29 项目段落退役后 (名, 项目)
   *  不再唯一，occurrence（解析序=文档序）区分同名的多份。 */
  onJump: (kind: LibraryKind, name: string, project: string, occurrence: number | null) => void;
  /** 落盘由父组件做；抛错显示在面板里。 */
  onDelete: (kind: LibraryKind, name: string, project: string, occurrence: number | null) => Promise<string>;
  /**
   * 编辑语句本体（0.39.16 用户反馈「语句库中的内容无法编辑」）：按（旧显示名,
   * 所在段落, 同名序）定位整段替换，返回结果文案。
   */
  onEdit: (kind: LibraryKind, name: string, project: string, draft: string, occurrence: number | null) => Promise<string>;
  /**
   * 设置/添加标签：items 是（名, 所在段落, 同名序）三元组；mode="set" 整组覆盖，
   * "add" 与现有标签取并集。一次读盘批量改一次写盘。
   */
  onSetTags: (
    kind: LibraryKind,
    items: { name: string; project: string; occurrence: number | null }[],
    tags: string[],
    mode: "set" | "add",
  ) => Promise<string>;
  /** 批量删除。 */
  onBatchDelete: (kind: LibraryKind, items: { name: string; project: string; occurrence: number | null }[]) => Promise<string>;
  onOpenNote: (kind: LibraryKind) => void;
  /** 重新读取仓库里的库笔记（页头刷新钮）。 */
  onRefresh?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [libFilter, setLibFilter] = useState<LibraryKind>("ddl");
  /** 0.40.11（12-22 下午用户反馈「语句库进行搜索时，默认搜索表加实体，点击这个
   *  按钮进行切换」）：搜索态下的范围——默认 all（表 + 实体一起搜），点分段切换。 */
  const [searchKind, setSearchKind] = useState<"all" | LibraryKind>("all");
  /** 抽屉里语句块的关键字搜索（0.40.11「添加关键字搜索功能」）。 */
  const [codeQuery, setCodeQuery] = useState("");
  const [codeHit, setCodeHit] = useState(0);
  /** 抽屉可拖动改宽（0.40.11「这个支持拖动修改宽度」），按页面独立持久化。 */
  const drawerWidth = useDrawerWidth("quicknote.ui.libraryDrawerWidth", 420);
  const [tagSel, setTagSel] = useState<Set<string>>(new Set());
  const [dateRange, setDateRange] = useState<DateRange>("any");
  const [sort, setSort] = useState<SortKey>("newest");
  const [tagSearch, setTagSearch] = useState("");
  const [popover, setPopover] = useState<"tags" | "date" | "sort" | "more" | null>(null);
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  /** 行上「标签」按钮的行内输入框（Inbox 同款；一次只有一行在加）。 */
  const [tagEditKey, setTagEditKey] = useState<string | null>(null);
  const tagInputRef = useRef<HTMLInputElement | null>(null);
  const [drawerKey, setDrawerKey] = useState<string | null>(null);
  const [drawerTagDraft, setDrawerTagDraft] = useState("");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bulkTagOpen, setBulkTagOpen] = useState(false);
  const [bulkTagDraft, setBulkTagDraft] = useState("");
  const [bulkConfirm, setBulkConfirm] = useState(false);
  /** 两步确认删除（行菜单 / 抽屉共用）。 */
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  /** 编辑语句弹层（0.39.16）：行菜单/抽屉打开，右键那种「只能看不能改」的痛点。 */
  const [editRow, setEditRow] = useState<LibraryRow | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editMessage, setEditMessage] = useState<{ text: string; kind: "ok" | "error" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const lastCheckedRef = useRef<string | null>(null);

  const today = localDate(new Date());
  const yesterday = localDate(new Date(Date.now() - 86400000));

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Esc 的消费顺序：详情抽屉 → 菜单/弹层 → 交给 App 关整页（App 派发
  // qn-library-esc 并检查 preventDefault，见 App 的全局 Esc）
  useEffect(() => {
    const onEsc = (event: Event) => {
      if (editRow) {
        event.preventDefault();
        if (!editBusy) setEditRow(null);
        return;
      }
      if (drawerKey) {
        event.preventDefault();
        setDrawerKey(null);
        return;
      }
      if (popover || rowMenu) {
        event.preventDefault();
        setPopover(null);
        setRowMenu(null);
      }
    };
    window.addEventListener("qn-library-esc", onEsc);
    return () => window.removeEventListener("qn-library-esc", onEsc);
  }, [drawerKey, editRow, editBusy, popover, rowMenu]);

  const includeJava = javaPath.trim() !== "";
  // 实体库关闭（javaPath 空）时锁在数据表分段
  const activeLib: LibraryKind = includeJava ? libFilter : "ddl";

  const rows: LibraryRow[] = useMemo(() => {
    const out: LibraryRow[] = [];
    // 同（库+键+段落）下的条数计数——0.39.21 同名新增后同段可能有多份
    const seen = new Map<string, number>();
    const occurrenceOf = (kind: LibraryKind, key: string, project: string) => {
      const id = `${kind}\u0000${key}\u0000${project}`;
      const next = seen.get(id) ?? 0;
      seen.set(id, next + 1);
      return next;
    };
    for (const [key, entries] of tables) {
      for (const entry of entries) {
        out.push({
          key,
          name: ddlEntryName(entry.ddl) || key,
          tags: entry.tags,
          project: entry.project,
          time: entry.time,
          comment: tableCommentOf(entry.ddl),
          ddl: entry.ddl,
          kind: "ddl",
          occurrence: occurrenceOf("ddl", key, entry.project),
        });
      }
    }
    if (includeJava) {
      for (const [key, entries] of classes) {
        for (const entry of entries) {
          out.push({
            key,
            name: key,
            tags: entry.tags,
            project: entry.project,
            time: entry.time,
            comment: null,
            ddl: entry.ddl,
            kind: "java",
            occurrence: occurrenceOf("java", key, entry.project),
          });
        }
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name, "en") || a.kind.localeCompare(b.kind));
    return out;
  }, [tables, classes, includeJava]);

  const scoped = useMemo(() => rows.filter((row) => row.kind === activeLib), [rows, activeLib]);
  // 0.39.20 搜索跨库：占位符承诺「搜索表名 / 类名 / 标签」，但此前 query 只在当前
  // 分段（scoped）里筛——在「数据表」分段搜类名永远零结果（用户实锤「只能搜索当前
  // 选定的数据表内的表名」）。有查询词时扩大到两库，清空回到分段浏览；标签/日期
  // 筛选继续在结果集上生效。
  const searching = query.trim() !== "";
  const searchBase = useMemo(() => {
    if (!searching) return scoped;
    // 搜索默认同时搜数据表 + Java 实体；点分段按钮切到某一类（searchKind）
    if (!includeJava || searchKind === "all") return rows;
    return rows.filter((row) => row.kind === searchKind);
  }, [rows, scoped, searching, includeJava, searchKind]);

  /** 标签聚合（筛选弹层用；多标签行在每个标签下各计一次）。 */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    // 计数口径跟随当前结果范围（浏览=当前分段；搜索=搜索范围内的表/实体）
    for (const row of searchBase) {
      if (row.tags.length === 0) untagged += 1;
      for (const tag of row.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const tags = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh"));
    return { tags, untagged };
  }, [searchBase]);

  // 12-16 用户反馈「语句库中搜索是只搜索标题不搜索内容的吗」：此前只在名称/标签/
  // 段落/comment/ddl 第一行里搜（firstLine(row.ddl)），字段名/类型/源码正文都搜不到
  //（搜「映射类型」/「mappingTypeEnum」0 命中）。改为搜**整段语句内容**；大文本
  // 小写化一次缓存，按 query 只做 includes。
  const haystacks = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(
        rowIdOf(row),
        `${row.name}\n${row.tags.join(" ")}\n${row.project}\n${row.comment ?? ""}\n${row.ddl}`.toLowerCase(),
      );
    }
    return map;
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const now = Date.now();
    return searchBase.filter((row) => {
      if (tagSel.size > 0) {
        const hit = [...tagSel].some((tag) =>
          tag === NO_TAG ? row.tags.length === 0 : row.tags.includes(tag),
        );
        if (!hit) return false;
      }
      if (dateRange !== "any") {
        const ts = entryTimeOf(row.time);
        if (!ts) return false;
        const day = localDate(new Date(ts));
        if (dateRange === "today" && day !== today) return false;
        if (dateRange === "yesterday" && day !== yesterday) return false;
        if (dateRange === "7d" && ts < now - 7 * 86400000) return false;
        if (dateRange === "30d" && ts < now - 30 * 86400000) return false;
      }
      if (!q) return true;
      return (haystacks.get(rowIdOf(row)) ?? "").includes(q);
    });
  }, [searchBase, query, tagSel, dateRange, today, yesterday, haystacks]);

  const sorted = useMemo(() => {
    const list = [...filtered];
    if (sort === "nameAsc") {
      list.sort((a, b) => a.name.localeCompare(b.name, "en") || a.kind.localeCompare(b.kind));
    } else if (sort === "nameDesc") {
      list.sort((a, b) => b.name.localeCompare(a.name, "en") || a.kind.localeCompare(b.kind));
    } else if (sort === "oldest") {
      list.sort((a, b) => entryTimeOf(a.time) - entryTimeOf(b.time));
    } else {
      list.sort((a, b) => entryTimeOf(b.time) - entryTimeOf(a.time));
    }
    return list;
  }, [filtered, sort]);

  /** 日期分组：今天 / 昨天 / 更早（按收录时间；名称排序时不分组）。 */
  const groups = useMemo(() => {
    if (sort === "nameAsc" || sort === "nameDesc") {
      return [{ key: "all", label: "", rows: sorted }];
    }
    const order: { key: string; label: string; rows: LibraryRow[] }[] = [
      { key: "today", label: "今天", rows: [] },
      { key: "yesterday", label: "昨天", rows: [] },
      { key: "earlier", label: "更早", rows: [] },
    ];
    const map = new Map(order.map((group) => [group.key, group]));
    for (const row of sorted) {
      const ts = entryTimeOf(row.time);
      const day = ts ? localDate(new Date(ts)) : "";
      const bucket = day === today ? "today" : day === yesterday ? "yesterday" : "earlier";
      map.get(bucket)!.rows.push(row);
    }
    return order.filter((group) => group.rows.length > 0);
  }, [sorted, today, yesterday, sort]);

  /** 渲染顺序（Shift 范围多选 / 全选的基准）。 */
  const visibleRows = useMemo(() => groups.flatMap((group) => group.rows), [groups]);

  const drawerRow = drawerKey
    ? rows.find((row) => rowIdOf(row) === drawerKey) ?? null
    : null;
  // 语句被删掉后抽屉自动收起
  useEffect(() => {
    if (drawerKey && !drawerRow) setDrawerKey(null);
  }, [drawerKey, drawerRow]);
  // 换一条语句时清空抽屉里的标签草稿与语句内搜索
  useEffect(() => {
    setDrawerTagDraft("");
    setCodeQuery("");
    setCodeHit(0);
  }, [drawerKey]);

  const rowById = (id: string | null) => (id ? rows.find((row) => rowIdOf(row) === id) ?? null : null);

  const clearSel = () => {
    setSel(new Set());
    setBulkTagOpen(false);
    setBulkConfirm(false);
    setBulkTagDraft("");
  };
  const resetFilters = () => {
    setTagSel(new Set());
    setDateRange("any");
    setConfirmKey(null);
    clearSel();
  };
  const switchLib = (kind: LibraryKind) => {
    setLibFilter(kind);
    setQuery("");
    resetFilters();
    setPopover(null);
    setRowMenu(null);
    setDrawerKey(null);
  };

  const toggleTagFilter = (tag: string) => {
    setTagSel((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
    setConfirmKey(null);
    clearSel();
  };

  const toggleSel = (id: string, range = false, from?: string) => {
    setSel((prev) => {
      const next = new Set(prev);
      if (range) {
        const ordered = visibleRows.map((row) => rowIdOf(row));
        const a = ordered.indexOf(from ?? id);
        const b = ordered.indexOf(id);
        if (a >= 0 && b >= 0) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i += 1) next.add(ordered[i]);
          return next;
        }
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    lastCheckedRef.current = id;
  };

  /** 批量添加标签（与现有标签取并集；Inbox 批量「添加标签」同口径）。 */
  const addBulkTag = async () => {
    const tag = normalizeTagName(bulkTagDraft);
    if (!tag) {
      setToast({ text: "标签名不合法（不能含空格）", kind: "error" });
      return;
    }
    if (sel.size === 0) return;
    setBusy(true);
    try {
      const text = await onSetTags(
        activeLib,
        [...sel]
          .map((id) => rowById(id))
          .filter((row): row is LibraryRow => row !== null)
          .map((row) => ({ name: row.name, project: row.project, occurrence: row.occurrence })),
        [tag],
        "add",
      );
      setToast({ text, kind: "ok" });
      clearSel();
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  /** 行上「标签」输入框的提交（Inbox 同款：追加一个标签）。 */
  const addRowTag = async (row: LibraryRow, rawName: string) => {
    const tag = normalizeTagName(rawName);
    if (!tag) {
      setToast({ text: "标签名不合法（不能含空格）", kind: "error" });
      return;
    }
    if (row.tags.some((entry) => entry.toLowerCase() === tag.toLowerCase())) {
      setToast({ text: `「${row.name}」已带有 #${tag}`, kind: "ok" });
      return;
    }
    setBusy(true);
    try {
      // 0.39.12：mode="add"（与现有标签取并集，语义同 [...row.tags, tag]）——
      // 返回文案自带标签名（「已给 N 条语句添加标签（#xx）」），与批量/速记对齐；
      // 旧 "set" 的返回「已更新 N 条语句的标签」不说加了什么
      const text = await onSetTags(
        row.kind,
        [{ name: row.name, project: row.project, occurrence: row.occurrence }],
        [tag],
        "add",
      );
      setToast({ text, kind: "ok" });
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  /** 抽屉里加/删标签（整组覆盖）。 */
  const setDrawerTags = async (tags: string[], okText: string) => {
    if (!drawerRow) return;
    setBusy(true);
    try {
      const text = await onSetTags(
        drawerRow.kind,
        [{ name: drawerRow.name, project: drawerRow.project, occurrence: drawerRow.occurrence }],
        tags,
        "set",
      );
      setToast({ text: text || okText, kind: "ok" });
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const addDrawerTag = async () => {
    const tag = normalizeTagName(drawerTagDraft);
    if (!tag || !drawerRow) return;
    if (drawerRow.tags.some((entry) => entry.toLowerCase() === tag.toLowerCase())) {
      setDrawerTagDraft("");
      return;
    }
    await setDrawerTags([...drawerRow.tags, tag], `已给「${drawerRow.name}」加上 #${tag}`);
    setDrawerTagDraft("");
  };

  const removeDrawerTag = async (tag: string) => {
    if (!drawerRow) return;
    await setDrawerTags(
      drawerRow.tags.filter((entry) => entry !== tag),
      `已移除标签 #${tag}`,
    );
  };

  const copyStatement = async (row: LibraryRow) => {
    try {
      await navigator.clipboard.writeText(row.ddl);
      setToast({ text: `已复制「${row.name}」的${row.kind === "ddl" ? "建表语句" : "源码"}`, kind: "ok" });
    } catch {
      setToast({ text: "复制失败：剪贴板不可用", kind: "error" });
    }
  };

  /** 0.39.46 用户需求「添加一个选项，复制名称」：只复制表名/实体类名（不带语句）。 */
  const copyName = async (row: LibraryRow) => {
    try {
      await navigator.clipboard.writeText(row.name);
      setToast({ text: `已复制名称「${row.name}」`, kind: "ok" });
    } catch {
      setToast({ text: "复制失败：剪贴板不可用", kind: "error" });
    }
  };

  const runDelete = async (row: LibraryRow) => {
    const id = rowIdOf(row);
    if (confirmKey !== id) {
      setConfirmKey(id);
      return;
    }
    setBusy(true);
    try {
      const text = await onDelete(row.kind, row.name, row.project, row.occurrence);
      setToast({ text, kind: "ok" });
      if (drawerKey === id) setDrawerKey(null);
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setBusy(false);
      setConfirmKey(null);
      setRowMenu(null);
    }
  };

  /** 打开编辑弹层：草稿=语句本体（不带围栏）。 */
  const openEdit = (row: LibraryRow) => {
    setEditRow(row);
    setEditDraft(row.ddl);
    setEditMessage(null);
    setRowMenu(null);
  };

  const closeEdit = () => {
    if (editBusy) return;
    setEditRow(null);
    setEditMessage(null);
  };

  const saveEdit = async () => {
    if (!editRow || editBusy) return;
    if (!editDraft.trim()) {
      setEditMessage({ text: "语句不能为空", kind: "error" });
      return;
    }
    setEditBusy(true);
    setEditMessage(null);
    try {
      const text = await onEdit(editRow.kind, editRow.name, editRow.project, editDraft, editRow.occurrence);
      setToast({ text, kind: "ok" });
      setEditRow(null);
      if (drawerKey === rowIdOf(editRow)) setDrawerKey(null);
    } catch (e) {
      setEditMessage({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setEditBusy(false);
    }
  };

  const runBulkDelete = async () => {
    if (sel.size === 0) return;
    if (!bulkConfirm) {
      setBulkConfirm(true);
      return;
    }
    setBusy(true);
    try {
      const text = await onBatchDelete(
        activeLib,
        [...sel]
          .map((id) => rowById(id))
          .filter((row): row is LibraryRow => row !== null)
          .map((row) => ({ name: row.name, project: row.project, occurrence: row.occurrence })),
      );
      setToast({ text, kind: "ok" });
      clearSel();
    } catch (e) {
      setToast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
    } finally {
      setBusy(false);
      setBulkConfirm(false);
    }
  };

  const selectAllVisible = () => {
    setSel(new Set(visibleRows.map((row) => rowIdOf(row))));
    setPopover(null);
  };

  const activeChips: { label: string; clear: () => void }[] = [];
  for (const tag of tagSel) {
    activeChips.push({
      label: tag === NO_TAG ? "无标签" : `#${tag}`,
      clear: () => {
        setTagSel((prev) => {
          const next = new Set(prev);
          next.delete(tag);
          return next;
        });
        setConfirmKey(null);
        clearSel();
      },
    });
  }
  if (dateRange !== "any") {
    activeChips.push({
      label: DATE_LABELS[dateRange],
      clear: () => {
        setDateRange("any");
        setConfirmKey(null);
        clearSel();
      },
    });
  }
  if (sort !== "newest") {
    activeChips.push({
      label: SORT_LABELS[sort],
      clear: () => {
        setSort("newest");
        setConfirmKey(null);
        clearSel();
      },
    });
  }

  const tagList = tagCounts.tags.filter(
    (tag) => !tagSearch.trim() || tag.name.toLowerCase().includes(tagSearch.trim().toLowerCase()),
  );

  // 抽屉内语句关键字搜索的命中列表（当前命中循环取模，查询/语句变化时重置）
  const codeHits = drawerRow ? keywordMatchRanges(drawerRow.ddl, codeQuery) : [];
  const activeCodeHit =
    codeHits.length > 0 ? ((codeHit % codeHits.length) + codeHits.length) % codeHits.length : 0;
  const stepCodeHit = (step: 1 | -1) => {
    if (codeHits.length === 0) return;
    setCodeHit((prev) => stepKeywordHit(prev % codeHits.length, codeHits.length, step));
  };

  return (
    <div className="cm-root lib-page">
      {/* ------------------------------------------------------------ 页头 */}
      <div className="cm-head">
        <div className="cm-head-titles">
          <h2 className="cm-title">语句库</h2>
          <p className="cm-subtitle">查看、定位与整理已收录的数据表 / 实体类</p>
        </div>
        <span className="cm-spacer" />
        <span className="cm-head-stats" title="已收录的数据表与实体类数量">
          <b>{tables.size}</b> 数据表
          {includeJava && (
            <>
              <i>·</i>
              <b>{classes.size}</b> 实体类
            </>
          )}
        </span>
        <input
          type="text"
          className="cm-search"
          value={query}
          placeholder="搜索表名 / 类名 / 标签…"
          onChange={(event) => {
            const next = event.target.value;
            // 从空查询进入搜索：默认范围重置为「全部」（表 + 实体一起搜）
            if (next.trim() !== "" && query.trim() === "") setSearchKind("all");
            setQuery(next);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (query) setQuery("");
              else onClose();
            }
          }}
        />
        {onRefresh && (
          <button type="button" className="cm-icon-btn" title="重新读取库笔记" onClick={onRefresh}>
            <IconRefresh size={14} />
          </button>
        )}
        <div className="cm-tool">
          <button
            type="button"
            className={`cm-icon-btn${popover === "more" ? " is-on" : ""}`}
            title="更多操作"
            onClick={() => setPopover(popover === "more" ? null : "more")}
          >
            ⋯
          </button>
          {popover === "more" && (
            <div className="cm-pop cm-pop-right">
              <button type="button" className="cm-pop-item" onClick={selectAllVisible}>
                全选当前视图（{visibleRows.length}）
              </button>
              <button
                type="button"
                className="cm-pop-item"
                disabled={sel.size === 0}
                onClick={() => {
                  clearSel();
                  setPopover(null);
                }}
              >
                取消全选
              </button>
              <div className="cm-pop-sep" />
              <button
                type="button"
                className="cm-pop-item"
                onClick={() => {
                  setPopover(null);
                  onOpenNote("ddl");
                }}
              >
                打开 {ddlPath}
              </button>
              {includeJava && (
                <button
                  type="button"
                  className="cm-pop-item"
                  onClick={() => {
                    setPopover(null);
                    onOpenNote("java");
                  }}
                >
                  打开 {javaPath}
                </button>
              )}
            </div>
          )}
        </div>
        <button type="button" className="cm-icon-btn" title="返回笔记 (Esc)" onClick={onClose}>
          <IconX size={15} />
        </button>
      </div>

      {/* -------------------------------------------------------- 分段切换 */}
      {/* 0.40.11（12-22 下午用户反馈「语句库进行搜索时，默认搜索表加实体，点击这个
          按钮进行切换」）：搜索态多一个「全部」分段（默认）；点数据表/Java 实体只搜
          该类，且切换时保留查询词（此前 switchLib 会清空查询）。非搜索态照旧是
          浏览分段（切换时清查询/筛选）。 */}
      <div className="cm-seg" role="tablist" aria-label="语句库类型">
        {searching && includeJava && (
          <button
            type="button"
            role="tab"
            aria-selected={searchKind === "all"}
            className={`cm-seg-btn${searchKind === "all" ? " is-on" : ""}`}
            title="同时搜索数据表与 Java 实体"
            onClick={() => setSearchKind("all")}
          >
            全部
            <span className="cm-seg-count">{tables.size + classes.size}</span>
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={searching ? searchKind === "ddl" || !includeJava : activeLib === "ddl"}
          className={`cm-seg-btn${
            (searching ? searchKind === "ddl" || !includeJava : activeLib === "ddl") ? " is-on" : ""
          }`}
          onClick={() => {
            if (searching) {
              if (includeJava) {
                setSearchKind("ddl");
                setLibFilter("ddl");
              }
              return;
            }
            switchLib("ddl");
          }}
        >
          数据表
          <span className="cm-seg-count">{tables.size}</span>
        </button>
        {includeJava && (
          <button
            type="button"
            role="tab"
            aria-selected={searching ? searchKind === "java" : activeLib === "java"}
            className={`cm-seg-btn${(searching ? searchKind === "java" : activeLib === "java") ? " is-on" : ""}`}
            onClick={() => {
              if (searching) {
                setSearchKind("java");
                setLibFilter("java");
                return;
              }
              switchLib("java");
            }}
          >
            Java 实体
            <span className="cm-seg-count">{classes.size}</span>
          </button>
        )}
      </div>

      {/* --------- 工具栏：普通态=筛选入口；勾选后=批量模式（原位切换） --------- */}
      <div className={`cm-toolbar${sel.size > 0 ? " is-batch" : ""}`}>
        {sel.size > 0 ? (
          <>
            <span className="cm-batch-count">已选择 {sel.size} 条</span>
            <span className="cm-batch-sep" />
            {bulkTagOpen ? (
              <input
                autoFocus
                type="text"
                className="cm-batch-tag-input"
                value={bulkTagDraft}
                placeholder="标签名（不含 #，Enter 添加）"
                onChange={(event) => setBulkTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void addBulkTag();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setBulkTagOpen(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="cm-btn"
                disabled={busy}
                title="给选中的语句添加一个标签（与现有标签取并集）"
                onClick={() => {
                  setBulkTagDraft("");
                  setBulkTagOpen(true);
                  setBulkConfirm(false);
                }}
              >
                添加标签
              </button>
            )}
            <button
              type="button"
              className={`cm-btn${bulkConfirm ? " cm-btn-danger" : ""}`}
              disabled={busy}
              title={bulkConfirm ? "再点一次确认删除（不可恢复）" : "从库笔记里删除选中的语句"}
              onClick={() => void runBulkDelete()}
            >
              {bulkConfirm ? `确认删除 ${sel.size} 条？` : "删除"}
            </button>
            <button type="button" className="cm-btn cm-btn-ghost" onClick={clearSel}>
              取消
            </button>
            <span className="cm-spacer" />
            <span className="cm-scan-meta">{visibleRows.length} 条可见</span>
          </>
        ) : (
          <>
            <div className="cm-tool">
              <button
                type="button"
                className={`cm-tool-btn${tagSel.size > 0 ? " is-on" : ""}`}
                onClick={() => {
                  setTagSearch("");
                  setPopover(popover === "tags" ? null : "tags");
                }}
              >
                <IconTag size={12} /> 标签
              </button>
              {popover === "tags" && (
                <div className="cm-pop">
                  <input
                    type="text"
                    className="cm-pop-search"
                    value={tagSearch}
                    placeholder="搜索标签…"
                    onChange={(event) => setTagSearch(event.target.value)}
                  />
                  <div className="cm-pop-list">
                    {tagList.map((tag) => (
                      <label key={tag.name} className="cm-pop-row">
                        <input
                          type="checkbox"
                          checked={tagSel.has(tag.name)}
                          onChange={() => toggleTagFilter(tag.name)}
                        />
                        <span className="cm-pop-row-name">#{tag.name}</span>
                        <span className="cm-spacer" />
                        <span className="cm-pop-row-count">{tag.count}</span>
                      </label>
                    ))}
                    {tagCounts.untagged > 0 && (
                      <label className="cm-pop-row">
                        <input
                          type="checkbox"
                          checked={tagSel.has(NO_TAG)}
                          onChange={() => toggleTagFilter(NO_TAG)}
                        />
                        <span className="cm-pop-row-name">无标签</span>
                        <span className="cm-spacer" />
                        <span className="cm-pop-row-count">{tagCounts.untagged}</span>
                      </label>
                    )}
                    {tagCounts.tags.length === 0 && tagCounts.untagged === 0 && (
                      <div className="cm-pop-empty">这个库里还没有语句</div>
                    )}
                    {tagCounts.tags.length > 0 && tagList.length === 0 && (
                      <div className="cm-pop-empty">没有匹配的标签</div>
                    )}
                  </div>
                  {tagSel.size > 0 && (
                    <button
                      type="button"
                      className="cm-pop-clear"
                      onClick={() => setTagSel(new Set())}
                    >
                      清除标签筛选
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="cm-tool">
              <button
                type="button"
                className={`cm-tool-btn${dateRange !== "any" ? " is-on" : ""}`}
                onClick={() => setPopover(popover === "date" ? null : "date")}
              >
                <IconCalendar size={12} /> 日期
              </button>
              {popover === "date" && (
                <div className="cm-pop">
                  {(["any", "today", "yesterday", "7d", "30d"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      className={`cm-pop-item${dateRange === value ? " is-on" : ""}`}
                      onClick={() => {
                        setDateRange(value);
                        setPopover(null);
                      }}
                    >
                      {value === "any" ? "全部日期" : DATE_LABELS[value]}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="cm-tool">
              <button
                type="button"
                className={`cm-tool-btn${sort !== "newest" ? " is-on" : ""}`}
                onClick={() => setPopover(popover === "sort" ? null : "sort")}
              >
                <IconListTree size={12} /> 排序
              </button>
              {popover === "sort" && (
                <div className="cm-pop">
                  {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                    <button
                      key={key}
                      type="button"
                      className={`cm-pop-item${sort === key ? " is-on" : ""}`}
                      onClick={() => {
                        setSort(key);
                        setPopover(null);
                      }}
                    >
                      {SORT_LABELS[key]}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {activeChips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                className="cm-chip"
                title="移除这个筛选"
                onClick={chip.clear}
              >
                {chip.label}
                <IconX size={10} />
              </button>
            ))}
            <span className="cm-spacer" />
            <span className="cm-scan-meta">
              {filtered.length} / {searchBase.length} 条
            </span>
          </>
        )}
      </div>
      {(popover || rowMenu) && (
        <div
          className="cm-pop-backdrop"
          onClick={() => {
            setPopover(null);
            setRowMenu(null);
            setConfirmKey(null);
          }}
        />
      )}

      {/* -------------------------------------------------------- 列表 */}
      <div className="cm-list">
        {scoped.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">▤</div>
            <p className="cm-empty-title">
              {activeLib === "ddl" ? "库里还没有建表语句" : "库里还没有实体类"}
            </p>
            <p className="cm-empty-hint">
              用「收录语句」弹窗（默认 Ctrl+Alt+J）粘贴 CREATE TABLE / CREATE VIEW 或 Java
              类源码即可收录，收录后可在笔记里悬浮查看。
            </p>
            <button type="button" className="cm-btn cm-btn-primary" onClick={() => onOpenNote(activeLib)}>
              打开库笔记
            </button>
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">🔎</div>
            <p className="cm-empty-title">没有匹配的语句</p>
            <p className="cm-empty-hint">换个关键词，或清除筛选条件。</p>
            <button type="button" className="cm-btn" onClick={() => { setQuery(""); resetFilters(); }}>
              清除筛选
            </button>
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.key} className="cm-group">
              {group.label && <div className="cm-group-head">{group.label}</div>}
              {group.rows.map((row) => {
                const id = rowIdOf(row);
                const menuOpen = rowMenu === id;
                const tagEditing = tagEditKey === id;
                return (
                  <div
                    key={id}
                    className={`cm-row${sel.has(id) ? " is-sel" : ""}`}
                    onClick={() => {
                      if (menuOpen || tagEditing) return;
                      // 0.40.11（12-22 下午用户反馈「鼠标长按选中内容时，不要打开右侧
                      // 抽屉，因为我只需要复制名字」）：拖选文本后浏览器仍会派发 click，
                      // 有非空选区时不打开详情抽屉，让选区留在原地供复制。
                      const selected = window.getSelection()?.toString() ?? "";
                      if (selected.trim() !== "") return;
                      setDrawerKey(id);
                    }}
                  >
                    <input
                      type="checkbox"
                      className="cm-check"
                      checked={sel.has(id)}
                      onChange={() => toggleSel(id)}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (event.shiftKey && lastCheckedRef.current) {
                          event.preventDefault();
                          toggleSel(id, true, lastCheckedRef.current);
                        }
                      }}
                      title="勾选（Shift+点选范围多选）"
                    />
                    <div className="cm-row-main">
                      <div className="cm-row-text lib-row-name" title={row.name}>
                        {row.name}
                      </div>
                      <div className="lib-row-preview" title={row.ddl.slice(0, 300)}>
                        {firstLine(row.ddl)}
                      </div>
                      <div className="cm-row-meta">
                        {/* 0.39.17 用户反馈「这里分组啥意思，不是已经用标签替代了吗」：
                            行 meta 不再展示内部段落名，只留收录时间 + 标签 + COMMENT
                            （段落仍在数据里，定位/保存按它走，只是不占用户视线） */}
                        {searching && includeJava && (
                          <span className="cm-lib-kind">
                            {row.kind === "ddl" ? "数据表" : "实体类"}
                          </span>
                        )}
                        {searching && includeJava && (row.time || row.tags.length > 0 || row.comment) && (
                          <span className="cm-meta-dot">·</span>
                        )}
                        {row.time && (
                          <span className="cm-row-time">{fmtRowTime(row.time, today)}</span>
                        )}
                        {row.time && (row.tags.length > 0 || row.comment) && (
                          <span className="cm-meta-dot">·</span>
                        )}
                        {row.tags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className="cm-tag"
                            title={`筛选 #${tag}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleTagFilter(tag);
                            }}
                          >
                            #{tag}
                          </button>
                        ))}
                        {row.tags.length > 0 && row.comment && <span className="cm-meta-dot">·</span>}
                        {row.comment && (
                          <span className="cm-row-src" title={row.comment}>
                            {row.comment}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="cm-tool cm-row-tool" onClick={(event) => event.stopPropagation()}>
                      <button
                        type="button"
                        className="cm-row-quick"
                        title="打开库笔记并跳到这一条"
                        disabled={busy}
                        onClick={() => onJump(row.kind, row.name, row.project, row.occurrence)}
                      >
                        定位
                      </button>
                      {/* 0.39 二轮「点击行上的标签按钮显示交互逻辑对齐速记」：
                          行内输入框（Enter 添加并关闭 · Esc 取消 · 失焦也添加） */}
                      {tagEditing ? (
                        <input
                          autoFocus
                          ref={tagInputRef}
                          type="text"
                          className="cm-row-tag-input"
                          placeholder="标签名（Enter 加）"
                          title="Enter 添加并关闭 · Esc 取消"
                          disabled={busy}
                          onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              const name = normalizeTagName(tagInputRef.current?.value ?? "");
                              if (name) void addRowTag(row, name);
                              setTagEditKey(null);
                            }
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              setTagEditKey(null);
                            }
                          }}
                          onBlur={() => {
                            const name = normalizeTagName(tagInputRef.current?.value ?? "");
                            if (name) void addRowTag(row, name);
                            setTagEditKey(null);
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          className="cm-row-quick"
                          title="添加标签"
                          disabled={busy}
                          onClick={() => setTagEditKey(id)}
                        >
                          标签
                        </button>
                      )}
                      <button
                        type="button"
                        className={`cm-icon-btn cm-row-more${menuOpen ? " is-on" : ""}`}
                        title="更多操作"
                        onClick={() => {
                          setRowMenu(menuOpen ? null : id);
                          setConfirmKey(null);
                        }}
                      >
                        ⋯
                      </button>
                      {menuOpen && (
                        <div className="cm-pop cm-pop-right">
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              setDrawerKey(id);
                            }}
                          >
                            详情 / 标签
                          </button>
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              setTagEditKey(id);
                            }}
                          >
                            添加标签
                          </button>
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              onJump(row.kind, row.name, row.project, row.occurrence);
                            }}
                          >
                            定位
                          </button>
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              openEdit(row);
                            }}
                          >
                            编辑{row.kind === "ddl" ? "语句" : "源码"}
                          </button>
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              void copyName(row);
                            }}
                          >
                            复制名称
                          </button>
                          <button
                            type="button"
                            className="cm-pop-item"
                            onClick={() => {
                              setRowMenu(null);
                              void copyStatement(row);
                            }}
                          >
                            复制{row.kind === "ddl" ? "语句" : "源码"}
                          </button>
                          <div className="cm-pop-sep" />
                          <button
                            type="button"
                            className="cm-pop-item cm-pop-danger"
                            disabled={busy}
                            onClick={() => void runDelete(row)}
                          >
                            {confirmKey === id ? "确认删除？" : "删除"}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      {/* -------------------------------------------------------- 快捷提示 */}
      <div className="cm-hints">
        <span>
          <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>J</kbd> 收录
        </span>
        <span>
          <kbd>Esc</kbd> 返回
        </span>
      </div>

      {toast && <div className={`cm-toast${toast.kind === "error" ? " is-error" : ""}`}>{toast.text}</div>}

      {/* -------------------------------------------------------- 详情抽屉 */}
      {drawerRow && (
        <>
          <div className="cm-drawer-backdrop" onClick={() => setDrawerKey(null)} />
          <aside className="cm-drawer" style={{ width: drawerWidth.width }}>
            {/* 0.40.11（12-22 下午用户反馈「这个支持拖动修改宽度」）：左缘拖宽手柄 */}
            <DrawerResizer
              width={drawerWidth.width}
              min={drawerWidth.min}
              max={drawerWidth.max}
              defaultWidth={drawerWidth.defaultWidth}
              onChange={drawerWidth.onChange}
              onCommit={drawerWidth.onCommit}
            />
            <div className="cm-drawer-head">
              <span className="cm-drawer-title">
                {drawerRow.kind === "ddl" ? "数据表" : "实体类"}：{drawerRow.name}
              </span>
              <span className="cm-spacer" />
              <button
                type="button"
                className="cm-icon-btn"
                title="关闭 (Esc)"
                onClick={() => setDrawerKey(null)}
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="cm-drawer-body">
              <div className="cm-field">
                <div className="cm-field-label">库</div>
                <div className="cm-field-value cm-field-dim">
                  {drawerRow.kind === "ddl" ? ddlPath : javaPath}
                </div>
              </div>
              {drawerRow.time && (
                <div className="cm-field">
                  <div className="cm-field-label">收录时间</div>
                  <div className="cm-field-value cm-field-dim">{drawerRow.time}</div>
                </div>
              )}
              {drawerRow.comment && (
                <div className="cm-field">
                  <div className="cm-field-label">备注</div>
                  <div className="cm-field-value">{drawerRow.comment}</div>
                </div>
              )}
              <div className="cm-field">
                <div className="cm-field-label">标签（一条语句可挂多个）</div>
                <div className="cm-drawer-tags">
                  {drawerRow.tags.length === 0 && <span className="cm-field-dim">无标签</span>}
                  {drawerRow.tags.map((tag) => (
                    <span key={tag} className="cm-tag">
                      #{tag}
                      <button
                        type="button"
                        className="cm-tag-x"
                        title={`移除标签 #${tag}`}
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          void removeDrawerTag(tag);
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <input
                    type="text"
                    className="cm-drawer-tag-input"
                    value={drawerTagDraft}
                    placeholder="＋ 标签"
                    title="Enter 添加标签 · Esc 清空"
                    disabled={busy}
                    onChange={(event) => setDrawerTagDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void addDrawerTag();
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setDrawerTagDraft("");
                      }
                    }}
                  />
                </div>
              </div>
              <div className="cm-field">
                <div className="cm-field-label">语句（关键字高亮）</div>
                {/* 0.40.11（12-22 下午用户反馈「添加关键字搜索功能」）：抽屉内按关键字
                    在语句里搜索并高亮（Enter/↓ 下一处、Shift+Enter/↑ 上一处，Esc 清空） */}
                <div className="lib-code-search">
                  <IconSearch size={12} />
                  <input
                    type="text"
                    className="lib-code-search-input"
                    value={codeQuery}
                    placeholder="在语句中搜索关键字…"
                    spellCheck={false}
                    onChange={(event) => {
                      setCodeQuery(event.target.value);
                      setCodeHit(0);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        event.stopPropagation();
                        stepCodeHit(event.shiftKey ? -1 : 1);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        if (codeQuery) {
                          setCodeQuery("");
                          setCodeHit(0);
                        } else {
                          event.currentTarget.blur();
                        }
                      }
                    }}
                  />
                  {codeQuery.trim() !== "" && (
                    <span className={`lib-code-search-count${codeHits.length === 0 ? " is-none" : ""}`}>
                      {codeHits.length === 0 ? "无匹配" : `${activeCodeHit + 1}/${codeHits.length}`}
                    </span>
                  )}
                  <button
                    type="button"
                    className="lib-code-search-btn"
                    title="上一处（Shift+Enter）"
                    disabled={codeHits.length === 0}
                    onClick={() => stepCodeHit(-1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="lib-code-search-btn"
                    title="下一处（Enter）"
                    disabled={codeHits.length === 0}
                    onClick={() => stepCodeHit(1)}
                  >
                    ↓
                  </button>
                </div>
                <HighlightedCode
                  code={drawerRow.ddl}
                  lang={drawerRow.kind === "ddl" ? "sql" : "java"}
                  query={codeQuery}
                  activeHit={activeCodeHit}
                />
              </div>
            </div>
            <div className="cm-drawer-foot">
              <button type="button" className="cm-btn" onClick={() => onJump(drawerRow.kind, drawerRow.name, drawerRow.project, drawerRow.occurrence)}>
                定位
              </button>
              <button type="button" className="cm-btn" onClick={() => openEdit(drawerRow)}>
                编辑
              </button>
              <button type="button" className="cm-btn" onClick={() => void copyStatement(drawerRow)}>
                复制
              </button>
              <span className="cm-spacer" />
              <button
                type="button"
                className={`cm-btn${confirmKey === rowIdOf(drawerRow) ? " cm-btn-danger" : ""}`}
                disabled={busy}
                title={confirmKey === rowIdOf(drawerRow) ? "再点一次确认删除" : "从库笔记里删除这一条"}
                onClick={() => void runDelete(drawerRow)}
              >
                {confirmKey === rowIdOf(drawerRow) ? "确认删除？" : "删除"}
              </button>
            </div>
          </aside>
        </>
      )}

      {/* -------------------------------------------------------- 编辑语句 */}
      {/* 0.39.16 用户反馈「语句库中的内容无法编辑」：行菜单/详情抽屉都能打开，
          直接改语句本体，保存按（旧显示名, 段落）定位整段替换（App 侧落盘）。 */}
      {editRow && (
        <>
          <div className="menu-backdrop" onClick={closeEdit} />
          <div
            className="quick-capture ddl-dialog lib-edit-dialog"
            role="dialog"
            aria-label="编辑语句"
          >
            <div className="quick-capture-head">
              <span className="quick-capture-title">
                编辑{editRow.kind === "ddl" ? "建表语句" : "实体源码"} · {editRow.name}
              </span>
              <span className="spacer" />
              <button
                type="button"
                className="quick-capture-esc"
                title="关闭 (Esc)"
                onClick={closeEdit}
              >
                <kbd>Esc</kbd> 关闭
              </button>
            </div>
            <textarea
              autoFocus
              className="ddl-textarea lib-edit-textarea"
              value={editDraft}
              spellCheck={false}
              onChange={(event) => setEditDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  closeEdit();
                }
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void saveEdit();
                }
              }}
            />
            <div className="quick-capture-help">
              <span>修改语句本体后保存；表名/类名也可以改（按新名重建库条目）。</span>
              <span className="spacer" />
              <span>
                {editRow.kind === "ddl" ? ddlPath : javaPath}
              </span>
            </div>
            <div className="quick-capture-foot">
              {editMessage && (
                <span className={`add-word-message is-${editMessage.kind}`}>{editMessage.text}</span>
              )}
              <span className="spacer" />
              <button type="button" className="btn" disabled={editBusy} onClick={closeEdit}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={editBusy}
                onClick={() => void saveEdit()}
              >
                {editBusy ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
