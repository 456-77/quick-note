/**
 * 自定义搜索面板（0.5 重设计）：替代 CodeMirror 默认的 Find Bar。
 *
 * 设计目标（参考 Obsidian / VS Code / Linear）：
 *  - 浮动卡片：悬在编辑器右上角，深色毛玻璃 + 圆角 + 阴影；
 *  - 搜索输入框带放大镜图标与「当前/总数」匹配计数；
 *  - 按钮图标化 + 中文 tooltip；大小写/正则/全词是 toggle 按钮；
 *  - 替换行默认隐藏，点展开钮显示；
 *  - 快捷键：Ctrl+F 打开、Enter 下一处、Shift+Enter 上一处、Esc 关闭（带缩小动画）。
 *
 * 实现：不用 CM 的默认面板 DOM，但复用 @codemirror/search 的查询状态
 * （setSearchQuery 驱动文档内高亮，findNext/findPrevious/replaceNext/replaceAll
 * 负责导航与替换）——高亮、环绕、正则/全词匹配都是现成的成熟实现。
 */

import { Prec, type EditorState, type Extension, RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import {
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  search,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { fieldPattern } from "./searchVariants.ts";

/**
 * 搜索导航后把命中滚到**屏幕中央**（0.26 用户反馈：命中常贴着视口上下缘，
 * 看不到上下文）。CM 的 findNext 只做最小滚动；这里在选区真的移动了之后
 * 追加一次居中滚动。没有移动（无更多匹配、查询无效）就不动滚动位置，
 * 避免"按 Enter 没找到东西却把页面滚走了"的错乱感。
 */
function centeredFind(view: EditorView, find: (view: EditorView) => boolean): void {
  // 命令执行前的兜底同步（见 syncQueryToView）：状态里没有我们的查询时，
  // CM 的 findNext/findPrevious 会退回 openSearchPanel 弹出原生 Find Bar。
  if (!syncQueryToView(view)) return;
  const before = view.state.selection.main;
  find(view);
  const after = view.state.selection.main;
  if (after.from === before.from && after.to === before.to) return;
  view.dispatch({
    effects: EditorView.scrollIntoView(after, { y: "center" }),
  });
}

/** 面板上的可调选项。 */
interface PanelState {
  query: string;
  replace: string;
  caseSensitive: boolean;
  regexp: boolean;
  /** 字段联动：下划线/驼峰两种写法一并匹配（0.23 用户反馈；替换语义随正则变化，做成开关）。 */
  fieldMode: boolean;
  wholeWord: boolean;
  replaceOpen: boolean;
  /** 只搜索光标所在的围栏代码块（0.39.46 用户需求「当光标在代码块中时，只搜索
   *  代码块中内容」）。开关持久化；光标不在代码块时导航不动、计数提示。 */
  codeOnly: boolean;
}

const panelState: PanelState = {
  query: "",
  replace: "",
  caseSensitive: false,
  regexp: false,
  fieldMode: false,
  wholeWord: false,
  replaceOpen: false,
  codeOnly: false,
};

/**
 * 面板状态跨会话持久化（0.23 用户反馈：搜索词每次都要重输）。搜索词、替换词与
 * 各开关写进 localStorage，新会话打开面板时原样带回。
 */
const STATE_KEY = "quicknote.searchPanel";

function persistPanelState(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      STATE_KEY,
      JSON.stringify({
        query: panelState.query,
        replace: panelState.replace,
        caseSensitive: panelState.caseSensitive,
        regexp: panelState.regexp,
        fieldMode: panelState.fieldMode,
        wholeWord: panelState.wholeWord,
        replaceOpen: panelState.replaceOpen,
        codeOnly: panelState.codeOnly,
      }),
    );
  } catch {
    // 存不进去只影响下次启动，本次会话照常
  }
}

function loadPanelState(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PanelState>;
    if (typeof parsed.query === "string") panelState.query = parsed.query;
    if (typeof parsed.replace === "string") panelState.replace = parsed.replace;
    if (typeof parsed.caseSensitive === "boolean") panelState.caseSensitive = parsed.caseSensitive;
    if (typeof parsed.regexp === "boolean") panelState.regexp = parsed.regexp;
    if (typeof parsed.fieldMode === "boolean") panelState.fieldMode = parsed.fieldMode;
    if (typeof parsed.wholeWord === "boolean") panelState.wholeWord = parsed.wholeWord;
    if (typeof parsed.replaceOpen === "boolean") panelState.replaceOpen = parsed.replaceOpen;
    if (typeof parsed.codeOnly === "boolean") panelState.codeOnly = parsed.codeOnly;
  } catch {
    // 坏数据按默认值走
  }
}
loadPanelState();

let panel: HTMLElement | null = null;
let panelView: EditorView | null = null;

/**
 * 恒真匹配过滤：只为给查询对象打一个**引用标记**。
 *
 * SearchQuery.eq 会连 test 一起比（引用相等）。没有这个标记时，「视图里没有
 * search 扩展」的占位状态会退回 defaultQuery(state)，如果恰好等于面板预填词
 * （选区=搜索词这种常见情况），syncQueryToView 会误判「已同步成功」，CM 的
 * findNext 随后走兜底弹默认面板。带上同一个函数引用就不可能误判。
 * 语义上恒真 = 不过滤任何命中。
 */
const MATCH_ALL = () => true;

/** 空查询用「永不匹配」的哨兵：没有有效查询时 findNext 才什么都不做。 */
function emptyQuery(): SearchQuery {
  return new SearchQuery({ search: "\u0000a^", test: MATCH_ALL });
}

function buildQuery(): SearchQuery {
  // 字段联动：生成段间允许 `_` 的正则（大小写不敏感、整词关闭——联动本身就是
  // 宽口径的字段查找）。与正则模式互斥，buildQuery 只会在两者取其一时走到这里。
  if (panelState.fieldMode && panelState.query && !panelState.regexp) {
    const pattern = fieldPattern(panelState.query);
    if (pattern) {
      return new SearchQuery({
        search: pattern,
        replace: panelState.replace,
        caseSensitive: false,
        regexp: true,
        wholeWord: false,
        test: MATCH_ALL,
      });
    }
  }
  return new SearchQuery({
    search: panelState.query,
    replace: panelState.replace,
    caseSensitive: panelState.caseSensitive,
    regexp: panelState.regexp,
    wholeWord: panelState.wholeWord,
    test: MATCH_ALL,
  });
}

// ------------------------------------------------- 代码块内搜索（0.39.46）
//
// 用户需求「优化文件内搜索，添加一个选项：当光标在代码块中时，只搜索代码块中
// 内容」。CM 的 findNext/findPrevious 不支持范围限制，这里在围栏节点范围内用
// 同一套 SearchQuery 自己找命中并跳转；高亮与计数也限定在块内。

/** 光标所在的围栏代码块范围（不在代码块内返回 null）。 */
function codeBlockRangeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  // 语法树是惰性解析的：光标刚滚动/跳转到一个还没解析过的位置时，
  // syntaxTree() 可能还是空树（或只覆盖旧视口）。ensureSyntaxTree 推进的是
  // ParseContext 内部的树，不一定立刻写回 state.field(Language.state) 的快照
  //（forceParsing 要靠 dispatch({}) 才刷新），所以用它的**返回值**。
  //
  // 注意必须用 resolve 而不是 resolveInner：在增量/重解析后的树上
  // resolveInner 会返回错误的节点（12-11 实锤：位置 721 明明在 FencedCode
  // 的 CodeText(687-909) 里，resolve/resolveCursor 都返回 CodeText，
  // resolveInner 却返回后面段落的 Text）——搜索面板只需要命名节点，
  // resolve 的口径就是「最内层命名节点」，足够且稳定。
  const tree = ensureSyntaxTree(state, pos, 100) ?? syntaxTree(state);
  let node: SyntaxNode | null = tree.resolve(pos, -1);
  for (; node; node = node.parent) {
    if (node.name === "FencedCode") return { from: node.from, to: node.to };
    if (node.name === "Document") break;
  }
  return null;
}

/** 面板当前是否处于「仅代码块」且光标真的在代码块里；是则返回块范围。 */
function activeCodeRange(view: EditorView): { from: number; to: number } | null {
  if (!panelState.codeOnly) return null;
  return codeBlockRangeAt(view.state, view.state.selection.main.head);
}

/**
 * 代码块内命中的导航选点（纯函数，便于断言）：与 CM findNext/findPrevious
 * 同口径——下一个从选区末尾之后找、上一个在选区起点之前找。
 *
 * 0.39.60（12-14 用户反馈「代码块内搜索点击上一个选项没有反应」）：旧实现用
 * `from < head` 判「上一个」，而命中跳转后的选区是 {anchor: from, head: to}，
 * 当前命中自己（from < 自己的 head）就会被当成上一个 → 光标原地不动。
 */
export function pickCodeBlockTarget(
  matches: ReadonlyArray<{ from: number; to: number }>,
  selFrom: number,
  selTo: number,
  backward: boolean,
): { from: number; to: number } | undefined {
  if (matches.length === 0) return undefined;
  if (backward) {
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      if (matches[i].to <= selFrom) return matches[i];
    }
    return matches[matches.length - 1];
  }
  return matches.find((match) => match.from >= selTo) ?? matches[0];
}

/** 代码块内导航（与 CM findNext/findPrevious 同语义：到头环绕）。 */
function findInCodeBlock(view: EditorView, backward: boolean): boolean {
  const range = activeCodeRange(view);
  if (!range || !panelState.query) return false;
  const query = buildQuery();
  const matches: { from: number; to: number }[] = [];
  try {
    const cursor = query.getCursor(view.state, range.from, range.to);
    for (let step = cursor.next(); !step.done; step = cursor.next()) {
      matches.push({ from: step.value.from, to: step.value.to });
      if (matches.length >= MATCH_LIMIT) break;
    }
  } catch {
    return false;
  }
  const sel = view.state.selection.main;
  const target = pickCodeBlockTarget(matches, sel.from, sel.to, backward);
  if (!target) return false;
  view.dispatch({
    selection: { anchor: target.from, head: target.to },
    effects: EditorView.scrollIntoView(target.from, { y: "center" }),
  });
  return true;
}

/** 查找导航统一入口：仅代码块模式下走块内查找，其余照旧走 CM 命令。 */
function navigate(view: EditorView, backward: boolean): void {
  if (panelState.codeOnly) {
    // 光标不在代码块 / 块内无命中：保持光标不动，「当前/总数」会提示原因
    findInCodeBlock(view, backward);
    return;
  }
  centeredFind(view, backward ? findPrevious : findNext);
}

/** 把当前查询同步给 CM（驱动查找替换命令）。 */
function applyQuery(view: EditorView): void {
  // setSearchQuery 的效果类型不接受 null：空查询用「永不匹配」的哨兵清除高亮。
  // epoch 必须在 dispatch **之前**自增：插件的 update 在 dispatch 的调用栈内
  // 同步执行，读到旧 epoch 会判定“无变化”跳过高亮重建——输入后高亮要等
  // 下一次文档/选区变化才出现（不动就不亮）。0.32.2 修，双编辑器让它稳定复现
  queryEpoch += 1;
  view.dispatch({
    effects: setSearchQuery.of(panelState.query ? buildQuery() : emptyQuery()),
  });
}

// ---------------------------------------------------------------- 命中高亮
//
// CM 自带的 search 高亮器要求 searchState 里的 panel 打开才绘制（源码
// `if (!panel || ...) return Decoration.none`）——本面板刻意不用 CM 的面板 DOM，
// 所以它永远不亮。这里按同一套 class 自绘：视口范围内逐段 getCursor 取命中，
// 与当前选区重合的那处加深。0.23 用户要求高亮为红色（styles.css 的
// cm-searchMatch 覆盖）。

const matchMark = Decoration.mark({ class: "cm-searchMatch" });
const selectedMatchMark = Decoration.mark({ class: "cm-searchMatch cm-searchMatch-selected" });

/** 查询版本号：applyQuery / 开关变化自增，高亮插件据此重建装饰。 */
let queryEpoch = 0;

const MATCH_LIMIT = 9999;

const searchMatchHighlighter = ViewPlugin.fromClass(
  class {
    epoch: number;
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.epoch = queryEpoch;
      this.decorations = this.build(view);
    }

    update(update: ViewUpdate) {
      if (
        this.epoch !== queryEpoch ||
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet
      ) {
        this.epoch = queryEpoch;
        this.decorations = this.build(update.view);
      }
    }

    private build(view: EditorView): DecorationSet {
      if (!panelState.query || panelView !== view) return Decoration.none;
      // 0.39.46 仅代码块模式：块外命中不画；光标不在代码块时整体不画
      const codeRange = activeCodeRange(view);
      if (panelState.codeOnly && !codeRange) return Decoration.none;
      const query = buildQuery();
      const builder = new RangeSetBuilder<Decoration>();
      const main = view.state.selection.main;
      let count = 0;
      for (const range of view.visibleRanges) {
        const from = codeRange ? Math.max(range.from, codeRange.from) : range.from;
        const to = codeRange ? Math.min(range.to, codeRange.to) : range.to;
        if (from >= to) continue;
        let cursor;
        try {
          cursor = query.getCursor(view.state, from, to);
        } catch {
          return Decoration.none; // 正则无效（输入中），不画
        }
        for (let step = cursor.next(); !step.done; step = cursor.next()) {
          if (count >= MATCH_LIMIT) return builder.finish();
          count += 1;
          const { from: matchFrom, to: matchTo } = step.value;
          const selected = main.from === matchFrom && main.to === matchTo;
          builder.add(matchFrom, matchTo, selected ? selectedMatchMark : matchMark);
        }
      }
      return builder.finish();
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

interface MatchInfo {
  total: number;
  current: number;
  invalid: boolean;
  /** 仅代码块模式下光标不在代码块里（面板给明确提示）。 */
  outsideCode?: boolean;
}

/** 统计匹配总数与当前选中序号（正则非法时 invalid）。 */
function countMatches(view: EditorView): MatchInfo {
  if (!panelState.query) return { total: 0, current: 0, invalid: false };
  const codeRange = panelState.codeOnly ? activeCodeRange(view) : null;
  if (panelState.codeOnly && !codeRange) {
    return { total: 0, current: 0, invalid: false, outsideCode: true };
  }
  const query = buildQuery();
  let cursor;
  try {
    cursor = query.getCursor(view.state, codeRange?.from, codeRange?.to);
  } catch {
    return { total: 0, current: 0, invalid: true };
  }
  const head = view.state.selection.main.head;
  let total = 0;
  let current = 0;
  while (true) {
    const step = cursor.next();
    if (step.done) break;
    total += 1;
    if (step.value.from <= head && head <= step.value.to) current = total;
    if (total >= 9999) break;
  }
  return { total, current, invalid: false };
}

function updateCount(view: EditorView): void {
  if (!panel) return;
  const counter = panel.querySelector<HTMLElement>(".qn-search-count");
  if (!counter) return;
  const { total, current, invalid, outsideCode } = countMatches(view);
  counter.textContent = outsideCode
    ? "不在代码块"
    : invalid
      ? "正则无效"
      : total === 0
        ? "无结果"
        : `${current || "-"} / ${total}`;
  counter.classList.toggle("is-invalid", invalid || !!outsideCode);
}

function refresh(view: EditorView): void {
  applyQuery(view);
  updateCount(view);
}

/**
 * 把面板当前的查询同步进**视图此刻的状态**，并确认真的装进去了。
 *
 * 两个必须同步的场景：
 *  - 分屏新开/切换文件：视图 setState 是异步的（右栏装载 effect 读盘后才
 *    换状态），`openSearchPanelOn` 早于它执行时，setSearchQuery 落在旧状态
 *    上随即被 setState 丢掉——高亮/计数对着旧文档，点「下一处」还会落进
 *    CM 的兜底分支（状态里没有有效查询 → openSearchPanel 弹出原生 Find
 *    Bar，0.39.33 用户实锤「自绘搜索弹窗按钮没反应 + 原生搜索弹窗」）。
 *  - 占位视图（没有装 search 扩展的空状态）：dispatch 是空操作，返回 false
 *    让调用方放弃命令——绝不能让 CM 的兜底把默认面板装进来。
 */
function syncQueryToView(view: EditorView): boolean {
  const wanted = panelState.query ? buildQuery() : emptyQuery();
  if (getSearchQuery(view.state).eq(wanted)) return true;
  view.dispatch({ effects: setSearchQuery.of(wanted) });
  return getSearchQuery(view.state).eq(wanted);
}

/** 重新把面板查询落到视图状态上（视图状态被 setState 替换后调用）。 */
export function resyncSearchPanelOn(view: EditorView): void {
  if (!panel || panelView !== view) return;
  const input = panel.querySelector<HTMLInputElement>(".qn-search-input");
  if (input && input.value !== panelState.query) input.value = panelState.query;
  refresh(view);
}

function openReplaceRow(): void {
  panelState.replaceOpen = true;
  panel?.querySelector<HTMLElement>(".qn-search-replace")?.removeAttribute("hidden");
  panel?.querySelector<HTMLElement>('[data-act="replace-toggle"]')?.classList.add("is-on");
  panel?.querySelector<HTMLInputElement>(".qn-search-replace input")?.focus();
}

function closePanel(view: EditorView): void {
  if (!panel) return;
  const el = panel;
  panel = null;
  // panelView 必须一并清空（0.32 用户反馈"关闭搜索弹窗还是会有高亮"）：自绘
  // 高亮器在 build() 里以 `panelView !== view` 判断要不要画——只置空 panel
  // 的话 panelState.query 还在（跨重启持久化是刻意保留的），下笔一更新视图
  // 高亮就又回来了。
  panelView = null;
  el.classList.add("is-closing");
  window.setTimeout(() => el.remove(), 150);
  // 清掉**活的**查询状态：单一 EditorView 服务所有标签，不清的话上一篇的
  // 命中高亮会原样挂在下一篇上（0.23 用户反馈"搜索框只属于它打开的那篇"）。
  // panelState.query 保留（跨重启持久化），重开面板时重新应用。
  // epoch 先自增再 dispatch（顺序说明见 applyQuery）
  queryEpoch += 1;
  view.dispatch({
    effects: setSearchQuery.of(emptyQuery()),
  });
  view.contentDOM?.focus();
}

/**
 * 立即收起面板（切笔记/切页面用，0.23 用户反馈：搜索框不该一直挂在别的笔记上）。
 * 不带关闭动画——切页是瞬时场景，动画残留反而像 bug。返回是否真的关了。
 */
export function closeSearchPanelIfOpen(): boolean {
  if (!panel || !panelView) return false;
  closePanel(panelView);
  return true;
}

/** 面板 DOM。图标用内联 SVG，文字按钮用字符（Aa / .* / ab 是 VS Code 同款惯例）。 */
function buildPanel(view: EditorView): HTMLElement {
  const el = document.createElement("div");
  el.className = "qn-search";
  el.innerHTML = `
    <div class="qn-search-row">
      <span class="qn-search-icon">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.5" y2="16.5"></line>
        </svg>
      </span>
      <input class="qn-search-input" type="text" placeholder="搜索（Enter 下一处）" spellcheck="false">
      <span class="qn-search-count">-</span>
      <button type="button" data-act="prev" title="上一处（Shift+Enter）">↑</button>
      <button type="button" data-act="next" title="下一处（Enter）">↓</button>
      <button type="button" data-toggle="case" title="区分大小写">Aa</button>
      <button type="button" data-toggle="regexp" title="正则表达式">.*</button>
      <button
        type="button"
        data-toggle="fieldMode"
        title="字段联动：user_name 与 userName 两种写法一并匹配（忽略大小写；替换按正则语义）"
      >a_b</button>
      <button type="button" data-toggle="word" title="全词匹配">ab</button>
      <button
        type="button"
        data-toggle="codeOnly"
        title="只搜索当前代码块（光标需在代码块内；0.39.46 用户需求）"
      >{ }</button>
      <span class="qn-search-sep"></span>
      <button type="button" data-act="replace-toggle" title="替换">⇄</button>
      <button type="button" data-act="close" title="关闭（Esc）">×</button>
    </div>
    <div class="qn-search-row qn-search-replace" hidden>
      <input class="qn-search-replace-input" type="text" placeholder="替换为" spellcheck="false">
      <button type="button" data-act="replace-one" title="替换当前处">替换</button>
      <button type="button" data-act="replace-all" title="替换全部">全部替换</button>
    </div>
  `;

  const queryInput = el.querySelector<HTMLInputElement>(".qn-search-input")!;
  const replaceInput = el.querySelector<HTMLInputElement>(".qn-search-replace-input")!;

  queryInput.value = panelState.query;
  replaceInput.value = panelState.replace;
  for (const toggle of el.querySelectorAll<HTMLElement>("[data-toggle]")) {
    const key = toggle.dataset.toggle as
      | "caseSensitive"
      | "regexp"
      | "fieldMode"
      | "wholeWord"
      | "codeOnly";
    if (panelState[key]) toggle.classList.add("is-on");
  }
  if (panelState.replaceOpen) openReplaceRow();

  queryInput.addEventListener("input", () => {
    panelState.query = queryInput.value;
    persistPanelState();
    refresh(view);
  });
  queryInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      navigate(view, event.shiftKey);
      updateCount(view);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePanel(view);
    }
  });
  replaceInput.addEventListener("input", () => {
    panelState.replace = replaceInput.value;
    persistPanelState();
    applyQuery(view);
  });
  replaceInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      centeredFind(view, replaceNext);
      refresh(view);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePanel(view);
    }
  });

  el.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("button");
    if (!button) return;
    const act = button.dataset.act;
    const toggle = button.dataset
      .toggle as "caseSensitive" | "regexp" | "fieldMode" | "wholeWord" | "codeOnly" | undefined;
    if (toggle) {
      panelState[toggle] = !panelState[toggle];
      // 字段联动与正则互斥（联动的实现就是正则）：开一个要关掉另一个
      if (toggle === "fieldMode" && panelState.fieldMode) {
        panelState.regexp = false;
        el.querySelector<HTMLElement>('[data-toggle="regexp"]')?.classList.remove("is-on");
      } else if (toggle === "regexp" && panelState.regexp) {
        panelState.fieldMode = false;
        el.querySelector<HTMLElement>('[data-toggle="fieldMode"]')?.classList.remove("is-on");
      }
      for (const node of el.querySelectorAll<HTMLElement>("[data-toggle]")) {
        const key = node.dataset.toggle as keyof PanelState;
        if (key) node.classList.toggle("is-on", panelState[key] === true);
      }
      persistPanelState();
      refresh(view);
      queryInput.focus();
      return;
    }
    switch (act) {
      case "next":
        navigate(view, false);
        updateCount(view);
        break;
      case "prev":
        navigate(view, true);
        updateCount(view);
        break;
      case "replace-toggle":
        if (panelState.replaceOpen) {
          panelState.replaceOpen = false;
          el.querySelector<HTMLElement>(".qn-search-replace")?.setAttribute("hidden", "");
          button.classList.remove("is-on");
        } else {
          openReplaceRow();
        }
        persistPanelState();
        break;
      case "replace-one":
        if (syncQueryToView(view)) {
          centeredFind(view, replaceNext);
          refresh(view);
        }
        break;
      case "replace-all":
        // replaceAll 同样走 searchCommand：状态里查询失效时会弹默认面板
        if (syncQueryToView(view)) {
          replaceAll(view);
          refresh(view);
        }
        break;
      case "close":
        closePanel(view);
        break;
    }
  });

  // 点面板空白不落到编辑器（否则面板后面的文档会动）
  el.addEventListener("mousedown", (event) => {
    if (!(event.target as HTMLElement).closest("input, button")) event.preventDefault();
  });

  return el;
}

/** 预填内容的长度上限：选区拖太长时只取开头，整段塞进搜索框没法用。 */
const PREFILL_MAX = 200;

/**
 * 取当前选区文本作为预填查询：多行只取第一行、超长截断。
 * 正则模式开着时转义特殊字符——预填的是「字面文本」，不能让 `(`、`*` 变成正则语法。
 */
function prefillFromSelection(view: EditorView): string {
  const range = view.state.selection.main;
  if (range.empty) return "";
  let text = view.state.sliceDoc(range.from, range.to);
  const newline = text.search(/\r\n|\r|\n/);
  if (newline >= 0) text = text.slice(0, newline);
  text = text.trim().slice(0, PREFILL_MAX);
  if (!text) return "";
  return panelState.regexp ? text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : text;
}

/**
 * 打开面板（已开则聚焦搜索框）。选区非空时用选中文本作为初始查询；
 * `init.query !== undefined` 时改用它（跳转预填优先于选区）。
 */
function openPanel(view: EditorView, init?: { query?: string }): void {
  // 面板挂在别的视图上（0.32 分屏双编辑器）：面板 DOM 追加在旧视图的根节点里，
  // 输入驱动的查询也全打到旧视图上——先关掉旧的再在新视图重建，同一时刻
  // 面板只属于一个视图（旧的关闭路径顺带把旧视图的高亮清干净）。
  if (panel && panelView && panelView !== view) {
    closePanel(panelView);
  }
  if (init && init.query !== undefined) {
    panelState.query = init.query.slice(0, PREFILL_MAX);
    refresh(view);
  } else {
    const prefill = prefillFromSelection(view);
    if (prefill) {
      panelState.query = prefill;
      refresh(view);
    }
  }
  if (panel) {
    const input = panel.querySelector<HTMLInputElement>(".qn-search-input");
    if (input && input.value !== panelState.query) input.value = panelState.query;
    input?.focus();
    input?.select();
    return;
  }
  panelView = view;
  panel = buildPanel(view);
  view.dom.appendChild(panel);
  // 面板（重新）打开即应用持久化的查询：高亮与计数立刻与输入框一致
  applyQuery(view);
  updateCount(view);
  const input = panel.querySelector<HTMLInputElement>(".qn-search-input")!;
  input.focus();
  input.select();
}

/**
 * 供编辑器外的地方打开面板（App 的 Ctrl+F 捕获拦截、全局搜索跳转预填关键词）。
 * 正则模式开着时按字面预填（与选区预填同规则）。
 */
export function openSearchPanelOn(view: EditorView, query?: string): void {
  const literal =
    query !== undefined && panelState.regexp
      ? query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      : query;
  openPanel(view, literal === undefined ? undefined : { query: literal });
}

/** 面板开着时跳到下一处（F3 / Ctrl+G 从窗口层路由进来）。面板没开返回 false。 */
export function searchPanelFindNext(view: EditorView): boolean {
  if (!panel || panelView !== view) return false;
  navigate(view, false);
  updateCount(view);
  return true;
}

/** Esc / Ctrl+F 的关闭路径。面板没开返回 false 交给默认行为。 */
function closeIfOpen(view: EditorView): boolean {
  if (!panel) return false;
  closePanel(view);
  return true;
}

/** 搜索面板扩展：Ctrl+F 开关（Prec.high 压过 CM 默认的 Find Bar）。 */
export function customSearchPanel(): Extension {
  return [
    search(),
    // 自绘命中高亮（CM 的高亮器要求它的 panel 打开，见上方说明）
    searchMatchHighlighter,
    // 文档或选区变化时刷新匹配计数：palette 跳转会预选命中词，光标落位后
    // current 才从 "-"（不在任何命中内）变成实际序号
    EditorView.updateListener.of((update) => {
      if ((update.docChanged || update.selectionSet) && panel && panelView === update.view) updateCount(update.view);
    }),
    Prec.high(
      keymap.of([
        { key: "Mod-f", run: (view) => (openPanel(view), true) },
        { key: "Escape", run: closeIfOpen },
      ]),
    ),
  ];
}

/** 文档变化后刷新计数（面板开着时）。供编辑器的 updateListener 调用。 */
export function notifySearchDocChanged(view: EditorView): void {
  if (panel && panelView === view) updateCount(view);
}

/**
 * 主选区是否恰好是一次搜索导航的落点（非空且与查询的某处命中完全重合）。
 *
 * 块渲染（livePreview 的 computeBlockDecorations）用它区分「用户在编辑」与
 * 「搜索跳转路过」：Ctrl+F 定位到表格/图表里的命中时，选区恰好等于命中区间，
 * 此时应保持块的渲染态（0.24 用户反馈）；光标、拖选等其他选区照旧把块打成
 * 源码。只在命中起点附近开小窗口扫描，开销与命中长度同阶。
 */
export function searchNavSelection(state: EditorState): boolean {
  if (!panel || !panelState.query) return false;
  const main = state.selection.main;
  if (main.empty) return false;
  let cursor;
  try {
    cursor = buildQuery().getCursor(
      state,
      Math.max(0, main.from - 1),
      Math.min(state.doc.length, main.to + 1),
    );
  } catch {
    return false; // 正则无效（输入中）：按普通选区走
  }
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    if (step.value.from === main.from && step.value.to === main.to) return true;
  }
  return false;
}

/**
 * 表格 widget 内高亮用的正则（0.24）：面板开着且有查询时，把当前查询编译成
 * RegExp（与文本高亮同一语义——字段联动/正则/全词/大小写都已折算进 buildQuery）。
 * 无效正则或面板未开返回 null。块级 widget 的 DOM 在 CM 装饰管线之外，文本高亮
 * 装饰画不进去，widget 只能按同一查询自己标。
 */
export function tableSearchHighlight(): RegExp | null {
  if (!panel || !panelState.query) return null;
  const query = buildQuery();
  try {
    const source = query.regexp
      ? query.search
      : query.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!source) return null;
    const wrapped = query.wholeWord ? `\\b(?:${source})\\b` : source;
    return new RegExp(wrapped, query.caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}
