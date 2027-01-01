import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { EntryMeta } from "../lib/api";
import { fileKindOf } from "../lib/fileTypes";
import { compareFileNames } from "../lib/fileNameSort";
import { loadTreeExpandMap, saveTreeExpandMap, setDirExpanded, type TreeExpandMap } from "../lib/treeExpand";
import {
  IconBriefcase,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconCode,
  IconEye,
  IconFile,
  IconFileText,
  IconFolder,
  IconPin,
  IconStar,
} from "./icons";

type NodeKind = "dir" | "markdown" | "text" | "preview" | "file";

/** 类型分组次序：笔记最前，其次预览类文档（pdf/docx/pptx/xlsx/html/图片），
 *  再是可编辑数据文件，最后其他二进制——不同用途的文件互不混排。 */
const KIND_ORDER: Record<NodeKind, number> = {
  dir: -1,
  markdown: 0,
  preview: 1,
  text: 2,
  file: 3,
};

/** 名称开头的日期前缀（日记命名惯例：2026-08-17 / 2026_8_2 / 2026年8月2日…）。 */
const DATE_PREFIX_RE = /^(\d{4})[-/.年]?\s*(\d{1,2})[-/.月]?\s*(\d{1,2})/;

function datePrefixOf(name: string): [number, number, number] | null {
  const match = DATE_PREFIX_RE.exec(name);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  // 13 月、32 日之类的是普通文件名碰巧数字开头，不当代日期处理
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return [Number(match[1]), month, day];
}

/**
 * 同组内的文件名比较：带日期前缀的按日期先后（同年月日再比全名），
 * 日期条目整体排在无日期条目之前——日记按时间线聚在一起，草稿等散文件殿后。
 * 兜底走 compareFileNames（0.39.8：主名优先让 -v2 之类变体排回原文件之后，
 * 数字段数值感知），不再用裸 localeCompare。
 */
const compareByDatePrefix = (a: string, b: string): number => {
  const da = datePrefixOf(a);
  const db = datePrefixOf(b);
  if (da && db) {
    if (da[0] !== db[0]) return da[0] - db[0];
    if (da[1] !== db[1]) return da[1] - db[1];
    if (da[2] !== db[2]) return da[2] - db[2];
  } else if (da) {
    return -1;
  } else if (db) {
    return 1;
  }
  return compareFileNames(a, b);
};

export type LeftView = "files" | "favorites" | "working" | "drafts" | "recents";

/** 空桶常量：目录展开状态 map 里不存在该仓库时的稳定引用。 */
const EMPTY_EXPANDED_DIRS: Record<string, boolean> = {};

/** 树内拖拽的 MIME 标记：dragover 时靠它区分「树内拖拽」与外部拖放。 */
export const TREE_DRAG_MIME = "application/x-quicknote-tree-entry";

/** 拖拽源通用处理：把条目路径写进 dataTransfer，允许移动与复制两种效果。
 *  0.39.28：拖的行在多选集里时把整个选择集（JSON 数组）一起带走。 */
function dragEntryStart(event: React.DragEvent, path: string, extraPaths?: string[]): void {
  const paths = extraPaths && extraPaths.length > 1 && extraPaths.includes(path) ? extraPaths : [path];
  event.dataTransfer.setData(TREE_DRAG_MIME, paths.length > 1 ? JSON.stringify(paths) : path);
  event.dataTransfer.effectAllowed = "copyMove";
}

/** 拖放数据解析：单路径（旧格式/单选）与 JSON 数组（0.39.28 多选）都兼容。 */
function parseDragPaths(source: string): string[] {
  if (source.startsWith("[")) {
    try {
      const parsed = JSON.parse(source) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((p): p is string => typeof p === "string");
    } catch {
      // 非 JSON 就按单路径处理
    }
  }
  return [source];
}

interface TreeNode {
  name: string;
  path: string;
  kind: NodeKind;
  size: number;
  modified: number;
  /** 子树里是否含有笔记。用于决定目录默认展开还是收起。 */
  hasNotes: boolean;
  children: TreeNode[];
}

const isNoteName = (name: string) => name.toLowerCase().endsWith(".md");

/**
 * 把扁平条目拼成目录树。
 *
 * 目录条目（含空目录）由 `list_entries` 直接给出，所以**空文件夹也会出现在树里**。
 * 之前这里是从 md 文件路径反推目录的，空目录不产生任何节点——"新建了文件夹但左侧看不到"
 * 就是这个原因。
 */
function buildTree(entries: EntryMeta[]): TreeNode[] {
  const root: TreeNode[] = [];

  const ensureDir = (segments: string[]): TreeNode[] => {
    let level = root;
    let acc = "";
    for (const segment of segments) {
      acc = acc ? `${acc}/${segment}` : segment;
      let node = level.find((candidate) => candidate.kind === "dir" && candidate.name === segment);
      if (!node) {
        node = {
          name: segment,
          path: acc,
          kind: "dir",
          size: 0,
          modified: 0,
          hasNotes: false,
          children: [],
        };
        level.push(node);
      }
      level = node.children;
    }
    return level;
  };

  // 先建目录：保证空目录也有节点
  for (const entry of entries) {
    if (entry.isDir) ensureDir(entry.path.split("/"));
  }

  // 再放文件
  for (const entry of entries) {
    if (entry.isDir) continue;
    const segments = entry.path.split("/");
    const name = segments.pop();
    if (!name) continue;
    const level = ensureDir(segments);
    // 分类：markdown 笔记 / 可编辑数据文件 / 预览类（pdf·docx·xlsx·html·图片）/ 其他
    const fileKind = fileKindOf(name);
    const kind: NodeKind =
      fileKind === "markdown"
        ? "markdown"
        : fileKind === "text"
          ? "text"
          : fileKind === "other"
            ? "file"
            : "preview";
    level.push({
      name,
      path: entry.path,
      kind,
      size: entry.size,
      modified: entry.modified,
      hasNotes: isNoteName(name),
      children: [],
    });
  }

  // 标记「子树里有没有笔记」
  const mark = (nodes: TreeNode[]): boolean => {
    let any = false;
    for (const node of nodes) {
      const childHasNotes = mark(node.children);
      node.hasNotes = node.hasNotes || childHasNotes;
      any = any || node.hasNotes;
    }
    return any;
  };
  mark(root);

  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind === "dir" || b.kind === "dir") {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name, "zh");
      }
      const group = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      return group !== 0 ? group : compareByDatePrefix(a.name, b.name);
    });
    nodes.forEach((node) => sort(node.children));
  };
  sort(root);

  return root;
}

/** 过滤模式：拍平成命中的文件列表（目录层级在搜索场景里只是噪音）。 */
function flattenMatches(nodes: TreeNode[], terms: string[], out: TreeNode[]): void {
  for (const node of nodes) {
    const lowered = node.name.toLowerCase();
    if (node.kind !== "dir" && terms.every((term) => lowered.includes(term))) out.push(node);
    if (node.children.length > 0) flattenMatches(node.children, terms, out);
  }
}

/** 条目是否落在被隐藏目录之下（含目录本身）。 */
export function isUnderHiddenDirs(path: string, hiddenDirs: ReadonlySet<string>): boolean {
  if (hiddenDirs.size === 0) return false;
  for (const dir of hiddenDirs) {
    if (!dir) continue;
    if (path === dir || path.startsWith(`${dir}/`)) return true;
  }
  return false;
}

/** 仓库根下的一级目录（目录筛选弹层的候选清单，稳定排序）。 */
export function topLevelDirs(entries: EntryMeta[]): string[] {
  const dirs = entries
    .filter((entry) => entry.isDir && !entry.path.includes("/"))
    .map((entry) => entry.path);
  return dirs.sort((a, b) => a.localeCompare(b, "zh"));
}

/**
 * 「定位当前文件」请求（0.34.6 用户反馈，对齐 IDEA 的 Select Opened File）：
 * App 点按钮发一个 {path, seq}——沿途目录节点自动展开，目标行滚动到视口中央
 * 并闪烁高亮。seq 区分同一文件的连续两次定位（滚回去再滚一次）。
 * 经 context 下发：目录/文件行在树的任意深度，props 逐层钻太吵。
 */
export interface TreeReveal {
  path: string;
  seq: number;
}

const RevealContext = createContext<TreeReveal | null>(null);

/**
 * 收藏 / 最近视图的扁平列表：目录以外的文件都收（md 笔记、可编辑文本、
 * 预览类文件）——收藏不只属于笔记，pdf/docx/图片同样可以钉在收藏里。
 */
function collectNotes(nodes: TreeNode[], out: TreeNode[]): void {
  for (const node of nodes) {
    if (node.kind !== "dir") out.push(node);
    if (node.children.length > 0) collectNotes(node.children, out);
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ms: number): string {
  if (!ms) return "";
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 层级竖线（0.39.31 用户反馈「优化目录和左侧文件列表的展示，添加不同颜色竖线
 * 突出层级关系」）：绝对定位覆盖在行的左内边距上，**不参与布局**——行高、
 * 对齐与树内拖拽全不受影响；颜色按祖先层级循环（qg1..qg6）。
 */
function TreeGuides({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <span className="tree-guides" aria-hidden>
      {Array.from({ length: depth }).map((_, i) => (
        <i key={i} className={`tree-guide qg${(i % 6) + 1}`} style={{ left: 10 + i * 14 }} />
      ))}
    </span>
  );
}

/** 笔记行的通用渲染。行是 div[role=button]：行尾要挂 ⋯ 按钮，button 里不能嵌 button。 */
function NoteRow({  node,
  indent,
  active,
  favorite,
  picked,
  selected,
  onOpen,
  onEntryClick,
  onContext,
  onReveal,
  leading,
  kind = "markdown",
  dragPaths,
}: {
  node: Pick<TreeNode, "path" | "name" | "size" | "modified">;
  indent?: number;
  active: boolean;
  favorite: boolean;
  onOpen: (path: string) => void;
  /** Shift/Ctrl 修饰点击：范围选/增减（0.39.28 多选）。 */
  onEntryClick: (path: string, isDir: boolean, modifiers: { shift: boolean; ctrl: boolean }) => void;
  onContext: (path: string, isDir: boolean, x: number, y: number) => void;
  onReveal: (path: string) => void;
  /** 被 Ctrl+C/V 体系选中的行：虚线高亮（区别于打开态的实底高亮）。 */
  picked?: boolean;
  /** 在多选集里的行：与 picked 同款虚线高亮。 */
  selected?: boolean;
  /** 替代默认文档图标的图标（收藏视图用星标）。 */
  leading?: React.ReactNode;
  /** 行类型：markdown 走编辑器；text 是数据文件；preview 打开预览窗格。 */
  kind?: "markdown" | "text" | "preview";
  /** 拖动时若本行在多选集里，把整个选择集一起带上（0.39.28）。 */
  dragPaths?: string[];
}) {
  const hint =
    kind === "preview"
      ? `${node.path}（点击预览 · Alt+点击在资源管理器中定位）`
      : `${node.path}（Alt+点击在资源管理器中定位）`;
  // 0.34.6「定位当前文件」：自己是目标行就滚动到视口中央并闪烁高亮
  const reveal = useContext(RevealContext);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!reveal || reveal.path !== node.path) return;
    const el = rowRef.current;
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    setFlash(true);
    const timer = window.setTimeout(() => setFlash(false), 1800);
    return () => window.clearTimeout(timer);
  }, [reveal, node.path]);
  return (
    <div
      ref={rowRef}
      role="button"
      tabIndex={0}
      className={`tree-item tree-file${active ? " is-active" : ""}${
        picked || selected ? " is-picked" : ""
      }${flash ? " is-flash" : ""}`}
      style={indent ? { paddingLeft: `${indent}px` } : undefined}
      draggable
      onDragStart={(event) => dragEntryStart(event, node.path, dragPaths)}
      onClick={(event) => {
        // Shift/Ctrl+点击：多选（范围/增减），不开笔记（0.39.28）
        if (event.shiftKey || event.ctrlKey || event.metaKey) {
          event.preventDefault();
          onEntryClick(node.path, false, {
            shift: event.shiftKey,
            ctrl: event.ctrlKey || event.metaKey,
          });
          return;
        }
        // Alt+点击：在资源管理器中定位文件（revealItemInDir 会高亮它本身）
        if (event.altKey) {
          event.preventDefault();
          onReveal(node.path);
          return;
        }
        onOpen(node.path);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") onOpen(node.path);
      }}
      title={hint}
      onContextMenu={(event) => {
        event.preventDefault();
        onContext(node.path, false, event.clientX, event.clientY);
      }}
    >
      {/* 0.39.31 层级竖线：indent = 28 + depth*14（见 Node 的调用处） */}
      {indent && indent >= 42 ? <TreeGuides depth={Math.round((indent - 28) / 14)} /> : null}
      {leading ?? <IconFileText size={14} className="tree-icon" />}
      <span className="tree-label">{node.name}</span>
      <span className="tree-size">{formatTime(node.modified) || formatSize(node.size)}</span>
      <button
        type="button"
        className="tree-more"
        aria-label="更多操作"
        title="收藏 / 重命名 / 删除"
        onClick={(event) => {
          event.stopPropagation();
          onContext(node.path, false, event.clientX, event.clientY);
        }}
      >
        ⋯
      </button>
      {favorite && <IconStar size={12} className="tree-fav-mark" />}
    </div>
  );
}

function Node({
  node,
  depth,
  activePath,
  favorites,
  selectedPath,
  selectedSet,
  onEntryClick,
  onSelectPath,
  onOpen,
  onContext,
  onReveal,
  onMoveEntry,
  onCopyEntry,
  expandedDirs,
  onToggleDir,
}: {
  node: TreeNode;
  depth: number;
  activePath: string | null;
  favorites: string[];
  /** 当前选中的目录（粘贴目标）。 */
  selectedPath: string | null;
  /** 多选集合（0.39.28），高亮与拖拽多带用。 */
  selectedSet: Set<string>;
  /** Shift/Ctrl 修饰点击：范围选/增减（0.39.28 多选）。 */
  onEntryClick: (path: string, isDir: boolean, modifiers: { shift: boolean; ctrl: boolean }) => void;
  onSelectPath: (path: string) => void;
  onOpen: (path: string) => void;
  onContext: (path: string, isDir: boolean, x: number, y: number) => void;
  onReveal: (path: string) => void;
  /** 树内拖拽落点：普通拖 = 移动（剪切），Ctrl+拖 = 复制。 */
  onMoveEntry: (path: string, destDir: string) => void;
  onCopyEntry: (path: string, destDir: string) => void;
  /** 目录展开状态（0.40.30 持久化）：用户显式记录优先，否则默认 hasNotes。 */
  expandedDirs: Record<string, boolean>;
  onToggleDir: (path: string, next: boolean) => void;
}) {
  // 默认只展开"子树里有笔记"的目录：只放附件的目录（例如装满图片的 image/）
  // 若默认展开，会把侧栏刷满与笔记无关的条目。
  // 0.40.30：展开/收起状态由 FileTree 统一持久化（onToggleDir），这里只留
  // 「定位当前文件」临时展开的 revealed 标记。
  const [revealed, setRevealed] = useState(false);
  const expanded = revealed || (expandedDirs[node.path] ?? node.hasNotes);
  // 0.34.6「定位当前文件」：目标在子树里就沿途展开（挂载时 effect 必跑，
  // 父层展开渲染出子层后，子层的 effect 接力，几轮内收敛到目标）
  const reveal = useContext(RevealContext);
  useEffect(() => {
    if (!reveal) return;
    if (reveal.path.startsWith(`${node.path}/`)) setRevealed(true);
  }, [reveal, node.path]);
  /** 是不是正在被拖悬的落点：高亮提示松手就落到这里。 */
  const [dropActive, setDropActive] = useState(false);
  const contextProps = {
    onContextMenu: (event: React.MouseEvent) => {
      event.preventDefault();
      onContext(node.path, node.kind === "dir", event.clientX, event.clientY);
    },
  };

  if (node.kind === "dir") {
    return (
      <div className="tree-folder">
        <button
          type="button"
          className={`tree-item tree-dir${expanded ? " is-open" : ""}${
            selectedPath === node.path ? " is-selected" : ""
          }${dropActive ? " is-drop" : ""}`}
          style={{ paddingLeft: `${10 + depth * 14}px` }}
          draggable
          onDragStart={(event) => dragEntryStart(event, node.path, [...selectedSet])}
          onDragOver={(event) => {
            // 只接树内拖拽（外部文件拖放走别处）；Ctrl 决定复制还是移动
            if (!event.dataTransfer.types.includes(TREE_DRAG_MIME)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = event.ctrlKey ? "copy" : "move";
            setDropActive(true);
          }}
          onDragLeave={() => setDropActive(false)}
          onDrop={(event) => {
            const source = event.dataTransfer.getData(TREE_DRAG_MIME);
            event.preventDefault();
            event.stopPropagation();
            setDropActive(false);
            const sources = parseDragPaths(source);
            if (sources.length === 0) return;
            // 多选拖拽（0.39.28）：逐条移动/复制；拖进自己子树的条目由 App 侧守卫跳过
            for (const sourcePath of sources) {
              if (sourcePath === node.path) continue;
              if (event.ctrlKey) onCopyEntry(sourcePath, node.path);
              else onMoveEntry(sourcePath, node.path);
            }
          }}
          onClick={(event) => {
            // Shift/Ctrl+点击目录：加入多选，不切换展开（0.39.28）
            if (event.shiftKey || event.ctrlKey || event.metaKey) {
              event.preventDefault();
              onEntryClick(node.path, true, {
                shift: event.shiftKey,
                ctrl: event.ctrlKey || event.metaKey,
              });
              return;
            }
            // Alt+点击目录：在资源管理器中定位（高亮这个文件夹）
            if (event.altKey) {
              event.preventDefault();
              onReveal(node.path);
              return;
            }
            // 点击即选中（作为粘贴目标），同时切换展开（持久化记录）
            onSelectPath(node.path);
            setRevealed(false);
            onToggleDir(node.path, !expanded);
          }}
          title={`${node.path}（点击选中为粘贴目标 · Alt+点击在资源管理器中定位）`}
          {...contextProps}
        >
          <TreeGuides depth={depth} />
          <span className="tree-caret">
            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </span>
          <IconFolder size={15} className="tree-icon" />
          <span className="tree-label">{node.name}</span>
        </button>
        {expanded && (
          <div className="tree-children">
            {node.children.map((child) => (
              <Node
                key={child.path}
                node={child}
                depth={depth + 1}
                activePath={activePath}
                favorites={favorites}
                selectedPath={selectedPath}
                selectedSet={selectedSet}
                onEntryClick={onEntryClick}
                onSelectPath={onSelectPath}
                onOpen={onOpen}
                onContext={onContext}
                onReveal={onReveal}
                onMoveEntry={onMoveEntry}
                onCopyEntry={onCopyEntry}
                expandedDirs={expandedDirs}
                onToggleDir={onToggleDir}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  if (node.kind === "file") {
    // 其他二进制文件列出来但不给打开动作：编辑器/预览都不支持，
    // 列出来是为了让文件树忠实反映仓库结构。Alt+点击仍可定位。
    return (
      <div
        className="tree-item tree-other"
        style={{ paddingLeft: `${28 + depth * 14}px` }}
        title={`${node.path}（不支持打开 · Alt+点击在资源管理器中定位）`}
        draggable
        onDragStart={(event) => dragEntryStart(event, node.path)}
        onClick={(event) => {
          if (event.altKey) {
            event.preventDefault();
            onReveal(node.path);
          }
        }}
        {...contextProps}
      >
        <TreeGuides depth={depth} />
        <IconFile size={14} className="tree-icon" />
        <span className="tree-label">{node.name}</span>
        <span className="tree-size">{formatSize(node.size)}</span>
      </div>
    );
  }

  const leading =
    node.kind === "text" ? (
      <IconCode size={14} className="tree-icon" />
    ) : node.kind === "preview" ? (
      <IconEye size={14} className="tree-icon" />
    ) : undefined;

  return (
    <NoteRow
      node={node}
      indent={28 + depth * 14}
      active={node.path === activePath}
      favorite={favorites.includes(node.path)}
      picked={node.path === selectedPath}
      selected={selectedSet.has(node.path)}
      dragPaths={[...selectedSet]}
      onOpen={onOpen}
      onEntryClick={onEntryClick}
      onContext={onContext}
      onReveal={onReveal}
      leading={leading}
      kind={node.kind === "text" ? "text" : node.kind === "preview" ? "preview" : "markdown"}
    />
  );
}

export default function FileTree({
  vault,
  entries,
  activePath,
  filter,
  view,
  favorites,
  pinnedFavorites,
  recents,
  workingFiles,
  workingGroups,
  workingFileGroups,
  onWorkingGroupMenu,
  onMoveToGroup,
  hiddenDirs,
  focusDir,
  onFocusClear,
  selectedPath,
  selectedPaths,
  onEntryClick,
  onSelectPath,
  onOpen,
  onContext,
  onReveal,
  onMoveEntry,
  onCopyEntry,
  onBlankContext,
  reveal,
}: {
  entries: EntryMeta[];
  activePath: string | null;
  /** 知识库视图下的名称过滤（空串 = 显示完整目录树）。 */
  filter: string;
  view: LeftView;
  favorites: string[];
  /** 置顶的收藏（收藏视图里排在最前，0.21 用户反馈）。 */
  pinnedFavorites?: string[];
  recents: string[];
  /** 工作文件（0.39.31）：按加入顺序展示的扁平列表。 */
  workingFiles?: string[];
  /** 工作文件分类（0.39.44）：分类名（创建顺序）+ 文件→分类映射（缺省 = 根目录，不算分类）。 */
  workingGroups?: string[];
  workingFileGroups?: Record<string, string>;
  /** 分类头的 ⋯ / 右键菜单（重命名、删除），由 App 弹菜单。 */
  onWorkingGroupMenu?: (group: string, x: number, y: number) => void;
  /** 工作文件视图里把拖拽的行归到某个分类（空串 = 根目录），由 App 落盘。 */
  onMoveToGroup?: (paths: string[], group: string) => void;
  /** 被隐藏的一级目录集合（目录筛选，0.20 用户反馈：目录太多干扰阅读）。 */
  hiddenDirs?: ReadonlySet<string>;
  /** 「只显示选定目录」焦点（0.36.1 用户反馈，移动端大仓库）：只列该目录子树。 */
  focusDir?: string | null;
  /** 清除焦点（树内退出芯片 ✕）。 */
  onFocusClear?: () => void;
  /** 当前选中的目录（粘贴目标）。 */
  selectedPath: string | null;
  /** 多选集（0.39.28：Shift 范围选 / Ctrl 点选，批量复制/剪切/删除用）。 */
  selectedPaths: string[];
  /** 修饰键点击（Shift/Ctrl）：范围选与逐个增减。普通点击不走这里。 */
  onEntryClick: (path: string, isDir: boolean, modifiers: { shift: boolean; ctrl: boolean }) => void;
  onSelectPath: (path: string) => void;
  onOpen: (path: string) => void;
  onContext: (path: string, isDir: boolean, x: number, y: number) => void;
  /** Alt+点击：在系统资源管理器中定位该文件/目录（并高亮）。 */
  onReveal: (path: string) => void;
  /** 树内拖拽：普通拖 = 移动（剪切），Ctrl+拖 = 复制。 */
  onMoveEntry: (path: string, destDir: string) => void;
  onCopyEntry: (path: string, destDir: string) => void;
  /** 面板空白处右键（0.39.38 用户需求「右键工作区页面时…比如清空工作区」）：
      只对「工作文件」视图生效——条目自身有右键菜单，空白处的菜单由 App 出。 */
  onBlankContext?: (event: ReactMouseEvent) => void;
  /** 「定位当前文件」请求（0.34.6）：App 的按钮发起，见 TreeReveal。 */
  reveal?: TreeReveal | null;
  /** 当前仓库路径（0.40.30：目录展开状态按仓库持久化到 localStorage）。 */
  vault?: string | null;
}) {
  // 0.40.30（01-01 反馈「知识库的文件树伸缩状态能不能记录呀」）：目录展开/
  // 收起按仓库记进 localStorage，重开应用/切换视图后保持；没记录过的目录仍按
  // 默认 hasNotes 决定。
  const [expandMap, setExpandMap] = useState<TreeExpandMap>(() => loadTreeExpandMap());
  useEffect(() => {
    saveTreeExpandMap(expandMap);
  }, [expandMap]);
  const expandVault = vault ?? "";
  const expandedDirs = expandMap[expandVault] ?? EMPTY_EXPANDED_DIRS;
  const toggleDir = useCallback(
    (path: string, next: boolean) => {
      setExpandMap((prev) => setDirExpanded(prev, expandVault, path, next));
    },
    [expandVault],
  );
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const tree = useMemo(() => {
    let visible = hiddenDirs && hiddenDirs.size > 0
      ? entries.filter((entry) => !isUnderHiddenDirs(entry.path, hiddenDirs))
      : entries;
    // 0.36.1「只显示选定目录」：只保留焦点目录子树（不含目录行本身，
    // 焦点的子项直接作为树根，Obsidian 文件夹聚焦同款）
    if (focusDir) visible = visible.filter((entry) => entry.path.startsWith(`${focusDir}/`));
    return buildTree(visible);
  }, [entries, hiddenDirs, focusDir]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  /** 拖到根目录空白处的落点高亮。 */
  const [rootDrop, setRootDrop] = useState(false);
  /** 工作文件视图里折叠起来的分类（0.39.48 用户反馈「工作文件页面的分类要
   *  类似文件列表页要有层级关系」：分类头变成可折叠的树节点）。 */
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  /** 正在被拖拽悬停的分类 / 根目录（0.39.50 用户需求「工作文件要支持拖动，
   *  改变其所在分类」）。 */
  const [groupDrop, setGroupDrop] = useState<string | null>(null);
  const [workingRootDrop, setWorkingRootDrop] = useState(false);
  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const terms = useMemo(
    () => filter.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [filter],
  );
  const matches = useMemo(() => {
    if (terms.length === 0) return null;
    const out: TreeNode[] = [];
    flattenMatches(tree, terms, out);
    return out.slice(0, 200);
  }, [tree, terms]);

  /** 收藏 / 工作文件 / 最近视图的扁平笔记列表。 */
  const pinnedSet = useMemo(() => new Set(pinnedFavorites ?? []), [pinnedFavorites]);
  const flatNotes = useMemo(() => {
    if (view === "files") return null;
    const all: TreeNode[] = [];
    collectNotes(tree, all);
    const byPath = new Map(all.map((node) => [node.path, node]));
    if (view === "working") {
      // 工作文件：完全按加入顺序（不做名称/置顶重排），只保留还存在的
      return (workingFiles ?? [])
        .map((path) => byPath.get(path))
        .filter((node): node is TreeNode => Boolean(node));
    }
    if (view === "favorites") {
      // 置顶的排最前（按置顶先后），其余按名称排（0.21 用户反馈：收藏置顶）
      const pinned: TreeNode[] = [];
      const rest: TreeNode[] = [];
      for (const node of all) {
        if (!favoriteSet.has(node.path)) continue;
        (pinnedSet.has(node.path) ? pinned : rest).push(node);
      }
      const byName = (a: TreeNode, b: TreeNode) => a.name.localeCompare(b.name, "zh");
      pinned.sort(byName);
      rest.sort(byName);
      return [...pinned, ...rest];
    }
    if (view === "drafts") {
      // 草稿视图：全仓库按文件名过滤（没打开过的草稿也要列出来）
      return all
        .filter((node) => /草稿/i.test(node.name))
        .sort((a, b) => a.name.localeCompare(b.name, "zh"));
    }
    // 最近：按打开顺序（recents 里已按新到旧），只显示还存在的
    return recents
      .map((path) => byPath.get(path))
      .filter((node): node is TreeNode => Boolean(node));
  }, [view, tree, favoriteSet, pinnedSet, recents, workingFiles]);

  const content = (() => {
    if (entries.length === 0) {
      return <div className="tree-empty">仓库内暂无内容</div>;
    }

  if (view === "working") {
    const groupOf = workingFileGroups ?? {};
    const groupNames = workingGroups ?? [];
    const all = flatNotes ?? [];
    // 0.39.44 用户需求「这个工作空间，右键新建一个分类。将文件添加到工作空间
    // 时可以选择添加到哪一个分类下。默认是根分类」：按分类分组展示；分类被
    // 删/改名后残留映射的条目按根目录展示。
    // 0.39.49（12-06 用户反馈）：根目录不是分类——未分组文件直接平铺在列表
    // 顶部，不再出现「根分类」标题；分类里也只列文件本身，不把文件所在目录
    // 建成树节点（目录树只属于文件列表页）。分类头仍保留折叠能力。
    const rootNodes = all.filter((node) => !groupNames.includes(groupOf[node.path]));
    // 0.39.50（12-07 用户反馈「工作文件要有缩进体现层级关系」）：分类里的文件
    // 缩进一级（42 = 文件列表页 depth 1 的口径），分类头与文件不再同层。
    const renderRow = (node: TreeNode, indent?: number) => (
      <NoteRow
        key={node.path}
        node={node}
        indent={indent}
        active={node.path === activePath}
        favorite={favoriteSet.has(node.path)}
        selected={selectedSet.has(node.path)}
        dragPaths={[...selectedSet]}
        onOpen={onOpen}
        onEntryClick={onEntryClick}
        onContext={onContext}
        onReveal={onReveal}
        kind={node.kind === "text" ? "text" : node.kind === "preview" ? "preview" : "markdown"}
        leading={<IconBriefcase size={14} className="tree-icon" />}
      />
    );
    const renderGroupHead = (label: string, count: number) => {
      const collapsed = collapsedGroups.has(label);
      return (
        <div
          className={`tree-item tree-group-head${collapsed ? " is-collapsed" : ""}${
            groupDrop === label ? " is-drop" : ""
          }`}
          role="button"
          tabIndex={0}
          aria-expanded={!collapsed}
          title={`分类「${label}」：${count} 个文件（点击折叠 · 右键重命名 / 删除）`}
          onClick={() => toggleGroupCollapsed(label)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              toggleGroupCollapsed(label);
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            onWorkingGroupMenu?.(label, event.clientX, event.clientY);
          }}
        >
          <span className="tree-caret">
            {collapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
          </span>
          <IconFolder size={14} className="tree-icon" />
          <span className="tree-label">{label}</span>
          <span className="tree-group-count">{count}</span>
          <button
            type="button"
            className="tree-more"
            aria-label={`分类 ${label} 的操作`}
            title="重命名 / 删除分类"
            onClick={(event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onWorkingGroupMenu?.(label, rect.right, rect.bottom);
            }}
          >
            ⋯
          </button>
        </div>
      );
    };
    const renderGroupBody = (label: string, nodes: TreeNode[]) =>
      collapsedGroups.has(label) ? null : nodes.length > 0 ? (
        nodes.map((node) => renderRow(node, 42))
      ) : (
        <div className="tree-empty tree-group-empty">分类为空。右键文件「移到分类…」放进来。</div>
      );
    return (
      <div
        className={`tree is-filtered${workingRootDrop ? " is-root-drop" : ""}`}
        onDragOver={(event) => {
          // 分类容器自己接住拖放（见下方 .tree-group）；这里只认空白=根目录
          if (!event.dataTransfer.types.includes(TREE_DRAG_MIME)) return;
          if ((event.target as HTMLElement).closest(".tree-group")) {
            setWorkingRootDrop(false);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setWorkingRootDrop(true);
        }}
        onDragLeave={(event) => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next)) setWorkingRootDrop(false);
        }}
        onDrop={(event) => {
          setWorkingRootDrop(false);
          if ((event.target as HTMLElement).closest(".tree-group")) return;
          const source = event.dataTransfer.getData(TREE_DRAG_MIME);
          if (!source) return;
          event.preventDefault();
          const paths = parseDragPaths(source);
          if (paths.length > 0) onMoveToGroup?.(paths, "");
        }}
        onContextMenu={(event) => {
          // 0.39.38：条目自己带右键菜单（冒泡上来直接放过），空白/空态区域
          // 交给 App 的工作区菜单（新建分类 / 清空工作文件）
          if ((event.target as HTMLElement).closest(".tree-item")) return;
          onBlankContext?.(event);
        }}
      >
        {all.length === 0 && groupNames.length === 0 && (
          <div className="tree-empty">
            工作文件还是空的。在文件或标签头上右键「添加到工作文件」。
          </div>
        )}
        {rootNodes.map((node) => renderRow(node))}
        {groupNames.map((name) => {
          const nodes = all.filter((node) => groupOf[node.path] === name);
          return (
            <div
              key={name}
              className="tree-group"
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes(TREE_DRAG_MIME)) return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = "move";
                setGroupDrop(name);
              }}
              onDragLeave={(event) => {
                const next = event.relatedTarget as Node | null;
                if (!next || !event.currentTarget.contains(next)) {
                  setGroupDrop((current) => (current === name ? null : current));
                }
              }}
              onDrop={(event) => {
                if (!event.dataTransfer.types.includes(TREE_DRAG_MIME)) return;
                event.preventDefault();
                event.stopPropagation();
                setGroupDrop(null);
                const paths = parseDragPaths(event.dataTransfer.getData(TREE_DRAG_MIME));
                if (paths.length > 0) onMoveToGroup?.(paths, name);
              }}
            >
              {renderGroupHead(name, nodes.length)}
              {renderGroupBody(name, nodes)}
            </div>
          );
        })}
      </div>
    );
  }

  if (view === "favorites") {
    return (
      <div className="tree is-filtered">
        {(!flatNotes || flatNotes.length === 0) && (
          <div className="tree-empty">
            还没有收藏。在笔记上右键或悬停行尾的 ⋯ 即可收藏。
          </div>
        )}
        {flatNotes?.map((node) => (
          <NoteRow
            key={node.path}
            node={node}
            active={node.path === activePath}
            favorite
            selected={selectedSet.has(node.path)}
            dragPaths={[...selectedSet]}
            onOpen={onOpen}
            onEntryClick={onEntryClick}
            onContext={onContext}
            onReveal={onReveal}
            leading={
              pinnedSet.has(node.path) ? (
                <IconPin size={14} className="tree-icon tree-icon-pin" />
              ) : (
                <IconStar size={14} className="tree-icon tree-icon-fav" />
              )
            }
          />
        ))}
      </div>
    );
  }

  if (view === "drafts") {
    // 草稿视图（0.39.55，12-10 用户需求「新建一个功能标签，专门负责草稿」）：
    // 聚合文件名含「草稿」的笔记（用户当前的「日期-项目-草稿.md」命名习惯），
    // 平铺按名称排序，点开就是普通笔记，不额外建目录树。
    const nodes = (flatNotes ?? []).filter((node) => /草稿/i.test(node.name));
    return (
      <div className="tree is-filtered">
        {nodes.length === 0 && (
          <div className="tree-empty">
            还没有草稿。新建笔记时文件名带上「草稿」（例如 2026-12-10 项目-草稿.md）就会出现在这里。
          </div>
        )}
        {nodes.map((node) => (
          <NoteRow
            key={node.path}
            node={node}
            active={node.path === activePath}
            favorite={favoriteSet.has(node.path)}
            selected={selectedSet.has(node.path)}
            dragPaths={[...selectedSet]}
            onOpen={onOpen}
            onEntryClick={onEntryClick}
            onContext={onContext}
            onReveal={onReveal}
            leading={<IconFileText size={14} className="tree-icon" />}
          />
        ))}
      </div>
    );
  }

  if (view === "recents") {
    return (
      <div className="tree is-filtered">
        {(!flatNotes || flatNotes.length === 0) && (
          <div className="tree-empty">最近打开的笔记会出现在这里。</div>
        )}
        {flatNotes?.map((node) => (
          <NoteRow
            key={node.path}
            node={node}
            active={node.path === activePath}
            favorite={favoriteSet.has(node.path)}
            selected={selectedSet.has(node.path)}
            dragPaths={[...selectedSet]}
            onOpen={onOpen}
            onEntryClick={onEntryClick}
            onContext={onContext}
            onReveal={onReveal}
            leading={<IconClock size={14} className="tree-icon" />}
          />
        ))}
      </div>
    );
  }

  if (matches) {
    if (matches.length === 0) {
      return <div className="tree-empty">没有匹配「{filter.trim()}」的笔记</div>;
    }
    return (
      <div className="tree is-filtered">
        <div className="tree-filter-meta">{matches.length} 个结果</div>
        {matches.map((node) => (
          <NoteRow
            key={node.path}
            node={node}
            active={node.path === activePath}
            favorite={favoriteSet.has(node.path)}
            selected={selectedSet.has(node.path)}
            dragPaths={[...selectedSet]}
            onOpen={onOpen}
            onEntryClick={onEntryClick}
            onContext={onContext}
            onReveal={onReveal}
            kind={node.kind === "text" ? "text" : node.kind === "preview" ? "preview" : "markdown"}
            leading={
              node.kind === "text" ? (
                <IconCode size={14} className="tree-icon" />
              ) : node.kind === "preview" ? (
                <IconEye size={14} className="tree-icon" />
              ) : undefined
            }
          />
        ))}
      </div>
    );
  }

  return (
    <div
      className={`tree${rootDrop ? " is-root-drop" : ""}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(TREE_DRAG_MIME)) return;
        // 落点在某个条目上（文件行没有自己的 drop 逻辑）：不抢，避免
        // 「拖到文件上松手却落进了根目录」的误会
        if ((event.target as HTMLElement).closest(".tree-item")) {
          setRootDrop(false);
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = event.ctrlKey ? "copy" : "move";
        setRootDrop(true);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next)) {
          setRootDrop(false);
        }
      }}
      onDrop={(event) => {
        setRootDrop(false);
        if ((event.target as HTMLElement).closest(".tree-item")) return;
        const source = event.dataTransfer.getData(TREE_DRAG_MIME);
        if (!source) return;
        event.preventDefault();
        if (event.ctrlKey) onCopyEntry(source, "");
        else onMoveEntry(source, "");
      }}
    >
      {view === "files" && focusDir && (
        <div className="tree-focus" role="status">
          <span className="tree-focus-label" title={focusDir}>
            只显示：{focusDir}
          </span>
          <button
            type="button"
            className="tree-focus-clear"
            aria-label="显示全部目录"
            title="显示全部目录"
            onClick={onFocusClear}
          >
            ✕
          </button>
        </div>
      )}
      {tree.length === 0 && view === "files" && focusDir && (
        <div className="tree-empty">这个目录下暂时没有文件。</div>
      )}
      {tree.map((node) => (
        <Node
          key={node.path}
          node={node}
          depth={0}
          activePath={activePath}
          favorites={favorites}
          selectedPath={selectedPath}
          selectedSet={selectedSet}
          onEntryClick={onEntryClick}
          onSelectPath={onSelectPath}
          onOpen={onOpen}
          onContext={onContext}
          onReveal={onReveal}
          onMoveEntry={onMoveEntry}
          onCopyEntry={onCopyEntry}
          expandedDirs={expandedDirs}
          onToggleDir={toggleDir}
        />
      ))}
    </div>
    );
  })();

  return <RevealContext.Provider value={reveal ?? null}>{content}</RevealContext.Provider>;
}
