/**
 * 笔记内图片引用的提取（纯字符串，可单测）。
 *
 * 支持三种写法：
 * - Markdown：`![alt](images/a.png)` / `<images/a b.png>` / 带标题
 * - Obsidian wiki：`![[a.png]]` / `![[a.png|alt]]`
 * - HTML：`<img src="images/a.png">`
 *
 * 远程 URL（http/data/blob）与仓库外绝对路径不在这里过滤；调用方解析路径时
 * 再拒绝（见 executors 的 resolveImagePath）。
 */

export interface ImageRef {
  /** 原样引用串（去掉 <>/标题，未解析路径）。 */
  raw: string;
  alt: string;
  kind: "markdown" | "wiki" | "html";
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(path);
}

export function imageMimeOf(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".avif")) return "image/avif";
  return "image/png";
}

function isRemote(raw: string): boolean {
  return /^(?:https?:|data:|blob:|ftp:|\/\/)/i.test(raw.trim());
}

/** 远程 http(s) 图片地址（0.39.47：agent 直接识别链接图片用）。 */
export function isRemoteImageUrl(raw: string | undefined | null): boolean {
  if (typeof raw !== "string") return false;
  const text = raw.trim();
  if (!/^https?:\/\/[^\s]+$/i.test(text)) return false;
  try {
    const parsed = new URL(text);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * 从图片 URL 推断 MIME：只看 pathname 的扩展名（忽略查询串/片段）。
 * 未知扩展名返回 null（由调用方决定兜底或按 content-type 报错）。
 */
export function mimeFromImageUrl(url: string): string | null {
  let pathname = url.trim();
  try {
    pathname = new URL(pathname).pathname;
  } catch {
    // 非完整 URL 就按原串剥查询/片段
    pathname = pathname.split(/[?#]/)[0] ?? pathname;
  }
  const lower = pathname.toLowerCase();
  const match = /\.([a-z0-9]+)$/.exec(lower);
  if (!match) return null;
  switch (match[1]) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    case "svg":
      return "image/svg+xml";
    default:
      return null;
  }
}

/**
 * 从响应头 Content-Type 解析图片 MIME（去参数、小写）。
 * 不是 `image/*` 时返回 null——防盗链站点常返回 text/html（登录页/403 页），
 * 调用方据此给出「返回的不是图片」的明确错误，而不是把 HTML 当图片塞给模型。
 */
export function mimeFromContentType(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const mime = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : null;
}

/** base64 文本对应的原始字节数（忽略空白；按 padding 修正）。 */
export function base64ByteLength(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (clean === "") return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** 提取正文里的远程 http(s) 图片地址（Markdown/HTML 写法，按出现顺序去重）。 */
export function extractRemoteImageUrls(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = cleanDestination(raw);
    if (!isRemoteImageUrl(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const match of text.matchAll(/!\[[^\]]*\]\(\s*(https?:\/\/[^)\s]+)[^)]*\)/gi)) {
    push(match[1] ?? "");
  }
  for (const match of text.matchAll(/<\s*img\b[^>]*?\bsrc\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)'|(https?:\/\/[^\s>]+))/gi)) {
    push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return out;
}

function cleanDestination(raw: string): string {
  let text = raw.trim();
  // 先剥 Markdown 标题：![alt](path "title") / ![alt](path 'title')；
  // <path> 与标题可以同时出现，所以标题剥完再处理尖括号。
  text = text.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
  if (text.startsWith("<") && text.endsWith(">")) text = text.slice(1, -1).trim();
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  if (text.startsWith("'") && text.endsWith("'")) text = text.slice(1, -1);
  return text;
}

/** 按出现顺序提取图片引用；同一种写法的同一路径只留一次。 */
export function extractImageRefs(text: string): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  const push = (raw: string, alt: string, kind: ImageRef["kind"]) => {
    const clean = cleanDestination(raw);
    if (!clean || isRemote(clean)) return;
    const key = `${kind}\u0000${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ raw: clean, alt: alt.trim(), kind });
  };

  for (const match of text.matchAll(/!\[([^\]]*)\]\(\s*([^)]*?)\s*\)/g)) {
    push(match[2] ?? "", match[1] ?? "", "markdown");
  }
  for (const match of text.matchAll(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g)) {
    push(match[1] ?? "", match[2] ?? "", "wiki");
  }
  for (const match of text.matchAll(/<\s*img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    push(match[1] ?? match[2] ?? match[3] ?? "", "", "html");
  }
  return out;
}
