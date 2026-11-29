/**
 * AI 对话（右侧面板第五项，0.39.37）。
 *
 * 用户口径演进：0.39.28 居中弹窗 → 0.39.37 右侧面板（与日历/目录/统计/单词并列）。
 * 本版补齐：
 * - **会话历史**：右上角历史图标列出过往对话；「新建对话」不清空旧内容，旧会话
 *   留在历史里（localStorage 持久化，重启可继续）。
 * - **选中文本上下文**：编辑器里选中文字 → 右键「添加到 AI 对话」，或面板输入框
 *   上方的「＋选中文本」（自动感应选区）把选中内容挂进本轮提问。
 * - **Markdown 渲染**：AI 回复按 Markdown 渲染（代码块带语言签/复制按钮、宽表格
 *   横滑、链接交系统浏览器打开），对齐 ZCode 的观感。
 * - `@` 引用仓库文件：候选下拉按文件名/路径过滤，当前笔记优先；发送时把被引用
 *   文件正文并入该轮消息（后续追问仍保留在历史里）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { aiChat, aiConfigured, type AiChatMessage } from "../lib/aiVision";
import { isMobile } from "../lib/platform";
import AiMarkdown from "./AiMarkdown";
import {
  IconArrowUp,
  IconClock,
  IconCopy,
  IconFileText,
  IconPenLine,
  IconPlus,
  IconSparkles,
} from "./icons";

export interface AiChatPanelProps {
  /** 是否为右侧面板当前激活页（非激活时 display:none，组件保持挂载）。 */
  active: boolean;
  /** 可 `@` 引用的仓库文件（相对路径；App 侧已过滤成文本类）。 */
  files: string[];
  /** 当前打开的笔记路径：`@` 候选里优先展示。 */
  currentPath: string | null;
  /** 读取引用文件内容（与编辑器同一条 read_note）。失败抛错。 */
  readFile: (path: string) => Promise<string>;
  /** 插入到笔记光标处；null = 当前没有打开的笔记（隐藏该工具按钮）。 */
  onInsert: ((text: string) => void) | null;
  /** 编辑器里当前是否有非空选区（自动感应「＋选中文本」入口）。 */
  selectionAvailable: boolean;
  /** 读取编辑器当前选区（焦点窗格）；没有选区返回 null。 */
  getSelection: () => { text: string; label: string } | null;
  /** 右键菜单「添加到 AI 对话」投递的上下文（一次性消费）。 */
  pendingContext: { id: number; text: string; label: string } | null;
  onPendingConsumed: () => void;
}

/** 一轮对话。`display` = 输入框里用户真正写的内容；`content` 是发给模型的版本
 *  （可能追加了 @ 引用文件/选中文本），历史里保留它，后续追问还能看到上下文。 */
type Turn = { role: "user" | "assistant"; content: string; display?: string };

/** 一次会话（历史对话列表的一行）。 */
type Session = { id: string; title: string; createdAt: number; updatedAt: number; turns: Turn[] };

/** 本次输入附带的选中文本（不落进历史消息的 display，只并进 content）。 */
type ContextChip = { id: number; label: string; text: string };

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

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) => {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
};

function newSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeSession(): Session {
  const now = Date.now();
  return { id: newSessionId(), title: "新对话", createdAt: now, updatedAt: now, turns: [] };
}

function isSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<Session>;
  return typeof session.id === "string" && Array.isArray(session.turns);
}

/** 历史持久化：清掉超长尾部的旧消息；总量超限时从最旧会话开始丢。 */
function saveSessions(sessions: Session[], activeId: string): void {
  try {
    let list = sessions.slice(0, MAX_SESSIONS).map((session) => ({
      ...session,
      turns: session.turns.slice(-MAX_TURNS_PER_SESSION),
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
      const sessions = Array.isArray(parsed.sessions) ? parsed.sessions.filter(isSession) : [];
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

/** 会话列表里的时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / M-D。 */
function whenLabel(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const date = new Date(ts);
  const yesterday = new Date(Date.now() - 86_400_000);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  return `${date.getMonth() + 1}-${date.getDate()}`;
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

export default function AiChatPanel({
  active,
  files,
  currentPath,
  readFile,
  onInsert,
  selectionAvailable,
  getSelection,
  pendingContext,
  onPendingConsumed,
}: AiChatPanelProps) {
  const [store, setStore] = useState<{ sessions: Session[]; activeId: string }>(loadSessions);
  const activeIdRef = useRef(store.activeId);
  useEffect(() => {
    activeIdRef.current = store.activeId;
  }, [store.activeId]);
  const session = store.sessions.find((item) => item.id === store.activeId) ?? store.sessions[0];
  const turns = session?.turns ?? [];

  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 通过下拉选中的引用文件（路径可能含空格，不能只靠文本解析）。 */
  const [pickedRefs, setPickedRefs] = useState<string[]>([]);
  /** 本轮附带的选中文本（发送后清空，内容已并进消息历史）。 */
  const [chips, setChips] = useState<ContextChip[]>([]);
  const chipSeq = useRef(0);
  /** 当前光标所在 @ 词 + 候选下拉状态。 */
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** 上次是否激活：首次挂载就处于激活态（上次退出时右栏停在 AI）不抢焦点。 */
  const wasActiveRef = useRef(active);

  const patchSession = useCallback((id: string, patch: (current: Session) => Session) => {
    setStore((prev) => ({
      ...prev,
      sessions: prev.sessions.map((item) => (item.id === id ? patch(item) : item)),
    }));
  }, []);

  // 会话变化即落盘（本地历史；限额见 saveSessions）
  useEffect(() => {
    saveSessions(store.sessions, store.activeId);
  }, [store]);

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

  // 新消息 / 思考中占位出现后滚到底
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

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!aiConfigured()) {
      setError("先在 设置 → AI 配置模型供应商（Base URL / API Key / 模型名）");
      return;
    }
    if (!session) return;
    setError(null);

    const sessionId = session.id;
    const sessionTurns = session.turns;
    const attached = chips;
    const picked = pickedRefs;
    setInput("");
    setMention(null);
    setPickedRefs([]);
    setChips([]);

    // 先乐观上屏（用户消息 + 思考中占位），读引用文件的几十毫秒不阻塞观感
    patchSession(sessionId, (current) => ({
      ...current,
      title: current.turns.length === 0 ? titleFrom(text) : current.title,
      updatedAt: Date.now(),
      turns: [...current.turns, { role: "user", content: text, display: text }, { role: "assistant", content: "" }],
    }));
    setBusy(true);
    try {
      const refs = await resolveRefs(text, picked);
      const userTurn: Turn = { role: "user", content: withContext(text, refs, attached), display: text };
      const nextTurns = [...sessionTurns, userTurn];
      const payload: AiChatMessage[] = nextTurns.map((turn) => ({ role: turn.role, content: turn.content }));
      const reply = await aiChat(payload);
      patchSession(sessionId, (current) => ({
        ...current,
        updatedAt: Date.now(),
        turns: [...sessionTurns, userTurn, { role: "assistant", content: reply }],
      }));
    } catch (e) {
      // 失败轮次不进历史：撤掉乐观消息；原文/引用/chip 还回输入区（仅当还停在这条会话）
      patchSession(sessionId, (current) => ({ ...current, turns: sessionTurns }));
      if (activeIdRef.current === sessionId) {
        setInput(text);
        setPickedRefs(picked);
        setChips(attached);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  /** 新建对话：旧会话保留在历史里，绝不清空。 */
  const newChat = () => {
    if (busy) return;
    setHistoryOpen(false);
    setInput("");
    setChips([]);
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
    setStore((prev) => ({ ...prev, activeId: id }));
    activeIdRef.current = id;
    setHistoryOpen(false);
    setInput("");
    setChips([]);
    setError(null);
    setMention(null);
    setPickedRefs([]);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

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
      </div>

      {historyOpen && (
        <>
          <div className="ai-history-backdrop" onMouseDown={() => setHistoryOpen(false)} />
          <div className="ai-history" role="dialog" aria-label="历史对话">
            <div className="ai-history-head">
              <span>历史对话</span>
              <span className="ai-history-count">{store.sessions.length}</span>
            </div>
            <div className="ai-history-list">
              {[...store.sessions]
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ai-history-row${item.id === store.activeId ? " is-active" : ""}`}
                    onClick={() => openSession(item.id)}
                  >
                    <span className="ai-history-title">{item.title}</span>
                    <span className="ai-history-meta">
                      {whenLabel(item.updatedAt)} · {item.turns.filter((turn) => turn.role === "user").length} 问
                    </span>
                  </button>
                ))}
            </div>
          </div>
        </>
      )}

      <div className="ai-log" ref={listRef}>
        {turns.length === 0 && (
          <div className="ai-empty">
            输入问题开始对话，模型在 设置 → AI 里配置。
            <br />
            输入 <code>@</code> 引用文件；在笔记里选中文字后，可直接「＋选中文本」或右键添加。
          </div>
        )}
        {turns.map((turn, index) => {
          const isPending = turn.role === "assistant" && turn.content === "";
          // 断电/重启前留下的空占位（没有 busy 在跑它）不展示
          if (isPending && !(busy && index === turns.length - 1)) return null;
          return (
            <div key={index} className={`ai-msg is-${turn.role}`}>
              {turn.role === "assistant" && <div className="ai-role">AI</div>}
              {isPending && busy && index === turns.length - 1 ? (
                <div className="ai-bubble is-pending">思考中…</div>
              ) : turn.role === "assistant" ? (
                <AiMarkdown text={turn.content} />
              ) : (
                <div className="ai-bubble">{turn.display ?? turn.content}</div>
              )}
              {turn.role === "assistant" && !isPending && (
                <div className="ai-msg-tools">
                  <button type="button" title="复制回复" aria-label="复制回复" onClick={() => void copyReply(turn.content)}>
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
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && <div className="ai-error">{error}</div>}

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

        {(chips.length > 0 || selectionAvailable) && (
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
          </div>
        )}

        <div className="ai-inputwrap">
          <textarea
            ref={inputRef}
            className="ai-input"
            rows={2}
            spellCheck={false}
            value={input}
            placeholder="提问…（Enter 发送，Shift+Enter 换行，@ 引用文件）"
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
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <button
            type="button"
            className="ai-send"
            title="发送（Enter）"
            aria-label="发送"
            disabled={busy || !input.trim()}
            onClick={() => void send()}
          >
            <IconArrowUp size={14} />
          </button>
        </div>
      </div>
    </section>
  );
}
