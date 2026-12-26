/**
 * 工时记录（0.40.8 用户需求「类似语句库管理和速记管理页面，添加工时记录页面」）。
 *
 * 结构沿用 Inbox / 语句库管理的整页形态（cm-root / cm-head / cm-toolbar /
 * cm-list / cm-drawer）：页头标题 + 统计 + 搜索 + 刷新/⋯/关闭；工具栏
 * 「＋ 新增工时」+ 排序 + 计数；列表按日期展示每天（日期 + 星期 + 当天合计 +
 * 各条目工时/多行内容）；点日期开详情抽屉；新增/编辑用弹窗（日期、当天工时、
 * 条目列表）；删除两步确认。
 *
 * 数据全部来自仓库内的工时记录笔记（`worklog.ts` 解析/写回）；落盘由 App 的
 * onSaveDays 完成（读最新文件→只替换表格块→写回→刷新），组件不做 IO。
 */

import { useEffect, useMemo, useState } from "react";
import { IconChart, IconListTree, IconRefresh, IconTag, IconX } from "./icons";
import DrawerResizer, { useDrawerWidth } from "./DrawerResizer";
import {
  buildWorklogItemRanks,
  buildWorklogReport,
  buildWorklogTimeline,
  buildWorklogWeekdayStats,
  composeWorklogContent,
  formatPercent as fmtPercent,
  normalizeWorklogTag,
  parseWorklogNote,
  sortWorklogDays,
  stripWorklogTags,
  sumWorklogHours,
  todayWorklogLabel,
  worklogContentToLines,
  worklogDayHours,
  worklogDayTags,
  worklogItemText,
  worklogLinesToContent,
  worklogSearchText,
  worklogTagsOfContent,
  worklogWeekday,
  type WorklogDay,
  type WorklogItem,
} from "../lib/worklog";

type SortKey = "newest" | "oldest" | "note";
type Toast = { text: string; kind: "ok" | "error" } | null;
/** 「无标签」筛选的哨兵值（与语句库同口径）。 */
const NO_TAG = "\u0000none";

const SORT_LABELS: Record<SortKey, string> = {
  newest: "最新在前",
  oldest: "最早在前",
  note: "笔记顺序",
};

/** 小时数显示：整数不带小数，小数最多 2 位（4.5 → 4.5）。 */
export function fmtHours(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/** 报表色板（GitHub Languages 风格分类色；未分类固定灰）。 */
const REPORT_COLORS = [
  "#3178c6",
  "#f1e05a",
  "#a371f7",
  "#3fb950",
  "#dea584",
  "#db6d28",
  "#e5534b",
  "#2dd4bf",
  "#ec4899",
  "#c9d1d9",
];

function reportColor(entry: { tag: string | null }, index: number): string {
  if (entry.tag === null) return "#8b949e";
  return REPORT_COLORS[index % REPORT_COLORS.length];
}

/** 环形图半径与周长（0.40.20 报表图表）；viewBox 160×160 居中。 */
const WORKLOG_DONUT_R = 54;
const WORKLOG_DONUT_C = 2 * Math.PI * WORKLOG_DONUT_R;

/** 保留两位小数（报表数值显示用）。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 条目内容（`<br>` 存储）渲染成多行文本（React 节点，不解析 HTML）。 */
function ContentLines({ content }: { content: string }) {
  const lines = worklogContentToLines(content).split("\n");
  return (
    <>
      {lines.map((line, index) => (
        <span key={index}>
          {line}
          {index < lines.length - 1 && <br />}
        </span>
      ))}
    </>
  );
}

function dayCopyText(day: WorklogDay): string {
  const lines = [`${day.date}${day.hours != null ? `  ${fmtHours(day.hours)}h` : ""}`];
  for (const item of day.items) {
    const head = item.hours != null ? `${fmtHours(item.hours)}h ` : "";
    lines.push(`${head}${worklogContentToLines(item.content)}`);
  }
  return lines.join("\n");
}

interface EditItemDraft {
  hours: string;
  /** 正文（已剥离 #标签，编辑时只改工作内容；标签单独用 chips 管理）。 */
  content: string;
  tags: string[];
  /** 条目标签输入框草稿（Enter/逗号/失焦提交）。 */
  tagDraft: string;
}

interface EditorState {
  mode: "add" | "edit";
  /** 编辑时在 parsed.days 中的下标；新增为 null。 */
  index: number | null;
  originalDate?: string;
}

export default function WorklogManagerDialog({
  path,
  exists,
  content,
  loading,
  onClose,
  onRefresh,
  onCreateNote,
  onOpenNote,
  onJump,
  onSaveDays,
}: {
  /** 当前解析到的工时记录笔记路径（展示用）。 */
  path: string;
  /** 文件是否存在。 */
  exists: boolean;
  /** 文件内容；不存在时为 null。 */
  content: string | null;
  loading?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  /** 新建工时记录笔记（写入表头模板）。 */
  onCreateNote: () => Promise<string>;
  /** 在编辑器中打开工时记录笔记。 */
  onOpenNote: () => void;
  /** 关闭页面并在编辑器中定位到某一行（0 基）。 */
  onJump: (line: number) => void;
  /** 把新的日期数据写回笔记；返回结果提示文案。 */
  onSaveDays: (days: WorklogDay[]) => Promise<string>;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");
  const [popover, setPopover] = useState<"sort" | "more" | "tags" | null>(null);
  const [tagSel, setTagSel] = useState<Set<string>>(new Set());
  const [tagSearch, setTagSearch] = useState("");
  const [rowMenu, setRowMenu] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [drawerDate, setDrawerDate] = useState<string | null>(null);
  const [drawerConfirmDelete, setDrawerConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  /** 0.40.20（12-26 用户反馈）：报表不再是弹窗，改为页面内视图（列表 / 报表切换）。 */
  const [view, setView] = useState<"list" | "report">("list");
  const [editDate, setEditDate] = useState("");
  const [editHours, setEditHours] = useState("");
  const [editItems, setEditItems] = useState<EditItemDraft[]>([
    { hours: "", content: "", tags: [], tagDraft: "" },
  ]);
  const [editError, setEditError] = useState<string | null>(null);
  /** 详情抽屉可拖动改宽（0.40.11 与语句库同款，独立持久化）。 */
  const drawerWidth = useDrawerWidth("quicknote.ui.worklogDrawerWidth", 420);

  const parsed = useMemo(() => parseWorklogNote(content ?? ""), [content]);
  const days = parsed.days;
  const totalHours = useMemo(() => sumWorklogHours(days), [days]);
  /** 工时报表（0.40.19，12-25 需求「工时记录页添加报表选项」；0.40.20 起图表化+页面内）。 */
  const report = useMemo(() => buildWorklogReport(days), [days]);
  const timeline = useMemo(() => buildWorklogTimeline(days), [days]);
  const ranks = useMemo(() => buildWorklogItemRanks(days, 5), [days]);
  const weekdayStats = useMemo(() => buildWorklogWeekdayStats(days), [days]);
  /** 标签→颜色（环形图 / 堆叠柱 / 排行统一用同一色板；未分类固定灰）。 */
  const tagColors = useMemo(() => {
    const map = new Map<string | null, string>();
    report.entries.forEach((entry, index) => map.set(entry.tag, reportColor(entry, index)));
    return map;
  }, [report]);
  const colorOfTag = (tag: string | null): string =>
    tagColors.get(tag) ?? (tag === null ? "#8b949e" : REPORT_COLORS[0]);
  const donutSegs = useMemo(() => {
    let offset = 0;
    return report.entries.map((entry, index) => {
      const len = entry.ratio * WORKLOG_DONUT_C;
      const seg = { entry, index, color: reportColor(entry, index), len, offset };
      offset += len;
      return seg;
    });
  }, [report]);
  const maxTimelineHours = useMemo(
    () => timeline.reduce((max, day) => Math.max(max, day.hours), 0),
    [timeline],
  );
  const maxWeekdayHours = useMemo(
    () => weekdayStats.reduce((max, stat) => Math.max(max, stat.hours), 0),
    [weekdayStats],
  );
  const maxRankHours = useMemo(
    () => ranks.reduce((max, item) => Math.max(max, item.hours), 0),
    [ranks],
  );

  /** 标签聚合（按天计数：一天里多个条目带同一标签只算一次）。 */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let untagged = 0;
    for (const day of days) {
      const tags = worklogDayTags(day);
      if (tags.length === 0) untagged += 1;
      for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const tags = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh"));
    return { tags, untagged };
  }, [days]);
  const tagList = tagCounts.tags.filter(
    (tag) => !tagSearch.trim() || tag.name.toLowerCase().includes(tagSearch.trim().toLowerCase()),
  );

  const toggleTagFilter = (tag: string) => {
    setTagSel((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    let filtered = days;
    if (tagSel.size > 0) {
      filtered = filtered.filter((day) => {
        const tags = worklogDayTags(day);
        return [...tagSel].some((tag) =>
          tag === NO_TAG ? tags.length === 0 : tags.includes(tag),
        );
      });
    }
    if (needle) {
      filtered = filtered.filter((day) => worklogSearchText(day).includes(needle));
    }
    if (sort === "newest") return sortWorklogDays(filtered, "newest");
    if (sort === "oldest") return sortWorklogDays(filtered, "oldest");
    return filtered;
  }, [days, query, sort, tagSel]);

  const drawerDay = drawerDate ? days.find((day) => day.date === drawerDate) ?? null : null;

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Esc 消费顺序：编辑弹窗 → 报表视图（回列表）→ 抽屉 → 行菜单/弹层；不消费则交回 App 关整页
  useEffect(() => {
    const onEsc = (event: Event) => {
      if (editor) {
        event.preventDefault();
        if (!busy) closeEditor();
        return;
      }
      if (view === "report") {
        event.preventDefault();
        setPopover(null);
        setRowMenu(null);
        setView("list");
        return;
      }
      if (drawerDate) {
        event.preventDefault();
        setDrawerDate(null);
        setDrawerConfirmDelete(false);
        return;
      }
      if (popover || rowMenu !== null) {
        event.preventDefault();
        setPopover(null);
        setRowMenu(null);
        setConfirmDelete(null);
      }
    };
    window.addEventListener("qn-worklog-esc", onEsc);
    return () => window.removeEventListener("qn-worklog-esc", onEsc);
  });

  // 数据刷新后抽屉指向的日期不存在了（被删/日期改了）就关抽屉
  useEffect(() => {
    if (drawerDate && !days.some((day) => day.date === drawerDate)) {
      setDrawerDate(null);
      setDrawerConfirmDelete(false);
    }
  }, [days, drawerDate]);

  function closeEditor() {
    setEditor(null);
    setEditError(null);
  }

  function openAdd() {
    setEditor({ mode: "add", index: null });
    setEditDate(todayWorklogLabel());
    setEditHours("");
    setEditItems([{ hours: "", content: "", tags: [], tagDraft: "" }]);
    setEditError(null);
    setPopover(null);
    setRowMenu(null);
  }

  function openEdit(day: WorklogDay, index: number) {
    setEditor({ mode: "edit", index, originalDate: day.date });
    setEditDate(day.date);
    setEditHours(day.hours != null ? String(day.hours) : "");
    setEditItems(
      day.items.length > 0
        ? day.items.map((item) => ({
            hours: item.hours != null ? String(item.hours) : "",
            content: worklogContentToLines(stripWorklogTags(item.content)),
            tags: worklogTagsOfContent(item.content),
            tagDraft: "",
          }))
        : [{ hours: "", content: "", tags: [], tagDraft: "" }],
    );
    setEditError(null);
    setPopover(null);
    setRowMenu(null);
  }

  async function saveEditor() {
    if (!editor || busy) return;
    const date = editDate.trim();
    if (!date) {
      setEditError("请填写日期（如 12.22）");
      return;
    }
    if (/[|\r\n]/.test(date) || date.length > 24) {
      setEditError("日期不能包含 | 或换行，且不超过 24 个字符");
      return;
    }
    const dup = days.some((day, index) => index !== editor.index && day.date.trim() === date);
    if (dup) {
      setEditError(`日期「${date}」已存在，请直接编辑那一天`);
      return;
    }
    let hours: number | null = null;
    const hoursText = editHours.trim();
    if (hoursText !== "") {
      const value = Number(hoursText);
      if (!Number.isFinite(value) || value < 0) {
        setEditError("当天工时需要是非负数字（可留空）");
        return;
      }
      hours = value;
    }
    const items: WorklogItem[] = [];
    for (const row of editItems) {
      const contentText = row.content.trim();
      const itemHoursText = row.hours.trim();
      let itemHours: number | null = null;
      if (itemHoursText !== "") {
        const value = Number(itemHoursText);
        if (!Number.isFinite(value) || value < 0) {
          setEditError("条目工时需要是非负数字（可留空）");
          return;
        }
        itemHours = value;
      }
      // 标签：chips + 输入框里尚未提交的草稿（点保存时输入框失焦可能还没合并进来）
      const rowTags = [...row.tags];
      const pendingTag = normalizeWorklogTag(row.tagDraft);
      if (pendingTag && !rowTags.some((tag) => tag.toLowerCase() === pendingTag.toLowerCase())) {
        rowTags.push(pendingTag);
      }
      if (contentText === "" && itemHoursText === "" && rowTags.length === 0) continue;
      items.push({
        hours: itemHours,
        content: composeWorklogContent(worklogLinesToContent(contentText), rowTags),
      });
    }
    const nextDay: WorklogDay = { date, hours, items };
    const nextDays = days.slice();
    if (editor.mode === "add") nextDays.push(nextDay);
    else if (editor.index !== null) nextDays[editor.index] = nextDay;
    setBusy(true);
    setEditError(null);
    try {
      const message = await onSaveDays(nextDays);
      setBusy(false);
      closeEditor();
      setToast({ text: message, kind: "ok" });
    } catch (error) {
      setBusy(false);
      setEditError(error instanceof Error ? error.message : String(error));
    }
  }

  /** 编辑弹窗里给第 index 个条目加标签（Enter/逗号/失焦提交；不合法给提示）。 */
  const addItemTag = (index: number, raw: string) => {
    const tag = normalizeWorklogTag(raw);
    if (!tag) {
      if (raw.trim() !== "") setEditError("标签名不合法（不能含空格；可用中文/字母/数字/_/-/斜杠）");
      return;
    }
    setEditError(null);
    setEditItems((prev) =>
      prev.map((row, i) =>
        i === index
          ? {
              ...row,
              tags: row.tags.some((t) => t.toLowerCase() === tag.toLowerCase())
                ? row.tags
                : [...row.tags, tag],
              tagDraft: "",
            }
          : row,
      ),
    );
  };

  const removeItemTag = (index: number, tag: string) => {
    setEditItems((prev) =>
      prev.map((row, i) => (i === index ? { ...row, tags: row.tags.filter((t) => t !== tag) } : row)),
    );
  };

  async function deleteDay(day: WorklogDay) {
    if (busy) return;
    const index = days.indexOf(day);
    if (index < 0) return;
    const nextDays = days.filter((_, i) => i !== index);
    setBusy(true);
    try {
      const message = await onSaveDays(nextDays);
      setToast({ text: message, kind: "ok" });
      setConfirmDelete(null);
      setRowMenu(null);
      setPopover(null);
      if (drawerDate === day.date) {
        setDrawerDate(null);
        setDrawerConfirmDelete(false);
      }
    } catch (error) {
      setToast({
        text: error instanceof Error ? error.message : String(error),
        kind: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function createNote() {
    if (busy) return;
    setBusy(true);
    try {
      const message = await onCreateNote();
      setToast({ text: message, kind: "ok" });
    } catch (error) {
      setToast({
        text: error instanceof Error ? error.message : String(error),
        kind: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function copyDay(day: WorklogDay) {
    try {
      await navigator.clipboard.writeText(dayCopyText(day));
      setToast({ text: "已复制当天工时记录", kind: "ok" });
    } catch {
      setToast({ text: "复制失败：剪贴板不可用", kind: "error" });
    }
    setPopover(null);
    setRowMenu(null);
  }

  const todayLabel = todayWorklogLabel();
  const totalDays = days.length;

  return (
    <div className="cm-root lib-page wl-page">
      {/* ------------------------------------------------------------ 页头 */}
      <div className="cm-head">
        <div className="cm-head-titles">
          <h2 className="cm-title">工时记录</h2>
          <p className="cm-subtitle" title={path}>
            查看、新增与整理工时记录 · {path || "工时记录.md"}
          </p>
        </div>
        <span className="cm-spacer" />
        <span
          className="cm-head-stats"
          title="工时记录天数与累计工时（当天工时优先，缺失时按条目工时相加）"
        >
          <b>{totalDays}</b> 天 · <b>{fmtHours(totalHours)}</b> 小时
        </span>
        {view === "list" && (
          <input
            type="text"
            className="cm-search"
            value={query}
            placeholder="搜索日期 / 工时 / 标签 / 工作内容…"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (query) setQuery("");
                else onClose();
              }
            }}
          />
        )}
        <button
          type="button"
          className="cm-icon-btn"
          title="重新读取工时记录笔记"
          onClick={onRefresh}
        >
          <IconRefresh size={14} />
        </button>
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
              <button
                type="button"
                className="cm-pop-item"
                onClick={() => {
                  setPopover(null);
                  onOpenNote();
                }}
              >
                打开 {path || "工时记录.md"}
              </button>
              <button
                type="button"
                className="cm-pop-item"
                disabled={!exists || busy}
                onClick={() => {
                  setPopover(null);
                  openAdd();
                }}
              >
                新增工时记录…
              </button>
            </div>
          )}
        </div>
        <button type="button" className="cm-icon-btn" title="返回笔记 (Esc)" onClick={onClose}>
          <IconX size={15} />
        </button>
      </div>

      {/* -------------------------------------------------------- 工具栏 */}
      <div className="cm-toolbar">
        <button
          type="button"
          className="cm-btn cm-btn-primary"
          disabled={busy || loading}
          onClick={openAdd}
          title="新增一天的工时记录（或多条条目）"
        >
          ＋ 新增工时
        </button>
        {/* 0.40.20（12-26 用户反馈「不要用弹窗的形式而是展示在页面中」）：列表 / 报表视图切换 */}
        <div className="wl-view-switch" role="tablist" aria-label="工时视图">
          <button
            type="button"
            role="tab"
            aria-selected={view === "list"}
            className={`wl-view-tab${view === "list" ? " is-on" : ""}`}
            onClick={() => setView("list")}
          >
            <IconListTree size={12} /> 列表
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "report"}
            className={`wl-view-tab${view === "report" ? " is-on" : ""}`}
            onClick={() => {
              setPopover(null);
              setRowMenu(null);
              setConfirmDelete(null);
              setView("report");
            }}
          >
            <IconChart size={12} /> 报表
          </button>
        </div>
        {view === "list" && (
          <>
        <div className="cm-tool">
          <button
            type="button"
            className={`cm-tool-btn${tagSel.size > 0 ? " is-on" : ""}`}
            title="按标签筛选工时记录（标签写在条目正文里，如 #海亮 #国寿）"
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
                {tagList.length === 0 && tagCounts.untagged === 0 && (
                  <div className="cm-pop-empty">还没有标签（编辑工时条目即可添加）</div>
                )}
              </div>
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
        {[...tagSel].map((tag) => (
          <button
            key={tag}
            type="button"
            className="cm-chip"
            title="移除这个筛选"
            onClick={() => toggleTagFilter(tag)}
          >
            {tag === NO_TAG ? "无标签" : `#${tag}`}
            <IconX size={10} />
          </button>
        ))}
        <button
          type="button"
          className="cm-btn cm-btn-ghost"
          onClick={() => {
            setQuery("");
            setSort("newest");
            setTagSel(new Set());
            setTagSearch("");
          }}
        >
          重置筛选
        </button>
          </>
        )}
        <span className="cm-spacer" />
        <span className="cm-scan-meta">
          {view === "list"
            ? `${visible.length} / ${totalDays} 天`
            : `${report.days} 天 · ${report.totalItems} 条 · ${fmtHours(round2(report.totalHours))} 小时`}
        </span>
      </div>
      {(popover || rowMenu !== null) && (
        <div
          className="cm-pop-backdrop"
          onClick={() => {
            setPopover(null);
            setRowMenu(null);
            setConfirmDelete(null);
          }}
        />
      )}

      {/* -------------------------------------------------------- 报表视图（0.40.20：页面内图表分析） */}
      {view === "report" ? (
        <div className="wl-report-view" aria-label="工时报表">
          {report.entries.length === 0 && timeline.every((day) => day.hours === 0) ? (
            <div className="wl-report-empty">
              还没有工时数据，先在「＋ 新增工时」里记录条目与标签（条目正文末尾写 #标签）。
            </div>
          ) : (
            <>
              <div className="wl-kpis">
                <div className="wl-kpi">
                  <span className="wl-kpi-label">总工时</span>
                  <div className="wl-kpi-value">
                    {fmtHours(round2(report.totalHours))}
                    <em>小时</em>
                  </div>
                </div>
                <div className="wl-kpi">
                  <span className="wl-kpi-label">记录天数</span>
                  <div className="wl-kpi-value">
                    {timeline.length}
                    <em>天</em>
                  </div>
                </div>
                <div className="wl-kpi">
                  <span className="wl-kpi-label">条目数</span>
                  <div className="wl-kpi-value">
                    {report.totalItems}
                    <em>条</em>
                  </div>
                </div>
                <div className="wl-kpi">
                  <span className="wl-kpi-label">日均工时</span>
                  <div className="wl-kpi-value">
                    {timeline.length > 0 ? fmtHours(round2(report.totalHours / timeline.length)) : "0"}
                    <em>小时/天</em>
                  </div>
                </div>
              </div>
              <div className="wl-charts">
                <section className="wl-card wl-card-donut">
                  <div className="wl-card-head">
                    <span className="wl-card-title">工时分布（按标签）</span>
                    <span className="wl-card-sub">占比</span>
                  </div>
                  <div className="wl-donut-wrap">
                    <svg viewBox="0 0 160 160" className="wl-donut" role="img" aria-label="按标签工时占比环形图">
                      <circle cx="80" cy="80" r={WORKLOG_DONUT_R} fill="none" stroke="var(--surface-2)" strokeWidth="18" />
                      {donutSegs.map((seg) => (
                        <circle
                          key={seg.entry.tag ?? "\u0000none"}
                          className="wl-donut-seg"
                          cx="80"
                          cy="80"
                          r={WORKLOG_DONUT_R}
                          fill="none"
                          stroke={seg.color}
                          strokeWidth="18"
                          strokeDasharray={`${seg.len} ${Math.max(0, WORKLOG_DONUT_C - seg.len)}`}
                          strokeDashoffset={-seg.offset}
                          transform="rotate(-90 80 80)"
                        >
                          <title>{`${seg.entry.tag === null ? "未分类" : `#${seg.entry.tag}`} · ${fmtHours(
                            round2(seg.entry.hours),
                          )}h · ${fmtPercent(seg.entry.ratio)}`}</title>
                        </circle>
                      ))}
                    </svg>
                    <div className="wl-donut-center">
                      <b>{fmtHours(round2(report.totalHours))}</b>
                      <span>小时</span>
                    </div>
                  </div>
                  <div className="wl-report-legend">
                    {report.entries.map((entry, index) => (
                      <div className="wl-report-row" key={entry.tag ?? "\u0000none"}>
                        <span className="wl-report-dot" style={{ background: reportColor(entry, index) }} />
                        <span className="wl-report-name">
                          {entry.tag === null ? "未分类" : `#${entry.tag}`}
                        </span>
                        <span className="wl-report-count">{entry.items} 条</span>
                        <span className="cm-spacer" />
                        <span className="wl-report-hours">{fmtHours(round2(entry.hours))} 小时</span>
                        <span className="wl-report-pct">{fmtPercent(entry.ratio)}</span>
                      </div>
                    ))}
                  </div>
                </section>
                <section className="wl-card wl-card-timeline">
                  <div className="wl-card-head">
                    <span className="wl-card-title">每日工时趋势</span>
                    <span className="wl-card-sub">按标签堆叠 · 单位 小时</span>
                  </div>
                  <div className="wl-bars" role="img" aria-label="每日工时堆叠柱状图">
                    {timeline.map((day) => {
                      const heightPct = maxTimelineHours > 0 ? (day.hours / maxTimelineHours) * 100 : 0;
                      return (
                        <div
                          className="wl-bar-col"
                          key={day.date}
                          title={`${day.date} · ${fmtHours(round2(day.hours))} 小时`}
                        >
                          <span className="wl-bar-value">
                            {day.hours > 0 ? fmtHours(round2(day.hours)) : ""}
                          </span>
                          <div className="wl-bar-track">
                            {day.hours > 0 && (
                              <div className="wl-bar-stack" style={{ height: `${Math.max(2, heightPct)}%` }}>
                                {day.segments.map((seg) => (
                                  <span
                                    key={seg.tag ?? "\u0000none"}
                                    className="wl-bar-seg"
                                    style={{
                                      height: `${(seg.hours / day.hours) * 100}%`,
                                      background: colorOfTag(seg.tag),
                                    }}
                                    title={`${seg.tag === null ? "未分类" : `#${seg.tag}`} · ${fmtHours(
                                      round2(seg.hours),
                                    )}h`}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                          <span className="wl-bar-label">{day.date}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
                <section className="wl-card wl-card-week">
                  <div className="wl-card-head">
                    <span className="wl-card-title">按星期分布</span>
                    <span className="wl-card-sub">周一 → 周日</span>
                  </div>
                  <div className="wl-bars wl-week-bars" role="img" aria-label="按星期工时分布柱状图">
                    {weekdayStats.map((stat) => {
                      const heightPct = maxWeekdayHours > 0 ? (stat.hours / maxWeekdayHours) * 100 : 0;
                      return (
                        <div
                          className="wl-bar-col wl-week-col"
                          key={stat.weekday}
                          title={`${stat.label} · ${fmtHours(round2(stat.hours))} 小时`}
                        >
                          <span className="wl-bar-value">
                            {stat.hours > 0 ? fmtHours(round2(stat.hours)) : ""}
                          </span>
                          <div className="wl-bar-track">
                            {stat.hours > 0 && (
                              <div
                                className="wl-bar-stack"
                                style={{ height: `${Math.max(2, heightPct)}%`, background: "var(--accent)" }}
                              />
                            )}
                          </div>
                          <span className="wl-bar-label">{stat.label}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
                <section className="wl-card wl-card-rank">
                  <div className="wl-card-head">
                    <span className="wl-card-title">条目工时排行</span>
                    <span className="wl-card-sub">Top {ranks.length}</span>
                  </div>
                  {ranks.length === 0 ? (
                    <div className="wl-rank-empty">还没有带工时的条目</div>
                  ) : (
                    <div className="wl-ranks">
                      {ranks.map((item, index) => (
                        <div className="wl-rank-row" key={`${item.date}-${index}`}>
                          <span className="wl-rank-no">{index + 1}</span>
                          <div className="wl-rank-main">
                            <div className="wl-rank-text" title={item.text}>
                              {item.text}
                            </div>
                            <div className="wl-rank-track">
                              <div
                                className="wl-rank-bar"
                                style={{
                                  width: `${Math.max(4, (item.hours / Math.max(1, maxRankHours)) * 100)}%`,
                                  background: colorOfTag(item.tags[0] ?? null),
                                }}
                              />
                            </div>
                          </div>
                          <span className="wl-rank-date">{item.date}</span>
                          <span className="wl-rank-hours">{fmtHours(round2(item.hours))} 小时</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </>
          )}
        </div>
      ) : (
      <div className="cm-list">
        {loading && !content ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">⏳</div>
            <p className="cm-empty-title">正在读取工时记录…</p>
          </div>
        ) : !exists ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">🕒</div>
            <p className="cm-empty-title">还没有工时记录笔记</p>
            <p className="cm-empty-hint">
              将创建仓库内的 <code>{path || "工时记录.md"}</code>
              （表头：时间 / 工时 / 内容），之后可在这里按天维护工作条目与工时。
            </p>
            <button
              type="button"
              className="cm-btn cm-btn-primary"
              disabled={busy}
              onClick={() => void createNote()}
            >
              新建工时记录笔记
            </button>
          </div>
        ) : !parsed.hasTable ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">▤</div>
            <p className="cm-empty-title">笔记里还没有工时表格</p>
            <p className="cm-empty-hint">
              新增一条工时记录时会自动在 <code>{path}</code> 里补上
              「时间 / 工时 / 内容」表格，笔记里的其它内容保持不变。
            </p>
            <button type="button" className="cm-btn cm-btn-primary" onClick={openAdd}>
              ＋ 新增第一条
            </button>
          </div>
        ) : totalDays === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">🕒</div>
            <p className="cm-empty-title">还没有工时记录</p>
            <p className="cm-empty-hint">点「新增工时」记录今天的工作条目与工时。</p>
            <button type="button" className="cm-btn cm-btn-primary" onClick={openAdd}>
              ＋ 新增工时
            </button>
          </div>
        ) : visible.length === 0 ? (
          <div className="cm-empty">
            <div className="cm-empty-icon">🔎</div>
            <p className="cm-empty-title">没有匹配的工时记录</p>
            <p className="cm-empty-hint">换个关键词，或清除搜索条件。</p>
            <button
              type="button"
              className="cm-btn"
              onClick={() => {
                setQuery("");
                setSort("newest");
              }}
            >
              清除筛选
            </button>
          </div>
        ) : (
          visible.map((day) => {
            const originalIndex = days.indexOf(day);
            const key = `${day.date}\u0000${originalIndex}`;
            const menuOpen = rowMenu === originalIndex;
            const dayHours = worklogDayHours(day);
            const weekday = worklogWeekday(day.date);
            return (
              <div
                key={key}
                className="wl-day"
                onClick={() => {
                  if (menuOpen) return;
                  // 0.40.11（12-22 下午用户反馈「鼠标长按选中内容时，不要打开右侧
                  // 抽屉，因为我只需要复制名字」）：拖选文本后不打开详情抽屉
                  const selected = window.getSelection()?.toString() ?? "";
                  if (selected.trim() !== "") return;
                  setDrawerDate(day.date);
                  setDrawerConfirmDelete(false);
                  setConfirmDelete(null);
                }}
              >
                <div className="wl-day-date">
                  <span className="wl-day-label" title={day.date}>
                    {day.date || "未填日期"}
                  </span>
                  <span className="wl-day-week">
                    {weekday}
                    {day.date === todayLabel ? " · 今天" : ""}
                  </span>
                </div>
                <div className="wl-day-main">
                  <div
                    className={`wl-day-hours${dayHours == null ? " is-empty" : ""}`}
                    title={
                      day.hours != null
                        ? "当天合计工时（表格「工时」列）"
                        : dayHours != null
                          ? "表格「工时」列为空，按条目工时相加"
                          : "未填写工时"
                    }
                  >
                    {dayHours != null ? `${fmtHours(dayHours)}h` : "—"}
                  </div>
                  <div className="wl-day-items">
                    {day.items.length === 0 ? (
                      <span className="wl-day-noitems">（无内容）</span>
                    ) : (
                      day.items.map((item, itemIndex) => {
                        const itemTags = worklogTagsOfContent(item.content);
                        return (
                          <div key={itemIndex} className="wl-item">
                            {item.hours != null && (
                              <span
                                className="wl-item-hours"
                                title={`条目工时 ${fmtHours(item.hours)}h`}
                              >
                                {fmtHours(item.hours)}h
                              </span>
                            )}
                            <span className="wl-item-text">
                              <ContentLines content={worklogItemText(item)} />
                              {itemTags.length > 0 && (
                                <span className="wl-item-tags">
                                  {itemTags.map((tag) => (
                                    <button
                                      key={tag}
                                      type="button"
                                      className="cm-tag wl-item-tag"
                                      title={`按标签 #${tag} 筛选`}
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        toggleTagFilter(tag);
                                      }}
                                    >
                                      #{tag}
                                    </button>
                                  ))}
                                </span>
                              )}
                            </span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
                <div className="cm-tool cm-row-tool" onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="cm-row-quick"
                    title="编辑这一天的工时记录"
                    disabled={busy}
                    onClick={() => openEdit(day, originalIndex)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="cm-row-quick"
                    title="打开工时记录笔记并定位到这一天"
                    onClick={() => onJump(day.line ?? 0)}
                  >
                    定位
                  </button>
                  <button
                    type="button"
                    className={`cm-icon-btn cm-row-more${menuOpen ? " is-on" : ""}`}
                    title="更多操作"
                    onClick={() => {
                      setRowMenu(menuOpen ? null : originalIndex);
                      setConfirmDelete(null);
                      setPopover(null);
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
                          setDrawerDate(day.date);
                          setDrawerConfirmDelete(false);
                          setRowMenu(null);
                        }}
                      >
                        查看详情
                      </button>
                      <button
                        type="button"
                        className="cm-pop-item"
                        onClick={() => openEdit(day, originalIndex)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="cm-pop-item"
                        onClick={() => {
                          setRowMenu(null);
                          onJump(day.line ?? 0);
                        }}
                      >
                        定位
                      </button>
                      <button
                        type="button"
                        className="cm-pop-item"
                        onClick={() => void copyDay(day)}
                      >
                        复制当天记录
                      </button>
                      <div className="cm-pop-sep" />
                      <button
                        type="button"
                        className="cm-pop-item cm-pop-danger"
                        disabled={busy}
                        onClick={() => {
                          if (confirmDelete === originalIndex) void deleteDay(day);
                          else setConfirmDelete(originalIndex);
                        }}
                      >
                        {confirmDelete === originalIndex ? "确认删除？" : "删除"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
      )}

      {/* -------------------------------------------------------- 快捷提示 */}
      <div className="cm-hints">
        <span>
          <kbd>Esc</kbd> {view === "report" ? "返回列表" : "返回"}
        </span>
        {view === "list" && (
          <span>
            <kbd>点击日期</kbd> 查看详情
          </span>
        )}
      </div>

      {toast && (
        <div className={`cm-toast${toast.kind === "error" ? " is-error" : ""}`}>{toast.text}</div>
      )}

      {/* -------------------------------------------------------- 详情抽屉 */}
      {drawerDay && (
        <>
          <div
            className="cm-drawer-backdrop"
            onClick={() => {
              setDrawerDate(null);
              setDrawerConfirmDelete(false);
            }}
          />
          <aside className="cm-drawer wl-drawer" style={{ width: drawerWidth.width }}>
            {/* 0.40.11（12-22 下午用户反馈「这个支持拖动修改宽度」）：与语句库同款 */}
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
                工时记录 · {drawerDay.date || "未填日期"}
                {worklogWeekday(drawerDay.date) ? `（${worklogWeekday(drawerDay.date)}）` : ""}
              </span>
              <span className="cm-spacer" />
              <button
                type="button"
                className="cm-icon-btn"
                title="关闭 (Esc)"
                onClick={() => {
                  setDrawerDate(null);
                  setDrawerConfirmDelete(false);
                }}
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="cm-drawer-body">
              <div className="cm-field">
                <div className="cm-field-label">当天工时</div>
                <div className="cm-field-value">
                  {worklogDayHours(drawerDay) != null
                    ? `${fmtHours(worklogDayHours(drawerDay)!)} 小时`
                    : "未填写"}
                </div>
              </div>
              <div className="cm-field">
                <div className="cm-field-label">工作条目（{drawerDay.items.length} 条）</div>
                {drawerDay.items.length === 0 ? (
                  <div className="cm-field-value cm-field-dim">这一天还没有工作内容</div>
                ) : (
                  <div className="wl-drawer-items">
                    {drawerDay.items.map((item, index) => {
                      const itemTags = worklogTagsOfContent(item.content);
                      return (
                        <div key={index} className="wl-drawer-item">
                          <div className="wl-drawer-item-head">
                            {item.hours != null ? `${fmtHours(item.hours)} 小时` : "未标注工时"}
                          </div>
                          <div className="wl-drawer-item-text">
                            <ContentLines content={worklogItemText(item)} />
                            {itemTags.length > 0 && (
                              <span className="wl-item-tags">
                                {itemTags.map((tag) => (
                                  <button
                                    key={tag}
                                    type="button"
                                    className="cm-tag wl-item-tag"
                                    title={`按标签 #${tag} 筛选`}
                                    onClick={() => {
                                      toggleTagFilter(tag);
                                      setDrawerDate(null);
                                      setDrawerConfirmDelete(false);
                                    }}
                                  >
                                    #{tag}
                                  </button>
                                ))}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="cm-field">
                <div className="cm-field-label">笔记位置</div>
                <div className="cm-field-value cm-field-dim">{path}</div>
              </div>
            </div>
            <div className="cm-drawer-foot">
              <button
                type="button"
                className="cm-btn"
                onClick={() => {
                  const index = days.indexOf(drawerDay);
                  if (index >= 0) openEdit(drawerDay, index);
                }}
              >
                编辑
              </button>
              <button
                type="button"
                className="cm-btn"
                onClick={() => onJump(drawerDay.line ?? 0)}
              >
                定位
              </button>
              <button type="button" className="cm-btn" onClick={() => void copyDay(drawerDay)}>
                复制
              </button>
              <span className="cm-spacer" />
              <button
                type="button"
                className={`cm-btn${drawerConfirmDelete ? " cm-btn-danger" : ""}`}
                disabled={busy}
                title={drawerConfirmDelete ? "再点一次确认删除" : "从工时记录笔记里删除这一天"}
                onClick={() => {
                  if (drawerConfirmDelete) void deleteDay(drawerDay);
                  else setDrawerConfirmDelete(true);
                }}
              >
                {drawerConfirmDelete ? "确认删除？" : "删除"}
              </button>
            </div>
          </aside>
        </>
      )}

      {/* -------------------------------------------------------- 新增/编辑弹窗 */}
      {editor && (
        <>
          <div className="menu-backdrop" onClick={() => !busy && closeEditor()} />
          <div
            className="quick-capture ddl-dialog wl-editor-dialog"
            role="dialog"
            aria-label={editor.mode === "add" ? "新增工时记录" : "编辑工时记录"}
          >
            <div className="quick-capture-head">
              <span className="quick-capture-title">
                {editor.mode === "add" ? "新增工时记录" : `编辑工时记录 · ${editor.originalDate ?? ""}`}
              </span>
              <span className="spacer" />
              <button type="button" className="quick-capture-esc" title="关闭 (Esc)" onClick={() => !busy && closeEditor()}>
                <kbd>Esc</kbd> 关闭
              </button>
            </div>
            <div className="wl-editor-body">
              <div className="wl-editor-row">
                <label className="wl-editor-label" htmlFor="wl-date">
                  日期
                </label>
                <input
                  id="wl-date"
                  type="text"
                  className="settings-text wl-date-input"
                  autoFocus
                  value={editDate}
                  placeholder="12.22"
                  spellCheck={false}
                  onChange={(event) => setEditDate(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      if (!busy) closeEditor();
                    }
                    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      void saveEditor();
                    }
                  }}
                />
                <span className="wl-editor-hint">格式：月.日（如 12.22）</span>
              </div>
              <div className="wl-editor-row">
                <label className="wl-editor-label" htmlFor="wl-hours">
                  当天工时
                </label>
                <input
                  id="wl-hours"
                  type="number"
                  min="0"
                  step="0.5"
                  className="settings-text wl-hours-input"
                  value={editHours}
                  placeholder="如 8"
                  onChange={(event) => setEditHours(event.target.value)}
                />
                <span className="wl-editor-hint">合计工时，可留空</span>
              </div>
              <div className="wl-editor-section">
                <div className="wl-editor-section-title">工作条目</div>
                {editItems.map((item, index) => (
                  <div key={index} className="wl-editor-item">
                    <div className="wl-editor-item-side">
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        className="settings-text wl-item-hours-input"
                        value={item.hours}
                        placeholder="工时"
                        title="条目工时（可选，对应内容开头的 N：）"
                        onChange={(event) =>
                          setEditItems((prev) =>
                            prev.map((row, i) =>
                              i === index ? { ...row, hours: event.target.value } : row,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="cm-icon-btn wl-item-remove"
                        title="删除这个条目"
                        onClick={() =>
                          setEditItems((prev) =>
                            prev.length === 1
                              ? [{ hours: "", content: "", tags: [], tagDraft: "" }]
                              : prev.filter((_, i) => i !== index),
                          )
                        }
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                    <div className="wl-editor-item-main">
                      <textarea
                        className="wl-item-textarea"
                        rows={Math.min(8, Math.max(2, item.content.split("\n").length))}
                        value={item.content}
                        placeholder="工作内容（可多行；每行会以 &lt;br&gt; 保存在同一格）"
                        onChange={(event) =>
                          setEditItems((prev) =>
                            prev.map((row, i) =>
                              i === index ? { ...row, content: event.target.value } : row,
                            ),
                          )
                        }
                      />
                      {/* 0.40.11（12-22 下午用户需求「工时…添加标签…通过标签分类查看」）：
                          条目标签 chips + 输入（Enter/逗号/失焦提交），存为正文末尾 #标签 */}
                      <div className="wl-item-tags-edit">
                        {item.tags.map((tag) => (
                          <span key={tag} className="cm-tag">
                            #{tag}
                            <button
                              type="button"
                              className="cm-tag-x"
                              title={`移除标签 #${tag}`}
                              onClick={() => removeItemTag(index, tag)}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        <input
                          type="text"
                          className="wl-item-tag-input"
                          value={item.tagDraft}
                          placeholder="＋ 标签（Enter 添加）"
                          title="输入标签名（不含 #），Enter / 逗号 / 失焦添加"
                          onChange={(event) =>
                            setEditItems((prev) =>
                              prev.map((row, i) =>
                                i === index ? { ...row, tagDraft: event.target.value } : row,
                              ),
                            )
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              setEditItems((prev) =>
                                prev.map((row, i) =>
                                  i === index ? { ...row, tagDraft: "" } : row,
                                ),
                              );
                              return;
                            }
                            if (event.key === "Enter" || event.key === "," || event.key === "，") {
                              event.preventDefault();
                              event.stopPropagation();
                              addItemTag(index, event.currentTarget.value);
                            }
                          }}
                          onBlur={(event) => {
                            const raw = event.currentTarget.value;
                            if (raw.trim() !== "") addItemTag(index, raw);
                          }}
                        />
                      </div>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="cm-btn"
                  onClick={() =>
                    setEditItems((prev) => [
                      ...prev,
                      { hours: "", content: "", tags: [], tagDraft: "" },
                    ])
                  }
                >
                  ＋ 添加条目
                </button>
              </div>
              {editError && <div className="wl-editor-error">{editError}</div>}
            </div>
            <div className="quick-capture-foot">
              <span className="wl-editor-path" title={path}>
                {path}
              </span>
              <span className="spacer" />
              <button type="button" className="btn" disabled={busy} onClick={closeEditor}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void saveEditor()}
              >
                {busy ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
