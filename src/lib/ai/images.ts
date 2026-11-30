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
