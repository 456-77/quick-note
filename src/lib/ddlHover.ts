/**
 * 表名悬浮预览（0.31 用户反馈）：光标悬停在已收录的表名上，浮动显示该表的
 * CREATE TABLE 语句（DataGrip 式）。表名库来自仓库内的 DDL 笔记，经
 * LivePreviewContext.ddlTables 就地更新（见 lib/ddl.ts 的收录格式）。
 *
 * 0.32 增强：Live Preview 的表格是块级 widget，鼠标悬停其上时 CM 的
 * hoverTooltip 只能拿到块的起点坐标，解析不出单元格里的表名（用户反馈「光标
 * 在表格内容上无法唤起 DDL 弹窗」）。`installDdlCellHover` 在 document 层接管
 * 表格单元格的悬停：350ms 后查库浮出同一套弹窗（DOM 装配见 lib/ddlTip.ts）。
 *
 * 开关在设置里（ddlHover，默认开）；库没收录任何表时零开销（不进任何分支）。
 */

import { EditorView, hoverTooltip } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { livePreviewContext } from "./paths.ts";
import { getSettings } from "./settings.ts";
import { buildDdlTipDom, revealDdlLine, type DdlTipOptions, type TipLang } from "./ddlTip.ts";
import { baseTableName, javaClassNameFor, javaEntriesFor, tableWordInText, type DdlEntry } from "./ddl.ts";
import { noteTags } from "./tags.ts";

/** 表名词法字符：字母数字下划线 $ # 与库名前缀的点。 */
function isWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_$#.]/.test(ch);
}

// 0.39.46：Java 实体库查词（含「类名.字段名」从右往左逐段回退）已迁到
// ddl.ts 的纯函数 javaEntriesFor——悬浮与批测共用同一份实现。

// -------------------------------------------------------- 悬浮卡直接编辑（0.34.2）
//
// 弹窗里的「编辑」要写回库笔记——落盘通道（读笔记→同名表替换→写回→重载库）
// 都在 App 侧，这里挂一个模块级钩子：App 挂载时 setDdlSaver 注入，两处 build
// DdlTipDom 的调用点据此决定要不要渲染编辑钮。卸载时置回 null。
//
// 0.39.38 签名扩展（用户反馈「这个 ddl 弹窗要支持编辑标签」「默认显示当前文件
// 标签对应下的 ddl」）：
// - lang：弹窗语言（sql/java）——标签行前缀与既有的定位函数都是分语言的；
// - occurrence：弹窗下拉选中的是**第几份**同名条目（文档序，与 ddl.ts 的
//   locateDdlEntry/occurrence 同口径）。此前保存不带 occurrence，多份同名时
//   永远改到最后一份（切到「海亮」版编辑会改掉「中粮」版）；
// - tags：null = 标签没改（保留原标签，元数据块不动）；数组 = 用户编辑后的
//   完整标签集（set 语义，允许删除）。

export type DdlSaver = (
  lang: TipLang,
  table: string,
  ddl: string,
  project: string,
  occurrence: number,
  tags: string[] | null,
) => Promise<string>;

let ddlSaver: DdlSaver | null = null;

/** 注入/清除 DDL 保存通道（App 挂载时调用一次）。 */
export function setDdlSaver(fn: DdlSaver | null): void {
  ddlSaver = fn;
}

/**
 * 收掉所有未处于编辑态的脱管浮层（0.36.1 用户反馈「光标已经点击别的区域，
 * 这个弹窗依然会显示」）：从 CM tooltip 脱管到 body 的编辑浮层，失焦后
 * （Esc 取消焦点/点到弹窗内其他元素导致 blur）编辑锁已摘，旧逻辑的关闭通道
 * 只认单元格卡，脱管浮层永远留到切笔记（closeDdlTip）才清。两处调用：
 * 点在弹窗外（onDocMouseDown）与新卡开出前（ddlHover 的 create，一次只留一张）。
 * 0.38.1 起浮层可由「弹窗内点击」触发脱管（interacted 标记）——exclude 传入
 * 本次事件目标时跳过它所在的浮层（点弹窗内部不是「点外」），create 前的残留
 * 清理不传（悬停新目标=已转移注意力，旧卡该让位）。
 */
function closeIdleDetachedTips(exclude?: EventTarget | null): void {
  document
    .querySelectorAll(".qn-ddl-tip.qn-ddl-detached:not(.qn-ddl-editing)")
    .forEach((el) => {
      if (exclude instanceof Node && el.contains(exclude)) return;
      el.remove();
    });
}

/** 带当前 saver 的弹窗装配参数（saver 不在时不渲染编辑钮）。 */
function tipOptions(lang: TipLang, defaultProject?: string): DdlTipOptions | undefined {
  const saver = ddlSaver;
  if (!saver) return undefined;
  return {
    lang,
    defaultProject,
    onSave: (table, ddl, project, occurrence, tags) =>
      saver(lang, table, ddl, project, occurrence, tags),
  };
}

/**
 * 默认条目：当前笔记的标签里第一个命中条目**标签集**的（0.34.13 用户反馈
 * 「笔记里一般会有一个标签提示属于哪个项目，默认显示标签中指定的项目」；
 * 0.39 起条目可挂多个标签，任一击中即算）。没有标签 / 对不上 → undefined
 * （退回第一条）。0.39.29 项目段落退役后条目的 project 全是未分组（""），
 * 这里返回**命中的标签本身**，ddlTip 按 tags.includes 对上默认条目。
 *
 * 0.39.38 用户反馈「ddl 默认显示当前文件标签中对应下的 ddl」（当前文件有
 * `#中粮` 却默认落在别的条目）：此前标签从 `ctx.noteTags` 取——那是全仓库
 * 标签索引，只在左侧「标签」视图/drawer 打开时才扫描，平时是空 Map，默认
 * 选中等于永远不生效。改为**直接解析当前文档**（所见即所得）：编辑器里的
 * 标签行就是判定依据，与索引是否扫过、扫描是否滞后无关。
 */
function defaultProjectFor(view: EditorView, entries: DdlEntry[]): string | undefined {
  if (entries.length <= 1) return undefined;
  const tags = noteTags(
    view.state.doc.toString(),
    getSettings().tagScanHeadLines,
  ).map((t) => t.toLowerCase());
  if (tags.length === 0) return undefined;
  for (const entry of entries) {
    const tag = entry.tags.find((t) => tags.includes(t.toLowerCase()));
    if (tag) return tag;
  }
  return undefined;
}

export function ddlHover(): Extension {
  return hoverTooltip(
    (view, pos) => {
      if (!getSettings().ddlHover) return null;
      const ctx = view.state.facet(livePreviewContext);
      const tables = ctx.ddlTables;
      const classes = ctx.javaClasses;
      if ((!tables || tables.size === 0) && (!classes || classes.size === 0)) return null;
      // 光标向两侧扩成完整词（表名可能带 db. 前缀），再按全名查库。
      // 查不到就不显示——悬浮只在确定有货时出现，不打扰普通英文词。
      const line = view.state.doc.lineAt(pos);
      const text = line.text;
      let from = pos - line.from;
      let to = from;
      while (from > 0 && isWordChar(text[from - 1])) from -= 1;
      while (to < text.length && isWordChar(text[to])) to += 1;
      if (from === to) return null;
      // 0.39.40 用户反馈「表名或者实体名后面紧跟一个 . 无法出现 ddl 弹窗」：
      // isWordChar 含点（为了 db.表名 前缀），词向两侧扩时会把句尾点括进来
      //（`hsdt_basic_data_table.`），整串查库必然不中——查库前剥掉尾部点。
      const raw = text.slice(from, to).replace(/\.+$/, "");
      if (raw === "") return null;
      // 先查 DDL 库（裸表名小写键；0.39.16 起 `schema.表名` 退到裸名再查一次），
      // 再查 Java 实体库（原名→大小写不敏感兜底）
      const sqlEntries = tables?.get(raw.toLowerCase()) ?? tables?.get(baseTableName(raw));
      const javaEntries = sqlEntries ? undefined : javaEntriesFor(classes, raw);
      const entries = sqlEntries ?? javaEntries;
      if (!entries || entries.length === 0) return null;
      const lang: TipLang = sqlEntries ? "sql" : "java";
      // 12-16：Java 弹窗的 table 用库里的真实类名——回退命中（`Foo.class`、小写词、
      // `pkg.Foo`）时若把原始词当表名，保存校验 parseClassLibrary(edited).get(raw)
      // 查不到类名会报「没有识别到这个类的定义」。
      const word =
        lang === "sql" ? raw.toLowerCase() : (javaClassNameFor(classes, raw) ?? raw);
      return {
        pos: line.from + from,
        end: line.from + to,
        above: true,
        create: () => {
          // 0.36.1：切到新的悬浮目标时先收掉失焦残留的旧脱管浮层，一次只留一张卡
          closeIdleDetachedTips();
          return {
            dom: buildDdlTipDom(word, entries, tipOptions(lang, defaultProjectFor(view, entries))),
          };
        },
      };
    },
    // 默认 750ms 太迟钝；350ms 接近 Obsidian 的悬浮手感
    { hoverTime: 350 },
  );
}

// -------------------------------------------------------- 表格单元格悬浮

const CELL_TIP_ID = "qn-ddl-cell-tip";
const CELL_HOVER_MS = 350;
// 0.34.4 用户反馈「移动光标到ddl弹窗时，一旦脱离表名，弹窗就消失了」：弹窗
// 与单元格之间隔着 6px 定位空隙，光标横穿空隙的瞬间既不在弹窗里也不在单元格
// 上，按旧逻辑立即收起，永远到不了弹窗。mouseover 驱动的收起走 200ms 宽限，
// 光标落回弹窗/单元格就取消；滚动与点外面仍然即时收起
const LEAVE_GRACE_MS = 200;

// 悬浮计时器提为模块级：closeDdlTip（切笔记/切标签自动隐藏）要能取消它们，
// 否则切页瞬间 pending 的 350ms 计时还会把弹窗重新弹出来
let cellTimer: number | null = null;
let cellHideTimer: number | null = null;
/** 当前卡对应的单元格：show() 记入、hide()/closeDdlTip() 清空（0.36.1 换卡判断用）。 */
let cellCurrent: HTMLElement | null = null;
/** 当前卡对应的词与语言（0.40.21：同格换词要换卡，不能再按「同一个单元格」早退）。 */
let cellCurrentWord = "";
let cellCurrentKind: TipLang | "" = "";
/** 触发计时器那次 mouseover 的最深元素（0.40.21：兜底只认这个小元素自身的文本）。 */
let cellHoverTarget: Element | null = null;
/** 最近一次指针位置（mouseover 记入，pending 期间 mousemove 滚动更新；命中判定用实时位置）。 */
let cellHoverPoint: { x: number; y: number } | null = null;

/**
 * 关掉一切 DDL 弹窗（0.34.6 用户反馈「切换页面或者切换笔记后要自动隐藏」）：
 * document 层的单元格悬浮卡 + 从 CM tooltip 脱管到 body 的编辑浮层。CM 托管的
 * tooltip 不在这里动——切笔记装载新文档时 CM 自会重评估收起。App 在 openNote /
 * activateTab 时调用。
 */
export function closeDdlTip(): void {
  if (cellTimer !== null) {
    window.clearTimeout(cellTimer);
    cellTimer = null;
  }
  if (cellHideTimer !== null) {
    window.clearTimeout(cellHideTimer);
    cellHideTimer = null;
  }
  cellCurrent = null;
  cellCurrentWord = "";
  cellCurrentKind = "";
  document.getElementById(CELL_TIP_ID)?.remove();
  document.querySelectorAll(".qn-ddl-tip.qn-ddl-detached").forEach((el) => el.remove());
}

interface CellWordHit {
  lang: TipLang;
  word: string;
  entries: DdlEntry[];
}

/** 点是否落在矩形内（带一点容差）。 */
function pointInRect(rect: DOMRect, x: number, y: number, pad = 2): boolean {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}

/**
 * 指针坐标处文本节点里的完整词（0.40.21：只认光标真正落在的那个词）。
 *
 * Chromium 的 caretRangeFromPoint 在单元格空白/内边距处也会**吸附到最近的文本**
 * （实测：格内右侧大片空白会吸到行尾那个词）——所以拿到词后还必须校验指针确实
 * 压在该词的范围上（Range 的矩形，或包裹它的行内小元素如行内代码 chip 的留白）。
 */
function cellWordAtPoint(cell: HTMLElement, x: number, y: number): string | null {
  const doc = cell.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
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
  let from = Math.min(offset, text.length);
  let to = from;
  while (from > 0 && isWordChar(text[from - 1])) from -= 1;
  while (to < text.length && isWordChar(text[to])) to += 1;
  if (from === to) return null;
  const word = text.slice(from, to);
  const wordRange = doc.createRange();
  wordRange.setStart(node, from);
  wordRange.setEnd(node, to);
  const rects = wordRange.getClientRects();
  let onText = false;
  for (let i = 0; i < rects.length; i += 1) {
    if (pointInRect(rects[i], x, y)) {
      onText = true;
      break;
    }
  }
  if (!onText) {
    // 行内代码 chip 的留白属于 chip 本身：指针压在 chip 的外框里也算压着这个词
    const parent = node.parentElement;
    if (parent && parent !== cell && cell.contains(parent) && pointInRect(parent.getBoundingClientRect(), x, y)) {
      onText = true;
    }
  }
  return onText ? word : null;
}

/** 一个词查库：先 DDL 表（tableWordInText 同口径），再 Java 实体（含类名.字段回退）。 */
function lookupCellWord(
  token: string,
  tables: Map<string, DdlEntry[]> | undefined,
  classes: Map<string, DdlEntry[]> | undefined,
): CellWordHit | null {
  if (!token) return null;
  const sqlKey = tables ? tableWordInText(token, tables) : null;
  if (sqlKey && tables) {
    const entries = tables.get(sqlKey);
    if (entries?.length) return { lang: "sql", word: sqlKey, entries };
  }
  const javaEntries = javaEntriesFor(classes, token);
  if (javaEntries?.length) {
    return { lang: "java", word: javaClassNameFor(classes, token) ?? token, entries: javaEntries };
  }
  return null;
}

/**
 * 单元格内指针下的目标（0.40.21 12-29 用户反馈「鼠标聚焦在表格的单元格内，会触发
 * ddl 弹窗，即使没有聚焦在所对应的表名上」）：旧实现在指针没有落在具体表名上时
 * 退回扫**整格文本**找第一个已收录表名——光标停在格内空白、标点或未收录的表名上
 * 也会弹出格内别的表。现在只认指针正下方的词：
 * 1. 用 caretRangeFromPoint 取光标处文本并扩成完整词（表名.列名 也按同口径匹配）；
 *    取不到/不在词上就是没有命中，不再扫整格。
 * 2. 如果指针在行内小元素（行内代码 chip 等）上且 caret 取不到，只认这个小元素
 *    自身的文本，绝不回退整格。
 */
function cellHitAt(
  cell: HTMLElement,
  target: Element | null,
  point: { x: number; y: number } | null,
  tables: Map<string, DdlEntry[]> | undefined,
  classes: Map<string, DdlEntry[]> | undefined,
): CellWordHit | null {
  if (point) {
    const token = cellWordAtPoint(cell, point.x, point.y);
    if (token) {
      const hit = lookupCellWord(token, tables, classes);
      if (hit) return hit;
      // 光标下有明确的文本词、但不是库里的表/类：就是「没聚焦在对应表名上」，
      // 直接判空——不再退回元素/整格文本（同一个行内代码里混多个名字时才会误弹）
      return null;
    }
  }
  // caret 取不到词（例如指针只压在行内代码 chip 的留白上）时才看小元素自身文本：
  // 只认它自己的内容，绝不扫整格。
  if (target && target !== cell && cell.contains(target)) {
    const zone = (target.textContent ?? "").trim();
    if (zone.length > 0 && zone.length <= 200) {
      const hit = lookupCellWord(zone, tables, classes);
      if (hit) return hit;
      if (classes) {
        for (const token of zone.split(/[^A-Za-z0-9_$]+/)) {
          if (!token) continue;
          const entries = javaEntriesFor(classes, token);
          if (entries?.length) {
            return { lang: "java", word: javaClassNameFor(classes, token) ?? token, entries };
          }
        }
      }
    }
  }
  return null;
}

/**
 * 表格单元格的 DDL 悬浮（0.32）：document 层 mouseover 委托，只认 Live Preview
 * 表格 widget 里的 td/th。查库走「离这个单元格最近的编辑器」的上下文——分屏
 * 双编辑器各自的 ddlTables 是同一份引用（App 的 loadDdlLibrary 同步更新两边）。
 * App 挂载时调用一次；返回卸载函数，重复调用先卸旧监听。
 */
export function installDdlCellHover(): () => void {
  if (typeof document === "undefined") return () => {};

  const hide = () => {
    if (cellTimer !== null) {
      window.clearTimeout(cellTimer);
      cellTimer = null;
    }
    if (cellHideTimer !== null) {
      window.clearTimeout(cellHideTimer);
      cellHideTimer = null;
    }
    cellCurrent = null;
    cellCurrentWord = "";
    cellCurrentKind = "";
    document.getElementById(CELL_TIP_ID)?.remove();
  };

  const cancelHideSoon = () => {
    if (cellHideTimer !== null) {
      window.clearTimeout(cellHideTimer);
      cellHideTimer = null;
    }
  };

  const hideSoon = () => {
    if (cellHideTimer !== null) return;
    cellHideTimer = window.setTimeout(() => {
      cellHideTimer = null;
      hide();
    }, LEAVE_GRACE_MS);
  };

  const show = (
    cell: HTMLElement,
    word: string,
    entries: DdlEntry[],
    lang: TipLang,
    defaultProject?: string,
  ) => {
    hide();
    // 0.38.1：开出新单元格卡前清掉失焦/交互残留的脱管浮层（与 CM 路径 create
    // 前的清理同语义；editing 锁住的卡不收，interacted 的也收——悬停新目标
    // 即转移注意力，搜索卡让位）
    closeIdleDetachedTips();
    const tip = buildDdlTipDom(word, entries, tipOptions(lang, defaultProject));
    tip.id = CELL_TIP_ID;
    tip.classList.add("qn-ddl-cell-tip");
    document.body.appendChild(tip);
    // 0.34.6 用户反馈「会自动滑动到ddl语句的底部，而不是定位到光标所在位置」：
    // 触发单元格的文本（列名/表名）就是锚——弹窗滚动到语句中含这个词的行并
    // 居中；语句不足一屏时本来滚不动，自然从头展示
    revealDdlLine(tip, cell.textContent ?? "");
    // 贴在单元格下方左对齐；越界时翻到上方 / 右对齐
    const rect = cell.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    let left = rect.left;
    let top = rect.bottom + 6;
    if (left + box.width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - box.width - 8);
    }
    if (top + box.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - box.height - 6);
    }
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    cellCurrent = cell;
    cellCurrentWord = word;
    cellCurrentKind = lang;
  };

  /** 启动/重启悬停计时：350ms 后按指针正下方的词评估 cellHitAt（命中才出卡）。 */
  const scheduleCellHover = (
    cell: HTMLElement,
    target: Element | null,
    point: { x: number; y: number },
  ) => {
    cellHoverTarget = target;
    cellHoverPoint = point;
    if (cellTimer !== null) window.clearTimeout(cellTimer);
    cellTimer = window.setTimeout(() => {
      cellTimer = null;
      const editor = cell.closest(".cm-editor");
      const view = editor ? EditorView.findFromDOM(editor as HTMLElement) : null;
      if (!view) return;
      const ctx = view.state.facet(livePreviewContext);
      const tables = ctx.ddlTables;
      const classes = ctx.javaClasses;
      if ((!tables || tables.size === 0) && (!classes || classes.size === 0)) return;
      const hit = cellHitAt(cell, cellHoverTarget, cellHoverPoint, tables, classes);
      if (!hit) {
        if (document.getElementById(CELL_TIP_ID)) hide();
        return;
      }
      if (cellCurrent === cell && cellCurrentWord === hit.word && cellCurrentKind === hit.lang) return;
      show(cell, hit.word, hit.entries, hit.lang, defaultProjectFor(view, hit.entries));
    }, CELL_HOVER_MS);
  };

  /**
   * 指针在单元格内但当前没有挂起计时/没有本格卡片时重新调度悬停（0.40.23 12-30
   * 用户反馈「选中单元格内容是，悬停鼠标无法触发 ddl 弹窗」）：
   * 点击/拖选单元格时 onDocMouseDown 的 hide() 会清掉悬停计时，此后鼠标停在选中
   * 的文字上不再产生 mouseover（同一文本节点内移动只有 mousemove），计时永远挂
   * 不上；点别的格子再回来（新 mouseover）才恢复。mousemove（未按键时）与 mouseup
   * 兜底重新挂计时，命中判定仍走 cellHitAt（只认指针正下方的词）。按住拖动
   *（拖选中）期间不调度——松手后的 mouseup 会补上，避免拖选到一半弹出卡片。
   */
  const rescheduleInCell = (event: MouseEvent) => {
    if (cellTimer !== null) return;
    if (event.buttons !== 0) return;
    const openTip = document.getElementById(CELL_TIP_ID);
    if (openTip?.classList.contains("qn-ddl-editing")) return;
    const target = event.target as Element | null;
    if (openTip && target && openTip.contains(target)) return;
    const cell = target?.closest?.("td, th") as HTMLElement | null;
    if (!cell || !cell.closest(".cm-lp-tablewrap")) return;
    if (!getSettings().ddlHover) return;
    // 本格已经有卡片：不重复调度（避免 mousemove 反复重评估造成闪烁/换卡抖动）
    if (openTip && cellCurrent === cell) return;
    scheduleCellHover(cell, target, { x: event.clientX, y: event.clientY });
  };

  const onOver = (event: MouseEvent) => {
    const target = event.target as Element | null;
    const openTip = document.getElementById(CELL_TIP_ID);
    // 0.34.5 编辑态锁：textarea 聚焦/组词中，hover 通道完全不参与——输入法
    // 候选窗交互要移鼠标出弹窗，任何「移出即收」都会毁掉组词
    if (openTip?.classList.contains("qn-ddl-editing")) return;
    // 0.34.4：弹窗大面板化后必然要移入内部编辑——移入弹窗内部不收起（与
    // mousedown 的放过同一逻辑），并取消宽限收起
    if (openTip && target && openTip.contains(target)) {
      cancelHideSoon();
      if (cellTimer !== null) {
        window.clearTimeout(cellTimer);
        cellTimer = null;
      }
      return;
    }
    const cell = target?.closest?.("td, th") as HTMLElement | null;
    if (!cell || !cell.closest(".cm-lp-tablewrap")) {
      // 离开表格单元格：挂起的悬停计时一并取消，旧卡走宽限收起（给光标横穿
      // 6px 定位空隙的时间）
      if (cellTimer !== null) {
        window.clearTimeout(cellTimer);
        cellTimer = null;
      }
      if (openTip) hideSoon();
      return;
    }
    if (!getSettings().ddlHover) {
      if (cellTimer !== null) {
        window.clearTimeout(cellTimer);
        cellTimer = null;
      }
      if (openTip) hideSoon();
      return;
    }
    // 落回单元格：取消宽限收起
    cancelHideSoon();
    // 0.40.23：按住拖动（拖选文字）期间不挂计时，松手后 mouseup/mousemove 兜底
    if (event.buttons !== 0) return;
    // 0.40.21 用户反馈「鼠标聚焦在表格的单元格内，会触发 ddl 弹窗，即使没有聚焦
    // 在所对应的表名上」：命中判定改用**指针正下方的词**（见 cellHitAt），不再
    // 早退于「同一个单元格」，也不再退回整格文本扫描。同格换词/移到空白都会重新
    // 评估：命中换卡、未命中收掉旧卡。
    scheduleCellHover(cell, target, { x: event.clientX, y: event.clientY });
  };

  /** 悬停等待期跟踪指针（进入单元格后在同一文本块内移动不触发 mouseover，位置要实时化）。 */
  const onMove = (event: MouseEvent) => {
    if (cellTimer !== null) {
      cellHoverPoint = { x: event.clientX, y: event.clientY };
      return;
    }
    rescheduleInCell(event);
  };

  /** 松手（点击/拖选结束）：鼠标停在被选中的文字上不会有新 mouseover，这里兜底挂计时。 */
  const onUp = (event: MouseEvent) => {
    rescheduleInCell(event);
  };

  const onDocMouseDown = (event: MouseEvent) => {
    // 0.34.5 编辑态锁：编辑中的弹窗（含从 CM tooltip 脱管的浮层）只有「点在
    // 弹窗外」才关；组词中连点外都不关——候选窗交互可能落下页面 mousedown
    const editingTip = document.querySelector(".qn-ddl-tip.qn-ddl-editing");
    if (editingTip) {
      const inside = event.target instanceof Node && editingTip.contains(event.target);
      const composing =
        editingTip.querySelector<HTMLTextAreaElement>(".qn-ddl-tip-input")?.dataset.composing ===
        "1";
      if (!inside && !composing) {
        if (editingTip.id === CELL_TIP_ID) hide();
        else editingTip.remove();
      }
      return;
    }
    // 0.34.2：弹窗现在直接可编辑——点击弹窗内部（文本域/保存钮）不能把它
    // 藏掉，只有点在弹窗外才收起
    const tip = document.getElementById(CELL_TIP_ID);
    if (tip && event.target instanceof Node && tip.contains(event.target)) return;
    hide();
    // 0.36.1：失焦后（编辑锁已摘）的脱管浮层一并收掉——旧逻辑只收单元格卡，
    // 脱管浮层点外面永远关不掉，只有重新打开文件（closeDdlTip）才消失。
    // 0.38.1：点在某个脱管浮层**内部**时放过它（interacted 点击通道，见
    // ddlTip.detachToBody）——这里 target 就是排除依据
    closeIdleDetachedTips(event.target);
  };

  const onScroll = (event: Event) => {
    const t = event.target;
    const openTip = document.getElementById(CELL_TIP_ID);
    // 0.34.4 用户反馈「想滑动弹窗内容」：捕获阶段的 scroll 对弹窗内部滚动
    // 也会触发——目标在弹窗里就不收起，只认弹窗外的滚动
    if (openTip && t instanceof Node && openTip.contains(t)) return;
    // 0.34.5 编辑态锁：编辑中的弹窗（含脱管浮层）不因任何滚动收起
    if (document.querySelector(".qn-ddl-tip.qn-ddl-editing")) return;
    hide();
  };

  document.addEventListener("mouseover", onOver, true);
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("mouseup", onUp, true);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("mousedown", onDocMouseDown, true);
  return () => {
    hide();
    document.removeEventListener("mouseover", onOver, true);
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("mouseup", onUp, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("mousedown", onDocMouseDown, true);
  };
}
