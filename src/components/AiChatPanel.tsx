/**
 * AI 对话（右侧面板第五项，0.39.37；0.39.38 升级为 agent）。
 *
 * P1 引擎：xsAI streamText + @tauri-apps/plugin-http（Rust reqwest/rustls）。
 * 本版新增：
 * - 工具调用：读工具直接跑，写工具先弹确认（可「本会话允许」）；
 * - 流式输出：文本增量 + 工具卡片（参数/结果可展开），可随时停止；
 * - 会话持久化兼容旧数据（老 turn 没有 blocks 仍按 Markdown 渲染）。
 *
 * 既有能力全部保留：会话历史、`@` 引用文件、选中文本 chip、Markdown 渲染。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent as ReactClipboardEvent } from "react";
import {
  attachmentPromptBlock,
  attachmentTypeLabel,
  fileToAttachment,
  formatBytes,
  MAX_ATTACHMENTS,
  MAX_IMAGE_TOTAL_BYTES,
  type AttachmentMeta,
  type ChatAttachment,
} from "../lib/ai/attachments";
import type { AgentContentPart } from "../lib/ai/engine";
import { runAgent } from "../lib/ai/engine";
import { clipText } from "../lib/ai/paths";
import type {
  AgentContext,
  AgentEvent,
  ConfirmDecision,
  ConfirmRequest,
  EditorEditResult,
  ToolRuntime,
} from "../lib/ai/types";
import { aiConfig, aiConfigured, aiTestConnection, fetchAiModels } from "../lib/aiVision";
import { activeModelContextWindow, mergeModelInfos, newProviderId, providerGroups, providerNameFromBaseUrl, type ProviderGroup } from "../lib/ai/providers";
import { AI_PROVIDER_PRESETS, type AiProviderPreset } from "../lib/ai/providerPresets";
import { formatTokens, type TokenUsage } from "../lib/ai/tokens";
import { isMobile } from "../lib/platform";
import { getSettings, onSettingsChange, updateSettings, type AiProvider } from "../lib/settings";
import AiMarkdown from "./AiMarkdown";
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconCopy,
  IconFileText,
  IconImage,
  IconPaperclip,
  IconPenLine,
  IconPlus,
  IconSettings,
  IconShield,
  IconSparkles,
  IconStop,
  IconWrench,
} from "./icons";

export interface AiChatPanelProps {
  /** 是否为右侧面板当前激活页（非激活时 display:none，组件保持挂载）。 */
  active: boolean;
  /** 可 `@` 引用的仓库文件（相对路径；App 侧已过滤成文本类）。 */
  files: string[];
  /** 当前打开的笔记路径：`@` 候选里优先展示。 */
  currentPath: string | null;
  /** 当前仓库根（工具执行用；没有打开仓库时为 null）。 */
  vault: string | null;
  /** 仓库显示名（只给模型看的上下文，不传绝对路径）。 */
  vaultName: string;
  /** 读取引用文件内容（与编辑器同一条 read_note）。失败抛错。 */
  readFile: (path: string) => Promise<string>;
  /** 插入到笔记光标处；null = 当前没有打开的笔记（隐藏该工具按钮）。 */
  onInsert: ((text: string) => void) | null;
  /** 编辑器里当前是否有非空选区（自动感应「＋选中文本」入口）。 */
  selectionAvailable: boolean;
  /** 读取编辑器当前选区（焦点窗格）；没有选区返回 null。 */
  getSelection: () => { text: string; label: string } | null;
  /** 当前编辑器上下文（工具 get_current_context 用）。 */
  getAgentContext: () => AgentContext;
  /** 某篇笔记是否已在标签栏打开。 */
  isOpenPath: (path: string) => boolean;
  /** 打开一篇笔记（工具 open_note 用）。 */
  openNote: (path: string) => void;
  /** 编辑器写操作（工具 insert_at_cursor / replace_selection / append_to_note 用）。 */
  editorInsert: (text: string) => EditorEditResult;
  editorReplaceSelection: (text: string) => EditorEditResult;
  editorAppend: (path: string, text: string) => EditorEditResult;
  /** 右键菜单「添加到 AI 对话」投递的上下文（一次性消费）。 */
  pendingContext: { id: number; text: string; label: string } | null;
  onPendingConsumed: () => void;
  /** 打开设置并定位到 AI 分类（0.39.46 用户需求「右上角最右边加设置，直接跳 AI 设置」）。 */
  onOpenSettings?: () => void;
  /** 周记素材通道（0.39.46 用户需求「agent 工具总结一周日记」）：给周一日期
   *  返回周标识、该周日记路径与周记文件路径。 */
  weekInfo?: (mondayISO: string) => { weekKey: string; dailyPaths: string[]; weeklyPath: string };
}

type ToolStatus = "running" | "waiting" | "ok" | "denied" | "error";

type TextBlock = { kind: "text"; text: string };
type ToolBlock = {
  kind: "tool";
  id: string;
  name: string;
  args: string;
  status: ToolStatus;
  result?: string;
  summary?: string;
};
type Block = TextBlock | ToolBlock;

/** 一轮对话。`display` = 输入框里用户真正写的内容；`content` 是发给模型的版本
 *  （可能追加了 @ 引用文件/选中文本），历史里保留它，后续追问还能看到上下文。 */
type Turn =
  | { role: "user"; content: string; display?: string; attachments?: AttachmentMeta[] }
  /** elapsedMs：本轮从发问到收尾的耗时（0.39.44 用户需求「生成完后才有复制选项
   *  和生成时间」）；旧历史没有这个字段，渲染时不显示时间。 */
  | { role: "assistant"; content: string; blocks?: Block[]; elapsedMs?: number };

/** 一次会话（历史对话列表的一行）。archived = 归档（0.39.46 用户需求「历史
 *  对话添加归档功能」）：从主列表收起，底部「已归档」分组里可恢复。 */
type Session = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: Turn[];
  archived?: boolean;
  /** 最近一轮的 token 用量（0.39.47；刷新后仍展示，方便回看上下文占用）。 */
  usage?: TokenUsage;
};

/** 本次输入附带的选中文本（不落进历史消息的 display，只并进 content）。 */
type ContextChip = { id: number; label: string; text: string };

/** 正在跑的一轮 agent：blocks/text 先写 ref，40ms 合帧刷进会话状态。
 *  startedAt 用于收尾时计算生成耗时（0.39.44）。 */
type RunState = {
  sessionId: string;
  turnIndex: number;
  blocks: Block[];
  text: string;
  hadTool: boolean;
  startedAt: number;
};

const SESSION_KEY = "quicknote.aiChatSessions.v1";
const MAX_SESSIONS = 20;
const MAX_TURNS_PER_SESSION = 80;
const MAX_STORE_CHARS = 1_500_000;
/** @ 引用上限：文件数 / 单文件字符 / 总字符——防止一次贴进整个仓库。 */
const MAX_REF_FILES = 4;
const MAX_REF_CHARS = 16_000;
const MAX_REF_TOTAL = 48_000;
/** 单次「选中文本」上限（编辑器整篇全选也不至于把请求撑爆）。 */
const MAX_SELECTION_CHARS = 20_000;
const MAX_SUGGESTIONS = 8;
/** 工具结果写进 localStorage 前再截一次（卡片只需摘要 + 少量原文）。 */
const MAX_TOOL_RESULT_STORED = 4000;

const TOOL_STATUS_LABEL: Record<ToolStatus, string> = {
  running: "执行中",
  waiting: "等待确认",
  ok: "完成",
  denied: "已拒绝",
  error: "失败",
};

/** 向导里的「自定义」项：非预置厂商（OpenAI 兼容接口，自填 Base URL）。 */
const CUSTOM_PRESET: AiProviderPreset = {
  id: "custom",
  name: "自定义",
  baseUrl: "",
  defaultModel: "",
  note: "其他 OpenAI 兼容接口，自填 Base URL",
};

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) => {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
};

/** 运行中计时（ZCode 同款「4 分 25 秒」；不足一分钟只显示秒）。 */
function formatRunElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

/** 回复生成耗时（ZCode 同款 `00:51`；超过一小时带小时段）。 */
function formatReplyElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function newSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeSession(): Session {
  const now = Date.now();
  return { id: newSessionId(), title: "新对话", createdAt: now, updatedAt: now, turns: [] };
}

function normalizeBlock(value: unknown): Block | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "text" && typeof raw.text === "string") {
    return { kind: "text", text: raw.text };
  }
  if (raw.kind === "tool" && typeof raw.id === "string" && typeof raw.name === "string") {
    const status = raw.status;
    const valid =
      status === "running" || status === "waiting" || status === "ok" || status === "denied" || status === "error";
    return {
      kind: "tool",
      id: raw.id,
      name: raw.name,
      args: typeof raw.args === "string" ? raw.args : "",
      status: valid ? status : "ok",
      result: typeof raw.result === "string" ? raw.result : undefined,
      summary: typeof raw.summary === "string" ? raw.summary : undefined,
    };
  }
  return null;
}

function normalizeAttachmentMeta(value: unknown): AttachmentMeta | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.name !== "string" || typeof raw.mime !== "string" || typeof raw.size !== "number") {
    return null;
  }
  const kind = raw.kind;
  if (kind !== "image" && kind !== "text" && kind !== "binary") return null;
  return { name: raw.name, mime: raw.mime, size: raw.size, kind };
}

function normalizeTurn(value: unknown): Turn | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.role === "user" && typeof raw.content === "string") {
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments
          .map(normalizeAttachmentMeta)
          .filter((attachment): attachment is AttachmentMeta => attachment !== null)
      : undefined;
    return {
      role: "user",
      content: raw.content,
      display: typeof raw.display === "string" ? raw.display : undefined,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
    };
  }
  if (raw.role === "assistant" && typeof raw.content === "string") {
    const blocks = Array.isArray(raw.blocks)
      ? raw.blocks.map(normalizeBlock).filter((block): block is Block => block !== null)
      : undefined;
    return {
      role: "assistant",
      content: raw.content,
      blocks,
      elapsedMs:
        typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0
          ? raw.elapsedMs
          : undefined,
    };
  }
  return null;
}

function normalizeSession(value: unknown): Session | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Session>;
  if (typeof raw.id !== "string" || !Array.isArray(raw.turns)) return null;
  const turns = raw.turns.map(normalizeTurn).filter((turn): turn is Turn => turn !== null);
  const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : Date.now();
  const firstUser = turns.find((turn) => turn.role === "user");
  const usage =
    raw.usage && typeof raw.usage === "object" && typeof (raw.usage as TokenUsage).input === "number"
      ? (raw.usage as TokenUsage)
      : undefined;
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : titleFrom(firstUser?.display ?? "新对话"),
    createdAt,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : createdAt,
    turns,
    archived: raw.archived === true ? true : undefined,
    usage,
  };
}

/** 持久化前压缩：工具参数/结果/长文本各截一刀，避免一个卡片把 1.5MB 配额吃穿。 */
function compactTurn(turn: Turn): Turn {
  if (turn.role === "user") return { ...turn };
  return {
    role: "assistant",
    content: turn.content,
    blocks: turn.blocks?.map((block) =>
      block.kind === "text"
        ? { kind: "text", text: block.text.slice(0, MAX_SELECTION_CHARS) }
        : {
            ...block,
            args: block.args.slice(0, MAX_TOOL_RESULT_STORED),
            result: block.result?.slice(0, MAX_TOOL_RESULT_STORED),
          },
    ),
  };
}

/** 历史持久化：清掉超长尾部的旧消息；总量超限时从最旧会话开始丢。 */
function saveSessions(sessions: Session[], activeId: string): void {
  try {
    let list = sessions.slice(0, MAX_SESSIONS).map((session) => ({
      ...session,
      turns: session.turns.slice(-MAX_TURNS_PER_SESSION).map(compactTurn),
    }));
    let raw = JSON.stringify({ sessions: list, activeId });
    while (raw.length > MAX_STORE_CHARS && list.length > 1) {
      list = list.slice(0, list.length - 1);
      raw = JSON.stringify({ sessions: list, activeId });
    }
    localStorage.setItem(SESSION_KEY, raw);
  } catch {
    // 存不进去只影响下次启动的历史，本轮会话照常
  }
}

function loadSessions(): { sessions: Session[]; activeId: string } {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { sessions?: unknown; activeId?: unknown };
      const sessions = Array.isArray(parsed.sessions)
        ? parsed.sessions.map(normalizeSession).filter((session): session is Session => session !== null)
        : [];
      if (sessions.length > 0) {
        const activeId =
          typeof parsed.activeId === "string" && sessions.some((session) => session.id === parsed.activeId)
            ? parsed.activeId
            : sessions[0].id;
        return { sessions, activeId };
      }
    }
  } catch {
    // 解析失败按全新处理
  }
  const first = makeSession();
  return { sessions: [first], activeId: first.id };
}

/**
 * 会话列表里的时间（0.39.54，12-09 用户反馈「显示时间改成日期加时间」）：
 * 此前是 刚刚/N 分钟前/昨天/M-D 的相对时间，看不出具体时刻；统一改成
 * `YYYY-MM-DD HH:mm`，每个会话都带日期与时间。
 */
function whenLabel(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function titleFrom(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 24 ? `${cleaned.slice(0, 24)}…` : cleaned || "新对话";
}

/**
 * 光标处是否在一个 `@查询词` 里：从光标往前找最近的 `@`，中间遇到空白就放弃；
 * `end` 取到整个词尾（替换时把已输入的后半截一起吃掉，光标在词中间选中也不会留尾巴）。
 */
function mentionAt(value: string, caret: number): { start: number; end: number; query: string } | null {
  let index = caret - 1;
  while (index >= 0) {
    const ch = value[index];
    if (ch === "@") {
      const query = value.slice(index + 1, caret);
      if (/\s/.test(query)) return null;
      let end = caret;
      while (end < value.length && !/\s/.test(value[end]) && value[end] !== "@") end += 1;
      return { start: index, end, query };
    }
    if (/\s/.test(ch)) return null;
    index -= 1;
  }
  return null;
}

const trimTrailingPunct = (value: string) => value.replace(/[，。；：！？、,.!?;:)\]}）】》]+$/u, "");

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function parseToolPayload(raw: string): { summary?: string; data?: string; error?: string } {
  try {
    const parsed = JSON.parse(raw) as { summary?: unknown; data?: unknown; error?: unknown };
    return {
      summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
      data: typeof parsed.data === "string" ? parsed.data : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch {
    return { summary: raw.slice(0, 160) };
  }
}

/** 工具调用卡片：标题行常显，参数/结果展开看。 */
function ToolCard({ block }: { block: ToolBlock }) {
  const [open, setOpen] = useState(false);
  const hint =
    block.summary ?? (block.status === "waiting" ? "等待确认…" : block.status === "running" ? "执行中…" : "");
  return (
    <div className={`ai-tool-card is-${block.status}`}>
      <button
        type="button"
        className="ai-tool-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <IconWrench size={13} />
        <span className="ai-tool-name">{block.name}</span>
        <span className="ai-tool-status">{TOOL_STATUS_LABEL[block.status]}</span>
        <IconChevronDown size={12} className={open ? "is-open" : undefined} />
      </button>
      {hint && !open && <div className="ai-tool-summary">{hint}</div>}
      {open && block.args && <pre className="ai-tool-pre">{clipText(prettyJson(block.args), 200_000)}</pre>}
      {open && block.result && (
        // 0.39.54（12-10 反馈「不要截断」）：展开工具卡就是要看完整输出；
        // 200k 只是防极端情况的保护值（工具本身已按 maxOutputChars 限流）
        <pre className="ai-tool-pre is-result">{clipText(block.result, 200_000)}</pre>
      )}
      {open && !block.args && !block.result && <div className="ai-tool-summary">（暂无参数/结果）</div>}
    </div>
  );
}

/** 附件卡片：ZCode 风格的文件名 + 类型标签；composer 里带移除按钮。 */
function AttachmentCard({
  attachment,
  onRemove,
}: {
  attachment: AttachmentMeta;
  onRemove?: () => void;
}) {
  const Icon =
    attachment.kind === "image" ? IconImage : attachment.kind === "text" ? IconFileText : IconPaperclip;
  return (
    <div
      className="ai-attach-card"
      title={`${attachment.name}\n${attachment.mime} · ${formatBytes(attachment.size)}`}
    >
      <span className="ai-attach-icon">
        <Icon size={15} />
      </span>
      <span className="ai-attach-info">
        <span className="ai-attach-name">{attachment.name}</span>
        <span className="ai-attach-meta">{attachmentTypeLabel(attachment.mime)}</span>
      </span>
      {onRemove && (
        <button
          type="button"
          className="ai-attach-remove"
          title="移除附件"
          aria-label="移除附件"
          onClick={onRemove}
        >
          ×
        </button>
      )}
    </div>
  );
}

export default function AiChatPanel({
  active,
  files,
  currentPath,
  vault,
  vaultName,
  readFile,
  onInsert,
  selectionAvailable,
  getSelection,
  getAgentContext,
  isOpenPath,
  openNote,
  editorInsert,
  editorReplaceSelection,
  editorAppend,
  pendingContext,
  onPendingConsumed,
  onOpenSettings,
  weekInfo,
}: AiChatPanelProps) {
  const [store, setStore] = useState<{ sessions: Session[]; activeId: string }>(loadSessions);
  const activeIdRef = useRef(store.activeId);
  const storeRef = useRef(store);
  useEffect(() => {
    activeIdRef.current = store.activeId;
    storeRef.current = store;
  }, [store]);
  // 切换会话：工作过程折叠态与「编辑上一轮」都只属于当前这段对话，清空——
  // 它们用 turn index 作键，留着会指到新会话的同序号轮次。
  useEffect(() => {
    setOpenToolTurns(new Set());
    setEditingTurnIndex(null);
  }, [store.activeId]);
  const session = store.sessions.find((item) => item.id === store.activeId) ?? store.sessions[0];
  const turns = session?.turns ?? [];
  /** 最后一条用户消息的下标（只有它能「编辑重发」）。 */
  const lastUserTurnIndex = (() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === "user") return i;
    return -1;
  })();

  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** 本轮开始时刻（0.39.44 运行中计时行用；null = 没有在跑）。 */
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  /** 运行中已用秒数（每秒刷新一次）。 */
  const [runElapsedSec, setRunElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 历史对话搜索词（0.39.46 用户需求「agent 历史对话添加搜索功能」）。 */
  const [historyQuery, setHistoryQuery] = useState("");
  /** 已归档分组是否展开（0.39.46 用户需求「历史对话添加归档功能」）。 */
  const [archiveOpen, setArchiveOpen] = useState(false);
  /**
   * 当前模型（0.39.40 用户需求「同时在对话框用户可以手动切换模型」）：面板里
   * 直接下拉切换，写回 settings → 下一次请求（engine 每次读最新配置）立即生效。
   */
  const [modelValue, setModelValue] = useState(() => aiConfig().model);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  /** 按供应商分组的模型列表（0.39.47 多厂商；空 id = 迁移前的旧单供应商）。 */
  const [modelGroups, setModelGroups] = useState<ProviderGroup[]>(() => providerGroups(getSettings()));
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  // 设置页改了模型 / 重新拉了列表：面板里的 chip 与下拉同步
  useEffect(
    () =>
      onSettingsChange((next) => {
        setModelValue(aiConfig().model);
        setModelGroups(providerGroups(next));
      }),
    [],
  );
  /** 通过下拉选中的引用文件（路径可能含空格，不能只靠文本解析）。 */
  const [pickedRefs, setPickedRefs] = useState<string[]>([]);
  /**
   * 对话式配置模型（0.39.47 用户需求「配置模型学习成本太高……未配置模型时，
   * 用户发送一个消息……列出一些模型厂商……输入 apikey → 测试连接」）。
   * 独立区块，不写进会话历史；配置成功后隐藏。
   */
  const [wizard, setWizard] = useState<
    | { step: "provider" }
    | { step: "key"; preset: AiProviderPreset; custom?: boolean; baseUrl?: string }
    | { step: "done"; preset: AiProviderPreset; model: string }
    | null
  >(null);
  const [wizardKey, setWizardKey] = useState("");
  const [wizardBaseUrl, setWizardBaseUrl] = useState("");
  const [wizardBusy, setWizardBusy] = useState(false);
  const [wizardError, setWizardError] = useState("");
  /** 本轮附带的选中文本（发送后清空，内容已并进消息历史）。 */
  const [chips, setChips] = useState<ContextChip[]>([]);
  const chipSeq = useRef(0);
  /**
   * 已展开过「工作过程」的助手轮（turn index）。0.39.54（12-09 用户反馈
   * 「参考 zcode，agent 运行过程默认隐藏，点击后可以展开查看工作过程」）：
   * 默认折叠，只有点过折叠头的轮次才展开；运行中的最后一轮始终展开。
   */
  const [openToolTurns, setOpenToolTurns] = useState<Set<number>>(new Set());
  /**
   * 正在编辑重发的上一轮用户消息（turn index；null = 普通发送）。
   * 0.39.54（12-09 用户反馈「上一轮对话添加编辑功能，可以修改内容后重新发送」）：
   * 只对**最后一条**用户消息开放编辑；发送时丢弃该轮及其后的回复，重新生成。
   */
  const [editingTurnIndex, setEditingTurnIndex] = useState<number | null>(null);
  /** 输入区的附件（图片带 base64，文本带正文；发送后清空）。 */
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const attachmentSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** 完全访问：写工具不再逐次确认（默认关）。 */
  const [autoApprove, setAutoApprove] = useState(false);
  const autoApproveRef = useRef(false);
  useEffect(() => {
    autoApproveRef.current = autoApprove;
  }, [autoApprove]);
  /** 当前光标所在 @ 词 + 候选下拉状态。 */
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 上次是否激活：首次挂载就处于激活态（上次退出时右栏停在 AI）不抢焦点。 */
  const wasActiveRef = useRef(active);

  // ---------------------------------------------------------------- agent 运行态
  const runRef = useRef<RunState | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null);
  const [confirmFeedback, setConfirmFeedback] = useState("");
  const confirmReqRef = useRef<ConfirmRequest | null>(null);
  const confirmResolverRef = useRef<((decision: ConfirmDecision) => void) | null>(null);
  const sessionAllowedRef = useRef(new Set<string>());

  const patchSession = useCallback((id: string, patch: (current: Session) => Session) => {
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) => (item.id === id ? patch(item) : item)),
    }));
  }, []);

  /** 把 runRef 的增量写进会话状态（40ms 合帧，避免每个 token 一次 setState）。 */
  const flushNow = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const run = runRef.current;
    if (!run) return;
    const blocks = run.blocks.map((block) => ({ ...block }));
    const text = run.text;
    const index = run.turnIndex;
    patchSession(run.sessionId, (current) => {
      if (index < 0 || index >= current.turns.length) return current;
      if (current.turns[index].role !== "assistant") return current;
      const nextTurns = current.turns.slice();
      nextTurns[index] = { role: "assistant", content: text, blocks };
      return { ...current, updatedAt: Date.now(), turns: nextTurns };
    });
  }, [patchSession]);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      flushNow();
    }, 40);
  }, [flushNow]);

  const findTool = (run: RunState, id: string): ToolBlock | undefined =>
    run.blocks.find((block): block is ToolBlock => block.kind === "tool" && block.id === id);

  const applyEvent = useCallback(
    (event: AgentEvent) => {
      const run = runRef.current;
      if (!run) return;
      switch (event.type) {
        case "text.delta": {
          const last = run.blocks[run.blocks.length - 1];
          if (last && last.kind === "text") {
            last.text += event.delta;
          } else {
            // 工具调用之后的续写：与上一段正文空一行，复制出来更像正常回答
            const prefix = run.blocks.length > 0 ? "\n\n" : "";
            run.blocks.push({ kind: "text", text: prefix + event.delta });
            run.text += prefix;
          }
          run.text += event.delta;
          scheduleFlush();
          break;
        }
        case "text.done":
          flushNow();
          break;
        case "reasoning.delta":
          // P1 不把推理过程上屏（deepseek 的 reasoning 可能很长）；事件先归一化保留
          break;
        case "tool.start":
          run.hadTool = true;
          run.blocks.push({ kind: "tool", id: event.id, name: event.name, args: "", status: "running" });
          flushNow();
          break;
        case "tool.args": {
          const tool = findTool(run, event.id);
          if (tool) {
            tool.args += event.delta;
            scheduleFlush();
          }
          break;
        }
        case "tool.call": {
          const tool = findTool(run, event.id);
          if (tool) {
            tool.args = event.args;
            tool.status = "running";
          }
          flushNow();
          break;
        }
        case "tool.wait": {
          const tool = findTool(run, event.id);
          if (tool) tool.status = "waiting";
          flushNow();
          break;
        }
        case "tool.confirm": {
          const tool = findTool(run, event.id);
          if (tool) tool.status = event.approved ? "running" : "denied";
          flushNow();
          break;
        }
        case "tool.result": {
          const tool = findTool(run, event.id);
          if (tool) {
            const payload = parseToolPayload(event.result);
            tool.summary = payload.summary;
            tool.result = payload.data;
            if (event.ok) tool.status = "ok";
            else if (tool.status !== "denied") tool.status = "error";
            if (!event.ok && payload.error) tool.summary = payload.error;
          }
          flushNow();
          break;
        }
        case "error":
          setError(event.message);
          flushNow();
          break;
        case "step.done":
          break;
        case "done":
          flushNow();
          break;
      }
    },
    [flushNow, scheduleFlush],
  );

  /** 写工具确认：挂在引擎里的 execute 上，await 用户点按钮/填修改意见。 */
  const requestConfirm = useCallback((request: ConfirmRequest) => {
    return new Promise<ConfirmDecision>((resolve) => {
      // 同一时刻只有一个 run；异常情况下先按拒绝收尾上一个
      confirmResolverRef.current?.({ approved: false });
      confirmReqRef.current = request;
      confirmResolverRef.current = resolve;
      setConfirmFeedback("");
      setConfirmReq(request);
    });
  }, []);

  const settleConfirm = useCallback((approved: boolean, remember: boolean, feedback?: string) => {
    const request = confirmReqRef.current;
    if (remember && approved && request) sessionAllowedRef.current.add(request.tool);
    const resolve = confirmResolverRef.current;
    confirmReqRef.current = null;
    confirmResolverRef.current = null;
    setConfirmReq(null);
    setConfirmFeedback("");
    resolve?.({ approved, feedback: feedback?.trim() || undefined });
  }, []);

  // 确认悬挂太久（用户切走了）自动拒绝，避免 run 永远占着 busy
  useEffect(() => {
    if (!confirmReq) return;
    const timer = window.setTimeout(() => settleConfirm(false, false), 180_000);
    return () => window.clearTimeout(timer);
  }, [confirmReq, settleConfirm]);

  // 组件卸载（关窗）：中止请求并把悬挂确认按拒绝收尾
  useEffect(
    () => () => {
      abortRef.current?.abort();
      confirmResolverRef.current?.({ approved: false });
    },
    [],
  );

  // 会话变化后防抖落盘：流式期间 store 每 40ms 变一次，逐次 JSON.stringify
  // 整份历史（上限 1.5MB）会把主线程拖住；停手 600ms 再写。
  useEffect(() => {
    const timer = window.setTimeout(() => saveSessions(store.sessions, store.activeId), 600);
    return () => window.clearTimeout(timer);
  }, [store]);

  // 关窗时绕过防抖再存一次（流式刚结束就关窗也不丢最后一轮）
  useEffect(() => {
    const handler = () => saveSessions(storeRef.current.sessions, storeRef.current.activeId);
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);

  // 切到 AI 面板时聚焦输入框并滚到会话底部（移动端不自动聚焦：会直接弹键盘）
  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active) setHistoryOpen(false);
    if (!becameActive) return;
    const timer = window.setTimeout(() => {
      if (!isMobile()) inputRef.current?.focus();
    }, 40);
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    return () => window.clearTimeout(timer);
  }, [active]);

  // 运行中计时（0.39.44 用户需求「参考 zcode 要有运行提示。左侧动态动画，右侧
  // 显示执行时间」）：从本轮发问起每秒刷新，收尾时归零。
  useEffect(() => {
    if (!busy || runStartedAt === null) {
      setRunElapsedSec(0);
      return;
    }
    const tick = () => setRunElapsedSec(Math.max(0, Math.floor((Date.now() - runStartedAt) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [busy, runStartedAt]);

  // 新消息 / 思考中占位 / 流式增量出现后滚到底
  useEffect(() => {
    if (!active) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [turns, busy, active]);

  // 输入变高时自动撑高输入框（到上限后内部滚动）
  useEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(150, ta.scrollHeight)}px`;
  }, [input]);

  // 查询词变化时选中项回到第一条
  useEffect(() => {
    setMentionIndex(0);
  }, [mention?.query]);

  const addChip = useCallback((text: string, label: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setChips((prev) => {
      if (prev.some((chip) => chip.text === trimmed)) return prev;
      // 一次提问最多带 4 段选中文本、合计 40k 字符（再大请求会被服务端/模型截断）
      if (prev.length >= 4) return prev;
      const total = prev.reduce((sum, chip) => sum + chip.text.length, 0);
      if (total + trimmed.length > 40_000) return prev;
      return [
        ...prev,
        {
          id: ++chipSeq.current,
          label,
          text: trimmed.slice(0, MAX_SELECTION_CHARS),
        },
      ];
    });
  }, []);

  // 右键菜单「添加到 AI 对话」投递的上下文：消费一次，挂成输入框上方的 chip
  useEffect(() => {
    if (!pendingContext) return;
    addChip(pendingContext.text, pendingContext.label);
    onPendingConsumed();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [pendingContext, onPendingConsumed, addChip]);

  /** 选择/粘贴的文件 → 附件卡片；图片带 base64，文本内联，二进制只留元数据。 */
  const addFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const accepted: ChatAttachment[] = [];
      let imageBytes = attachments.reduce(
        (sum, item) => sum + (item.kind === "image" ? item.size : 0),
        0,
      );
      let textChars = attachments.reduce(
        (sum, item) => sum + (item.kind === "text" ? (item.text?.length ?? 0) : 0),
        0,
      );
      for (const file of files) {
        if (attachments.length + accepted.length >= MAX_ATTACHMENTS) {
          setError(`最多添加 ${MAX_ATTACHMENTS} 个附件`);
          break;
        }
        try {
          const attachment = await fileToAttachment(file, ++attachmentSeq.current);
          if (attachment.kind === "image") {
            if (imageBytes + attachment.size > MAX_IMAGE_TOTAL_BYTES) {
              setError("图片附件总大小超过 10MB");
              continue;
            }
            imageBytes += attachment.size;
          } else if (attachment.kind === "text") {
            const nextChars = attachment.text?.length ?? 0;
            if (textChars + nextChars > 300_000) {
              setError("文本附件总量超过 300k 字符");
              continue;
            }
            textChars += nextChars;
          }
          accepted.push(attachment);
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
        }
      }
      if (accepted.length > 0) {
        setAttachments((prev) => [...prev, ...accepted].slice(0, MAX_ATTACHMENTS));
      }
    },
    [attachments],
  );

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (!data) return;
    const files: File[] = Array.from(data.files ?? []);
    if (files.length === 0) {
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  };

  /** @ 候选：文件名前缀 > 文件名包含 > 路径包含；当前笔记额外优先。 */
  const suggestions = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.trim().toLowerCase();
    const scored: { path: string; score: number }[] = [];
    for (const path of files) {
      const lower = path.toLowerCase();
      const base = baseName(lower);
      let score = -1;
      if (!query) score = 0;
      else if (base.startsWith(query)) score = 3;
      else if (base.includes(query)) score = 2;
      else if (lower.includes(query)) score = 1;
      if (score < 0) continue;
      if (currentPath && path === currentPath) score += 2;
      scored.push({ path, score });
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path, "zh-Hans-CN"));
    return scored.slice(0, MAX_SUGGESTIONS).map((item) => item.path);
  }, [mention, files, currentPath]);

  const syncMention = (value: string, caret: number) => {
    setMention(mentionAt(value, caret));
  };

  const applyMention = (path: string) => {
    if (!mention) return;
    const insert = `@${path} `;
    const next = input.slice(0, mention.start) + insert + input.slice(mention.end);
    setInput(next);
    setPickedRefs((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setMention(null);
    const caret = mention.start + insert.length;
    requestAnimationFrame(() => {
      const ta = inputRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(caret, caret);
    });
  };

  /** 把一个 token 解析成仓库文件（精确路径 > 唯一后缀 > 唯一文件名；多义取最短路径）。 */
  const matchFile = (token: string): string | null => {
    const norm = token.replace(/\\/g, "/");
    if (!norm) return null;
    if (files.includes(norm)) return norm;
    const bySuffix = files.filter((path) => path.endsWith("/" + norm));
    if (bySuffix.length > 0) return bySuffix.sort((a, b) => a.length - b.length)[0];
    const byName = files.filter((path) => baseName(path) === norm);
    if (byName.length > 0) return byName.sort((a, b) => a.length - b.length)[0];
    return null;
  };

  /**
   * 收集本轮引用：
   * 1. 下拉选中的路径（支持文件名里带空格）——只有文本里还留着 `@路径` 才算数；
   * 2. 手动输入的 `@token`（去掉已匹配的选中片段后再扫，避免重复/误配）。
   */
  const resolveRefs = async (text: string, picked: string[]) => {
    const chosen: string[] = [];
    let masked = text;
    for (const path of picked) {
      const token = `@${path}`;
      if (!masked.includes(token)) continue;
      chosen.push(path);
      masked = masked.split(token).join(" ");
    }
    for (const match of masked.matchAll(/@([^\s@]+)/g)) {
      const raw = match[1];
      const hit = matchFile(raw) ?? matchFile(trimTrailingPunct(raw));
      if (hit && !chosen.includes(hit)) chosen.push(hit);
    }

    const out: { path: string; content: string | null }[] = [];
    let total = 0;
    for (const path of chosen.slice(0, MAX_REF_FILES)) {
      if (total >= MAX_REF_TOTAL) break;
      try {
        const content = await readFile(path);
        const clipped = content.slice(0, Math.min(MAX_REF_CHARS, MAX_REF_TOTAL - total));
        total += clipped.length;
        out.push({ path, content: clipped });
      } catch {
        out.push({ path, content: null });
      }
    }
    return out;
  };

  /** 用户消息发给模型的版本：原文 + 引用文件正文 + 选中文本（进历史，追问不丢）。 */
  const withContext = (
    text: string,
    refs: { path: string; content: string | null }[],
    attached: ContextChip[],
  ) => {
    const blocks: string[] = [];
    if (refs.length > 0) {
      const fileBlocks = refs.map(
        (ref) =>
          `<<<文件：${ref.path}>>>\n${ref.content ?? "（读取失败，未能获取内容）"}\n<<<文件结束>>>`,
      );
      blocks.push(`[用户引用的仓库文件]\n${fileBlocks.join("\n\n")}`);
    }
    if (attached.length > 0) {
      const selectionBlocks = attached.map(
        (chip) => `<<<选中文本：${chip.label}>>>\n${chip.text}\n<<<选中文本结束>>>`,
      );
      blocks.push(`[用户附带的选中文本]\n${selectionBlocks.join("\n\n")}`);
    }
    return blocks.length === 0 ? text : `${text}\n\n${blocks.join("\n\n")}`;
  };

  /** 进入「编辑上一轮」：原文回填输入框，发送时替换该轮及之后（0.39.54）。 */
  const beginEditTurn = (index: number) => {
    const turn = session?.turns[index];
    if (!turn || turn.role !== "user") return;
    setInput(turn.display ?? turn.content);
    setEditingTurnIndex(index);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || busy) return;
    if (!aiConfigured()) {
      // 0.39.47：不报错，进入对话式配置向导（消息与附件留在输入区）
      setError(null);
      setWizard((prev) => prev ?? { step: "provider" });
      return;
    }
    if (!session) return;
    // 0.39.47：模型卡片里标记为非视觉模型时，图片附件直接拦下（不发出去浪费请求）
    const cfgNow = aiConfig();
    if (attachments.some((attachment) => attachment.kind === "image") && cfgNow.vision === false) {
      setError(
        `当前模型「${cfgNow.model || "未命名"}」未标记为视觉模型：请到 设置 → AI 的模型卡片里开启「视觉模型」，或移除图片附件`,
      );
      return;
    }
    setError(null);

    const sessionId = session.id;
    // 编辑重发（0.39.54）：只认最后一条用户消息；发送时丢掉它和它之后的回复，
    // 从这条之前的历史继续，相当于「改完重问一遍」。
    const fullTurns = session.turns;
    let editIndex: number | null = editingTurnIndex;
    if (editIndex !== null) {
      const lastUser = fullTurns.reduce(
        (hit, turn, index) => (turn.role === "user" ? index : hit),
        -1,
      );
      editIndex = lastUser === editIndex ? editIndex : null;
    }
    const baseTurns = editIndex !== null ? fullTurns.slice(0, editIndex) : fullTurns;
    const attached = chips;
    const picked = pickedRefs;
    const attachedFiles = attachments;
    const attachmentMeta = attachedFiles.map(({ name, mime, size, kind }) => ({ name, mime, size, kind }));
    const attachmentBlock = attachmentPromptBlock(attachedFiles);
    const display = text || "请查看这些附件。";
    setInput("");
    setMention(null);
    setPickedRefs([]);
    setChips([]);
    setAttachments([]);
    setEditingTurnIndex(null);
    // 新的一轮从折叠态开始（index 键会整体错位，旧展开状态没有意义）
    setOpenToolTurns(new Set());

    // 先乐观上屏（用户消息 + assistant 占位），读引用文件的几十毫秒不阻塞观感；
    // 编辑重发时 turns 从截断后的 baseTurns 重建（旧轮次与其回复一起丢弃）
    patchSession(sessionId, (current) => ({
      ...current,
      title: current.turns.length === 0 ? titleFrom(text || "附件对话") : current.title,
      updatedAt: Date.now(),
      turns: [
        ...(editIndex !== null ? baseTurns : current.turns),
        {
          role: "user",
          content: display,
          display,
          attachments: attachmentMeta.length > 0 ? attachmentMeta : undefined,
        },
        { role: "assistant", content: "", blocks: [] },
      ],
    }));
    const run: RunState = {
      sessionId,
      turnIndex: baseTurns.length + 1,
      blocks: [],
      text: "",
      hadTool: false,
      startedAt: Date.now(),
    };
    runRef.current = run;
    setBusy(true);
    setRunStartedAt(run.startedAt);
    // 0.39.43 用户反馈「手机上模型输出结果时，不要自动唤起输入弹窗」：发送后
    // 就收起输入框焦点（手机键盘随之收起），输出期间不再顶着键盘看结果
    if (isMobile()) inputRef.current?.blur();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const refs = await resolveRefs(text, picked);
      const enrichedBase = withContext(display, refs, attached);
      const enriched = attachmentBlock === "" ? enrichedBase : `${enrichedBase}\n\n${attachmentBlock}`;
      // 把引用正文补进历史里的 user turn（assistant 占位不受影响）
      patchSession(sessionId, (current) => {
        const nextTurns = current.turns.slice();
        if (nextTurns[baseTurns.length]?.role === "user") {
          nextTurns[baseTurns.length] = {
            role: "user",
            content: enriched,
            display,
            attachments: attachmentMeta.length > 0 ? attachmentMeta : undefined,
          };
        }
        return { ...current, turns: nextTurns };
      });

      const history = baseTurns
        .filter((turn) => turn.role === "user" || turn.content !== "")
        .map((turn) => ({ role: turn.role, content: turn.content }));

      // 图片附件直接作为 image_url 内容进入本轮请求（视觉模型能看图）
      const imageParts: AgentContentPart[] = attachedFiles
        .filter((attachment) => attachment.kind === "image" && attachment.base64)
        .map((attachment) => ({
          type: "image_url",
          image_url: { url: `data:${attachment.mime};base64,${attachment.base64}` },
        }));
      const userContent: string | AgentContentPart[] =
        imageParts.length > 0 ? [{ type: "text", text: enriched }, ...imageParts] : enriched;

      const runtime: ToolRuntime = {
        vault,
        vaultName,
        currentPath,
        weekInfo,
        getContext: getAgentContext,
        isOpenPath,
        openNote,
        editorInsert,
        editorReplaceSelection,
        editorAppend,
        confirm: requestConfirm,
        isAllowedForSession: (tool) => autoApproveRef.current || sessionAllowedRef.current.has(tool),
        allowForSession: (tool) => sessionAllowedRef.current.add(tool),
      };

      const result = await runAgent({
        context: getAgentContext(),
        messages: [...history, { role: "user", content: userContent }],
        runtime,
        signal: controller.signal,
        onEvent: applyEvent,
      });
      flushNow();
      if (result.usage) {
        patchSession(sessionId, (current) => ({ ...current, usage: result.usage }));
      }
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      flushNow();
      if (!run.hadTool && run.text === "") {
        // 什么都没产生（含刚发出就停止）：撤掉乐观轮次，原文/附件/引用/chip 还回输入区。
        // 编辑重发时恢复到编辑前的完整轮次（baseTurns 是截断后的历史）。
        patchSession(sessionId, (current) => ({
          ...current,
          turns: editIndex !== null ? fullTurns : baseTurns,
        }));
        if (activeIdRef.current === sessionId) {
          setInput(text);
          setPickedRefs(picked);
          setChips(attached);
          setAttachments(attachedFiles);
          if (!aborted) setError(e instanceof Error ? e.message : String(e));
        }
      } else if (!aborted) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      // 0.39.43：异常/中断路径下仍 running/waiting 的工具卡兜底标停（不再永远
      // 显示「执行中」；引擎正常收尾时已补 tool.result）
      for (const block of run.blocks) {
        if (block.kind === "tool" && (block.status === "running" || block.status === "waiting")) {
          block.status = "error";
          block.summary = block.summary ?? "执行中断（已停止或达到单轮上限）";
        }
      }
      flushNow();
      // 0.39.44 用户需求「生成完回复后，才有复制选项，和生成时间」：收尾时把
      // 本轮耗时写进 assistant 轮（历史持久化保留），完成后回复下方显示。
      // 必须在 flushNow 之后——它整轮重建 turn，会丢掉这里写的字段。
      const elapsedMs = Date.now() - run.startedAt;
      patchSession(sessionId, (current) => {
        const index = run.turnIndex;
        const target = current.turns[index];
        if (!target || target.role !== "assistant" || target.content === "") return current;
        const nextTurns = current.turns.slice();
        nextTurns[index] = { ...target, elapsedMs };
        return { ...current, turns: nextTurns };
      });
      runRef.current = null;
      abortRef.current = null;
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      setBusy(false);
      setRunStartedAt(null);
      // 移动端不自动聚焦输入框（会弹键盘挡结果）；桌面端保持历史行为
      if (!isMobile()) requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  /** 新建对话：旧会话保留在历史里，绝不清空。 */
  const newChat = () => {
    if (busy) return;
    sessionAllowedRef.current.clear();
    setHistoryOpen(false);
    setInput("");
    setChips([]);
    setAttachments([]);
    setAutoApprove(false);
    setError(null);
    setMention(null);
    setPickedRefs([]);
    if (session && session.turns.length === 0) {
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    const fresh = makeSession();
    setStore((prev) => {
      const sessions = [fresh, ...prev.sessions].slice(0, MAX_SESSIONS);
      activeIdRef.current = fresh.id;
      return { sessions, activeId: fresh.id };
    });
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** 切到某条历史会话（草稿清空，避免串到别的会话）。 */
  const openSession = (id: string) => {
    sessionAllowedRef.current.clear();
    setStore((prev) => ({ ...prev, activeId: id }));
    activeIdRef.current = id;
    setHistoryOpen(false);
    setInput("");
    setChips([]);
    setAttachments([]);
    setAutoApprove(false);
    setError(null);
    setMention(null);
    setPickedRefs([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** 归档 / 取消归档（0.39.46：归档只影响历史列表，不切当前会话也不删内容）。 */
  const toggleArchived = (id: string, archived: boolean) => {
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) =>
        item.id === id ? { ...item, archived: archived || undefined } : item,
      ),
    }));
  };

  /** 历史列表的搜索匹配：标题 + 用户消息正文（含首条提问）。 */
  const historyHit = (item: Session) => {
    const query = historyQuery.trim().toLowerCase();
    if (!query) return true;
    if (item.title.toLowerCase().includes(query)) return true;
    return item.turns.some(
      (turn) => turn.role === "user" && (turn.display ?? turn.content).toLowerCase().includes(query),
    );
  };
  const historyActive = [...store.sessions]
    .filter((item) => !item.archived && historyHit(item))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const historyArchived = [...store.sessions]
    .filter((item) => item.archived && historyHit(item))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const addSelection = () => {
    const selected = getSelection();
    if (!selected) return;
    addChip(selected.text, selected.label);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const copyReply = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setError("复制失败：剪贴板不可用");
    }
  };

  /** 停止：先放掉悬挂的确认（否则 run 会一直等），再中止请求。 */
  const stopRun = () => {
    settleConfirm(false, false);
    abortRef.current?.abort();
  };

  /** 重新拉取**当前供应商**的模型列表（打开下拉时列表为空 / 点「刷新」）。 */
  const refreshModelOptions = async () => {
    const cfg = aiConfig();
    if (cfg.baseUrl === "" || cfg.apiKey === "") {
      setModelError("先在 设置 → AI 配置供应商的 Base URL / API Key");
      return;
    }
    setModelBusy(true);
    setModelError("");
    try {
      const list = await fetchAiModels(cfg);
      if (cfg.providerId) {
        // 多供应商：把列表合并进该供应商卡片的模型配置（保留 vision/contextWindow）
        const settings = getSettings();
        const providers = settings.aiProviders.map((provider) =>
          provider.id === cfg.providerId
            ? { ...provider, models: mergeModelInfos(provider.models, list) }
            : provider,
        );
        updateSettings({ aiProviders: providers });
      } else {
        // 旧单供应商：维持 aiModelList 缓存与自动选第一个
        const settings = getSettings();
        updateSettings({
          aiModelList: list,
          ...(settings.aiModel.trim() === "" && list[0] ? { aiModel: list[0] } : {}),
        });
      }
      setModelGroups(providerGroups(getSettings()));
      setModelValue(aiConfig().model);
      if (list.length === 0) setModelError("供应商没有返回模型列表");
    } catch (e) {
      setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelBusy(false);
    }
  };

  const openModelMenu = () => {
    if (modelMenuOpen) {
      setModelMenuOpen(false);
      return;
    }
    setModelMenuOpen(true);
    setModelError("");
    const groups = providerGroups(getSettings());
    setModelGroups(groups);
    // 当前供应商还没有模型：打开即自动获取（0.39.40「剩下的有程序自动获取」）
    const cfg = aiConfig();
    if (cfg.providerId) {
      const current = groups.find((group) => group.id === cfg.providerId);
      if (!current || current.models.length === 0) void refreshModelOptions();
    } else if (groups.length === 0 || groups.every((group) => group.models.length === 0)) {
      void refreshModelOptions();
    }
  };

  const pickModel = (id: string, providerId?: string) => {
    // 多供应商：写 aiActive（供应商 + 模型）；旧单供应商只写 aiModel
    if (providerId) {
      updateSettings({ aiActive: { providerId, modelId: id }, aiModel: id });
    } else {
      updateSettings({ aiModel: id });
    }
    setModelValue(id);
    setModelMenuOpen(false);
  };

  // ---------------------------------------------------------------- 配置向导
  const cancelWizard = () => {
    setWizard(null);
    setWizardKey("");
    setWizardBaseUrl("");
    setWizardError("");
    setWizardBusy(false);
  };

  const chooseWizardPreset = (preset: AiProviderPreset) => {
    setWizard({ step: "key", preset, custom: preset.id === "custom", baseUrl: "" });
    setWizardKey("");
    setWizardBaseUrl("");
    setWizardError("");
  };

  /**
   * 输入 Key 后：先拉 /models（拿不到就用预设默认模型），再测试连接；
   * 成功才写 settings（新供应商卡片 + 设为当前使用）。
   */
  const submitWizardKey = async () => {
    if (wizard?.step !== "key" || wizardBusy) return;
    const preset = wizard.preset;
    const custom = wizard.custom === true;
    const baseUrl = (custom ? wizardBaseUrl : preset.baseUrl).trim().replace(/\/+$/, "");
    if (custom && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
      setWizardError("请填写完整的 http(s) Base URL（例如 https://api.example.com/v1）");
      return;
    }
    const key = wizardKey.trim();
    if (key === "") {
      setWizardError("请输入 API Key");
      return;
    }
    setWizardBusy(true);
    setWizardError("");
    const config = {
      baseUrl,
      apiKey: key,
      model: preset.defaultModel,
      extraHeaders: preset.extraHeaders ?? "",
    };
    let list: string[] = [];
    let listError = "";
    try {
      list = await fetchAiModels(config);
    } catch (e) {
      listError = e instanceof Error ? e.message : String(e);
    }
    const model = list[0] ?? preset.defaultModel;
    if (model === "") {
      setWizardBusy(false);
      setWizardError(
        listError
          ? `获取模型列表失败：${listError}。该接口需要手动填模型名，请到 设置 → AI 添加模型后再用。`
          : "接口没有返回模型列表，请到 设置 → AI 手动添加模型名后再用。",
      );
      return;
    }
    try {
      await aiTestConnection({ ...config, model });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setWizardBusy(false);
      setWizardError(listError ? `获取模型列表失败：${listError}\n测试连接失败：${message}` : message);
      return;
    }
    const name = custom ? providerNameFromBaseUrl(baseUrl) : preset.name;
    const provider: AiProvider = {
      id: newProviderId(),
      name,
      baseUrl,
      apiKey: key,
      extraHeaders: preset.extraHeaders ?? "",
      models: mergeModelInfos([], list.length > 0 ? list : [model]),
    };
    updateSettings({
      aiProviders: [...getSettings().aiProviders, provider],
      aiActive: { providerId: provider.id, modelId: model },
      aiBaseUrl: baseUrl,
      aiApiKey: key,
      aiModel: model,
      aiModelList: list,
    });
    setWizardBusy(false);
    setWizardKey("");
    setWizardBaseUrl("");
    setWizard({ step: "done", preset: { ...preset, name }, model });
  };

  const modelLabel = modelValue || "未配置模型";
  /** 当前激活供应商（模型下拉分组高亮用；空 = 旧单供应商）。 */
  const activeProviderId = aiConfig().providerId ?? "";
  /** 当前模型上下文窗口（0 = 未知，不显示分母）。 */
  const contextWindow = activeModelContextWindow(getSettings());

  /** 当前查看的会话是否就是正在跑的那一轮：切到别的历史会话时不显示运行行，
   *  也不隐藏那个会话回复的操作条（runRef 不触发渲染，busy/计时刷新时读到最新值）。 */
  const runningHere = busy && runRef.current?.sessionId === session?.id;

  return (
    <section
      className={`ai-panel${active ? " is-active" : " is-hidden"}`}
      aria-label="AI 对话"
      aria-hidden={!active}
    >
      <div className="ai-panel-head">
        <span className="ai-panel-title">
          <IconSparkles size={13} />
          AI 对话
        </span>
        <span className="spacer" />
        <button
          type="button"
          className={`icon-btn ai-head-btn${historyOpen ? " is-on" : ""}`}
          title="历史对话"
          aria-label="历史对话"
          aria-pressed={historyOpen}
          onClick={() => setHistoryOpen((value) => !value)}
        >
          <IconClock size={14} />
        </button>
        <button
          type="button"
          className="icon-btn ai-head-btn"
          title={busy ? "等待当前回复完成" : "新建对话（当前对话会保留在历史里）"}
          aria-label="新建对话"
          disabled={busy}
          onClick={newChat}
        >
          <IconPlus size={14} />
        </button>
        {onOpenSettings && (
          <button
            type="button"
            className="icon-btn ai-head-btn"
            title="AI 设置"
            aria-label="AI 设置"
            onClick={onOpenSettings}
          >
            <IconSettings size={14} />
          </button>
        )}
      </div>

      {historyOpen && (
        <>
          <div className="ai-history-backdrop" onMouseDown={() => setHistoryOpen(false)} />
          <div className="ai-history" role="dialog" aria-label="历史对话">
            <div className="ai-history-head">
              <span>历史对话</span>
              <span className="ai-history-count">{store.sessions.length}</span>
            </div>
            {/* 0.39.46 用户需求「agent 历史对话添加搜索功能」：按标题与用户消息正文过滤 */}
            <div className="ai-history-search">
              <input
                type="text"
                className="ai-history-search-input"
                placeholder="搜索对话…"
                spellCheck={false}
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (historyQuery) setHistoryQuery("");
                    else setHistoryOpen(false);
                  }
                }}
              />
            </div>
            <div className="ai-history-list">
              {historyActive.map((item) => (
                <div key={item.id} className="ai-history-row-wrap">
                  <button
                    type="button"
                    className={`ai-history-row${item.id === store.activeId ? " is-active" : ""}`}
                    onClick={() => openSession(item.id)}
                  >
                    <span className="ai-history-title">{item.title}</span>
                    <span className="ai-history-meta">
                      {whenLabel(item.updatedAt)} · {item.turns.filter((turn) => turn.role === "user").length} 问
                    </span>
                  </button>
                  {/* 0.39.46 用户需求「历史对话添加归档功能」 */}
                  <button
                    type="button"
                    className="ai-history-arch"
                    title="归档（从列表收起，可在「已归档」里恢复）"
                    onClick={() => toggleArchived(item.id, true)}
                  >
                    归档
                  </button>
                </div>
              ))}
              {historyActive.length === 0 && (
                <div className="ai-history-empty">
                  {historyQuery.trim() ? "没有匹配的对话" : "还没有历史对话"}
                </div>
              )}
              {historyArchived.length > 0 && (
                <>
                  <button
                    type="button"
                    className="ai-history-arch-toggle"
                    onClick={() => setArchiveOpen((value) => !value)}
                    aria-expanded={archiveOpen}
                  >
                    已归档（{historyArchived.length}）{archiveOpen ? " ▾" : " ▸"}
                  </button>
                  {archiveOpen &&
                    historyArchived.map((item) => (
                      <div key={item.id} className="ai-history-row-wrap">
                        <button
                          type="button"
                          className={`ai-history-row${item.id === store.activeId ? " is-active" : ""}`}
                          onClick={() => openSession(item.id)}
                        >
                          <span className="ai-history-title">{item.title}</span>
                          <span className="ai-history-meta">
                            {whenLabel(item.updatedAt)} · {item.turns.filter((turn) => turn.role === "user").length} 问
                          </span>
                        </button>
                        <button
                          type="button"
                          className="ai-history-arch"
                          title="取消归档（回到历史列表）"
                          onClick={() => toggleArchived(item.id, false)}
                        >
                          恢复
                        </button>
                      </div>
                    ))}
                </>
              )}
            </div>
          </div>
        </>
      )}

      <div className="ai-log" ref={listRef}>
        {turns.length === 0 && (
          <div className="ai-empty">
            输入问题开始对话。AI 可以读取/搜索当前仓库，写入前会先让你确认。
            <br />
            可直接粘贴图片/文件，或点输入框左下角的 <code>+</code> 添加附件；输入{" "}
            <code>@</code> 引用仓库文件。
            <br />
            在笔记里选中文字后，可直接「＋选中文本」或右键添加。
          </div>
        )}
        {turns.map((turn, index) => {
          const blocks = turn.role === "assistant" ? (turn.blocks ?? []) : [];
          const isPending =
            turn.role === "assistant" && turn.content === "" && blocks.length === 0;
          // 断电/重启前留下的空占位（没有 busy 在跑它）不展示
          if (isPending && !(busy && index === turns.length - 1)) return null;
          return (
            <div key={index} className={`ai-msg is-${turn.role}`}>
              {turn.role === "assistant" && <div className="ai-role">AI</div>}
              {turn.role === "assistant" ? (
                blocks.length > 0 ? (
                  <div className="ai-blocks">
                    {(() => {
                      const toolCount = blocks.filter((block) => block.kind !== "text").length;
                      const toolsOpen = openToolTurns.has(index);
                      const isRunning = busy && index === turns.length - 1;
                      // 折叠时只留正文 text 块；展开后按原顺序连工具卡一起显示
                      const shown = toolsOpen
                        ? blocks
                        : blocks.filter((block) => block.kind === "text");
                      return (
                        <>
                          {toolCount > 0 && (
                            <button
                              type="button"
                              className={`ai-tools-toggle${toolsOpen ? " is-open" : ""}`}
                              title={toolsOpen ? "收起工作过程" : "展开查看工作过程"}
                              onClick={() =>
                                setOpenToolTurns((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(index)) next.delete(index);
                                  else next.add(index);
                                  return next;
                                })
                              }
                            >
                              <span className="ai-tools-toggle-label">
                                {isRunning ? "工作中" : "已工作"}
                                {!isRunning && turn.elapsedMs !== undefined
                                  ? ` ${formatReplyElapsed(turn.elapsedMs)}`
                                  : ""}
                                {` · ${toolCount} 个工具调用`}
                              </span>
                              <span className="ai-tools-caret" aria-hidden>
                                ›
                              </span>
                            </button>
                          )}
                          {shown.map((block, blockIndex) =>
                            block.kind === "text" ? (
                              <AiMarkdown key={blockIndex} text={block.text} />
                            ) : (
                              <ToolCard key={block.id} block={block} />
                            ),
                          )}
                        </>
                      );
                    })()}
                  </div>
                ) : (
                  <AiMarkdown text={turn.content} />
                )
              ) : (
                <>
                  {(turn.attachments?.length ?? 0) > 0 && (
                    <div className="ai-msg-attach-row">
                      {turn.attachments!.map((attachment, attachmentIndex) => (
                        <AttachmentCard
                          key={`${attachment.name}-${attachmentIndex}`}
                          attachment={attachment}
                        />
                      ))}
                    </div>
                  )}
                  <div className="ai-bubble">{turn.display ?? turn.content}</div>
                  {/* 0.39.54（12-09 用户反馈「上一轮对话添加编辑功能，可以修改
                      内容后重新发送」）：只有最后一条用户消息可编辑 */}
                  {index === lastUserTurnIndex && !busy && (
                    <button
                      type="button"
                      className="ai-msg-edit"
                      title="编辑后重新发送"
                      aria-label="编辑后重新发送"
                      onClick={() => beginEditTurn(index)}
                    >
                      <IconPenLine size={12} />
                      编辑
                    </button>
                  )}
                </>
              )}
              {/* 0.39.44 用户需求「生成完回复后，才有复制选项和生成时间，而不是
                  运行过程中就有复制选项」：正在跑的最后一条不显示操作条 */}
              {turn.role === "assistant" &&
                !isPending &&
                turn.content !== "" &&
                !(runningHere && index === turns.length - 1) && (
                <div className="ai-msg-tools">
                  <button
                    type="button"
                    title="复制回复"
                    aria-label="复制回复"
                    onClick={() => void copyReply(turn.content)}
                  >
                    <IconCopy size={13} />
                  </button>
                  {onInsert && (
                    <button
                      type="button"
                      title="插入到笔记光标处"
                      aria-label="插入到笔记光标处"
                      onClick={() => onInsert(turn.content)}
                    >
                      <IconPenLine size={13} />
                    </button>
                  )}
                  {turn.elapsedMs !== undefined && (
                    <span className="ai-msg-elapsed" title="本轮回答的生成耗时（不是时刻）">
                      耗时 {formatReplyElapsed(turn.elapsedMs)}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {/* 0.39.44 用户需求「agent 执行中，参考 zcode 要有运行提示。左侧动态
            动画，右侧显示执行时间」：运行中在消息流末尾常驻一行（工具卡下方） */}
        {runningHere && (
          <div className="ai-running" role="status" aria-live="polite">
            <span className="ai-running-spinner" aria-hidden />
            <span className="ai-running-label">工作中</span>
            <span className="ai-running-time">{formatRunElapsed(runElapsedSec)}</span>
          </div>
        )}
      </div>

      {!runningHere && session?.usage && (
        /* 0.39.47 用户需求「agent 添加上下文使用信息，token 使用量信息」：
           网关不返回 usage 时按字符估算，前缀「约」。 */
        <div
          className="ai-usage"
          title={
            session.usage.estimated
              ? "供应商没有返回 usage，按字符估算（约）"
              : "供应商返回的真实 token 用量"
          }
        >
          <span>
            {session.usage.estimated ? "约 " : ""}本轮 {formatTokens(session.usage.input)} in /{" "}
            {formatTokens(session.usage.output)} out
          </span>
          {session.usage.context > 0 && (
            <span>
              {" "}
              · 上下文 {formatTokens(session.usage.context)}
              {contextWindow > 0 ? `/${formatTokens(contextWindow)}` : ""}
            </span>
          )}
        </div>
      )}

      {error && <div className="ai-error">{error}</div>}

      {confirmReq && (
        <div className="ai-confirm" role="alertdialog" aria-label="工具调用确认">
          <div className="ai-confirm-title">
            允许执行 <b>{confirmReq.tool}</b>？
            <span className="ai-confirm-summary">{confirmReq.summary}</span>
          </div>
          <pre className="ai-confirm-args">{clipText(prettyJson(confirmReq.args), 6000)}</pre>
          <input
            className="ai-confirm-input"
            value={confirmFeedback}
            placeholder="修改意见（可选）：例如标题改成…，日期用今天"
            onChange={(event) => setConfirmFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && confirmFeedback.trim() !== "") {
                event.preventDefault();
                settleConfirm(false, false, confirmFeedback);
              }
            }}
          />
          <div className="ai-confirm-actions">
            <button type="button" className="is-primary" onClick={() => settleConfirm(true, false)}>
              允许
            </button>
            <button type="button" onClick={() => settleConfirm(true, true)}>
              本会话允许
            </button>
            <button type="button" className="is-danger" onClick={() => settleConfirm(false, false)}>
              拒绝
            </button>
            <button
              type="button"
              className={confirmFeedback.trim() !== "" ? "is-primary" : undefined}
              disabled={confirmFeedback.trim() === ""}
              title="拒绝本次调用，并把修改意见交给 AI 重新生成参数"
              onClick={() => settleConfirm(false, false, confirmFeedback)}
            >
              让 AI 修改
            </button>
          </div>
        </div>
      )}

      {wizard && (
        <div className="ai-setup-wizard" role="dialog" aria-label="配置 AI 模型">
          {wizard.step === "provider" && (
            <>
              <div className="ai-wizard-title">还没有配置模型</div>
              <div className="ai-wizard-text">选择一个供应商，我会带你完成配置（只需一次）。</div>
              <div className="ai-wizard-providers">
                {AI_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="ai-wizard-provider"
                    onClick={() => chooseWizardPreset(preset)}
                  >
                    <span className="ai-wizard-provider-name">{preset.name}</span>
                    {preset.note && <span className="ai-wizard-provider-note">{preset.note}</span>}
                  </button>
                ))}
                <button
                  type="button"
                  className="ai-wizard-provider"
                  onClick={() => chooseWizardPreset(CUSTOM_PRESET)}
                >
                  <span className="ai-wizard-provider-name">{CUSTOM_PRESET.name}</span>
                  <span className="ai-wizard-provider-note">{CUSTOM_PRESET.note}</span>
                </button>
              </div>
              <div className="ai-wizard-actions">
                <button type="button" className="btn btn-mini" onClick={cancelWizard}>
                  取消
                </button>
              </div>
            </>
          )}
          {wizard.step === "key" && (
            <>
              <div className="ai-wizard-title">配置 {wizard.preset.name}</div>
              {wizard.custom ? (
                <input
                  type="text"
                  className="ai-wizard-input"
                  value={wizardBaseUrl}
                  placeholder="Base URL，例如 https://api.example.com/v1"
                  spellCheck={false}
                  onChange={(event) => setWizardBaseUrl(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      cancelWizard();
                    }
                  }}
                />
              ) : (
                <div className="ai-wizard-text">
                  接口地址：<code>{wizard.preset.baseUrl}</code>。在供应商控制台创建 API Key 后粘贴到这里。
                </div>
              )}
              <input
                type="password"
                className="ai-wizard-input"
                value={wizardKey}
                placeholder="粘贴 API Key"
                autoFocus={!isMobile()}
                onChange={(event) => setWizardKey(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitWizardKey();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    cancelWizard();
                  }
                }}
              />
              {wizardError && <div className="ai-wizard-error">{wizardError}</div>}
              <div className="ai-wizard-actions">
                <button
                  type="button"
                  className="btn btn-mini btn-primary"
                  disabled={wizardBusy || wizardKey.trim() === ""}
                  onClick={() => void submitWizardKey()}
                >
                  {wizardBusy ? "测试连接中…" : "连接"}
                </button>
                <button
                  type="button"
                  className="btn btn-mini"
                  onClick={() => {
                    setWizard({ step: "provider" });
                    setWizardKey("");
                    setWizardError("");
                  }}
                >
                  返回
                </button>
                <button type="button" className="btn btn-mini" onClick={cancelWizard}>
                  取消
                </button>
              </div>
            </>
          )}
          {wizard.step === "done" && (
            <>
              <div className="ai-wizard-title">配置成功</div>
              <div className="ai-wizard-text">
                已添加「{wizard.preset.name} · {wizard.model}」，现在可以正常对话了。
              </div>
              <div className="ai-wizard-actions">
                <button
                  type="button"
                  className="btn btn-mini btn-primary"
                  onClick={() => {
                    setWizard(null);
                    requestAnimationFrame(() => inputRef.current?.focus());
                  }}
                >
                  开始对话
                </button>
                <button
                  type="button"
                  className="btn btn-mini"
                  onClick={() => {
                    setWizard(null);
                    onOpenSettings?.();
                  }}
                >
                  打开 AI 设置
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="ai-compose">
        {mention && suggestions.length > 0 && (
          <div className="ai-mention" role="listbox" aria-label="引用文件">
            {suggestions.map((path, index) => {
              const dir = dirName(path);
              return (
                <button
                  key={path}
                  type="button"
                  role="option"
                  aria-selected={index === Math.min(mentionIndex, suggestions.length - 1)}
                  className={`ai-mention-row${index === Math.min(mentionIndex, suggestions.length - 1) ? " is-active" : ""}`}
                  onMouseDown={(event) => {
                    // 保住输入框焦点：mousedown 默认会让 textarea 先 blur
                    event.preventDefault();
                    applyMention(path);
                  }}
                  onMouseEnter={() => setMentionIndex(index)}
                >
                  <IconFileText size={13} />
                  <span className="ai-mention-name">{baseName(path)}</span>
                  {dir && <span className="ai-mention-dir">{dir}</span>}
                </button>
              );
            })}
          </div>
        )}

        {/* 0.39.54（12-09 用户反馈「选中文本时 agent 对话框内容会上移，取消又
            回退，看起来像抖动」）：这一行**常驻占位**——条件挂载会让下方输入区
            高度变化，面板总高固定时上方消息列表被挤压/回弹。空行由 CSS 的
            min-height 撑住，内容出现/消失不再改变布局高度。 */}
        <div className="ai-context-row">
          {selectionAvailable && (
            <button
              type="button"
              className="ai-context-add"
              title="把编辑器里当前选中的文字加入本轮提问"
              onMouseDown={(event) => event.preventDefault()}
              onClick={addSelection}
            >
              ＋ 选中文本
            </button>
          )}
          {chips.map((chip) => (
            <span key={chip.id} className="ai-context-chip" title={`${chip.label}\n${chip.text.slice(0, 200)}`}>
              <span className="ai-context-label">{chip.label}</span>
              <button
                type="button"
                className="ai-context-remove"
                title="移除这段选中文本"
                aria-label="移除选中文本"
                onClick={() => setChips((prev) => prev.filter((item) => item.id !== chip.id))}
              >
                ×
              </button>
            </span>
          ))}
          {editingTurnIndex !== null && (
            <span className="ai-context-chip is-edit">
              <span className="ai-context-label">正在编辑上一轮提问</span>
              <button
                type="button"
                className="ai-context-remove"
                title="取消编辑（Esc）"
                aria-label="取消编辑"
                onClick={() => setEditingTurnIndex(null)}
              >
                ×
              </button>
            </span>
          )}
        </div>

        <div className="ai-inputwrap">
          {attachments.length > 0 && (
            <div className="ai-attach-row">
              {attachments.map((attachment) => (
                <AttachmentCard
                  key={attachment.id}
                  attachment={attachment}
                  onRemove={() =>
                    setAttachments((prev) => prev.filter((item) => item.id !== attachment.id))
                  }
                />
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            className="ai-input"
            rows={2}
            spellCheck={false}
            value={input}
            placeholder={aiConfigured() ? "提出后续修改要求" : "发送任意消息开始配置模型…"}
            onPaste={handlePaste}
            onChange={(event) => {
              const value = event.target.value;
              setInput(value);
              syncMention(value, event.target.selectionStart ?? value.length);
            }}
            onKeyUp={(event) => syncMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
            onClick={(event) => syncMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
            onBlur={() => setMention(null)}
            onKeyDown={(event) => {
              // 中文输入法组词中：Enter/Esc/方向键都归 IME，不能拿去发送或选候选
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              // 候选下拉打开时：上下选择、Enter/Tab 采用、Esc 只收下拉
              if (mention && suggestions.length > 0) {
                const last = suggestions.length - 1;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setMentionIndex((i) => (i >= last ? 0 : i + 1));
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setMentionIndex((i) => (i <= 0 ? last : i - 1));
                  return;
                }
                if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                  event.preventDefault();
                  applyMention(suggestions[Math.min(mentionIndex, last)]);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setMention(null);
                  return;
                }
              }
              if (event.key === "Escape" && editingTurnIndex !== null) {
                event.preventDefault();
                event.stopPropagation();
                setEditingTurnIndex(null);
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="ai-input-footer">
            <button
              type="button"
              className="ai-attach-btn"
              title="添加附件（也可直接粘贴图片/文件）"
              aria-label="添加附件"
              onClick={() => fileInputRef.current?.click()}
            >
              <IconPlus size={15} />
            </button>
            <input
              ref={fileInputRef}
              className="ai-attach-input"
              type="file"
              multiple
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (files.length > 0) void addFiles(files);
              }}
            />
            <button
              type="button"
              className={`ai-mode-chip${autoApprove ? " is-auto" : ""}`}
              title={
                autoApprove
                  ? "完全访问：写工具不再逐次确认（点击切回确认模式）"
                  : "写操作需确认（点击切换完全访问）"
              }
              onClick={() => setAutoApprove((value) => !value)}
            >
              <IconShield size={13} />
              {autoApprove ? "完全访问" : "写操作需确认"}
              <IconChevronDown size={11} />
            </button>
            <span className="spacer" />
            <span className="ai-model-wrap">
              <button
                type="button"
                className={`ai-model-chip${modelMenuOpen ? " is-open" : ""}`}
                title={`当前模型：${modelLabel}（点击切换）`}
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openModelMenu}
              >
                <span className="ai-model-label">{modelLabel}</span>
                <IconChevronDown size={11} />
              </button>
              {modelMenuOpen && (
                <>
                  <div className="ai-model-backdrop" onMouseDown={() => setModelMenuOpen(false)} />
                  <div className="ai-model-menu" role="listbox" aria-label="切换模型">
                    <div className="ai-model-menu-head">
                      <span>切换模型</span>
                      <button
                        type="button"
                        className="ai-model-refresh"
                        title="从供应商 /models 重新获取模型列表"
                        disabled={modelBusy}
                        onClick={() => void refreshModelOptions()}
                      >
                        {modelBusy ? "获取中…" : "刷新列表"}
                      </button>
                    </div>
                    {modelError && <div className="ai-model-error">{modelError}</div>}
                    <div className="ai-model-list">
                      {modelGroups.length === 0 && !modelBusy && !modelError && (
                        <div className="ai-model-hint">
                          还没有模型列表：在设置里配置供应商后点「刷新列表」。
                        </div>
                      )}
                      {modelGroups.map((group) => {
                        const activeHere = activeProviderId === group.id;
                        return (
                          <div key={group.id || "legacy"} className="ai-model-group">
                            <div className="ai-model-group-name" title={group.name}>
                              {group.name}
                            </div>
                            {group.models.length === 0 && (
                              <div className="ai-model-hint">该供应商还没有模型，可从 /models 获取。</div>
                            )}
                            {group.models.map((id) => (
                              <button
                                key={`${group.id}:${id}`}
                                type="button"
                                role="option"
                                aria-selected={activeHere && id === modelValue}
                                title={id}
                                className={`ai-model-row${activeHere && id === modelValue ? " is-active" : ""}`}
                                onClick={() => pickModel(id, group.id || undefined)}
                              >
                                <span className="ai-model-name">{id}</span>
                                {activeHere && id === modelValue && <IconCheck size={12} />}
                              </button>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </span>
            {busy ? (
              <button
                type="button"
                className="ai-send is-stop"
                title="停止生成"
                aria-label="停止生成"
                onClick={stopRun}
              >
                <IconStop size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="ai-send"
                title="发送（Enter）"
                aria-label="发送"
                disabled={!input.trim() && attachments.length === 0}
                onClick={() => void send()}
              >
                <IconArrowUp size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
