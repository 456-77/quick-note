/**
 * 右边栏终端面板（0.39.47 用户需求「右边栏添加终端功能」）。
 *
 * 轻量命令台（计划 4A）：输入行 + 输出历史，复用 Rust `run_shell_command`
 * （非交互、60s 超时、Windows 走 Git Bash）。`cd` 在前端解析并验证，其余命令
 * 直接把当前目录作为进程 cwd——不改 Rust 命令。
 *
 * 限制（有意为之）：
 * - 不解析 ANSI 颜色，输出纯文本；
 * - 「停止」只丢弃结果，Rust 侧的进程仍会跑到超时（run_shell_command 没有
 *   kill 句柄）；界面上不假装已经终止；
 * - 移动端也提供入口（命令可用），但不自动聚焦输入框（避免弹出键盘）。
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { runShellCommand } from "../lib/api";
import { isMobile } from "../lib/platform";
import { cdCommandTarget, normalizeTerminalPath, resolveTerminalCwd, terminalDisplayCwd } from "../lib/terminal";

interface Props {
  /** 面板是否可见（常驻挂载，非激活时 display:none，与 AiChatPanel 同款）。 */
  active: boolean;
  vault: string | null;
  vaultName: string;
}

interface TermLine {
  id: number;
  kind: "input" | "output" | "error" | "note";
  text: string;
}

const HISTORY_KEY = "quicknote.terminal.history.v1";
const MAX_HISTORY = 100;
const MAX_LINES = 400;

function loadHistory(vault: string | null): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = parsed[vault ?? ""];
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string").slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

function saveHistory(vault: string | null, list: string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    parsed[vault ?? ""] = list.slice(-MAX_HISTORY);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(parsed));
  } catch {
    // localStorage 满了不影响命令执行
  }
}

export default function TerminalPanel({ active, vault, vaultName }: Props) {
  const [cwd, setCwd] = useState(() => (vault ? normalizeTerminalPath(vault) : ""));
  const [lines, setLines] = useState<TermLine[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<string[]>(() => loadHistory(vault));
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const seq = useRef(1);
  const logRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 每次执行 +1；「停止」递增让旧结果到达时被丢弃。 */
  const runToken = useRef(0);
  const vaultRef = useRef(vault);

  // 切换仓库：目录与历史按仓库重置（输出不持久化）
  useEffect(() => {
    if (vaultRef.current === vault) return;
    vaultRef.current = vault;
    runToken.current += 1;
    setCwd(vault ? normalizeTerminalPath(vault) : "");
    setLines([]);
    setBusy(false);
    setHistory(loadHistory(vault));
    setHistoryIndex(null);
  }, [vault]);

  const push = useCallback((kind: TermLine["kind"], text: string) => {
    setLines((prev) => {
      const next = [...prev, { id: seq.current, kind, text }];
      seq.current += 1;
      return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
    });
  }, []);

  // 新输出滚到底（只有面板可见时才滚，避免影响隐藏状态布局）
  useEffect(() => {
    if (!active) return;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, active, busy]);

  // 切到终端时聚焦输入框（移动端不聚焦，避免弹键盘）
  useEffect(() => {
    if (active && !isMobile()) requestAnimationFrame(() => inputRef.current?.focus());
  }, [active]);

  const execute = async (raw: string) => {
    const command = raw.trim();
    if (command === "" || busy) return;
    setInput("");
    setHistoryIndex(null);
    push("input", `${terminalDisplayCwd(cwd, vault)} $ ${command}`);

    const nextHistory = [...history.filter((item) => item !== command), command].slice(-MAX_HISTORY);
    setHistory(nextHistory);
    saveHistory(vault, nextHistory);

    if (command === "clear") {
      setLines([]);
      return;
    }

    // cd：前端解析 + 用 pwd 验证目录真的存在，成功才更新 cwd
    const cdTarget = cdCommandTarget(command);
    if (cdTarget !== null) {
      if (cdTarget === "") {
        push("error", "cd 需要目录参数（例如 cd src、cd ..）");
        return;
      }
      const target = resolveTerminalCwd(cwd, cdTarget);
      if (!target) {
        push("error", `无法解析目录：${cdTarget}`);
        return;
      }
      setBusy(true);
      const token = ++runToken.current;
      try {
        const result = await runShellCommand("pwd", target, 10_000);
        if (token !== runToken.current) return;
        if (result.exitCode === 0) {
          setCwd(target);
          const where = (result.stdout.trim() || target).replace(/\r?\n+/g, " ");
          push("note", `已切换到 ${where}`);
        } else {
          push("error", result.stderr.trim() || `目录不存在：${target}`);
        }
      } catch (error) {
        if (token === runToken.current) {
          push("error", error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (token === runToken.current) setBusy(false);
      }
      return;
    }

    setBusy(true);
    const token = ++runToken.current;
    try {
      const result = await runShellCommand(command, cwd || null, 60_000);
      if (token !== runToken.current) return;
      if (result.timedOut) {
        push("error", "命令超时（60s），已终止");
      }
      const stdout = result.stdout.replace(/\s+$/, "");
      const stderr = result.stderr.replace(/\s+$/, "");
      if (stdout !== "") push("output", stdout);
      if (stderr !== "") push("error", stderr);
      if (stdout === "" && stderr === "" && !result.timedOut) {
        push("note", `（无输出，退出码 ${result.exitCode ?? "未知"}）`);
      } else {
        push("note", `退出码 ${result.exitCode ?? "未知"}`);
      }
    } catch (error) {
      if (token === runToken.current) {
        push("error", error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (token === runToken.current) setBusy(false);
    }
  };

  const stop = () => {
    // 无法终止 Rust 进程（run_shell_command 无 kill 句柄）：只丢弃后续输出
    runToken.current += 1;
    setBusy(false);
    push("note", "已停止接收输出（命令可能仍在后台跑到超时）");
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void execute(input);
      return;
    }
    if (event.key === "l" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      setLines([]);
      return;
    }
    if (event.key === "ArrowUp") {
      if (history.length === 0) return;
      event.preventDefault();
      const index = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
      setHistoryIndex(index);
      setInput(history[index] ?? "");
      return;
    }
    if (event.key === "ArrowDown") {
      if (historyIndex === null) return;
      event.preventDefault();
      const index = historyIndex + 1;
      if (index >= history.length) {
        setHistoryIndex(null);
        setInput("");
      } else {
        setHistoryIndex(index);
        setInput(history[index] ?? "");
      }
    }
  };

  return (
    <div
      className="terminal-panel"
      style={{ display: active ? undefined : "none" }}
      aria-label="终端"
      data-vault={vaultName}
    >
      <div className="terminal-head">
        <span className="terminal-title">终端</span>
        <span className="terminal-cwd" title={cwd || "未打开仓库"}>
          {cwd ? terminalDisplayCwd(cwd, vault) : "未打开仓库"}
        </span>
        <span className="terminal-actions">
          {busy ? (
            <button type="button" className="btn btn-mini" onClick={stop} title="只停止接收输出，不终止进程">
              停止
            </button>
          ) : (
            <span className="terminal-spinner-slot" />
          )}
          <button
            type="button"
            className="btn btn-mini"
            disabled={lines.length === 0}
            onClick={() => setLines([])}
            title="清屏（Ctrl+L）"
          >
            清屏
          </button>
        </span>
      </div>
      <div className="terminal-log" ref={logRef} role="log" aria-live="polite">
        {lines.length === 0 && (
          <div className="terminal-empty">
            输入命令后回车执行（非交互，60 秒超时）。支持 cd / ls / git / grep 等；↑↓ 翻历史，Ctrl+L 清屏。
          </div>
        )}
        {lines.map((line) => (
          <pre key={line.id} className={`terminal-line is-${line.kind}`}>
            {line.text}
          </pre>
        ))}
        {busy && (
          <div className="terminal-running">
            <span className="terminal-spinner" />
            执行中…
          </div>
        )}
      </div>
      <div className="terminal-inputrow">
        <span className="terminal-prompt">$</span>
        <input
          ref={inputRef}
          type="text"
          className="terminal-input"
          value={input}
          spellCheck={false}
          autoComplete="off"
          placeholder={busy ? "等待上一条命令结束…" : "输入命令，Enter 执行"}
          disabled={!vault}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="btn btn-mini"
          disabled={busy || input.trim() === "" || !vault}
          onClick={() => void execute(input)}
        >
          运行
        </button>
      </div>
      <div className="terminal-hint">
        命令直接在本机执行（与 agent 的 run_command 同一条通道）；「停止」只丢弃输出，进程会跑到超时。
      </div>
    </div>
  );
}
