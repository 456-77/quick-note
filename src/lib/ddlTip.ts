/**
 * DDL / Java 实体悬浮弹窗的 DOM 装配（0.32）：hoverTooltip（编辑器正文）与
 * 表格单元格悬浮（document 层）共用同一个观感。着色的 token 计算在纯函数层
 * （lib/ddl.ts 的 tokenizeSql、lib/javaEntity.ts 的 tokenizeJava），这里只负责
 * 把 token 铺成 span。
 *
 * 0.34.2 用户反馈两轮：
 * - 「支持在这个视图中直接修改 DDL 语句」→ 传 onSave 时弹窗直接是可编辑的
 *   文本域（不再先点「编辑」），点保存经 App 的落盘通道（读库笔记 →
 *   同名表整段替换 → 写回 → 重载悬浮库）。
 * - 「当前点击编辑按钮后，弹窗就消失了」→ 直接可编辑设计下没有编辑钮了；
 *   单元格悬浮的 document 级 mousedown 隐藏逻辑也要放过弹窗内部的点击
 *   （见 ddlHover.ts）。
 *
 * 0.34.4 用户反馈「现在这个数据表的ddl弹窗现在很小…」：DataGrip 式宽面板——
 * 标题行 = 表名 + 保存钮，体部一大块可编辑文本域（长行横向滚动不折行）；
 * 无 onSave 时仍是着色只读 pre（收录前的兜底展示）。
 *
 * 0.34.13 多项目（用户反馈「同时开发多个项目存在表名复用」）：同一表名在库里
 * 有多个项目条目时，标题行下方一排项目 chips，默认选中「笔记标签指定的项目」
 * （见 ddlHover），点击切换显示与保存目标。
 */

import { parseDdlColumns, parseDdlTables, tableCommentOf, tokenizeSql, type DdlColumn, type DdlEntry } from "./ddl.ts";
import { applyDdlColumnDiff, suggestNewDdlColumn } from "./ddlEdit.ts";
import { parseClassLibrary, classCommentOf, tokenizeJava } from "./javaEntity.ts";
import { normalizeTagName } from "./tags.ts";

export type TipLang = "sql" | "java";

/** 命中区间（0.38 弹窗内容搜索）：着色层把这些范围垫上高亮底。 */
type Hit = { from: number; to: number };

export interface DdlTipOptions {
  /** 保存整段编辑后的语句（含声明）。返回成功文案；抛错显示在弹窗里。
      occurrence = 下拉选中的第几份同名条目（文档序）；tags = null 表示标签没改
      （元数据块不动），数组 = 编辑后的完整标签集（set 语义，允许删除）。 */
  onSave?: (
    table: string,
    ddl: string,
    project: string,
    occurrence: number,
    tags: string[] | null,
  ) => Promise<string>;
  /** 库语言：决定标题前缀与高亮 tokenizer（sql=建表语句，java=实体类）。 */
  lang?: TipLang;
  /** 默认选中的项目（当前笔记的标签匹配出来的，见 ddlHover）；不在条目里就退回第一条。 */
  defaultProject?: string;
}

/** 条目显示名（0.39 多标签）：标签用「·」连起来，无标签显示「无标签」。 */
export function entryLabel(entry: DdlEntry): string {
  return entry.tags.length > 0 ? entry.tags.join(" · ") : "无标签";
}

/**
 * 悬浮弹窗 DOM：标题行（表名 + 标签切换下拉 + [消息 + 保存钮]）+ 可编辑文本域，
 * 否则着色只读体。
 */
export function buildDdlTipDom(
  table: string,
  entries: DdlEntry[],
  options?: DdlTipOptions,
): HTMLElement {
  const lang: TipLang = options?.lang ?? "sql";
  const onSave = options?.onSave;
  const dom = document.createElement("div");
  dom.className = "qn-ddl-tip";
  // 0.37.1 用户反馈「快速笔记弹窗开着时唤起 DDL 卡，快速笔记不消失」：弹窗
  // 互斥走窗口事件——ddlHover 两条路径（CM hover/单元格悬浮）都经这里装配，
  // App 监听后收起快速笔记弹窗
  window.dispatchEvent(new CustomEvent("qn-ddl-tip-open"));

  // ---- 当前条目（多项目切换共用）---------------------------------------------
  // 选中态是局部变量：切换只重铺体部内容，不重建弹窗
  let current = 0;
  // 0.34.13 用户反馈「笔记里一般有一个标签提示属于哪个项目，默认显示标签中
  // 指定的项目」：defaultProject 由调用方按笔记标签算好传进来。0.39.29 项目
  // 段落退役后条目的 project 全是未分组，匹配改按**条目标签**（ddlHover 返回
  // 的就是命中标签）
  const defaultAt = options?.defaultProject
    ? entries.findIndex((entry) =>
        entry.tags.some(
          (tag) => tag.toLowerCase() === (options.defaultProject as string).toLowerCase(),
        ),
      )
    : -1;
  if (defaultAt >= 0) current = defaultAt;
  // 体部渲染器按形态在后面赋值（只读 pre / 可编辑双层）；下拉闭包先建后调
  let render: () => void = () => {};

  // ---- 标题行 ---------------------------------------------------------------
  const head = document.createElement("div");
  head.className = "qn-ddl-tip-head";
  const title = document.createElement("span");
  title.className = "qn-ddl-tip-title";
  title.textContent = `${lang === "java" ? "Class" : "Table"}: ${table}`;
  head.appendChild(title);

  // 0.38 用户反馈「表通常会有 comment 说明表的作用，考虑在标题处添加」：
  // 表级 COMMENT 解析出来跟在表名后面（超长省略，悬停看全文）。0.39.19 用户
  // 反馈「Java 实体的 @ApiModel 其实就是实体的名称，类似于 ddl 的 comment，
  // 也显示在左上角」：java 分支取类级 @ApiModel 的值，同一处渲染。项目切换
  // 后 comment 跟随当前条目重算（syncComment 在 current 声明后才调）
  const comment = document.createElement("span");
  comment.className = "qn-ddl-tip-comment";
  const syncComment = () => {
    const text =
      lang === "sql" ? tableCommentOf(entries[current].ddl) : classCommentOf(entries[current].ddl);
    comment.textContent = text ?? "";
    comment.title = text ?? "";
    comment.style.display = text ? "" : "none";
  };
  head.appendChild(comment);

  // 0.38 用户反馈「内容很多时观察获得需要的字段效率很慢，加个搜索框检索 DDL 内容」：
  // 输入即在着色层高亮全部命中 + 滚到第一条；Enter/Shift+Enter 与 ↑/↓ 按钮在
  // 命中间循环跳；命中色跟随文件内搜索的 --qn-hit（用户反馈「高亮颜色也修改成
  // 黄色」= 全局搜索色，见 .qn-sql-hit CSS）。只读形态（收录前的兜底展示）无
  // 双层结构，整块搜索 UI 不渲染
  const search = onSave ? document.createElement("input") : null;
  if (search) {
    search.className = "qn-ddl-tip-search";
    search.type = "text";
    search.spellcheck = false;
    search.placeholder = "搜索内容…";
    search.addEventListener("mousedown", (event) => event.stopPropagation());
  }
  const hitsInfo = document.createElement("span");
  hitsInfo.className = "qn-ddl-tip-hits";
  hitsInfo.style.display = "none";
  head.append(search ?? "", hitsInfo);
  const navBtns: HTMLButtonElement[] = [];
  if (search) {
    // 向文件内搜索框对齐（0.38 用户反馈）：↑/↓ 按钮循环跳上一条/下一条命中
    for (const dir of [-1, 1] as const) {
      const nav = document.createElement("button");
      nav.type = "button";
      nav.className = "qn-ddl-tip-nav";
      nav.textContent = dir === -1 ? "↑" : "↓";
      nav.title = dir === -1 ? "上一处命中（Shift+Enter）" : "下一处命中（Enter）";
      nav.addEventListener("mousedown", (event) => event.stopPropagation());
      nav.addEventListener("click", (event) => {
        event.stopPropagation();
        jumpToHit(hitIndex + dir);
      });
      head.appendChild(nav);
      navBtns.push(nav);
    }
  }

  const message = document.createElement("span");
  message.className = "qn-ddl-tip-message";

  let saveBtn: HTMLButtonElement | null = null;
  if (onSave) {
    saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "qn-ddl-tip-save";
    saveBtn.textContent = "保存";
    saveBtn.addEventListener("mousedown", (event) => event.stopPropagation());
    saveBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void submit();
    });
    head.append(message, saveBtn);
  }

  // ---- 标签区（0.39.8 引入下拉；0.39.16 常驻；0.39.17 自绘下拉 + 标签文案；
  //      0.39.38 用户反馈「这个 ddl 弹窗要支持编辑标签」：可直接改写当前条目
  //      的标签）----------------------------------------------------------------
  // 0.39.16 前是原生 <select>（原生弹层在深色主题里泛白突兀，用户反馈「下拉框
  // 风格要对齐软件」）；0.39.17 同时把文案从物理段落名改成**标签**（语句有
  // `@tags: 海亮` 却显示「未分组」与「标签取代分组」相悖）。自绘形态对齐
  // ComboInput 的 .combo-list 观感：按钮开合、点外/Esc 收起、选项点选只重铺
  // 体部不重建弹窗。单条语句时渲染成标签 chip。
  //
  // 0.39.38：标签改为**弹窗内可编辑**——单条的 chip 可直接点开、多条时下拉
  // 按钮旁多一个 ✎ 编辑钮（编辑当前选中条目）。改动先落在会话草稿（draftTags）
  // 里，点「保存」随语句一起落盘（set 语义，允许删除标签）；直接关窗则丢弃。
  // 只读形态（没有 saver）保持静态展示。
  const tagArea = document.createElement("span");
  tagArea.className = "qn-ddl-tip-tagarea";
  const draftTags = new Map<number, string[]>();
  const tagsOf = (index: number): string[] => draftTags.get(index) ?? entries[index].tags;
  const tagLabel = (index: number): string => {
    const tags = tagsOf(index);
    return tags.length > 0 ? tags.join(" · ") : "无标签";
  };
  /** 选项文案：标签优先；同名多份就补序号 #2/#3（0.39.21 同名新增允许同段多份）。
   * 0.39.29 项目段落退役后条目不再有段落名，旧文案「标签（未分组）」只剩困惑
   * （12-04 用户反馈「这里的未分组啥意思？」），只保留标签 + 序号。文案每次现算 */
  const optionTextOf = (index: number): string => {
    const labels = entries.map((_entry, i) => tagLabel(i));
    const label = labels[index];
    let count = 0;
    for (let i = 0; i <= index; i += 1) if (labels[i] === label) count += 1;
    return count > 1 ? `${label} #${count}` : label;
  };
  /** 标签输入解析：空格/逗号/顿号/分号分隔；`#` 前缀剥掉；非法词忽略。 */
  const parseTagInput = (raw: string): string[] => {
    const out: string[] = [];
    for (const word of raw.split(/[\s,，、;；]+/)) {
      const name = normalizeTagName(word);
      if (name && !out.some((tag) => tag.toLowerCase() === name.toLowerCase())) out.push(name);
    }
    return out;
  };

  let editingTags = false;
  let closeOpenList: (() => void) | null = null;
  let renderTagArea = () => {};

  const commitTagEdit = () => {
    if (!editingTags) return;
    editingTags = false;
    const editInput = tagArea.querySelector<HTMLInputElement>(".qn-ddl-tip-tagedit-input");
    draftTags.set(current, editInput ? parseTagInput(editInput.value) : tagsOf(current));
    renderTagArea();
  };

  const beginTagEdit = () => {
    if (!onSave || editingTags) return;
    closeOpenList?.();
    // 0.39.38 批测实锤：先把弹窗脱管钉住**再**挂编辑框。Chromium 把「已聚焦
    // 节点 reparent」当失焦（同 0.34.5 textarea 的注释）——若先聚焦、focus
    // 监听里才脱管，reparent 会立刻触发下面 input 的 blur 提交，输入框一闪就被
    // 重建掉（程控点击/键盘导航到 ✎ 的路径必现；真实鼠标因 mousedown 已先脱管
    // 而侥幸不触发）
    detachToBody();
    editingTags = true;
    tagArea.replaceChildren();
    const editInput = document.createElement("input");
    editInput.type = "text";
    editInput.className = "qn-ddl-tip-tagedit-input";
    editInput.spellcheck = false;
    editInput.placeholder = "标签（空格分隔，可留空）";
    editInput.value = tagsOf(current).join(" ");
    // 点击/按键不外传：CM 收卡走鼠标位置判定，打字会触发文档级隐藏通道
    editInput.addEventListener("mousedown", (event) => event.stopPropagation());
    editInput.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        commitTagEdit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        editingTags = false;
        renderTagArea();
      }
    });
    // 失焦提交（点弹窗其他位置）：与保存钮同一语义——只改草稿，不落盘
    editInput.addEventListener("blur", () => {
      if (editingTags) commitTagEdit();
    });
    // 聚焦即脱管（同搜索框）：CM tooltip 生命周期会把整张卡收走
    editInput.addEventListener("focus", () => detachToBody());
    tagArea.appendChild(editInput);
    editInput.focus();
    editInput.select();
  };

  renderTagArea = () => {
    closeOpenList?.();
    closeOpenList = null;
    editingTags = false;
    tagArea.replaceChildren();
    if (entries.length > 1) {
      const wrap = document.createElement("span");
      wrap.className = "qn-ddl-tip-project";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "qn-ddl-tip-project-btn";
      btn.title = "同名表存在多份，点击按标签选择要查看的语句";
      const btnText = document.createElement("span");
      btnText.className = "qn-ddl-tip-project-label";
      btnText.textContent = optionTextOf(current);
      const caret = document.createElement("span");
      caret.className = "qn-ddl-tip-project-caret";
      caret.textContent = "▾";
      btn.append(btnText, caret);
      const list = document.createElement("div");
      list.className = "qn-ddl-tip-project-list";
      list.style.display = "none";
      entries.forEach((_entry, index) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = `qn-ddl-tip-project-item${index === current ? " is-on" : ""}`;
        item.textContent = optionTextOf(index);
        item.title = `标签：${tagLabel(index)}`;
        // mousedown 捕获阶段不外传：CM 收卡走鼠标位置判定，点弹窗内元素必须先按住
        item.addEventListener("mousedown", (event) => event.stopPropagation());
        item.addEventListener("click", (event) => {
          event.stopPropagation();
          pick(index);
        });
        list.appendChild(item);
      });
      const close = () => {
        if (list.style.display === "none") return;
        list.style.display = "none";
        document.removeEventListener("mousedown", onOutside, true);
        document.removeEventListener("keydown", onKey, true);
        closeOpenList = null;
      };
      const onOutside = (event: MouseEvent) => {
        if (event.target instanceof Node && wrap.contains(event.target)) return;
        close();
      };
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        // Esc 只收下拉，不吃掉（搜索框清空/关卡等后续通道还要用）
        event.preventDefault();
        event.stopPropagation();
        close();
      };
      const open = () => {
        list.style.display = "";
        document.addEventListener("mousedown", onOutside, true);
        document.addEventListener("keydown", onKey, true);
        closeOpenList = close;
      };
      const pick = (index: number) => {
        close();
        if (index === current) return;
        current = index;
        render();
      };
      // mousedown 不外传（同上：防 CM 收卡）；click 开合
      btn.addEventListener("mousedown", (event) => event.stopPropagation());
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (list.style.display === "none") open();
        else close();
      });
      wrap.append(btn, list);
      // 编辑标签钮（0.39.38）：只编辑**当前选中条目**的标签
      if (onSave) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "qn-ddl-tip-tagedit";
        edit.textContent = "✎";
        edit.title = "编辑当前条目的标签";
        edit.addEventListener("mousedown", (event) => event.stopPropagation());
        edit.addEventListener("click", (event) => {
          event.stopPropagation();
          beginTagEdit();
        });
        wrap.appendChild(edit);
      }
      tagArea.appendChild(wrap);
    } else {
      if (onSave) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "qn-ddl-tip-tagchip is-editable";
        chip.textContent = tagLabel(current);
        chip.title = "点击编辑标签";
        chip.addEventListener("mousedown", (event) => event.stopPropagation());
        chip.addEventListener("click", (event) => {
          event.stopPropagation();
          beginTagEdit();
        });
        tagArea.appendChild(chip);
      } else {
        const chip = document.createElement("span");
        chip.className = "qn-ddl-tip-tagchip";
        chip.textContent = tagLabel(current);
        chip.title = `标签：${tagLabel(current)}`;
        tagArea.appendChild(chip);
      }
    }
  };
  renderTagArea();
  // 位置=用户截图里框的空位：↑↓ 命中按钮之后、消息与保存钮之前。
  // 只读形态（saver 未注入）没有 message/saveBtn 在 head 里——
  // insertBefore 的参照节点必须是 head 的子节点，否则 NotFoundError
  head.insertBefore(tagArea, message.isConnected ? message : null);

  // ---- 表结构视图切换（0.40.23）---------------------------------------------
  // 12-30 用户需求「ddl 弹窗现在显示的是原始 ddl，增加一个功能能够显示表的结构
  // 信息，参考 dbx」：标题行给 SQL 弹窗加「DDL / 结构」两段切换。结构视图把当前
  // 语句（编辑态取 textarea 当前值）解析成 dbx 风格列清单（# / 列名 / 类型 /
  // 可空 / 默认值 / 注释 + 主键钥匙），带搜索与表头排序；默认仍是原始 DDL。
  let view: "ddl" | "cols" = "ddl";
  let colView: ColumnView | null = null;
  const bodyDdlEls: HTMLElement[] = [];
  const headDdlEls: HTMLElement[] = [];
  const modeBtns: HTMLButtonElement[] = [];
  let applyView: () => void = () => {};
  const setView = (next: "ddl" | "cols") => {
    if (next === view) return;
    view = next;
    for (const btn of modeBtns) {
      const on = btn.dataset.mode === view;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    applyView();
  };
  if (lang === "sql") {
    const modes = document.createElement("span");
    modes.className = "qn-ddl-tip-modes";
    modes.setAttribute("role", "tablist");
    const defs: ["ddl" | "cols", string, string][] = [
      ["ddl", "DDL", "显示原始 DDL 语句"],
      ["cols", "结构", "显示表结构信息（列 / 类型 / 可空 / 默认值 / 注释）"],
    ];
    for (const [mode, label, tip] of defs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `qn-ddl-tip-mode${mode === "ddl" ? " is-on" : ""}`;
      btn.dataset.mode = mode;
      btn.textContent = label;
      btn.title = tip;
      btn.setAttribute("aria-selected", mode === "ddl" ? "true" : "false");
      btn.addEventListener("mousedown", (event) => event.stopPropagation());
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        setView(mode);
      });
      modes.appendChild(btn);
      modeBtns.push(btn);
    }
    head.insertBefore(modes, search ?? hitsInfo);
  }

  // ---- 体部 -----------------------------------------------------------------
  const body = document.createElement("div");
  body.className = "qn-ddl-tip-body";

  if (!onSave) {
    // 只读旧形态：着色 pre（保留同宽排版），项目切换重铺它
    const pre = document.createElement("pre");
    pre.className = "qn-ddl-tip-pre";
    render = () => {
      renderCodeHighlighted(pre, entries[current].ddl, lang);
      syncComment();
      if (view === "cols") colView?.refresh();
    };
    render();
    body.replaceChildren(pre);
    if (lang === "sql") {
      const cv = buildColumnView(() => entries[current].ddl);
      colView = cv;
      cv.el.style.display = "none";
      body.appendChild(cv.el);
      bodyDdlEls.push(pre);
      applyView = () => {
        const cols = view === "cols";
        for (const el of bodyDdlEls) el.style.display = cols ? "none" : "";
        if (colView) colView.el.style.display = cols ? "" : "none";
        if (cols) colView?.refresh();
      };
      applyView();
    }
    dom.append(head, body);
    return dom;
  }

  // 0.34.5 用户反馈「ddl语句要支持关键字高亮」：textarea 本身着不了色，用
  // 「着色层垫底 + textarea 透明字叠在上面」的双层结构——textarea 仍是唯一的
  // 编辑面（输入法/撤销/选区全原生），底下的 pre 跟着值重铺 token、跟着滚动
  const hl = document.createElement("pre");
  hl.className = "qn-ddl-tip-hl";
  const input = document.createElement("textarea");
  input.className = "qn-ddl-tip-input";
  input.spellcheck = false;
  // 长行不折行（DataGrip 式横向滚动）——着色层与 textarea 都按 pre 排版才能对齐
  input.wrap = "off";
  const refreshHl = () => {
    renderCodeHighlighted(hl, input.value, lang, hits);
    syncScroll();
  };
  const syncScroll = () => {
    hl.scrollTop = input.scrollTop;
    hl.scrollLeft = input.scrollLeft;
  };
  input.addEventListener("input", refreshHl);
  input.addEventListener("scroll", syncScroll);

  // ---- 弹窗内容搜索（0.38）--------------------------------------------------
  // hits 是当前值里全部命中区间；hitIndex 是 Enter 循环跳转的游标。
  let hits: Hit[] = [];
  let hitIndex = 0;
  /** 把 search.value 在当前语句里重新扫一遍命中（项目切换后也按新内容重算）。 */
  const computeHits = () => {
    hits = [];
    hitIndex = 0;
    if (!search) return;
    const query = search.value.trim().toLowerCase();
    if (!query) return;
    const hay = input.value.toLowerCase();
    let at = hay.indexOf(query);
    while (at >= 0) {
      hits.push({ from: at, to: at + query.length });
      at = hay.indexOf(query, at + query.length);
    }
  };
  const syncHitInfo = () => {
    if (!search || !search.value.trim() || hits.length === 0) {
      hitsInfo.style.display = "none";
      return;
    }
    hitsInfo.style.display = "";
    hitsInfo.textContent = `${hitIndex + 1}/${hits.length}`;
  };
  /** 滚动体部让第 index 个命中落在视口中间（行高从实际排版反推，同 revealDdlLine）。 */
  const jumpToHit = (index: number) => {
    if (hits.length === 0) return;
    hitIndex = ((index % hits.length) + hits.length) % hits.length;
    const line = newlineCountBefore(input.value, hits[hitIndex].from);
    const style = window.getComputedStyle(input);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const lineH = (input.scrollHeight - padY) / Math.max(1, input.value.split("\n").length);
    const target = line * lineH - (input.clientHeight - lineH) / 2;
    input.scrollTop = Math.max(0, Math.min(target, input.scrollHeight - input.clientHeight));
    syncScroll();
    syncHitInfo();
  };
  if (search) {
    search.addEventListener("input", () => {
      computeHits();
      refreshHl();
      if (hits.length > 0) jumpToHit(0);
      else syncHitInfo();
    });
    // Esc：先清搜索（不清弹窗焦点），再按一次才轮到 input 的 Esc 通道
    search.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        jumpToHit(hitIndex + (event.shiftKey ? -1 : 1));
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        search.value = "";
        computeHits();
        refreshHl();
        syncHitInfo();
        input.focus();
      }
    });
  }

  /** 项目切换/初始化时把 body 的值换成当前条目。 */
  render = () => {
    input.value = entries[current].ddl;
    // 0.34.6 用户反馈「点击弹窗会自动滑到语句底部」：脚本赋值后 textarea 的
    // 选区默认落在文本末尾，聚焦（含脱管后重打焦点）就会滚到光标处=底部。
    // 显式把选区放回开头，聚焦不再引发滚动
    input.setSelectionRange(0, 0);
    computeHits();
    refreshHl();
    // 0.39.38：标签区随当前条目/草稿一起重铺（下拉文案、chip 文案）
    renderTagArea();
    syncComment();
    syncHitInfo();
    // 0.40.23：结构视图开着时随条目切换重解析当前 DDL
    if (view === "cols") colView?.refresh();
  };
  render();

  // 0.34.5 用户反馈「中文输入法状态下进行输入时，弹窗就直接关闭了」：输入法
  // 候选窗交互要移鼠标出弹窗/滚页面，任何「移出即收」的通道都会毁掉组词。
  // 编辑态（聚焦或组词中）打标记在弹窗根上，ddlHover 的隐藏通道见标记即退避。
  const syncEditing = () => {
    dom.classList.toggle(
      "qn-ddl-editing",
      document.activeElement === input || input.dataset.composing === "1",
    );
  };

  /**
   * 脱管成 body 固定浮层（0.34.5 textarea 聚焦首创；0.38 用户反馈「没点内容
   * 直接点搜索框输入，弹窗会消失；先点过内容就没事」——搜索框聚焦此前不脱管；
   * 0.38.1 用户反馈「点击 ↑↓ 按钮弹窗直接消失」「点击内容前后弹窗还是会变化」：
   * 根因同源——CM 把 tooltip 挂在 view.dom 里，收起走 mousemove/mouseleave 的
   * 位置判定，点击弹窗内**非 textarea** 的元素（按钮/chips/搜索框打字）时弹窗
   * 仍处于 CM 生命周期，任何位置判定变化都会把整张卡收走。textarea 能活下来
   * 是因为 focus→脱管抢在收起前。统一修法：弹窗内任何 mousedown（捕获阶段）
   * 先脱管钉死当前 rect——点击瞬间的形态就是最终形态，CM 收的只是空壳。
   */
  const detachToBody = () => {
    if (dom.dataset.detached || !dom.parentElement || dom.parentElement === document.body) return;
    const focused = document.activeElement;
    const rect = dom.getBoundingClientRect();
    // 0.39.19 用户反馈「还未点击内容先滑动内容，再点击内容会跳回最开始的位置」：
    // reparent（搬到 body）会把内部滚动位置清零——搬前后各恢复一次双层滚动
    // （focus 重打还可能滚向光标处，rAF 再兜一次）
    const keep = {
      top: input.scrollTop,
      left: input.scrollLeft,
      hlTop: hl.scrollTop,
      hlLeft: hl.scrollLeft,
    };
    const restoreScroll = () => {
      input.scrollTop = keep.top;
      input.scrollLeft = keep.left;
      hl.scrollTop = keep.hlTop;
      hl.scrollLeft = keep.hlLeft;
    };
    dom.dataset.detached = "1";
    // 交互过的浮层：用户点过弹窗内部（哪怕没进 textarea）——「点外收」之外的
    // 清理通道（新卡开出前的残留清理）对它退避，见 ddlHover.closeIdleDetachedTips
    dom.dataset.interacted = "1";
    dom.classList.add("qn-ddl-detached");
    dom.style.left = `${Math.round(rect.left)}px`;
    dom.style.top = `${Math.round(rect.top)}px`;
    dom.style.width = `${Math.round(rect.width)}px`;
    // 0.38 用户反馈「点击后弹窗为什么要变化，直接用悬浮时的弹窗不行吗」：
    // 高度一并钉死，点击前后弹窗尺寸位置完全一致
    dom.style.height = `${Math.round(rect.height)}px`;
    document.body.appendChild(dom);
    restoreScroll();
    // 0.37.1 用户反馈「点击弹窗编辑后弹窗被截断（超出屏幕底）」：原 top 贴近
    // 屏幕底时出屏，按脱管后的真实尺寸夹回视口（尺寸钉死后通常已不动，兜底）
    const grown = dom.getBoundingClientRect();
    if (grown.bottom > window.innerHeight - 8) {
      dom.style.top = `${Math.max(8, Math.round(window.innerHeight - grown.height - 8))}px`;
    }
    if (grown.right > window.innerWidth - 8) {
      dom.style.left = `${Math.max(8, Math.round(window.innerWidth - grown.width - 8))}px`;
    }
    // 焦点补偿：脱管前焦点在弹窗内（textarea/search）就重打回去
    if (focused === input || focused === search) {
      (focused as HTMLElement).focus();
      restoreScroll();
    }
    requestAnimationFrame(restoreScroll);
  };

  // 弹窗内任何点击先脱管（0.38.1：点按钮/chips/搜索框打字时弹窗被 CM 收走的
  // 统一根因）。捕获阶段在所有子元素监听前跑；textarea/search 的 focus→脱管
  // 保留（键盘导航进弹窗时没有 mousedown）。走到这里必然是可编辑形态
  // （只读形态在上面 !onSave 分支已提前 return），无需再判
  dom.addEventListener("mousedown", () => detachToBody(), true);

  input.addEventListener("focus", () => {
    // CM tooltip 生命周期（鼠标移出编辑器即收）会连输入一起销毁弹窗——
    // 一进编辑就脱管成 body 固定浮层，CM 后续的收起只作用于空壳。
    // 注意：Chromium 把「已聚焦节点 reparent」当失焦处理（blur 掉再不回来），
    // 所以脱管后必须把焦点重打回去；重入本监听时 detached 已置位
    if (!dom.dataset.detached) {
      detachToBody();
      if (dom.dataset.detached) return;
    }
    syncEditing();
  });
  // 搜索框聚焦同样脱管（0.38 用户反馈）：打字的 keydown 会触发 CM 收卡
  search?.addEventListener("focus", () => {
    detachToBody();
  });
  input.addEventListener("blur", syncEditing);
  input.addEventListener("compositionstart", () => {
    input.dataset.composing = "1";
    syncEditing();
  });
  input.addEventListener("compositionend", () => {
    input.dataset.composing = "0";
    syncEditing();
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void submit();
    }
    // Esc 不再关弹窗（0.34.2：鼠标一离开弹窗本来就会收起，Esc 留给打字者取消焦点）
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      input.blur();
    }
  });
  // 别让点击冒泡到编辑器/document 层的隐藏逻辑（单元格悬浮的 mousedown 捕获）
  input.addEventListener("mousedown", (event) => event.stopPropagation());

  const submit = async () => {
    // 与收录弹窗同一套校验：改完的文本里必须还能认出这条语句
    const edited = input.value.trim();
    const found =
      lang === "java"
        ? parseClassLibrary(edited).get(table)
        : parseDdlTables(edited).get(table.toLowerCase());
    // 校验只认「还能识别出这条语句」：编辑框里是裸语句，没有 `## 项目` 段落，
    // 按 project 匹配会对具名段落里的条目永远失败（0.39 修正——连同标签行也
    // 不在编辑框里；落盘仍写回原段落，标签行在语句上方、替换区不碰它）
    const statement = found?.[found.length - 1]?.ddl;
    if (!statement) {
      message.className = "qn-ddl-tip-message is-error";
      message.textContent =
        lang === "java"
          ? "没有识别到这个类的定义（class/interface/enum/record）"
          : "没有识别到这张表的 CREATE TABLE 语句";
      return;
    }
    saveBtn!.disabled = true;
    saveBtn!.textContent = "保存中…";
    try {
      // 0.39.38：保存按**当前下拉条目**的 occurrence 精确落盘（同名多份时此前
      // 永远改到最后一份）；标签只在用户动过时提交（null=元数据块原样保留）。
      // occurrence 来自解析层（per 项目段落内的同名序号），与 locateDdlEntry 同口径
      const tagsArg = draftTags.has(current) ? [...tagsOf(current)] : null;
      const occurrence = entries[current].occurrence ?? current;
      const ok = await onSave(table, statement, entries[current].project, occurrence, tagsArg);
      message.className = "qn-ddl-tip-message";
      message.textContent = ok;
      entries[current] = {
        project: entries[current].project,
        tags: tagsArg ?? entries[current].tags,
        time: entries[current].time,
        ddl: statement,
        occurrence: entries[current].occurrence,
      };
      render();
    } catch (e) {
      message.className = "qn-ddl-tip-message is-error";
      message.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      saveBtn!.disabled = false;
      saveBtn!.textContent = "保存";
    }
  };

  body.append(hl, input);
  if (lang === "sql") {
    // 0.40.29（01-01 需求「ddl 这个结构表添加编辑功能」）：结构视图可编辑——
    // 改列名/类型/可空/默认值/注释、增删列、切换主键；改动经 applyDdlColumnDiff
    // 写回 textarea 的 DDL 文本，点「保存」落盘（与 DDL 视图同一条保存通道）
    const cv = buildColumnView(() => input.value, {
      editable: true,
      detach: detachToBody,
      onApply: (nextDdl) => {
        input.value = nextDdl;
        computeHits();
        refreshHl();
        syncHitInfo();
      },
      notify: (text, isError) => {
        message.className = `qn-ddl-tip-message${isError ? " is-error" : ""}`;
        message.textContent = text;
      },
    });
    colView = cv;
    cv.el.style.display = "none";
    body.appendChild(cv.el);
    bodyDdlEls.push(hl, input);
    headDdlEls.push(search!, ...navBtns);
    applyView = () => {
      const cols = view === "cols";
      for (const el of bodyDdlEls) el.style.display = cols ? "none" : "";
      if (colView) colView.el.style.display = cols ? "" : "none";
      for (const el of headDdlEls) el.style.display = cols ? "none" : "";
      if (cols) {
        hitsInfo.style.display = "none";
        colView?.refresh();
      } else {
        syncHitInfo();
      }
    };
    applyView();
  }
  dom.append(head, body);
  return dom;
}

// ---------------------------------------------------------------- 表结构视图（0.40.23 / 可编辑 0.40.29）

/** 主键列名前的钥匙图标（常量 SVG，不含任何用户输入）。 */
const PK_ICON_SVG =
  '<svg class="qn-ddl-pk-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="4.5" cy="8.5" r="3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M7.5 8.5h7M11.6 8.5v2.4M14 8.5v1.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

/** 非主键行的幽灵钥匙图标（可点击设为主键；刻意不带 qn-ddl-pk-icon 类，主键标记靠它区分）。 */
const PK_GHOST_SVG =
  '<svg class="qn-ddl-pk-ghost" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="4.5" cy="8.5" r="3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M7.5 8.5h7M11.6 8.5v2.4M14 8.5v1.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

type ColumnSortKey = "name" | "type" | "nullable" | "defaultValue" | "comment";
type ColumnEditField = "name" | "type" | "defaultValue" | "comment";

interface ColumnViewOptions {
  /** 可编辑（有保存通道时才开）：单元格点击编辑 / 增删列 / 切换主键。 */
  editable?: boolean;
  /** 结构编辑产生的新 DDL（调用方写回 textarea / 刷新着色）。 */
  onApply?: (nextDdl: string) => void;
  /** 弹窗顶部消息提示（error=true 显示错误色）。 */
  notify?: (text: string, error?: boolean) => void;
  /** 点击单元格进入编辑前把弹窗脱管钉死（防 CM 收卡；真实点击由根 mousedown 捕获兜底，合成点击也走这里）。 */
  detach?: () => void;
}

interface ColumnView {
  el: HTMLElement;
  /** 重新解析当前 DDL 并重绘（保留搜索词与排序状态）。 */
  refresh: () => void;
}

/**
 * dbx 风格表结构表格（0.40.23）：搜索字段/注释 + 列清单（# / 列名 / 类型 /
 * 可空 / 默认值 / 注释）；主键列名前带钥匙图标，点击表头切换升/降序。
 * 数据源是 getDdl()（编辑态拿 textarea 当前值，只读态拿条目原文）。
 * 表格内容全部走 textContent（DDL 是用户文本，绝不拼 HTML）。
 *
 * 0.40.29（01-01 需求「ddl 这个结构表添加编辑功能」）：传 options.editable +
 * options.onApply 后表格可编辑——点击列名/类型/默认值/注释单元格就地编辑
 * （Enter/失焦提交、Esc 取消），点击可空切换 YES/NO，点击钥匙切主键（幽灵钥匙
 * 也可点），行尾 ✕ 删除列，工具条「＋ 添加列」在表末追加新列；每次改动经
 * ddlEdit.applyDdlColumnDiff 外科手术式写回 DDL 文本（调用方再走原来的「保存」落盘）。
 */
function buildColumnView(getDdl: () => string, options?: ColumnViewOptions): ColumnView {
  const editable = !!options?.editable && !!options?.onApply;
  const el = document.createElement("div");
  el.className = `qn-ddl-tip-cols${editable ? " is-editable" : ""}`;
  const bar = document.createElement("div");
  bar.className = "qn-ddl-tip-colbar";
  const search = document.createElement("input");
  search.type = "text";
  search.className = "qn-ddl-tip-colsearch";
  search.spellcheck = false;
  search.placeholder = "搜索字段/注释…";
  search.addEventListener("mousedown", (event) => event.stopPropagation());
  search.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      search.value = "";
      render();
    }
  });
  const count = document.createElement("span");
  count.className = "qn-ddl-tip-colcount";
  bar.append(search, count);
  const wrap = document.createElement("div");
  wrap.className = "qn-ddl-tip-colwrap";
  const table = document.createElement("table");
  table.className = "qn-ddl-tip-coltable";
  wrap.appendChild(table);
  const empty = document.createElement("div");
  empty.className = "qn-ddl-tip-colempty";
  empty.textContent = "没有解析到表结构（需要有 CREATE TABLE 列定义）";
  el.append(bar, wrap, empty);

  let rows: DdlColumn[] = [];
  let sort: { key: ColumnSortKey; dir: 1 | -1 } | null = null;
  let rowEls = new Map<string, HTMLTableRowElement>();
  let editToken = 0;

  const headers: { key: ColumnSortKey | null; label: string; cls?: string }[] = [
    { key: null, label: "#", cls: "qn-ddl-col-idx" },
    { key: "name", label: "列名" },
    { key: "type", label: "类型" },
    { key: "nullable", label: "可空" },
    { key: "defaultValue", label: "默认值" },
    { key: "comment", label: "注释" },
  ];
  if (editable) headers.push({ key: null, label: "操作", cls: "qn-ddl-col-act" });

  const sortValue = (col: DdlColumn, key: ColumnSortKey): string => {
    switch (key) {
      case "name":
        return col.name.toLowerCase();
      case "type":
        return col.type.toLowerCase();
      case "nullable":
        return col.nullable ? "yes" : "no";
      case "defaultValue":
        return (col.defaultValue ?? "").toLowerCase();
      case "comment":
        return (col.comment ?? "").toLowerCase();
    }
  };

  const cell = (text: string, cls: string): HTMLTableCellElement => {
    const td = document.createElement("td");
    td.className = cls;
    td.textContent = text;
    return td;
  };

  const notify = (text: string, error = false): void => {
    options?.notify?.(text, error);
  };

  /** 把 nextRows 差异写回 DDL 并重绘；失败保持原样并提示。 */
  const applyStructure = (before: DdlColumn[], after: DdlColumn[], okMessage: string): boolean => {
    if (!options?.onApply) return false;
    const next = applyDdlColumnDiff(getDdl(), before, after);
    if (next === null) {
      notify("没有识别到 CREATE TABLE 语句，无法修改结构", true);
      render();
      return false;
    }
    options.onApply(next);
    rows = parseDdlColumns(getDdl());
    if (rows.length === 0) sort = null;
    render();
    notify(okMessage, false);
    return true;
  };

  const commitCellEdit = (field: ColumnEditField, rowIndex: number, raw: string): void => {
    const col = rows[rowIndex];
    if (!col) {
      render();
      return;
    }
    const trimmed = raw.trim();
    if (field === "name") {
      let value = trimmed;
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("`") && value.endsWith("`")) ||
        (value.startsWith("[") && value.endsWith("]"))
      ) {
        value = value.slice(1, -1).trim();
      }
      if (!value) {
        notify("列名不能为空", true);
        render();
        return;
      }
      if (/[\s,;'"`()[\]]/.test(value)) {
        notify("列名不能包含空白或标点", true);
        render();
        return;
      }
      if (rows.some((c, i) => i !== rowIndex && c.name.toLowerCase() === value.toLowerCase())) {
        notify(`列名 ${value} 已存在`, true);
        render();
        return;
      }
      if (value === col.name) {
        render();
        return;
      }
      applyStructure(
        rows,
        rows.map((c, i) => (i === rowIndex ? { ...c, name: value } : c)),
        `已改名为 ${value}，点击「保存」生效`,
      );
      return;
    }
    if (field === "type") {
      if (!trimmed) {
        notify("类型不能为空", true);
        render();
        return;
      }
      if (trimmed === col.type) {
        render();
        return;
      }
      applyStructure(
        rows,
        rows.map((c, i) => (i === rowIndex ? { ...c, type: trimmed } : c)),
        "已修改类型，点击「保存」生效",
      );
      return;
    }
    if (field === "defaultValue") {
      const value = trimmed ? trimmed : null;
      if (value === (col.defaultValue ?? null)) {
        render();
        return;
      }
      applyStructure(
        rows,
        rows.map((c, i) => (i === rowIndex ? { ...c, defaultValue: value } : c)),
        "已修改默认值，点击「保存」生效",
      );
      return;
    }
    // comment
    const value = trimmed ? trimmed : null;
    if (value === (col.comment ?? null)) {
      render();
      return;
    }
    applyStructure(
      rows,
      rows.map((c, i) => (i === rowIndex ? { ...c, comment: value } : c)),
      value === null ? "已删除注释，点击「保存」生效" : "已修改注释，点击「保存」生效",
    );
  };

  const toggleNullable = (rowIndex: number): void => {
    const col = rows[rowIndex];
    if (!col) return;
    if (col.primaryKey) {
      notify("主键列不可为空，请先取消主键", true);
      return;
    }
    applyStructure(
      rows,
      rows.map((c, i) => (i === rowIndex ? { ...c, nullable: !c.nullable } : c)),
      `已设为${col.nullable ? " NOT NULL" : "可空"}，点击「保存」生效`,
    );
  };

  const togglePk = (rowIndex: number): void => {
    const col = rows[rowIndex];
    if (!col) return;
    const turningOn = !col.primaryKey;
    applyStructure(
      rows,
      rows.map((c, i) => (i === rowIndex ? { ...c, primaryKey: turningOn } : c)),
      turningOn ? `已将 ${col.name} 设为主键，点击「保存」生效` : `已取消 ${col.name} 的主键，点击「保存」生效`,
    );
  };

  const deleteColumn = (rowIndex: number): void => {
    const col = rows[rowIndex];
    if (!col) return;
    if (rows.length <= 1) {
      notify("表至少需要保留一列", true);
      return;
    }
    applyStructure(
      rows,
      rows.filter((_, i) => i !== rowIndex),
      `已删除列 ${col.name}，点击「保存」生效`,
    );
  };

  const startCellEdit = (td: HTMLTableCellElement, rowIndex: number, field: ColumnEditField): void => {
    if (!editable) return;
    const col = rows[rowIndex];
    if (!col) return;
    if (td.querySelector(".qn-ddl-col-edit")) return;
    options?.detach?.();
    const token = ++editToken;
    const initial =
      field === "name"
        ? col.name
        : field === "type"
          ? col.type
          : field === "defaultValue"
            ? (col.defaultValue ?? "")
            : (col.comment ?? "");
    td.textContent = "";
    td.classList.add("is-editing");
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "qn-ddl-col-edit";
    inp.spellcheck = false;
    inp.value = initial;
    inp.placeholder =
      field === "name" ? "列名" : field === "type" ? "类型" : field === "defaultValue" ? "无默认值" : "无注释";
    let done = false;
    const finish = (commit: boolean): void => {
      if (done || token !== editToken) return;
      done = true;
      if (commit) commitCellEdit(field, rowIndex, inp.value);
      else render();
    };
    inp.addEventListener("mousedown", (event) => event.stopPropagation());
    inp.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
    inp.addEventListener("blur", () => finish(true));
    td.appendChild(inp);
    inp.focus();
    inp.select();
  };

  const addColumn = (): void => {
    const col = suggestNewDdlColumn(getDdl(), rows);
    const before = rows;
    const after = [...rows, col];
    if (!applyStructure(before, after, `已添加列 ${col.name}，点击「保存」生效`)) return;
    const tr = rowEls.get(col.name);
    const td = tr?.querySelector<HTMLTableCellElement>("td.qn-ddl-col-nametd");
    const index = rows.findIndex((c) => c.name === col.name);
    if (td && index >= 0) startCellEdit(td, index, "name");
  };

  if (editable) {
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "qn-ddl-col-add";
    addBtn.textContent = "＋ 添加列";
    addBtn.title = "在表末尾添加一列";
    addBtn.addEventListener("mousedown", (event) => event.stopPropagation());
    addBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      addColumn();
    });
    bar.appendChild(addBtn);
  }

  function render(): void {
    editToken += 1;
    rowEls = new Map();
    const query = search.value.trim().toLowerCase();
    const filtered = query
      ? rows.filter((col) =>
          [col.name, col.type, col.defaultValue ?? "", col.comment ?? ""].some((value) =>
            value.toLowerCase().includes(query),
          ),
        )
      : rows;
    let shown = filtered;
    if (sort) {
      const { key, dir } = sort;
      shown = [...filtered].sort((a, b) => {
        const av = sortValue(a, key);
        const bv = sortValue(b, key);
        return av < bv ? -dir : av > bv ? dir : 0;
      });
    }
    el.classList.toggle("is-empty", rows.length === 0);
    count.textContent = query ? `${shown.length} / ${rows.length} 个字段` : `${rows.length} 个字段`;
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const header of headers) {
      const th = document.createElement("th");
      if (!header.key) {
        th.textContent = header.label;
        th.className = header.cls ?? "qn-ddl-col-idx";
      } else {
        const key = header.key;
        th.className = "is-sortable";
        th.textContent = header.label;
        const arrow = document.createElement("span");
        arrow.className = "qn-ddl-col-arrow";
        if (sort?.key === key) arrow.textContent = sort.dir === 1 ? "↑" : "↓";
        th.appendChild(arrow);
        th.title = "点击排序";
        th.addEventListener("mousedown", (event) => event.stopPropagation());
        th.addEventListener("click", (event) => {
          event.stopPropagation();
          if (sort?.key === key) {
            sort = sort.dir === 1 ? { key, dir: -1 } : null;
          } else {
            sort = { key, dir: 1 };
          }
          render();
        });
      }
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    const tbody = document.createElement("tbody");
    if (rows.length > 0 && shown.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = headers.length;
      td.className = "qn-ddl-col-emptyrow";
      td.textContent = "没有匹配的字段";
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    shown.forEach((col, index) => {
      const rowIndex = rows.indexOf(col);
      const tr = document.createElement("tr");
      if (col.primaryKey) tr.classList.add("is-pk");
      tr.dataset.colName = col.name;
      rowEls.set(col.name, tr);
      tr.appendChild(cell(String(index + 1), "qn-ddl-col-idx"));
      // 列名单元格（主键钥匙 + 列名；可编辑时点击列名就地改名）
      const nameTd = document.createElement("td");
      nameTd.className = "qn-ddl-col-nametd";
      const nameWrap = document.createElement("span");
      nameWrap.className = `qn-ddl-col-name${col.primaryKey ? " is-pk" : ""}`;
      if (editable) {
        const pkBtn = document.createElement("button");
        pkBtn.type = "button";
        pkBtn.className = `qn-ddl-pk-wrap qn-ddl-pk-btn${col.primaryKey ? "" : " is-off"}`;
        pkBtn.title = col.primaryKey ? "点击取消主键" : "点击设为主键";
        // 仅常量 SVG（不含用户输入）
        pkBtn.innerHTML = col.primaryKey ? PK_ICON_SVG : PK_GHOST_SVG;
        pkBtn.addEventListener("mousedown", (event) => event.stopPropagation());
        pkBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          togglePk(rowIndex);
        });
        nameWrap.appendChild(pkBtn);
      } else if (col.primaryKey) {
        const icon = document.createElement("span");
        icon.className = "qn-ddl-pk-wrap";
        icon.title = "主键";
        icon.innerHTML = PK_ICON_SVG;
        nameWrap.appendChild(icon);
      }
      const nameText = document.createElement("span");
      nameText.className = `qn-ddl-col-name-text${editable ? " is-editable" : ""}`;
      nameText.textContent = col.name;
      if (editable) {
        nameText.title = "双击编辑列名";
        nameText.addEventListener("mousedown", (event) => event.stopPropagation());
        nameTd.addEventListener("dblclick", (event) => {
          if ((event.target as HTMLElement).closest(".qn-ddl-pk-btn")) return;
          event.stopPropagation();
          startCellEdit(nameTd, rowIndex, "name");
        });
      }
      nameWrap.appendChild(nameText);
      nameTd.appendChild(nameWrap);
      nameTd.title = col.name;
      tr.appendChild(nameTd);
      // 类型
      const typeTd = cell(col.type, "qn-ddl-col-type");
      if (editable) {
        typeTd.classList.add("is-editable");
        typeTd.title = "双击编辑类型";
        typeTd.addEventListener("mousedown", (event) => event.stopPropagation());
        typeTd.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          startCellEdit(typeTd, rowIndex, "type");
        });
      }
      tr.appendChild(typeTd);
      // 可空
      if (editable) {
        const nullTd = document.createElement("td");
        nullTd.className = "qn-ddl-col-null";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `qn-ddl-col-nullbtn${col.primaryKey ? " is-locked" : ""}`;
        btn.textContent = col.nullable ? "YES" : "NO";
        btn.title = col.primaryKey
          ? "主键列不可为空，请先取消主键"
          : col.nullable
            ? "双击设为 NOT NULL"
            : "双击设为可空";
        if (col.primaryKey) btn.disabled = true;
        btn.addEventListener("mousedown", (event) => event.stopPropagation());
        btn.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          toggleNullable(rowIndex);
        });
        nullTd.appendChild(btn);
        tr.appendChild(nullTd);
      } else {
        tr.appendChild(cell(col.nullable ? "YES" : "NO", "qn-ddl-col-null"));
      }
      // 默认值
      const def = cell(col.defaultValue ?? "–", "qn-ddl-col-default");
      if (col.defaultValue) def.title = col.defaultValue;
      if (editable) {
        def.classList.add("is-editable");
        def.title = col.defaultValue ? `${col.defaultValue}（双击编辑）` : "双击设置默认值";
        def.addEventListener("mousedown", (event) => event.stopPropagation());
        def.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          startCellEdit(def, rowIndex, "defaultValue");
        });
      }
      tr.appendChild(def);
      // 注释
      const cmt = cell(col.comment ?? "", "qn-ddl-col-comment");
      if (col.comment) cmt.title = col.comment;
      if (editable) {
        cmt.classList.add("is-editable");
        cmt.title = col.comment ? `${col.comment}（双击编辑）` : "双击添加注释";
        cmt.addEventListener("mousedown", (event) => event.stopPropagation());
        cmt.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          startCellEdit(cmt, rowIndex, "comment");
        });
      }
      tr.appendChild(cmt);
      // 操作（删除列）
      if (editable) {
        const actTd = document.createElement("td");
        actTd.className = "qn-ddl-col-act";
        const del = document.createElement("button");
        del.type = "button";
        del.className = "qn-ddl-col-del";
        del.textContent = "✕";
        del.title = `删除列 ${col.name}`;
        del.addEventListener("mousedown", (event) => event.stopPropagation());
        del.addEventListener("click", (event) => {
          event.stopPropagation();
          deleteColumn(rowIndex);
        });
        actTd.appendChild(del);
        tr.appendChild(actTd);
      }
      tbody.appendChild(tr);
    });
    table.replaceChildren(thead, tbody);
  }

  search.addEventListener("input", () => render());

  return {
    el,
    refresh: () => {
      rows = parseDdlColumns(getDdl());
      if (rows.length === 0) sort = null;
      render();
    },
  };
}

/** token 类名 → CSS 类。 */
const CLS: Record<string, string> = {
  kw: "qn-sql-kw",
  str: "qn-sql-str",
  id: "qn-sql-id",
  num: "qn-sql-num",
  cmt: "qn-sql-cmt",
};

/**
 * 把弹窗体滚动到 anchor（触发单元格文本：列名/表名）所在的行并居中。
 * 必须在弹窗插入文档后调用（要量 clientHeight）。语句不足一屏时 clamp 到 0，
 * 自然保持从头展示（0.34.6 用户反馈「内容少就不用强制居中」）。
 * anchor 找不到对应行（列名被改名/文本不符）就退回顶部。
 */
export function revealDdlLine(tip: HTMLElement, anchor: string): void {
  const input = tip.querySelector<HTMLTextAreaElement>(".qn-ddl-tip-input");
  if (!input) return;
  input.scrollTop = 0;
  const word = anchor.trim();
  if (!word) return;
  const lines = input.value.split("\n");
  // 先找带反引号的精确列名（DDL 惯例 `col`），找不到再退化成裸词
  let hit = lines.findIndex((line) => line.includes(`\`${word}\``));
  if (hit < 0) hit = lines.findIndex((line) => new RegExp(`\\b${escapeRegExp(word)}`).test(line));
  if (hit < 0) return;
  // 行高从实际排版反推（scrollHeight 含 padding，去掉）：比解析 lineHeight 字符串稳
  const style = window.getComputedStyle(input);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const lineH = (input.scrollHeight - padY) / Math.max(1, lines.length);
  const target = hit * lineH - (input.clientHeight - lineH) / 2;
  input.scrollTop = Math.max(0, Math.min(target, input.scrollHeight - input.clientHeight));
  input.scrollLeft = 0;
  // 同步着色垫底层的滚动（textarea scroll 事件没触发，手动对齐一次）
  const hl = tip.querySelector<HTMLElement>(".qn-ddl-tip-hl");
  if (hl) {
    hl.scrollTop = input.scrollTop;
    hl.scrollLeft = input.scrollLeft;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** pos 之前的换行数（= 0 基行号；CRLF 也按一个换行算）。 */
function newlineCountBefore(text: string, pos: number): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) count += 1;
  return count;
}

/** 按位置穿插普通文本节点铺满整段代码（不拼 HTML 字符串，全 textContent）。
    先清空目标——着色层随每次输入全量重铺（单条语句数 KB，开销可忽略）。
    hits（0.38 弹窗内容搜索）：把这些范围垫上 .qn-sql-hit 高亮底——渲染按
    「token 边界 ∪ 命中边界」切格，同一格内 token 色 + 命中底可叠加（命中范围
    外层 span 套住内层 token span）。 */
function renderCodeHighlighted(
  target: HTMLElement,
  code: string,
  lang: TipLang,
  hits: Hit[] = [],
): void {
  const tokens = lang === "java" ? tokenizeJava(code) : tokenizeSql(code);
  target.textContent = "";
  // 切格：所有 token 边界与命中边界都是候选断点
  const cuts = new Set<number>([0, code.length]);
  for (const token of tokens) {
    cuts.add(token.from);
    cuts.add(token.from + token.text.length);
  }
  for (const hit of hits) {
    cuts.add(hit.from);
    cuts.add(hit.to);
  }
  const points = [...cuts].filter((at) => at >= 0 && at <= code.length).sort((a, b) => a - b);
  const tokenAt = (from: number, to: number) =>
    tokens.find((token) => token.from <= from && token.from + token.text.length >= to);
  const hitAt = (from: number) => hits.some((hit) => from >= hit.from && from < hit.to);
  let key: string | null = null;
  let span: HTMLElement | null = null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i];
    const to = points[i + 1];
    if (to <= from) continue;
    const token = tokenAt(from, to);
    const cls = token ? CLS[token.cls] : "";
    const inHit = hitAt(from);
    const nextKey = `${cls}|${inHit}`;
    if (nextKey !== key || !span) {
      key = nextKey;
      span = document.createElement("span");
      if (cls) span.className = cls;
      if (inHit) span.className = `${span.className} qn-sql-hit`.trim();
      target.appendChild(span);
    }
    span.appendChild(document.createTextNode(code.slice(from, to)));
  }
}
