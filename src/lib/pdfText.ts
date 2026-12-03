/**
 * PDF 正文提取（0.39.47 用户需求「agent 要支持阅读 pdf/word」）。
 *
 * 只做文本层：扫描件（没有文本层）返回空文本，由工具执行器给出「可先转图片再用
 * recognize_image」的说明。worker 与预览共用（见 pdfjsWorker.ts 的单例说明）。
 */

import { acquirePdfWorker } from "./pdfjsWorker";

export interface PdfTextResult {
  text: string;
  totalPages: number;
  /** 实际读到的最后一页（1 基）。 */
  lastPage: number;
  /** 因字符上限提前结束。 */
  truncated: boolean;
  /** 没有任何文本的页数（判断扫描件用）。 */
  emptyPages: number;
}

interface PdfTextItem {
  str?: string;
}

async function extractOnce(bytes: Uint8Array, startPage: number, maxChars: number): Promise<PdfTextResult> {
  const pdfjs = await import("pdfjs-dist");
  const worker = await acquirePdfWorker(pdfjs);
  const task = pdfjs.getDocument({ data: bytes, worker });
  try {
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const start = Math.min(Math.max(1, Math.floor(startPage) || 1), totalPages);
    const parts: string[] = [];
    let chars = 0;
    let emptyPages = 0;
    let lastPage = start - 1;
    let truncated = false;
    for (let pageNo = start; pageNo <= totalPages; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      try {
        const content = await page.getTextContent();
        const text = content.items
          .map((item) => (typeof (item as PdfTextItem).str === "string" ? (item as PdfTextItem).str : ""))
          .join(" ")
          .replace(/[ \t]+/g, " ")
          .trim();
        if (text === "") emptyPages += 1;
        const block = `\n\n--- 第 ${pageNo} 页 ---\n${text}`;
        if (chars + block.length > maxChars && parts.length > 0) {
          truncated = true;
          break;
        }
        // 单页本身就超上限：截取一页能放下的部分，仍然返回可读内容
        const remaining = maxChars - chars;
        const piece = block.length <= remaining ? block : block.slice(0, Math.max(0, remaining));
        parts.push(piece);
        chars += piece.length;
        lastPage = pageNo;
        if (piece.length < block.length || chars >= maxChars) {
          truncated = true;
          break;
        }
      } finally {
        page.cleanup();
      }
    }
    return { text: parts.join(""), totalPages, lastPage, truncated, emptyPages };
  } finally {
    // 只销毁文档传输层；worker 本体保留给下一次（与 FilePreview 的用法一致）
    await task.destroy();
  }
}

export async function extractPdfText(
  bytes: Uint8Array,
  startPage = 1,
  maxChars = 40_000,
): Promise<PdfTextResult> {
  try {
    return await extractOnce(bytes, startPage, maxChars);
  } catch (error) {
    // 预览关闭时可能 terminate 共用 worker；重新 acquire 再试一次
    const message = error instanceof Error ? error.message : String(error);
    if (/destroy|disposed|terminated|worker/i.test(message)) {
      return await extractOnce(bytes, startPage, maxChars);
    }
    throw error;
  }
}
