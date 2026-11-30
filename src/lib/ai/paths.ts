/** 仓库相对路径与文本裁剪的纯函数（可被 verify 脚本直接加载）。 */

/**
 * 归一化模型给出的仓库相对路径：反斜杠转 `/`、去掉 `./` 段；
 * 绝对路径、盘符、`..`、空串一律拒绝（agent 只能碰仓库内部）。
 */
export function normalizeVaultPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (text === "" || text.includes("\u0000")) return null;
  text = text.replace(/\\/g, "/");
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
  const parts: string[] = [];
  for (const segment of text.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

/** 拆出目录与文件名；路径不合法返回 null。 */
export function splitNotePath(raw: unknown): { folder: string; name: string } | null {
  const path = normalizeVaultPath(raw);
  if (!path) return null;
  const index = path.lastIndexOf("/");
  const name = index < 0 ? path : path.slice(index + 1);
  if (name === "") return null;
  return { folder: index < 0 ? "" : path.slice(0, index), name };
}

/** 按字符数裁剪，并在末尾附一行截断说明（说明本身也计入上限的少量余量）。 */
export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const notice = `\n…（已截断，原长 ${text.length} 字符）`;
  return text.slice(0, Math.max(0, maxChars - notice.length)) + notice;
}
