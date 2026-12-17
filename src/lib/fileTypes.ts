/**
 * 文件类型分类：哪些能当笔记编辑（Markdown / 文本数据文件）、哪些走预览
 * （PDF / Word / Excel / PPT）、哪些只是列出来（其他二进制）。
 *
 * `.txt` 旧版刻意排除（当时担心误开二进制/乱码文件）；0.35.3 用户要求
 * 「添加对 txt 文件的预览和编辑支持」——纯文本按普通文本数据文件对待：
 * 进编辑器（plain 语法、仅源码视图）与标签页，随 TEXT_EXTS 生效。
 */

export type FileKind =
  | "markdown"
  | "text"
  | "pdf"
  | "docx"
  | "ppt"
  | "spreadsheet"
  | "image"
  | "html"
  | "other";

/** 可在编辑器里当作文本编辑的数据文件扩展名（小写、不含点）。 */
export const TEXT_EXTS = new Set([
  "txt", "json", "jsonc", "sql", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "xml", "css", "js", "mjs", "ts", "jsx", "tsx", "py", "java", "rs", "go",
  "sh", "bat", "ps1",
  // 0.39.22 用户反馈「优化 txt 和 sh、env 文件的内容显示效果，要支持关键字高亮」：
  // .env 此前不在名单里（打不开），现在当文本文件进编辑器 + KEY=value 高亮
  "env",
  // 0.39 用户反馈「添加对 .log/.jsonl 文件的阅读和编辑支持，日志文件经常变化」：
  // 日志/行式 JSON 进编辑器（纯文本源码态），配合外部改动跟随实现实时刷新
  "log", "jsonl",
]);

/** 预览类扩展名：点击打开预览窗格而非编辑器（图片/HTML/文档/幻灯片）。 */
export const PREVIEW_EXTS = new Set([
  "pdf", "docx", "xlsx", "xlsm", "xls",
  // 12-17 用户反馈「添加对 csv 文件的预览支持」：CSV 走表格预览（SpreadsheetPreview）
  "csv",
  "ppt", "pptx",
  "html", "htm",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico",
]);

export function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function fileKindOf(name: string): FileKind {
  const ext = extOf(name);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  // 旧版 .ppt 也归到预览：点开给出"另存为 .pptx"提示，好过无声无息打不开
  if (ext === "ppt" || ext === "pptx") return "ppt";
  if (ext === "xlsx" || ext === "xlsm" || ext === "xls" || ext === "csv") return "spreadsheet";
  if (ext === "html" || ext === "htm") return "html";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"].includes(ext)) {
    return "image";
  }
  if (TEXT_EXTS.has(ext)) return "text";
  return "other";
}

/** 文件是否可以在左侧树中点击打开（编辑或预览）。 */
export function isOpenable(name: string): boolean {
  return fileKindOf(name) !== "other";
}

/** 编辑器语法：Markdown 笔记走 GFM，数据文件走对应语言，其余纯文本。 */
export type EditorLanguage =
  | "markdown"
  | "json"
  | "sql"
  | "yaml"
  /** 0.39.22：sh 脚本的关键字/变量/注释高亮（自绘，见 terminalHighlight.ts） */
  | "shell"
  /** 0.39.22：.env 的 KEY=value / 注释高亮 */
  | "env"
  | "plain";

export function editorLanguageOf(name: string): EditorLanguage {
  const ext = extOf(name);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "json" || ext === "jsonc") return "json";
  if (ext === "sql") return "sql";
  if (ext === "yaml" || ext === "yml") return "yaml";
  if (ext === "sh") return "shell";
  if (ext === "env") return "env";
  return "plain";
}

/** 非 Markdown 文件只提供源码视图（实时预览的装饰对数据文件没有意义）。 */
export function isMarkdownPath(path: string): boolean {
  return editorLanguageOf(path) === "markdown";
}
