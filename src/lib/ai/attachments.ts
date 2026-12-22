/**
 * 聊天附件：文件选择/粘贴后的读取与展示辅助（纯函数部分可单测）。
 *
 * 附件不落仓库：图片以 base64 直接进入本轮多模态消息，文本内联进用户消息，
 * 二进制保留 base64 供 0.40.10 起的缓存预览与 save_attachment 工具落盘（模型
 * 读不了二进制字节，卡片只展示元数据）。会话历史只持久化元数据 + 应用配置
 * 目录的缓存引用（attachmentStore.ts），避免把 base64 塞进 localStorage。
 */

export type AttachmentKind = "image" | "text" | "binary";

/** 持久化/消息卡片用的元数据（不含正文与 base64）。 */
export interface AttachmentMeta {
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  /**
   * 0.40.10（12-22 用户反馈「点击聊天中的附件要支持预览」/「给 agent 添加将聊天
   * 附件保存成仓库文件工具」）：附件内容在应用配置目录里的缓存引用
   * （`attachmentStore.ts` 的 `ai-att-*.txt`）。会话历史只存它，不存 base64
   * （大图会把 1.5MB 的 localStorage 会话配额撑爆）；历史旧数据没有这个字段。
   */
  ref?: string;
}

/** 输入区里的完整附件（图片带 base64，文本带正文）。 */
export interface ChatAttachment extends AttachmentMeta {
  id: number;
  base64?: string;
  text?: string;
}

/** 单文件上限 10MB；图片总量 10MB（base64 后请求体还会再大 1/3）。 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 200_000;
export const MAX_ATTACHMENTS = 6;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  json: "application/json",
  jsonl: "application/jsonl",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "text/toml",
  ini: "text/plain",
  csv: "text/csv",
  xml: "application/xml",
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  jsx: "text/javascript",
  py: "text/x-python",
  java: "text/x-java",
  sh: "text/x-shellscript",
  sql: "text/x-sql",
  env: "text/plain",
};

export function fileExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index + 1).toLowerCase();
}

export function guessMime(name: string, declared?: string): string {
  const ext = fileExtension(name);
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (declared && declared.trim() !== "") return declared;
  return "application/octet-stream";
}

/** 展示用的类型标签：IMAGE/PNG、TEXT/MARKDOWN、OCTET-STREAM。 */
export function attachmentTypeLabel(mime: string): string {
  const slash = mime.indexOf("/");
  if (slash < 0) return mime.toUpperCase();
  const major = mime.slice(0, slash).toUpperCase();
  const minor = mime.slice(slash + 1).split(";")[0].toUpperCase();
  if (major === "APPLICATION" && (minor === "OCTET-STREAM" || minor === "")) return "OCTET-STREAM";
  return `${major}/${minor || "UNKNOWN"}`;
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1024 / 1024).toFixed(1)}MB`;
}

/** UTF-8 能否严格解码 + 控制字符比例，判断“像不像文本”。 */
export function isProbablyText(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length === 0) return true;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  let controls = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 32 || code === 0x7f) controls += 1;
  }
  return controls / text.length <= 0.05;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 把一个浏览器 File 读成聊天附件；超限/不支持时抛错（调用方展示）。 */
export async function fileToAttachment(file: File, id: number): Promise<ChatAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`${file.name} 太大（上限 ${formatBytes(MAX_ATTACHMENT_BYTES)}）`);
  }
  const buffer = await file.arrayBuffer();
  const mime = guessMime(file.name, file.type);
  if (mime.startsWith("image/")) {
    return {
      id,
      name: file.name,
      mime,
      size: file.size,
      kind: "image",
      base64: arrayBufferToBase64(buffer),
    };
  }
  if (isProbablyText(buffer)) {
    const text = new TextDecoder().decode(buffer).slice(0, MAX_TEXT_CHARS);
    return { id, name: file.name, mime, size: file.size, kind: "text", text };
  }
  // 0.40.10：二进制附件也保留 base64——发送时写入应用配置目录缓存（点击预览
  // 的文本/图片外，agent 的 save_attachment 工具也要能把 PDF/Word/压缩包等
  // 原样存成仓库文件）。请求体只带元数据，不会把二进制塞给模型。
  return { id, name: file.name, mime, size: file.size, kind: "binary", base64: arrayBufferToBase64(buffer) };
}

/** 消息正文里对附件的文字说明（图片正文走 image_url，不在文本里重复）。 */
export function attachmentPromptBlock(attachments: ChatAttachment[]): string {
  if (attachments.length === 0) return "";
  const lines: string[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "text") {
      lines.push(
        `<<<附件：${attachment.name}（${attachment.mime}，${formatBytes(attachment.size)}）>>>\n${
          attachment.text ?? ""
        }\n<<<附件结束>>>`,
      );
    } else if (attachment.kind === "image") {
      lines.push(`[图片附件：${attachment.name}（${attachment.mime}）]`);
    } else {
      lines.push(
        `[二进制附件：${attachment.name}（${attachment.mime}，${formatBytes(
          attachment.size,
        )}），内容未读取]`,
      );
    }
  }
  return `[用户附件]\n${lines.join("\n\n")}`;
}
