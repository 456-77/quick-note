/**
 * CSV 预览解析（12-17 用户反馈「添加对 csv 文件的预览支持」）。
 *
 * 把 CSV 转成与 Excel 预览同一口径的 ParsedSheet，复用 SpreadsheetPreview
 * （虚拟滚动、列筛选、表头识别）。纯函数、无 IO，可在 Node 里断言
 * （scripts/verify-csv-parse.mjs）。
 *
 * 不做数值/日期类型转换：CSV 里一切都是原样字符串（所见即所得）。
 * 解析守 RFC 4180：引号包裹、`""` 转义、字段内换行/分隔符；容错处理
 * 非引号字段里的裸引号（当普通字符）；自动识别逗号/Tab/分号分隔。
 */

import { detectHeaderRow } from "./xlsxHeader.ts";
import type { ParsedSheet } from "./xlsxWorker.ts";

/** 与 xlsx 解析同口径的截断上限（xlsxWorker.ts 的 MAX_ROWS/MAX_COLS）。 */
export const CSV_MAX_ROWS = 20000;
export const CSV_MAX_COLS = 80;

/**
 * 解码 CSV 字节：UTF-8（含 BOM）优先；UTF-8 解不了退回 GB18030（中文版
 * Excel「CSV（逗号分隔）」默认按 ANSI 导出）。UTF-16 BOM 也认（WPS/Excel
 * 「Unicode 文本」导出）。
 */
export function decodeCsvBytes(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

/** 首个逻辑行里引号外的分隔符计数最多的那个（默认逗号）。 */
function detectDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, "\t": 0, ";": 0 };
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "\n" || ch === "\r") break;
    if (ch in counts) counts[ch] += 1;
  }
  let best = ",";
  for (const candidate of [",", "\t", ";"]) {
    if (counts[candidate] > counts[best]) best = candidate;
  }
  return best;
}

/**
 * 解析 CSV 文本为二维字符串数组。
 * - 去 UTF-8 BOM；CRLF / LF / CR 都算行结束；
 * - 引号内可含分隔符、换行与 `""` 转义的双引号；
 * - 末尾空行（尾随换行制造的 / 导出常见的纯空行）丢弃；中间空行保留为 `[""]`。
 */
export function parseCsvRows(input: string, delimiter?: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  if (!text) return [];
  const delim = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let fieldStarted = false;
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === "" && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
      continue;
    }
    if (ch === delim) {
      row.push(field);
      field = "";
      fieldStarted = false;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
      i += 1;
      continue;
    }
    field += ch;
    fieldStarted = true;
    i += 1;
  }
  // 末行没有换行符时补上；以换行符结尾则不会多出空行
  if (field !== "" || fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length > 0 && rows[rows.length - 1].every((value) => value === "")) {
    rows.pop();
  }
  return rows;
}

/** CSV 文本 → 与 xlsx 预览一致的 ParsedSheet（单张表）。 */
export function csvToParsedSheet(text: string, name: string): ParsedSheet {
  const all = parseCsvRows(text);
  const totalRows = all.length;
  const srcWidth = all.reduce((max, row) => Math.max(max, row.length), 0);
  const width = Math.min(srcWidth, CSV_MAX_COLS);
  const rows = all.slice(0, CSV_MAX_ROWS).map((row) => {
    const out: string[] = new Array(width);
    for (let col = 0; col < width; col += 1) out[col] = row[col] ?? "";
    return out;
  });
  return {
    name,
    rows,
    totalRows,
    truncated: totalRows > CSV_MAX_ROWS || srcWidth > CSV_MAX_COLS,
    merges: [],
    headerRow: detectHeaderRow(rows),
    startRow: 0,
    startCol: 0,
  };
}
