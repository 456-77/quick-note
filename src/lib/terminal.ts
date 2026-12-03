/**
 * 终端面板（0.39.47 用户需求「右边栏添加终端功能」）的纯路径逻辑。
 *
 * 面板复用 Rust `run_shell_command`（非交互、60s 超时），cwd 由前端维护：
 * `cd` 命令在前端解析成绝对路径并验证，其余命令直接以该目录作为进程 cwd。
 * 这里是可单测的字符串函数，不碰 Tauri。
 */

/** 统一成 `/` 分隔并折叠 `.`/`..`（Windows 盘符与 UNC 保留）。 */
export function normalizeTerminalPath(path: string): string {
  const forward = path.trim().replace(/\\/g, "/");
  if (forward === "") return "";
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(forward);
  if (drive) {
    const rest = forward.slice(2);
    const parts = collapseSegments(rest);
    return `${drive[1].toUpperCase()}:/${parts.join("/")}`;
  }
  if (forward.startsWith("//")) {
    const parts = collapseSegments(forward.slice(2));
    return `//${parts.join("/")}`;
  }
  const absolute = forward.startsWith("/");
  const parts = collapseSegments(forward);
  return `${absolute ? "/" : ""}${parts.join("/")}` || (absolute ? "/" : "");
}

function collapseSegments(path: string): string[] {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts;
}

/**
 * 解析 `cd` 的目标目录（相对当前目录或绝对路径）。
 * - 空参数、`~`（跨平台语义不确定）返回 null；
 * - Git Bash 的 `/h/develop` 在 Windows 上映射成 `H:/develop`；
 * - 返回 null 表示「无法解析」，由调用方提示。
 */
export function resolveTerminalCwd(current: string, input: string): string | null {
  let raw = input.trim();
  if (raw === "") return null;
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  raw = raw.replace(/\\/g, "/");
  if (raw === "" || raw === "~" || raw.startsWith("~/")) return null;

  const base = normalizeTerminalPath(current);
  if (/^[A-Za-z]:/.test(raw)) return normalizeTerminalPath(raw);
  if (raw.startsWith("//")) return normalizeTerminalPath(raw);

  // Git Bash / MSYS 风格盘符路径：/h/develop → H:/develop
  const msys = /^\/([A-Za-z])(?:\/|$)/.exec(raw);
  if (msys && /^[A-Za-z]:/.test(base)) {
    return normalizeTerminalPath(`${msys[1].toUpperCase()}:${raw.slice(2)}`);
  }
  if (raw.startsWith("/")) return normalizeTerminalPath(raw);
  return normalizeTerminalPath(`${base}/${raw}`);
}

/** 输入是否是一条纯 `cd` 命令，返回目标参数（可能为空串）。 */
export function cdCommandTarget(command: string): string | null {
  const match = /^cd(?:\s+(.+))?$/i.exec(command.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/** 输入框上方显示的短目录：仓库内显示相对路径，仓库外显示绝对路径。 */
export function terminalDisplayCwd(cwd: string, vault: string | null): string {
  const target = normalizeTerminalPath(cwd);
  const root = vault ? normalizeTerminalPath(vault) : "";
  if (root === "") return target;
  if (target === root) return ".";
  if (target.startsWith(`${root}/`)) return `.${target.slice(root.length)}`;
  return target;
}
