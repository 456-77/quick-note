/**
 * AI agent 的共享契约层（P1）。
 *
 * 工具定义放在 tools.json，而不是在 TS 里写死：后续 Rust agent（rig）会用
 * `include_str!` 读同一份 JSON，两个引擎共享同一套工具语义。这里只放类型与
 * 运行时接口，不依赖 React / CodeMirror。
 */

import catalog from "./tools.json";

export type ToolOwner = "rust" | "ts";
export type ToolSideEffect = "read" | "write" | "navigate";
export type ToolConfirmMode = "never" | "always" | "session";

/** JSON Schema（OpenAI tools 的 parameters 字段）。 */
export type ToolParameters = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  /** rust = 纯仓库读（未来 rig 直接调 Rust）；ts = 编辑器/写盘（走前端网关）。 */
  owner: ToolOwner;
  sideEffect: ToolSideEffect;
  confirm: ToolConfirmMode;
  /** 工具返回给模型的正文上限（字符）。 */
  maxOutputChars: number;
  timeoutMs: number;
  parameters: ToolParameters;
}

export const TOOL_CATALOG_VERSION = (catalog as { version?: number }).version ?? 0;
export const TOOL_DEFS = (catalog as { tools: ToolDef[] }).tools;

/** 当前编辑器上下文（模型通过 get_current_context 读取，App 侧生成）。 */
export interface AgentContext {
  vaultName: string;
  currentPath: string | null;
  /** 当前选区（焦点窗格）；没有返回 null。 */
  selection: { text: string; label: string } | null;
  /** 打开中的标签（相对路径）。 */
  openTabs: string[];
  /** 当前笔记的标签。 */
  currentTags: string[];
  /**
   * agent 长期记忆正文（0.39.47）：engine 每次运行前从记忆文件读取并截断；
   * 为空/null 时不注入。
   */
  memory?: string | null;
}

/**
 * 一次文件变更（0.39.61，12-14 用户需求「agent 修改文件不要备份，太占空间了。
 * 参考 zcode，列出哪部分修改了」）：本轮 agent 改了哪些文件、各多少行。
 *
 * 刻意**不做文件备份**（ZCode 那种为撤销存副本的做法占磁盘）：编辑器工具
 * （insert_at_cursor / replace_selection / append_to_note / create_note）在
 * 执行时直接给出精确行数；run_command 用「执行前后文件列表快照（大小+mtime）」
 * 对比找出被改的文件，行数不可得（approximate），UI 显示「已修改」。
 */
export interface FileChange {
  /** 仓库相对路径。 */
  path: string;
  kind: "create" | "modify" | "delete";
  /** 新增/删除行数（仅编辑器工具可精确统计）。 */
  added?: number;
  removed?: number;
  /** 行数不可得（快照对比出来的变更）：UI 显示「已修改 / 新建 / 删除」。 */
  approximate?: boolean;
}

/** 文件快照条目（run_command 变更检测用；只记元数据，不读内容、不备份）。 */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export interface ToolResult {
  ok: boolean;
  /** 一行摘要：UI 卡片标题下显示，也写进工具结果给模型看。 */
  summary: string;
  /** 详细正文（已按 maxOutputChars 截断）。 */
  data?: string;
  path?: string;
  error?: string;
  /** 本次工具调用造成的文件变更（0.39.61）：engine 汇总成一轮的 changes。 */
  fileChanges?: FileChange[];
}

/** 编辑器操作的返回值（App 侧实现）。 */
export interface EditorEditResult {
  ok: boolean;
  message: string;
  path: string | null;
  /** 本次插入/替换的行数（0.39.61 变更汇总：精确值，无需读盘对比）。 */
  added?: number;
  removed?: number;
}

export interface ConfirmRequest {
  id: string;
  tool: string;
  /** JSON 字符串（原样展示给用户）。 */
  args: string;
  /** 人类可读的一行摘要。 */
  summary: string;
}

/** 确认结果：拒绝时可带修改意见，模型会把它当作工具结果并重试。 */
export interface ConfirmDecision {
  approved: boolean;
  feedback?: string;
}

/**
 * 业务领域工具（0.40.9）：语句库 / 工时记录 / 标签 / 单词本 / 待办。
 * App 侧把这些能力包成运行时回调挂到 ToolRuntime.domains，执行器只做
 * 参数校验、定位与格式化，真正的读写在 App 里复用现有落盘通道。
 */
export type AgentLibraryKind = "ddl" | "java";

export interface AgentLibraryEntry {
  kind: AgentLibraryKind;
  /** 库键：DDL=裸表名小写，Java=类名。 */
  key: string;
  /** 显示名（DDL=语句里的表名，可能带 schema；Java=类名）。 */
  name: string;
  project: string;
  /** 同名条目在（kind, key, project）内的 0 基序号，编辑/删除定位用。 */
  occurrence: number;
  tags: string[];
  time?: string;
  comment?: string | null;
  ddl: string;
}

export interface AgentWorklogItem {
  hours: number | null;
  /** 条目正文（不含开头的 `N：` 工时前缀，换行存成 `<br>`）。 */
  content: string;
}

export interface AgentWorklogDay {
  date: string;
  hours: number | null;
  items: AgentWorklogItem[];
}

export interface AgentTagInfo {
  name: string;
  notes: string[];
}

export interface AgentVocabEntry {
  word: string;
  meaning: string;
  note: string;
  phonetic: string;
  meta: string;
  learned: boolean;
}

export interface AgentTodoRow {
  /** 原始数组下标（勾选/改文字/删除必须回传它）。 */
  index: number;
  id: string;
  text: string;
  done: boolean;
}

export interface AgentDomainRuntime {
  library: {
    list: () => Promise<AgentLibraryEntry[]>;
    add: (input: { text: string; tags: string[]; mode: "replace" | "append" }) => Promise<string>;
    update: (input: { target: AgentLibraryEntry; text?: string; tags?: string[] }) => Promise<string>;
    remove: (target: AgentLibraryEntry) => Promise<string>;
  };
  worklog: {
    read: () => Promise<{ path: string; exists: boolean; days: AgentWorklogDay[] }>;
    saveDays: (days: AgentWorklogDay[]) => Promise<{ message: string; path: string }>;
  };
  tags: {
    list: () => Promise<AgentTagInfo[]>;
    get: (path: string) => Promise<{ path: string; tags: string[] }>;
    edit: (input: {
      path: string;
      add: string[];
      remove: string[];
    }) => Promise<{ message: string; path: string; tags: string[] }>;
  };
  vocab: {
    list: () => Promise<AgentVocabEntry[]>;
    add: (input: {
      word: string;
      meaning?: string;
      note?: string;
      phonetic?: string;
    }) => Promise<{ message: string; added: boolean; word: string }>;
    update: (input: {
      word: string;
      meaning?: string;
      note?: string;
      phonetic?: string;
      learned?: boolean;
    }) => Promise<{ message: string; word: string }>;
    remove: (input: { word: string }) => Promise<{ message: string; word: string }>;
  };
  todos: {
    list: (input: { date?: string; allOpen: boolean; includeDone: boolean }) => Promise<{
      today: string;
      date: string;
      items: AgentTodoRow[];
      groups?: Array<{ date: string; items: AgentTodoRow[] }>;
    }>;
    add: (input: { text: string; date?: string }) => Promise<{ message: string; date: string }>;
    update: (input: {
      date?: string;
      index: number;
      text?: string;
      done?: boolean;
    }) => Promise<{ message: string; date: string }>;
    remove: (input: { date?: string; index: number }) => Promise<{ message: string; date: string }>;
  };
}

/**
 * 会话里出现过的聊天附件（0.40.10 `save_attachment` 工具用）。
 * `ref` 指向应用配置目录里的内容缓存（`attachmentStore.ts`）。
 */
export interface AgentChatAttachment {
  name: string;
  mime: string;
  size: number;
  kind: "image" | "text" | "binary";
  ref?: string;
}

/** 工具执行器需要的宿主能力；App 组装，执行器只读调用。 */
export interface ToolRuntime {
  vault: string | null;
  vaultName: string;
  currentPath: string | null;
  /** 业务领域工具运行时（0.40.9）；旧调用方不传时领域工具返回未接入错误。 */
  domains?: Partial<AgentDomainRuntime>;
  /**
   * 本对话里用户发送过的聊天附件（0.40.10 save_attachment 用；按发送顺序，
   * 最近的在最后——不传时工具返回「当前对话没有可保存的附件」）。
   */
  chatAttachments?: AgentChatAttachment[];
  /** 默认附件目录（库内配置 pastedImageFolder；省略时用 attachments）。 */
  attachmentFolder?: string;
  /**
   * 周记素材通道（read_week_diaries 工具，0.39.46）：给「周一日期」
   * （YYYY-MM-DD）返回周标识、该周日记路径与周记文件路径；正文读取复用
   * read_note 通道，不在这里再开一份读盘。
   */
  weekInfo?: (mondayISO: string) => { weekKey: string; dailyPaths: string[]; weeklyPath: string };
  getContext: () => AgentContext;
  isOpenPath: (path: string) => boolean;
  openNote: (path: string) => void;
  editorInsert: (text: string) => EditorEditResult;
  editorReplaceSelection: (text: string) => EditorEditResult;
  editorAppend: (path: string, text: string) => EditorEditResult;
  /**
   * 仓库文件快照（0.39.61 变更汇总用）：run_command 执行前后各取一次，
   * 只含路径/大小/mtime（**不读内容、不做备份**——用户明确不要占空间）。
   */
  listVaultFiles?: () => Promise<Array<{ path: string; size: number; mtimeMs: number }>>;
  confirm: (request: ConfirmRequest) => Promise<ConfirmDecision>;
  isAllowedForSession: (tool: string) => boolean;
  allowForSession: (tool: string) => void;
}

/** 归一化后的 agent 事件：UI 只认这一套，不认 xsAI / rig 的原始事件。 */
export type AgentEvent =
  | { type: "text.delta"; delta: string }
  | { type: "text.done"; text: string }
  | { type: "reasoning.delta"; delta: string }
  | { type: "tool.start"; id: string; name: string }
  | { type: "tool.args"; id: string; delta: string }
  | { type: "tool.call"; id: string; name: string; args: string }
  | { type: "tool.wait"; id: string }
  | { type: "tool.confirm"; id: string; approved: boolean }
  | { type: "tool.result"; id: string; name: string; ok: boolean; result: string }
  | { type: "step.done"; usage?: { inputTokens: number; outputTokens: number; totalTokens: number } }
  | { type: "error"; message: string }
  /** changes：本轮改动的文件汇总（0.39.61；UI 渲染「N 个文件已更改」卡片）。 */
  | { type: "done"; text: string; changes?: FileChange[] };
