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

/** 工具执行器需要的宿主能力；App 组装，执行器只读调用。 */
export interface ToolRuntime {
  vault: string | null;
  vaultName: string;
  currentPath: string | null;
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
