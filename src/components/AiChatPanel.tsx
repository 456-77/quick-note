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
import {
  makeAttachmentRef,
  readChatAttachment,
  storeChatAttachment,
} from "../lib/ai/attachmentStore";
import type { AgentContentPart } from "../lib/ai/engine";
import { runAgent } from "../lib/ai/engine";
import {
  AGENT_MODE_LABEL,
  AGENT_MODE_OPTIONS,
  normalizeAgentMode,
  type AgentMode,
} from "../lib/ai/agentMode";
import { summarizeChanges } from "../lib/ai/changes";
import { listEntries } from "../lib/api";
import { openLightbox } from "../lib/lightbox";
import { clipText } from "../lib/ai/paths";
import type {
  AgentContext,
  AgentDomainRuntime,
  AgentEvent,
  FileChange,
  ConfirmDecision,
  ConfirmRequest,
  EditorEditResult,
  ToolRuntime,
} from "../lib/ai/types";
import { aiConfig, aiTestConnection, fetchAiModels } from "../lib/aiVision";
import { filterModelGroups, mergeModelInfos, newProviderId, providerGroups, providerNameFromBaseUrl, type ProviderGroup } from "../lib/ai/providers";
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
  IconSearch,
  IconSettings,
  IconShield,
  IconSparkles,
  IconStop,
  IconWrench,
  IconX,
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
  /** 面板不可见时后台完成一轮（0.39.55，12-10 用户反馈「收起 agent 面板，
   *  后台执行完后这里展示一个红点」）。 */
  onBackgroundDone?: () => void;
  /** 业务领域工具运行时（0.40.9）：语句库 / 工时记录 / 标签 / 单词本 / 待办。 */
  domainTools?: Partial<AgentDomainRuntime>;
  /** 默认附件保存目录（库内配置 pastedImageFolder；save_attachment 工具不传 path 时用）。 */
  attachmentFolder?: string;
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

/** 0.40.8 用户反馈「选中了文本进行提问，这里为什么不标注选中文本」：用户消息
 *  旁边显式标注本次提问附带的选中文本。只存前段预览（完整文本已并进 content
 *  发给模型，不重复落盘），length 用来提示还有多少字被折叠。 */
type UserSelectionNote = { label: string; text: string; length: number };
const MAX_SELECTION_NOTE_CHARS = 1200;

/** 一轮对话。`display` = 输入框里用户真正写的内容；`content` 是发给模型的版本
 *  （可能追加了 @ 引用文件/选中文本），历史里保留它，后续追问还能看到上下文。 */
type Turn =
  | {
      role: "user";
      content: string;
      display?: string;
      attachments?: AttachmentMeta[];
      /** 本轮附带的选中文本标注（0.40.8）。 */
      selections?: UserSelectionNote[];
    }
  /** elapsedMs：本轮从发问到收尾的耗时（0.39.44 用户需求「生成完后才有复制选项
   *  和生成时间」）；旧历史没有这个字段，渲染时不显示时间。
   *  finishedAt（0.39.55，12-10 用户反馈「这里改成工作时刻，而不是耗时」）：
   *  本轮工作的完成时刻——回复下方显示 HH:mm，耗时只在工具调用折叠头里显示。 */
  | {
      role: "assistant";
      content: string;
      blocks?: Block[];
      elapsedMs?: number;
      finishedAt?: number;
      /** 本轮 agent 改了哪些文件（0.39.61「N 个文件已更改」卡片）。 */
      changes?: FileChange[];
    };

/** 一次会话（历史对话列表的一行）。archived = 归档（0.39.46 用户需求「历史
 *  对话添加归档功能」）：从主列表收起，底部「已归档」分组里可恢复。 */
type Session = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: Turn[];
  archived?: boolean;
  /** 用户手动改过标题（0.39.55「对话添加重命名功能」）：之后新消息不再自动顶掉。 */
  titleLocked?: boolean;
  /** 最近一轮的 token 用量（0.39.47；刷新后仍展示，方便回看上下文占用）。 */
  usage?: TokenUsage;
  /** 该会话自己的权限模式（0.39.55，12-10 用户反馈「底部的这些选项互不干扰」）：
   *  切换对话不串，默认 false = 写操作需确认。 */
  autoApprove?: boolean;
  /** 该会话自己的模型选择（同上「互不干扰」）：未设置时沿用全局激活模型。 */
  model?: { providerId: string; modelId: string };
  /** 该会话自己的对话模式（0.40.15，12-24 需求「agent添加模式：简单提问题，agent」）：
   *  "agent" 带工具与系统提示；"chat" 简单提问（纯问答）；未设置时按 agent。 */
  mode?: AgentMode;
};

/** 本次输入附带的选中文本（不落进历史消息的 display，只并进 content）。 */
type ContextChip = { id: number; label: string; text: string };

/** 正在跑的一轮 agent：blocks/text 先写进 run 对象，40ms 合帧刷进会话状态。
 *  startedAt 用于计算生成耗时（0.39.44）；abort/flushTimer 跟着 run 走
 *  （0.39.55 多会话并行：每个会话一条独立的运行态，互不覆盖）。 */
type RunState = {
  sessionId: string;
  turnIndex: number;
  blocks: Block[];
  text: string;
  hadTool: boolean;
  startedAt: number;
  flushTimer: number | null;
  abort: AbortController;
  /** 本轮文件变更汇总（0.39.61；done 事件到达后填入，flushNow 写进 turn）。 */
  changes: FileChange[];
};

/** 等待用户确认的写工具调用（0.39.55 多会话并行：按到达顺序排队，一次只
 *  显示一个确认条；确认的归属会话跟着记录走，不串到别的对话）。 */
type PendingConfirm = {
  sessionId: string;
  request: ConfirmRequest;
  resolve: (decision: ConfirmDecision) => void;
};

const SESSION_KEY = "quicknote.aiChatSessions.v1";
/**
 * 每个仓库独立的会话存储键（12-16 用户反馈「为什么不同仓库共用一个 agent，
 * 历史对话也被共用」）：此前的单一全局键让所有仓库共享同一份对话历史。
 */
function sessionKey(vault: string | null): string {
  return `${SESSION_KEY}:${vault ?? ""}`;
}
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

/** 完成时刻 `HH:mm`（0.39.55，12-10 用户反馈「这里改成工作时刻，而不是耗时」：
 *  回复下方显示的是「几点完成」，耗时留在工具调用折叠头里）。 */
function formatClock(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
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
  const ref = typeof raw.ref === "string" && raw.ref.trim() !== "" ? raw.ref.trim() : undefined;
  return { name: raw.name, mime: raw.mime, size: raw.size, kind, ref };
}

/** 归一化一条文件变更（历史数据容错；0.39.61）。 */
function normalizeFileChange(value: unknown): FileChange | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  if (path === "") return null;
  const kind = raw.kind === "create" || raw.kind === "delete" ? raw.kind : "modify";
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined);
  return {
    path,
    kind,
    added: num(raw.added),
    removed: num(raw.removed),
    approximate: raw.approximate === true ? true : undefined,
  };
}

function normalizeSelectionNote(value: unknown): UserSelectionNote | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const text = typeof raw.text === "string" ? raw.text.slice(0, MAX_SELECTION_NOTE_CHARS) : "";
  if (text === "") return null;
  const label = typeof raw.label === "string" && raw.label.trim() !== "" ? raw.label : "选中文本";
  const length =
    typeof raw.length === "number" && Number.isFinite(raw.length) && raw.length > 0
      ? Math.max(Math.trunc(raw.length), text.length)
      : text.length;
  return { label, text, length };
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
    const selections = Array.isArray(raw.selections)
      ? raw.selections
          .map(normalizeSelectionNote)
          .filter((note): note is UserSelectionNote => note !== null)
      : undefined;
    return {
      role: "user",
      content: raw.content,
      display: typeof raw.display === "string" ? raw.display : undefined,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      selections: selections && selections.length > 0 ? selections : undefined,
    };
  }
  if (raw.role === "assistant" && typeof raw.content === "string") {
    const blocks = Array.isArray(raw.blocks)
      ? raw.blocks.map(normalizeBlock).filter((block): block is Block => block !== null)
      : undefined;
    const changes = Array.isArray(raw.changes)
      ? raw.changes.map(normalizeFileChange).filter((change): change is FileChange => change !== null)
      : undefined;
    return {
      role: "assistant",
      content: raw.content,
      blocks,
      changes: changes && changes.length > 0 ? changes : undefined,
      elapsedMs:
        typeof raw.elapsedMs === "number" && Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0
          ? raw.elapsedMs
          : undefined,
      finishedAt:
        typeof raw.finishedAt === "number" && Number.isFinite(raw.finishedAt) && raw.finishedAt > 0
          ? raw.finishedAt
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
    titleLocked: raw.titleLocked === true ? true : undefined,
    usage,
    autoApprove: raw.autoApprove === true ? true : undefined,
    mode: raw.mode === "chat" ? "chat" : raw.mode === "agent" ? "agent" : undefined,
    model:
      raw.model &&
      typeof raw.model === "object" &&
      typeof (raw.model as { modelId?: unknown }).modelId === "string" &&
      (raw.model as { modelId: string }).modelId.trim() !== ""
        ? {
            providerId:
              typeof (raw.model as { providerId?: unknown }).providerId === "string"
                ? (raw.model as { providerId: string }).providerId
                : "",
            modelId: (raw.model as { modelId: string }).modelId,
          }
        : undefined,
  };
}

/** 持久化前压缩：工具参数/结果/长文本各截一刀，避免一个卡片把 1.5MB 配额吃穿。 */
function compactTurn(turn: Turn): Turn {
  if (turn.role === "user") return { ...turn };
  return {
    role: "assistant",
    content: turn.content,
    // 0.39.55：耗时/完成时刻跟着压缩结果一起保留（旧实现落盘时丢了 elapsedMs，
    // 刷新后回复下方的时间就不见了）
    elapsedMs: turn.elapsedMs,
    finishedAt: turn.finishedAt,
    // 0.39.61：变更汇总跟着压缩结果保留（刷新后仍能看「本轮改了哪些文件」）
    changes: turn.changes?.slice(0, 60),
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
function saveSessions(vault: string | null, sessions: Session[], activeId: string): void {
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
    localStorage.setItem(sessionKey(vault), raw);
  } catch {
    // 存不进去只影响下次启动的历史，本轮会话照常
  }
}

/** 解析一份存储的 JSON；无效或没有会话返回 null。 */
function parseStore(raw: string | null): { sessions: Session[]; activeId: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { sessions?: unknown; activeId?: unknown };
    const sessions = Array.isArray(parsed.sessions)
      ? parsed.sessions.map(normalizeSession).filter((session): session is Session => session !== null)
      : [];
    if (sessions.length === 0) return null;
    const activeId =
      typeof parsed.activeId === "string" && sessions.some((session) => session.id === parsed.activeId)
        ? parsed.activeId
        : sessions[0].id;
    return { sessions, activeId };
  } catch {
    return null;
  }
}

function loadSessions(vault: string | null): { sessions: Session[]; activeId: string } {
  try {
    const key = sessionKey(vault);
    const own = parseStore(localStorage.getItem(key));
    if (own) return own;
    // 旧版单一全局键（升级前所有仓库共用）：一次性迁移给最先打开 AI 面板的仓库，
    // 其他仓库从此各用各的键。解析成功才迁移，避免把坏数据搬过去。
    if (vault) {
      const legacyRaw = localStorage.getItem(SESSION_KEY);
      const legacy = parseStore(legacyRaw);
      if (legacy && legacyRaw) {
        try {
          localStorage.setItem(key, legacyRaw);
          localStorage.removeItem(SESSION_KEY);
        } catch {
          // 写不进去就本次先用着（下次再试）
        }
        return legacy;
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

/**
 * 「N 个文件已更改」卡片（0.39.61，12-14 用户需求「agent 修改文件不要备份，
 * 太占空间了。参考 zcode，列出哪部分修改了」）。
 *
 * 只展示本轮 agent 的写入结果：文件名 + 父目录 + 行数（编辑器工具精确，
 * run_command 改的文件显示「已修改」——不做文件备份，所以没有旧内容可 diff）。
 * 行尾「打开」直接打开该文件。
 */
function FileChangesCard({
  changes,
  collapsed,
  onToggle,
  onOpen,
}: {
  changes: FileChange[];
  collapsed: boolean;
  onToggle: () => void;
  onOpen: (path: string) => void;
}) {
  const stats = summarizeChanges(changes);
  return (
    <div className={`ai-changes${collapsed ? " is-collapsed" : ""}`}>
      <button
        type="button"
        className="ai-changes-head"
        aria-expanded={!collapsed}
        title={collapsed ? "展开改动清单" : "收起改动清单"}
        onClick={onToggle}
      >
        <span className="ai-changes-caret" aria-hidden>
          {collapsed ? "›" : "⌄"}
        </span>
        <span className="ai-changes-title">{stats.files} 个文件已更改</span>
        {stats.added > 0 && <span className="ai-changes-add">+{stats.added}</span>}
        {stats.removed > 0 && <span className="ai-changes-del">-{stats.removed}</span>}
      </button>
      {!collapsed && (
        <div className="ai-changes-list">
          {changes.map((change) => {
            const slash = change.path.lastIndexOf("/");
            const name = slash >= 0 ? change.path.slice(slash + 1) : change.path;
            const dir = slash >= 0 ? change.path.slice(0, slash + 1) : "";
            return (
              <div className="ai-changes-row" key={change.path}>
                <IconFileText size={12} className="ai-changes-icon" />
                <span className="ai-changes-name" title={change.path}>
                  {name}
                </span>
                {dir !== "" && <span className="ai-changes-path">{dir}</span>}
                <span className="ai-changes-mark">
                  {change.kind === "create" ? (
                    <span className="ai-changes-new">新建</span>
                  ) : change.kind === "delete" ? (
                    <span className="ai-changes-del">删除</span>
                  ) : change.approximate ? (
                    <span className="ai-changes-mod">已修改</span>
                  ) : (
                    <>
                      {(change.added ?? 0) > 0 && (
                        <span className="ai-changes-add">+{change.added}</span>
                      )}
                      {(change.removed ?? 0) > 0 && (
                        <span className="ai-changes-del">-{change.removed}</span>
                      )}
                    </>
                  )}
                </span>
                <button
                  type="button"
                  className="ai-changes-open"
                  title={`打开 ${change.path}`}
                  onClick={() => onOpen(change.path)}
                >
                  打开
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 工具调用卡片：标题行常显，参数/结果展开看。 */
function ToolCard({ block }: { block: ToolBlock }) {  const [open, setOpen] = useState(false);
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

/** 附件卡片：ZCode 风格的文件名 + 类型标签；composer 里带移除按钮。
 *  0.40.10（12-22 用户反馈「点击聊天中的附件要支持预览」）：传 onPreview 时
 *  卡片可点击/可键盘聚焦，点一下打开预览（图片走灯箱、文本走文本预览弹窗）。 */
function AttachmentCard({
  attachment,
  onRemove,
  onPreview,
}: {
  attachment: AttachmentMeta;
  onRemove?: () => void;
  onPreview?: () => void;
}) {
  const Icon =
    attachment.kind === "image" ? IconImage : attachment.kind === "text" ? IconFileText : IconPaperclip;
  return (
    <div
      className={`ai-attach-card${onPreview ? " is-previewable" : ""}`}
      role={onPreview ? "button" : undefined}
      tabIndex={onPreview ? 0 : undefined}
      title={`${attachment.name}\n${attachment.mime} · ${formatBytes(attachment.size)}${
        onPreview ? "\n点击预览" : ""
      }`}
      onClick={
        onPreview
          ? (event) => {
              event.stopPropagation();
              onPreview();
            }
          : undefined
      }
      onKeyDown={
        onPreview
          ? (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              onPreview();
            }
          : undefined
      }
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
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** 0.40.8 用户反馈「选中了文本进行提问，这里为什么不标注选中文本」：用户消息
 *  上方的选中文本卡片——带「选中文本」标识 + 来源 label + 预览，长文本可展开。 */
function UserSelectionNoteCard({ note }: { note: UserSelectionNote }) {
  const [expanded, setExpanded] = useState(false);
  const truncated = note.length > note.text.length;
  const longEnough = note.text.length > 80 || truncated || note.text.includes("\n");
  return (
    <div className="ai-msg-selection" title={`选中文本：${note.label}`}>
      <div className="ai-msg-selection-head">
        <span className="ai-msg-selection-tag">选中文本</span>
        <span className="ai-msg-selection-label">{note.label}</span>
        <span className="ai-msg-selection-chars">{note.length} 字</span>
      </div>
      <div className={`ai-msg-selection-text${expanded ? " is-expanded" : ""}`}>{note.text}</div>
      {longEnough && (
        <button
          type="button"
          className="ai-msg-selection-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : "展开"}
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
  onBackgroundDone,
  domainTools,
  attachmentFolder,
}: AiChatPanelProps) {
  const [store, setStore] = useState<{ vault: string | null; sessions: Session[]; activeId: string }>(
    () => ({ vault, ...loadSessions(vault) }),
  );
  const activeIdRef = useRef(store.activeId);
  const storeRef = useRef(store);
  useEffect(() => {
    activeIdRef.current = store.activeId;
    storeRef.current = store;
  }, [store]);
  // 切换仓库（12-16 用户反馈「不同仓库共用历史对话」）：旧仓库的会话先落盘，
  // 正在跑的 run 必须中止——它的工具绑定的是旧仓库路径，切走后不能继续动旧仓库；
  // 再加载目标仓库自己的会话列表。面板是常驻挂载的，这一步不放的话 store 会跨仓库串。
  useEffect(() => {
    if (storeRef.current.vault === vault) return;
    saveSessions(storeRef.current.vault, storeRef.current.sessions, storeRef.current.activeId);
    for (const run of runsRef.current.values()) run.abort.abort();
    for (const pending of confirmQueueRef.current.splice(0)) pending.resolve({ approved: false });
    setConfirmState(null);
    runsRef.current.clear();
    setRunningIds(new Set());
    setSessionErrors({});
    setInput("");
    setChips([]);
    setAttachments([]);
    setPickedRefs([]);
    setEditingTurnIndex(null);
    setOpenToolTurns(new Set());
    setHistoryOpen(false);
    setError(null);
    const next = { vault, ...loadSessions(vault) };
    activeIdRef.current = next.activeId;
    storeRef.current = next;
    setStore(next);
  }, [vault]);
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
  /**
   * 正在运行的会话集合（0.39.55，12-10 用户反馈「一个对话正在执行时，切换
   * 对话，发现底部显示状态是执行中。不能够多个对话同时运行吗」）：运行态按
   * 会话隔离，这里只负责让 UI 感知哪些会话在跑。
   */
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(() => new Set());
  /** 运行中已用秒数（每秒刷新一次；跟随当前查看的会话）。 */
  const [runElapsedSec, setRunElapsedSec] = useState(0);
  /** 面板级错误（模型列表刷新/复制失败等）。 */
  const [error, setError] = useState<string | null>(null);
  /** 会话级错误（请求/工具失败）：跟着会话走，切到别的对话不串显示。 */
  const [sessionErrors, setSessionErrors] = useState<Record<string, string>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 历史对话搜索词（0.39.46 用户需求「agent 历史对话添加搜索功能」）。 */
  const [historyQuery, setHistoryQuery] = useState("");
  /** 已归档分组是否展开（0.39.46 用户需求「历史对话添加归档功能」）。 */
  const [archiveOpen, setArchiveOpen] = useState(false);
  /**
   * 当前模型（0.39.40 用户需求「同时在对话框用户可以手动切换模型」）。
   * 0.39.55（12-10 用户反馈「底部的这些选项互不干扰」）：模型跟着会话走——
   * 每个会话记自己的选择，切换会话时底部显示的是那个对话的模型。
   */
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  /** 对话模式菜单（0.40.15，12-24 需求「agent添加模式：简单提问题，agent」）。 */
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  /** 模型下拉搜索词（12-15 需求「切换模型添加搜索选项」；打开菜单时清空）。 */
  const [modelQuery, setModelQuery] = useState("");
  /** 按供应商分组的模型列表（0.39.47 多厂商；空 id = 迁移前的旧单供应商）。 */
  const [modelGroups, setModelGroups] = useState<ProviderGroup[]>(() => providerGroups(getSettings()));
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  // 设置页改了模型 / 重新拉了列表：下拉同步（会话模型在渲染期派生）
  useEffect(
    () =>
      onSettingsChange((next) => {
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
  /** 收起的「N 个文件已更改」卡片（0.39.61；默认展开，用户点折叠头才收起）。 */
  const [collapsedChanges, setCollapsedChanges] = useState<Set<number>>(new Set());
  /**
   * 正在编辑重发的上一轮用户消息（turn index；null = 普通发送）。
   * 0.39.54（12-09 用户反馈「上一轮对话添加编辑功能，可以修改内容后重新发送」）：
   * 只对**最后一条**用户消息开放编辑；发送时丢弃该轮及其后的回复，重新生成。
   */
  const [editingTurnIndex, setEditingTurnIndex] = useState<number | null>(null);
  /** 输入区的附件（图片带 base64，文本带正文；发送后清空）。 */
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const attachmentSeq = useRef(0);
  /**
   * 0.40.10（12-22 用户反馈「点击聊天中的附件要支持预览」）：文本附件点开后的
   * 预览弹窗（图片附件走全局灯箱 openLightbox）。
   */
  const [textPreview, setTextPreview] = useState<{ name: string; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** 历史对话重命名（0.39.55，12-10 用户反馈「对话添加重命名功能」）。 */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  /**
   * 面板顶部标题就地重命名（0.39.60，12-14 用户反馈「agent 页面，这里显示
   * 会话名字。点击可以修改」）：标题区显示当前会话名（无会话时仍是「AI 对话」），
   * 点一下变输入框，Enter/失焦保存、Esc 取消——与历史列表的行内重命名同一
   * 落盘口径（titleLocked，之后不再被首条消息自动改标题）。
   */
  const [headRenaming, setHeadRenaming] = useState(false);
  const [headDraft, setHeadDraft] = useState("");
  /** 当前光标所在 @ 词 + 候选下拉状态。 */
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** 0.40.8 用户反馈「模型输出结果时，我想看前面的内容往上滑时，发现操作不了，
   *  结果会不断被模型的输出拉下来」：只有原本就在底部时才跟随新内容滚动；
   *  一旦用户上滑阅读历史就停止吸底，滚回底部后恢复跟随。
   *  lastScrollTopRef + 方向判断：流式输出每 30~40ms 就高出几十像素，用户滚到
   *  底部的滚动事件晚到几帧时距离可能已超过阈值；只要这次滚动是往下走且离底部
   *  不远（160px 内）就恢复吸底，避免「滚到底了还被继续拉走」。 */
  const stickBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 上次是否激活：首次挂载就处于激活态（上次退出时右栏停在 AI）不抢焦点。 */
  const wasActiveRef = useRef(active);

  // ---------------------------------------------------------------- agent 运行态
  // 0.39.55 多会话并行（12-10 用户反馈「不能够多个对话同时运行吗」）：运行态
  // 按 sessionId 存在 Map 里——切走不打断、也不把别的会话的「执行中」显示到
  // 当前会话底部。同一会话仍不允许并发两轮（发送按钮在 runningHere 时是停止键）。
  const runsRef = useRef<Map<string, RunState>>(new Map());
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);
  const [confirmFeedback, setConfirmFeedback] = useState("");
  const confirmQueueRef = useRef<PendingConfirm[]>([]);
  /** 每个会话允许过的工具（「本会话允许」按会话隔离）。 */
  const sessionAllowedRef = useRef<Map<string, Set<string>>>(new Map());
  /** 面板是否处于可见状态（后台完成红点用）。 */
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  const patchSession = useCallback((id: string, patch: (current: Session) => Session) => {
    setStore((prev) => {
      // 切仓库后旧仓库 run 的迟到事件：目标会话不在当前 store，原样返回（不重渲染）
      if (!prev.sessions.some((item) => item.id === id)) return prev;
      return {
        ...prev,
        sessions: prev.sessions.map((item) => (item.id === id ? patch(item) : item)),
      };
    });
  }, []);

  /** 把 run 的增量写进会话状态（40ms 合帧，避免每个 token 一次 setState）。 */
  const flushNow = useCallback(
    (run: RunState) => {
      if (run.flushTimer !== null) {
        window.clearTimeout(run.flushTimer);
        run.flushTimer = null;
      }
      const blocks = run.blocks.map((block) => ({ ...block }));
      const text = run.text;
      const index = run.turnIndex;
      const changes = run.changes.length > 0 ? run.changes.slice() : undefined;
      patchSession(run.sessionId, (current) => {
        if (index < 0 || index >= current.turns.length) return current;
        if (current.turns[index].role !== "assistant") return current;
        const nextTurns = current.turns.slice();
        nextTurns[index] = { role: "assistant", content: text, blocks, changes };
        return { ...current, updatedAt: Date.now(), turns: nextTurns };
      });
    },
    [patchSession],
  );

  const scheduleFlush = useCallback(
    (run: RunState) => {
      if (run.flushTimer !== null) return;
      run.flushTimer = window.setTimeout(() => {
        run.flushTimer = null;
        flushNow(run);
      }, 40);
    },
    [flushNow],
  );

  const findTool = (run: RunState, id: string): ToolBlock | undefined =>
    run.blocks.find((block): block is ToolBlock => block.kind === "tool" && block.id === id);

  /** 每个 run 一个事件闭包（并行时事件只能写回自己的会话，不能读「当前 run」）。 */
  const makeApplyEvent = useCallback(
    (run: RunState) => (event: AgentEvent) => {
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
          scheduleFlush(run);
          break;
        }
        case "text.done":
          flushNow(run);
          break;
        case "reasoning.delta":
          // P1 不把推理过程上屏（deepseek 的 reasoning 可能很长）；事件先归一化保留
          break;
        case "tool.start":
          run.hadTool = true;
          run.blocks.push({ kind: "tool", id: event.id, name: event.name, args: "", status: "running" });
          flushNow(run);
          break;
        case "tool.args": {
          const tool = findTool(run, event.id);
          if (tool) {
            tool.args += event.delta;
            scheduleFlush(run);
          }
          break;
        }
        case "tool.call": {
          const tool = findTool(run, event.id);
          if (tool) {
            tool.args = event.args;
            tool.status = "running";
          }
          flushNow(run);
          break;
        }
        case "tool.wait": {
          const tool = findTool(run, event.id);
          if (tool) tool.status = "waiting";
          flushNow(run);
          break;
        }
        case "tool.confirm": {
          const tool = findTool(run, event.id);
          if (tool) tool.status = event.approved ? "running" : "denied";
          flushNow(run);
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
          flushNow(run);
          break;
        }
        case "error":
          setSessionErrors((prev) => ({ ...prev, [run.sessionId]: event.message }));
          flushNow(run);
          break;
        case "step.done":
          break;
        case "done":
          // 0.39.61：本轮改动汇总在 done 事件里带出，flushNow 一并写进 turn
          if (event.changes && event.changes.length > 0) run.changes = event.changes;
          flushNow(run);
          break;
      }
    },
    [flushNow, scheduleFlush],
  );

  /** 写工具确认：挂在引擎里的 execute 上，await 用户点按钮/填修改意见。
   *  多会话并行时按到达顺序排队——同一时刻只展示一个确认条（避免 A 会话的
   *  悬挂确认被 B 会话覆盖），归属会话一起入队，确认/允许只作用于该会话。 */
  const requestConfirm = useCallback((sessionId: string) => {
    return (request: ConfirmRequest) =>
      new Promise<ConfirmDecision>((resolve) => {
        confirmQueueRef.current.push({ sessionId, request, resolve });
        setConfirmState(confirmQueueRef.current[0] ?? null);
        setConfirmFeedback("");
      });
  }, []);

  const settleConfirm = useCallback((approved: boolean, remember: boolean, feedback?: string) => {
    const current = confirmQueueRef.current[0];
    if (!current) return;
    if (remember && approved) {
      let allowed = sessionAllowedRef.current.get(current.sessionId);
      if (!allowed) {
        allowed = new Set<string>();
        sessionAllowedRef.current.set(current.sessionId, allowed);
      }
      allowed.add(current.request.tool);
    }
    confirmQueueRef.current.shift();
    setConfirmState(confirmQueueRef.current[0] ?? null);
    setConfirmFeedback("");
    current.resolve({ approved, feedback: feedback?.trim() || undefined });
  }, []);

  // 确认悬挂太久（用户切走了）自动拒绝，避免 run 永远占着确认队列
  useEffect(() => {
    if (!confirmState) return;
    const timer = window.setTimeout(() => settleConfirm(false, false), 180_000);
    return () => window.clearTimeout(timer);
  }, [confirmState, settleConfirm]);

  // 组件卸载（关窗/0.40.8 摆放位置把 AI 面板移到另一侧时重挂）：中止所有运行
  // 中的请求、按拒绝收尾悬挂确认，并把当前会话立即落盘（防抖未到就卸载会丢）。
  useEffect(
    () => () => {
      saveSessions(storeRef.current.vault, storeRef.current.sessions, storeRef.current.activeId);
      for (const run of runsRef.current.values()) run.abort.abort();
      for (const pending of confirmQueueRef.current.splice(0)) {
        pending.resolve({ approved: false });
      }
    },
    [],
  );

  // 会话变化后防抖落盘：流式期间 store 每 40ms 变一次，逐次 JSON.stringify
  // 整份历史（上限 1.5MB）会把主线程拖住；停手 600ms 再写。
  useEffect(() => {
    const timer = window.setTimeout(() => saveSessions(store.vault, store.sessions, store.activeId), 600);
    return () => window.clearTimeout(timer);
  }, [store]);

  // 关窗时绕过防抖再存一次（流式刚结束就关窗也不丢最后一轮）
  useEffect(() => {
    const handler = () =>
      saveSessions(storeRef.current.vault, storeRef.current.sessions, storeRef.current.activeId);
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
    stickBottomRef.current = true;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    return () => window.clearTimeout(timer);
  }, [active]);

  // 运行中计时（0.39.44 用户需求「参考 zcode 要有运行提示。左侧动态动画，右侧
  // 显示执行时间」）：跟随当前查看的会话——切到别的对话显示那个对话自己的
  // 计时（没在跑就不显示），并行会话互不干扰（0.39.55）。
  useEffect(() => {
    const startedAt = session ? runsRef.current.get(session.id)?.startedAt : undefined;
    if (startedAt === undefined) {
      setRunElapsedSec(0);
      return;
    }
    const tick = () => setRunElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [runningIds, session?.id]);

  // 切换会话：回到该会话底部并恢复吸底
  useEffect(() => {
    stickBottomRef.current = true;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [session?.id]);

  // 新消息 / 思考中占位 / 流式增量出现后滚到底——但用户上滑阅读历史时不抢滚动
  useEffect(() => {
    if (!active) return;
    if (!stickBottomRef.current) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [turns, runningIds, active]);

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

  // 文本附件预览弹窗：Esc 只关弹窗（捕获阶段先于 App 的分层 Esc 链）
  useEffect(() => {
    if (!textPreview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setTextPreview(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [textPreview]);

  /** 面板内轻提示（走 App 的全局 qn-notice 浮条）。 */
  const notice = (message: string, kind: "ok" | "error" = "ok") => {
    window.dispatchEvent(new CustomEvent("qn-notice", { detail: { message, kind } }));
  };

  /** 历史消息里的附件卡片：按缓存引用取回内容再预览（0.40.10）。 */
  const previewStoredAttachment = async (attachment: AttachmentMeta) => {
    if (attachment.kind === "binary") {
      notice("二进制附件不支持预览");
      return;
    }
    const content = await readChatAttachment(attachment.ref, attachment.kind);
    if (!content) {
      notice(
        attachment.ref
          ? "附件缓存已丢失，无法预览（可让 agent 重新保存到仓库）"
          : "这条消息的附件没有缓存内容（0.40.10 之前发送的历史附件无法预览）",
        "error",
      );
      return;
    }
    if (attachment.kind === "image") {
      if (!content.base64) {
        notice("附件内容为空，无法预览", "error");
        return;
      }
      openLightbox(`data:${attachment.mime};base64,${content.base64}`, attachment.name);
    } else {
      setTextPreview({ name: attachment.name, text: content.text ?? "" });
    }
  };

  /** 输入区里的附件卡片：内容本来就在内存里，直接预览（0.40.10）。 */
  const previewLiveAttachment = (attachment: ChatAttachment) => {
    if (attachment.kind === "binary") {
      notice("二进制附件不支持预览");
      return;
    }
    if (attachment.kind === "image") {
      if (!attachment.base64) {
        notice("附件内容为空，无法预览", "error");
        return;
      }
      openLightbox(`data:${attachment.mime};base64,${attachment.base64}`, attachment.name);
    } else {
      setTextPreview({ name: attachment.name, text: attachment.text ?? "" });
    }
  };

  /** 会话自己的模型配置（0.39.55「底部选项互不干扰」）：会话选过模型就用它，
   *  否则沿用全局激活供应商/模型。 */
  const configForSession = useCallback((target: Session | undefined) => {
    const base = aiConfig();
    const picked = target?.model;
    if (!picked) return base;
    if (picked.providerId === "") {
      // 旧单供应商配置：没有供应商卡片可挑，直接覆盖模型名
      return { ...base, model: picked.modelId, modelId: picked.modelId };
    }
    const settings = getSettings();
    const provider = settings.aiProviders.find((item) => item.id === picked.providerId);
    const model = provider?.models.find((item) => item.id === picked.modelId);
    if (!provider || !model) {
      // 供应商/模型已被删除：回落到全局激活配置，不让会话卡死
      return base;
    }
    return {
      baseUrl: provider.baseUrl.trim(),
      apiKey: provider.apiKey.trim(),
      model: model.id.trim(),
      extraHeaders: provider.extraHeaders,
      vision: model.vision,
      contextWindow: Math.max(0, model.contextWindow),
      providerId: provider.id,
      modelId: model.id,
    };
  }, []);

  const send = async () => {
    const text = input.trim();
    if (!text && attachments.length === 0) return;
    if (!session) return;
    // 同一会话不允许并发两轮；别的会话在跑不受影响（0.39.55 多会话并行）
    if (runsRef.current.has(session.id)) return;
    const cfgNow = configForSession(session);
    if (!cfgNow.baseUrl || !cfgNow.apiKey || !cfgNow.model) {
      // 0.39.47：不报错，进入对话式配置向导（消息与附件留在输入区）
      setError(null);
      setWizard((prev) => prev ?? { step: "provider" });
      return;
    }
    // 0.39.47：模型卡片里标记为非视觉模型时，图片附件直接拦下（不发出去浪费请求）
    if (attachments.some((attachment) => attachment.kind === "image") && cfgNow.vision === false) {
      setError(
        `当前模型「${cfgNow.model || "未命名"}」未标记为视觉模型：请到 设置 → AI 的模型卡片里开启「视觉模型」，或移除图片附件`,
      );
      return;
    }
    setError(null);
    setSessionErrors((prev) => {
      if (!(session.id in prev)) return prev;
      const next = { ...prev };
      delete next[session.id];
      return next;
    });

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
    const selectionNotes: UserSelectionNote[] | undefined =
      attached.length > 0
        ? attached.map((chip) => ({
            label: chip.label,
            text: chip.text.slice(0, MAX_SELECTION_NOTE_CHARS),
            length: chip.text.length,
          }))
        : undefined;
    const picked = pickedRefs;
    const attachedFiles = attachments;
    // 0.40.10（12-22 用户反馈）：附件内容缓存到应用配置目录（ai-att-*.txt），
    // 会话历史只存 meta + ref——点击聊天附件预览与 agent 的 save_attachment 工具
    // 都靠它跨轮/重启取回内容；写入失败不影响本轮对话（预览时提示缓存丢失）。
    const attachmentRefs = attachedFiles.map(() => makeAttachmentRef());
    const storeAttachmentsPromise = Promise.all(
      attachedFiles.map((file, index) => storeChatAttachment(attachmentRefs[index], file)),
    ).catch(() => {});
    const attachmentMeta = attachedFiles.map(({ name, mime, size, kind }, index) => ({
      name,
      mime,
      size,
      kind,
      ref: attachmentRefs[index],
    }));
    const attachmentBlock = attachmentPromptBlock(attachedFiles);
    const display = text || "请查看这些附件。";
    // 发送新问题必定回到会话底部（之前若上滑看历史，问了新问题也要看到新回复）
    stickBottomRef.current = true;
    setInput("");
    setMention(null);
    setPickedRefs([]);
    setChips([]);
    setAttachments([]);
    setEditingTurnIndex(null);
    // 新的一轮从折叠态开始（index 键会整体错位，旧展开状态没有意义）
    setOpenToolTurns(new Set());
    setModeMenuOpen(false);

    // 先乐观上屏（用户消息 + assistant 占位），读引用文件的几十毫秒不阻塞观感；
    // 编辑重发时 turns 从截断后的 baseTurns 重建（旧轮次与其回复一起丢弃）
    patchSession(sessionId, (current) => ({
      ...current,
      title: current.titleLocked || current.turns.length > 0 ? current.title : titleFrom(text || "附件对话"),
      updatedAt: Date.now(),
      turns: [
        ...(editIndex !== null ? baseTurns : current.turns),
        {
          role: "user",
          content: display,
          display,
          attachments: attachmentMeta.length > 0 ? attachmentMeta : undefined,
          selections: selectionNotes,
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
      flushTimer: null,
      abort: new AbortController(),
      changes: [],
    };
    runsRef.current.set(sessionId, run);
    setRunningIds((prev) => {
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
    const autoApproveNow = session.autoApprove === true;
    // 0.40.15：发送时快照当前会话的对话模式（运行中切换模式只影响下一轮）
    const modeNow = normalizeAgentMode(session.mode);
    // 0.39.43 用户反馈「手机上模型输出结果时，不要自动唤起输入弹窗」：发送后
    // 就收起输入框焦点（手机键盘随之收起），输出期间不再顶着键盘看结果
    if (isMobile()) inputRef.current?.blur();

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
            selections: selectionNotes,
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

      await storeAttachmentsPromise;

      const runtime: ToolRuntime = {
        vault,
        vaultName,
        currentPath,
        weekInfo,
        domains: domainTools,
        // 0.40.10 save_attachment 工具：本对话（含本轮）用户发过的附件清单；
        // 内容在缓存文件里（attachmentStore.ts），执行器按 ref 读回再落仓库。
        chatAttachments: [
          ...baseTurns.flatMap((turn) => (turn.role === "user" ? turn.attachments ?? [] : [])),
          ...attachmentMeta,
        ],
        attachmentFolder,
        getContext: getAgentContext,
        isOpenPath,
        openNote,
        editorInsert,
        editorReplaceSelection,
        editorAppend,
        // 0.39.61 变更汇总：run_command 执行前后各取一次文件快照（只读元数据，
        // 不备份内容）——shell 改了哪些文件靠这个 diff 出来。
        listVaultFiles: vault
          ? async () => {
              // includeQuicknote=true：agent 也可能用 run_command 改 .quicknote/
              // 里的功能文件（DDL 库/实体库），它们要出现在变更清单里
              const entries = await listEntries(vault, true);
              return entries
                .filter((entry) => !entry.isDir)
                .map((entry) => ({ path: entry.path, size: entry.size, mtimeMs: entry.modified }));
            }
          : undefined,
        confirm: requestConfirm(sessionId),
        isAllowedForSession: (tool) =>
          autoApproveNow || (sessionAllowedRef.current.get(sessionId)?.has(tool) ?? false),
        allowForSession: (tool) => {
          let allowed = sessionAllowedRef.current.get(sessionId);
          if (!allowed) {
            allowed = new Set<string>();
            sessionAllowedRef.current.set(sessionId, allowed);
          }
          allowed.add(tool);
        },
      };

      const result = await runAgent({
        context: getAgentContext(),
        messages: [...history, { role: "user", content: userContent }],
        runtime,
        config: cfgNow,
        mode: modeNow,
        signal: run.abort.signal,
        onEvent: makeApplyEvent(run),
      });
      flushNow(run);
      if (result.usage) {
        patchSession(sessionId, (current) => ({ ...current, usage: result.usage }));
      }
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      flushNow(run);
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
          if (!aborted) {
            setSessionErrors((prev) => ({
              ...prev,
              [sessionId]: e instanceof Error ? e.message : String(e),
            }));
          }
        }
      } else if (!aborted) {
        setSessionErrors((prev) => ({
          ...prev,
          [sessionId]: e instanceof Error ? e.message : String(e),
        }));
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
      flushNow(run);
      // 0.39.44 用户需求「生成完回复后，才有复制选项，和生成时间」：收尾时把
      // 本轮耗时写进 assistant 轮（历史持久化保留）。
      // 0.39.55（12-10 用户反馈「这里改成工作时刻，而不是耗时」）：再记完成
      // 时刻 finishedAt，回复下方显示 HH:mm；耗时只在工具折叠头里显示。
      // 必须在 flushNow 之后——它整轮重建 turn，会丢掉这里写的字段。
      const elapsedMs = Date.now() - run.startedAt;
      const finishedAt = Date.now();
      patchSession(sessionId, (current) => {
        const index = run.turnIndex;
        const target = current.turns[index];
        if (!target || target.role !== "assistant" || target.content === "") return current;
        const nextTurns = current.turns.slice();
        nextTurns[index] = { ...target, elapsedMs, finishedAt };
        return { ...current, turns: nextTurns };
      });
      runsRef.current.delete(sessionId);
      setRunningIds((prev) => {
        if (!prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
      // 0.39.55（12-10 用户反馈「收起 agent 面板，后台执行完后展示一个红点」）：
      // 面板不可见时完成才提示；当前会话在别的对话里完成不打扰。
      if (!activeRef.current) onBackgroundDone?.();
      // 移动端不自动聚焦输入框（会弹键盘挡结果）；桌面端保持历史行为
      if (!isMobile()) requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  /** 新建对话：旧会话保留在历史里，绝不清空；旧会话在跑也继续跑（可并行）。 */
  const newChat = () => {
    setHistoryOpen(false);
    setModeMenuOpen(false);
    setInput("");
    setChips([]);
    setAttachments([]);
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
      return { ...prev, sessions, activeId: fresh.id };
    });
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** 切到某条历史会话（草稿清空，避免串到别的会话；在跑的会话继续后台运行）。 */
  const openSession = (id: string) => {
    setStore((prev) => ({ ...prev, activeId: id }));
    activeIdRef.current = id;
    setHistoryOpen(false);
    setModeMenuOpen(false);
    setInput("");
    setChips([]);
    setAttachments([]);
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

  /** 重命名历史对话（0.39.55，12-10 用户反馈「对话添加重命名功能」）。 */
  const beginRename = (item: Session) => {
    setRenamingId(item.id);
    setRenameDraft(item.title);
  };
  const commitRename = () => {
    const id = renamingId;
    if (!id) return;
    const title = renameDraft.trim().slice(0, 60);
    setRenamingId(null);
    if (title === "") return;
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) =>
        item.id === id ? { ...item, title, titleLocked: true } : item,
      ),
    }));
  };

  /** 顶部标题的改名（0.39.60）：与 commitRename 同一套 title/titleLocked 语义。 */
  const headInputRef = useRef<HTMLInputElement | null>(null);
  const beginHeadRename = () => {
    if (!session) return;
    setHeadDraft(session.title);
    setHeadRenaming(true);
  };
  const commitHeadRename = () => {
    const id = session?.id;
    if (!id) {
      setHeadRenaming(false);
      return;
    }
    // Enter 与失焦共用：优先读输入框的 DOM 值（同一帧内连续 setter+Enter 时
    // React 的受控 state 还没 flush，读 headDraft 会拿到旧标题）。
    const title = (headInputRef.current?.value ?? headDraft).trim().slice(0, 60);
    setHeadRenaming(false);
    if (title === "" || title === session?.title) return;
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) =>
        item.id === id ? { ...item, title, titleLocked: true } : item,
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

  /** 停止：只停当前查看的会话（并行时别的会话继续跑）；先放掉它的悬挂确认。 */
  const stopRun = () => {
    if (!session) return;
    const mine = confirmQueueRef.current.filter((item) => item.sessionId === session.id);
    if (mine.length > 0) {
      confirmQueueRef.current = confirmQueueRef.current.filter((item) => item.sessionId !== session.id);
      for (const pending of mine) pending.resolve({ approved: false });
      setConfirmState(confirmQueueRef.current[0] ?? null);
    }
    runsRef.current.get(session.id)?.abort.abort();
  };

  /** 重新拉取**当前供应商**的模型列表（打开下拉时列表为空 / 点「刷新」）。 */
  const refreshModelOptions = async () => {
    const cfg = configForSession(session);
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
    setModelQuery("");
    setModelError("");
    const groups = providerGroups(getSettings());
    setModelGroups(groups);
    // 当前供应商还没有模型：打开即自动获取（0.39.40「剩下的有程序自动获取」）
    const cfg = configForSession(session);
    if (cfg.providerId) {
      const current = groups.find((group) => group.id === cfg.providerId);
      if (!current || current.models.length === 0) void refreshModelOptions();
    } else if (groups.length === 0 || groups.every((group) => group.models.length === 0)) {
      void refreshModelOptions();
    }
  };

  /** 切换模型：只改**当前会话**的选择（0.39.55「底部选项互不干扰」），
   *  全局激活模型留给设置页与其他新会话。 */
  const pickModel = (id: string, providerId?: string) => {
    if (session) {
      patchSession(session.id, (current) => ({
        ...current,
        model: { providerId: providerId ?? "", modelId: id },
      }));
    }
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

  const sessionCfg = configForSession(session);
  const modelLabel = sessionCfg.model || "未配置模型";
  /** 当前会话的模型所属供应商（模型下拉分组高亮用；空 = 旧单供应商）。 */
  const activeProviderId = sessionCfg.providerId ?? "";
  /** 模型下拉搜索（12-15 需求「切换模型添加搜索选项」）：按 id 过滤并隐藏空组。 */
  const visibleModelGroups = filterModelGroups(modelGroups, modelQuery);
  const modelNoMatch = modelQuery.trim() !== "" && visibleModelGroups.length === 0;
  /** 当前模型上下文窗口（0 = 未知，不显示分母）。 */
  const contextWindow = Math.max(0, sessionCfg.contextWindow ?? 0);

  /** 当前查看的会话是否正在跑（0.39.55：按会话判断，别的对话在跑不显示）。 */
  const runningHere = session ? runningIds.has(session.id) : false;
  /** 当前会话的权限模式（完全访问与否跟着会话走）。 */
  const autoApprove = session?.autoApprove === true;
  /** 当前会话的对话模式（0.40.15，12-24 需求）：agent = 带工具；chat = 简单提问。 */
  const sessionMode: AgentMode = normalizeAgentMode(session?.mode);
  const simpleChat = sessionMode === "chat";
  const sessionError = session ? sessionErrors[session.id] : undefined;

  /** 切换当前会话的对话模式（跟着会话走，下一个问题生效）。 */
  const pickSessionMode = (mode: AgentMode) => {
    setModeMenuOpen(false);
    if (!session) return;
    patchSession(session.id, (current) => ({ ...current, mode }));
  };

  return (
    <section
      className={`ai-panel${active ? " is-active" : " is-hidden"}`}
      aria-label="AI 对话"
      aria-hidden={!active}
    >
      <div className="ai-panel-head">
        {headRenaming && session ? (
          <input
            className="ai-head-title-input"
            autoFocus
            ref={headInputRef}
            value={headDraft}
            maxLength={60}
            spellCheck={false}
            title="Enter 保存 · Esc 取消"
            onChange={(event) => setHeadDraft(event.target.value)}
            onBlur={commitHeadRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitHeadRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setHeadRenaming(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="ai-panel-title ai-panel-title-btn"
            title={session ? "点击修改对话名称" : "AI 对话"}
            onClick={beginHeadRename}
          >
            <IconSparkles size={13} />
            <span className="ai-head-title-text">{session ? session.title : "AI 对话"}</span>
          </button>
        )}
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
          title="新建对话（当前对话会保留在历史里，仍在运行也不受影响）"
          aria-label="新建对话"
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
                  {renamingId === item.id ? (
                    <input
                      className="ai-history-rename-input"
                      autoFocus
                      value={renameDraft}
                      spellCheck={false}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitRename();
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setRenamingId(null);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className={`ai-history-row${item.id === store.activeId ? " is-active" : ""}`}
                      onClick={() => openSession(item.id)}
                      onDoubleClick={() => beginRename(item)}
                      title="双击重命名"
                    >
                      <span className="ai-history-title">{item.title}</span>
                      <span className="ai-history-meta">
                        {whenLabel(item.updatedAt)} · {item.turns.filter((turn) => turn.role === "user").length} 问
                        {runningIds.has(item.id) && <span className="ai-history-running"> · 运行中</span>}
                      </span>
                    </button>
                  )}
                  {/* 0.39.55（12-10 用户反馈「对话添加重命名功能」） */}
                  <button
                    type="button"
                    className="ai-history-arch"
                    title="重命名这个对话"
                    onClick={() => beginRename(item)}
                  >
                    改名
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

      <div
        className="ai-log"
        ref={listRef}
        onScroll={() => {
          const list = listRef.current;
          if (!list) return;
          const top = list.scrollTop;
          const last = lastScrollTopRef.current;
          // 位置没动（内容撑高后的重复 scroll 事件等）不改变吸底状态
          if (Math.abs(top - last) < 0.5) return;
          lastScrollTopRef.current = top;
          const dist = list.scrollHeight - top - list.clientHeight;
          if (dist <= 32) {
            stickBottomRef.current = true;
          } else if (top > last) {
            // 向下滚：接近底部就恢复跟随（容忍流式增长的一两帧）
            stickBottomRef.current = dist <= 160;
          } else {
            // 向上滚回看历史：停止吸底
            stickBottomRef.current = false;
          }
        }}
      >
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
          // 0.39.55（12-10 反馈「这里的工具调用和内容隔这么开干嘛」）：流式过程中
          // 工具调用之间会产生空 text 块（只有 "\n\n" 前缀），折叠后每个空块都
          // 撑一段间距——渲染层统一过滤掉纯空白块。
          const visibleBlocks = blocks.filter(
            (block) => block.kind !== "text" || block.text.trim() !== "",
          );
          const isPending =
            turn.role === "assistant" && turn.content === "" && visibleBlocks.length === 0;
          // 断电/重启前留下的空占位（没有 run 在跑它）不展示
          if (isPending && !(runningHere && index === turns.length - 1)) return null;
          return (
            <div key={index} className={`ai-msg is-${turn.role}`}>
              {turn.role === "assistant" && <div className="ai-role">AI</div>}
              {turn.role === "assistant" ? (
                visibleBlocks.length > 0 ? (
                  <div className="ai-blocks">
                    {(() => {
                      const toolCount = visibleBlocks.filter((block) => block.kind !== "text").length;
                      const toolsOpen = openToolTurns.has(index);
                      const isRunning = runningHere && index === turns.length - 1;
                      // 折叠时只留正文 text 块；展开后按原顺序连工具卡一起显示
                      const shown = toolsOpen
                        ? visibleBlocks
                        : visibleBlocks.filter((block) => block.kind === "text");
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
                  {(turn.selections?.length ?? 0) > 0 && (
                    <div className="ai-msg-selection-row">
                      {turn.selections!.map((note, selectionIndex) => (
                        <UserSelectionNoteCard key={selectionIndex} note={note} />
                      ))}
                    </div>
                  )}
                  {(turn.attachments?.length ?? 0) > 0 && (
                    <div className="ai-msg-attach-row">
                      {turn.attachments!.map((attachment, attachmentIndex) => (
                        <AttachmentCard
                          key={`${attachment.name}-${attachmentIndex}`}
                          attachment={attachment}
                          onPreview={() => void previewStoredAttachment(attachment)}
                        />
                      ))}
                    </div>
                  )}
                  <div className="ai-bubble">{turn.display ?? turn.content}</div>
                  {/* 0.39.54（12-09 用户反馈「上一轮对话添加编辑功能，可以修改
                      内容后重新发送」）：只有最后一条用户消息可编辑 */}
                  {index === lastUserTurnIndex && !runningHere && (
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
              {/* 0.39.61 用户需求「agent 修改文件不要备份…参考 zcode，列出哪部分
                  修改了」：本轮改动汇总卡片（文件数 + 行数，行尾可打开） */}
              {turn.role === "assistant" && (turn.changes?.length ?? 0) > 0 && (
                <FileChangesCard
                  changes={turn.changes!}
                  collapsed={collapsedChanges.has(index)}
                  onToggle={() =>
                    setCollapsedChanges((prev) => {
                      const next = new Set(prev);
                      if (next.has(index)) next.delete(index);
                      else next.add(index);
                      return next;
                    })
                  }
                  onOpen={(path) => openNote(path)}
                />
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
                  {/* 0.39.55（12-10 用户反馈「这里改成工作时刻，而不是耗时。工具
                      调用才显示工作耗时」）：这里显示完成时刻，耗时留在上方
                      「已工作 xx:xx · N 个工具调用」折叠头里。 */}
                  {turn.finishedAt !== undefined && (
                    <span className="ai-msg-elapsed" title="本轮工作完成的时刻（耗时见上方工具调用）">
                      工作时刻 {formatClock(turn.finishedAt)}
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
      {sessionError && <div className="ai-error">{sessionError}</div>}

      {confirmState && (
        <div className="ai-confirm" role="alertdialog" aria-label="工具调用确认">
          <div className="ai-confirm-title">
            {confirmState.sessionId !== session?.id && (
              <span className="ai-confirm-session">
                对话「{store.sessions.find((item) => item.id === confirmState.sessionId)?.title ?? "其他"}」请求：
              </span>
            )}
            允许执行 <b>{confirmState.request.tool}</b>？
            <span className="ai-confirm-summary">{confirmState.request.summary}</span>
          </div>
          <pre className="ai-confirm-args">
            {clipText(prettyJson(confirmState.request.args), 6000)}
          </pre>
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

        <div className="ai-inputwrap">
          {/* 0.39.55（12-10 用户反馈「这里空这么开干嘛」「这个选中文本放进编辑
              框中」）：选中文本 chip 与附件卡片一样放进输入框内部——没有内容
              时不再常驻一行空占位（此前为防抖动留的 23px 空白被用户点名）。 */}
          {(chips.length > 0 || editingTurnIndex !== null) && (
            <div className="ai-attach-row ai-context-inline">
              {chips.map((chip) => (
                <span
                  key={chip.id}
                  className="ai-context-chip"
                  title={`${chip.label}\n${chip.text.slice(0, 200)}`}
                >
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
          )}
          {attachments.length > 0 && (
            <div className="ai-attach-row">
              {attachments.map((attachment) => (
                <AttachmentCard
                  key={attachment.id}
                  attachment={attachment}
                  onPreview={() => previewLiveAttachment(attachment)}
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
            placeholder={
              sessionCfg.baseUrl && sessionCfg.apiKey && sessionCfg.model
                ? simpleChat
                  ? "简单提问…（不调用工具，直接问答）"
                  : "提出后续修改要求"
                : "发送任意消息开始配置模型…"
            }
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
            {/* 0.39.55（12-10 用户反馈「这个选中文本放进编辑框中」）：入口放进
                输入框底部工具条（有选区才出现，不占整行高度）。 */}
            {selectionAvailable && (
              <button
                type="button"
                className="ai-attach-btn ai-select-btn"
                title="把编辑器里当前选中的文字加入本轮提问"
                aria-label="加入选中文本"
                onMouseDown={(event) => event.preventDefault()}
                onClick={addSelection}
              >
                <IconFileText size={14} />
                <span>选中文本</span>
              </button>
            )}
            {/* 0.40.15（12-24 需求「agent添加模式：简单提问题，agent」）：对话模式
                选择——Agent（带工具与笔记上下文）/ 简单提问（纯问答、不调用工具） */}
            <span className="ai-agent-mode-wrap">
              <button
                type="button"
                className={`ai-mode-chip ai-agent-mode-chip${modeMenuOpen ? " is-open" : ""}${
                  simpleChat ? " is-chat" : ""
                }`}
                title={`对话模式：${AGENT_MODE_LABEL[sessionMode]}（点击切换）`}
                aria-haspopup="menu"
                aria-expanded={modeMenuOpen}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setModeMenuOpen((value) => !value)}
              >
                {simpleChat ? <IconSparkles size={13} /> : <IconWrench size={13} />}
                {AGENT_MODE_LABEL[sessionMode]}
                <IconChevronDown size={11} />
              </button>
              {modeMenuOpen && (
                <>
                  <div className="ai-model-backdrop" onMouseDown={() => setModeMenuOpen(false)} />
                  <div className="ai-agent-mode-menu" role="menu" aria-label="切换对话模式">
                    <div className="ai-agent-mode-menu-head">对话模式</div>
                    {AGENT_MODE_OPTIONS.map((option) => {
                      const active = sessionMode === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`ai-agent-mode-item${active ? " is-active" : ""}`}
                          onClick={() => pickSessionMode(option.value)}
                        >
                          <span className="ai-agent-mode-item-label">
                            {option.label}
                            {active && <IconCheck size={12} />}
                          </span>
                          <span className="ai-agent-mode-item-desc">{option.desc}</span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </span>
            {/* 简单提问模式不执行任何工具：权限（写操作确认/完全访问）没有意义，隐藏 */}
            {!simpleChat && (
              <button
                type="button"
                className={`ai-mode-chip${autoApprove ? " is-auto" : ""}`}
                title={
                  autoApprove
                    ? "完全访问：写工具不再逐次确认（点击切回确认模式）"
                    : "写操作需确认（点击切换完全访问）"
                }
                onClick={() => {
                  if (!session) return;
                  // 0.39.55：权限模式跟着会话走（切换对话不串）
                  patchSession(session.id, (current) => ({
                    ...current,
                    autoApprove: current.autoApprove === true ? undefined : true,
                  }));
                }}
              >
                <IconShield size={13} />
                {autoApprove ? "完全访问" : "写操作需确认"}
                <IconChevronDown size={11} />
              </button>
            )}
            <span className="spacer" />
            <span className="ai-model-wrap">
              <button
                type="button"
                className={`ai-model-chip${modelMenuOpen ? " is-open" : ""}`}
                title={`当前模型：${modelLabel}（点击切换；只影响当前对话）`}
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
                    <div className="ai-model-search">
                      <IconSearch size={12} className="ai-model-search-icon" />
                      <input
                        type="text"
                        className="ai-model-search-input"
                        placeholder="搜索模型…"
                        aria-label="搜索模型"
                        spellCheck={false}
                        autoFocus
                        value={modelQuery}
                        onChange={(event) => setModelQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            if (modelQuery) setModelQuery("");
                            else setModelMenuOpen(false);
                          }
                        }}
                      />
                      {modelQuery !== "" && (
                        <button
                          type="button"
                          className="ai-model-search-clear"
                          title="清空搜索"
                          aria-label="清空搜索"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => setModelQuery("")}
                        >
                          <IconX size={11} />
                        </button>
                      )}
                    </div>
                    {modelError && <div className="ai-model-error">{modelError}</div>}
                    <div className="ai-model-list">
                      {modelGroups.length === 0 && !modelBusy && !modelError && (
                        <div className="ai-model-hint">
                          还没有模型列表：在设置里配置供应商后点「刷新列表」。
                        </div>
                      )}
                      {modelNoMatch && !modelBusy && (
                        <div className="ai-model-hint">没有匹配的模型</div>
                      )}
                      {visibleModelGroups.map((group) => {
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
                                aria-selected={activeHere && id === modelLabel}
                                title={id}
                                className={`ai-model-row${activeHere && id === modelLabel ? " is-active" : ""}`}
                                onClick={() => pickModel(id, group.id || undefined)}
                              >
                                <span className="ai-model-name">{id}</span>
                                {activeHere && id === modelLabel && <IconCheck size={12} />}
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
            {runningHere ? (
              <button
                type="button"
                className="ai-send is-stop"
                title="停止当前对话的生成（其他对话继续运行）"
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
      {/* 0.40.10 文本附件预览弹窗（图片附件走全局灯箱） */}
      {textPreview && (
        <div className="ai-textpreview-backdrop" onClick={() => setTextPreview(null)}>
          <div
            className="ai-textpreview"
            role="dialog"
            aria-label={`附件预览：${textPreview.name}`}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="ai-textpreview-head">
              <span className="ai-textpreview-name" title={textPreview.name}>
                {textPreview.name}
              </span>
              <span className="ai-textpreview-meta">
                {textPreview.text.split(/\r?\n/).length} 行 · {textPreview.text.length} 字符
              </span>
              <span className="spacer" />
              <button
                type="button"
                className="ai-textpreview-btn"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(textPreview.text)
                    .then(() => notice("已复制附件内容"))
                    .catch(() => notice("复制失败：剪贴板不可用", "error"));
                }}
              >
                复制
              </button>
              <button
                type="button"
                className="ai-textpreview-btn"
                onClick={() => setTextPreview(null)}
              >
                关闭
              </button>
            </div>
            <pre className="ai-textpreview-body">{textPreview.text}</pre>
          </div>
        </div>
      )}
    </section>
  );
}
