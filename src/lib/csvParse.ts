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
export function detectDelimiter(text: string): string {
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

/** 一个 CSV 字段的序列化：只在需要时加引号（RFC 4180 最小引号）。 */
function quoteCsvField(field: string, delimiter: string): string {
  const needsQuote =
    field.includes(delimiter) ||
    field.includes('"') ||
    /[\r\n]/.test(field) ||
    // 首尾空白不加引号会被部分解析器裁掉，保真起见也加引号
    /^\s|\s$/.test(field);
  if (!needsQuote) return field;
  return `"${field.replace(/"/g, '""')}"`;
}

/** 二维字符串 → CSV 文本（用指定分隔符与行尾；不写 BOM，BOM 由调用方按原件保留）。 */
export function serializeCsvRows(rows: string[][], delimiter: string, newline: string): string {
  return rows.map((row) => row.map((field) => quoteCsvField(field, delimiter)).join(delimiter)).join(newline);
}

/**
 * 编辑 CSV 文本里的一个单元格并返回整份新文本（0.40.10，12-22 用户反馈「csv
 * 文件为什么只能预览无法编辑，功能应该向 excel 对齐呀」）。
 *
 * - 全量解析（不套 20000×80 预览截断）：预览窗口外的行/列原样保留；
 * - 原文件的分隔符（, / Tab / ;）与行尾（CRLF / LF / CR）保持不变；
 * - 原文件末尾有换行就保留、没有就不加（避免每次编辑偷偷多一行空行）；
 * - 输入框 BOM 已被 decodeCsvBytes 去掉，调用方写回时按原件补；
 * - 值没变（或解析后同值）返回原字符串（调用方据此跳过写盘）。
 */
export function updateCsvCellText(
  original: string,
  rowIndex: number,
  colIndex: number,
  value: string,
): string {
  if (rowIndex < 0 || colIndex < 0) return original;
  const delimiter = detectDelimiter(original);
  const newline = /\r\n|\n|\r/.exec(original)?.[0] ?? "\n";
  const trailingNewline = /(?:\r\n|\n|\r)$/.test(original);
  const rows = parseCsvRows(original, delimiter);
  while (rows.length <= rowIndex) rows.push([]);
  const target = rows[rowIndex];
  while (target.length <= colIndex) target.push("");
  if ((target[colIndex] ?? "") === value) return original;
  target[colIndex] = value;
  const body = serializeCsvRows(rows, delimiter, newline);
  return trailingNewline ? body + newline : body;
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
