/**
 * 聊天附件的内容缓存（0.40.10，12-22 用户反馈）。
 *
 * 会话历史（localStorage，总量上限 1.5MB）只存 `AttachmentMeta`；为了让
 * 「点击聊天消息里的附件卡片预览」和 agent 的 `save_attachment` 工具在刷新/
 * 隔轮之后还能拿到内容，发送时把附件内容写到**应用配置目录**的扁平文本文件
 * （`ai-att-<随机>.txt`，图片/二进制存 base64，文本直接存原文）。
 *
 * - 不写进仓库：用户没让保存成仓库文件时，仓库里不该凭空多出附件；
 * - 不塞 localStorage：10MB 图片的 base64 会直接撑爆配额，整个会话历史丢失；
 * - 内容是缓存性质：被清理/写入失败时读回 null，预览给明确提示，不影响对话。
 */

import { readAppText, writeAppText } from "../api";
import type { AttachmentKind } from "./attachments.ts";

/** 只认自己生成的文件名格式（公开 IPC 入口，防止路径穿越/越权读取）。 */
const REF_RE = /^ai-att-[a-z0-9-]+\.txt$/;

/** 生成一个新的缓存引用名（扁平文件名，不带路径）。 */
export function makeAttachmentRef(): string {
  return `ai-att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.txt`;
}

export function isStoredAttachmentRef(ref: string | null | undefined): ref is string {
  return typeof ref === "string" && REF_RE.test(ref);
}

/** 把附件内容写入缓存；失败的返回 false（调用方不阻塞对话，预览时给提示）。 */
export async function storeChatAttachment(
  ref: string,
  attachment: { kind: AttachmentKind; base64?: string; text?: string },
): Promise<boolean> {
  if (!isStoredAttachmentRef(ref)) return false;
  const content = attachment.kind === "text" ? attachment.text ?? "" : attachment.base64 ?? "";
  try {
    await writeAppText(ref, content);
    return true;
  } catch {
    return false;
  }
}

/** 读回缓存内容；不存在/被清理/引用非法时返回 null。 */
export async function readChatAttachment(
  ref: string | null | undefined,
  kind: AttachmentKind,
): Promise<{ base64?: string; text?: string } | null> {
  if (!isStoredAttachmentRef(ref)) return null;
  const raw = await readAppText(ref).catch(() => null);
  if (raw === null) return null;
  return kind === "text" ? { text: raw } : { base64: raw };
}
