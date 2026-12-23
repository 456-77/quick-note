/**
 * OCR 结果文本规范化（0.40.12，12-23 反馈「识别图片时，发现识别的中文之间会有空格」）。
 *
 * Windows WinRT OCR（`OcrResult.Text`）按"词"拼接并统一用空格连接；中文被拆成
 * 单字/短词，于是输出成「您 的 刷 以 机 已 经 运 行 1 天」这种每个字之间都带
 * 空格的文本。这里在展示前把中文语境里的空格清掉，同时保留英文单词之间的空格：
 *
 * - 汉字 ↔ 汉字：去掉空格（中文没有词间空格）；
 * - 汉字 ↔ 数字：去掉空格（`运行 1 天` → `运行1天`）；
 * - 汉字/数字 ↔ 中文标点（，。：；（）「」等）：去掉空格；
 * - 英文/数字 ↔ 英文/数字：保留（`SELECT * FROM` 不能粘在一起）；
 * - 汉字 ↔ 英文字母：保留（`打开 Chrome` / `Chrome 浏览器` 这类中英混排留空格更易读）；
 * - 换行原样保留（每行末尾多余的空格去掉）。
 *
 * 纯函数，不依赖任何 DOM/Tauri，便于 verify 脚本直接断言。
 */

/** 汉字（基本区 + 扩展 A + 兼容区）。 */
const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
/** 中文标点（CJK 符号块、全角标点、弯引号与省略号）。 */
const CJK_PUNCT = /[\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2018-\u201F\u2026]/;
const DIGIT = /[0-9]/;

function shouldDropSpace(prev: string, next: string): boolean {
  if (prev === "" || next === "") return false;
  const prevHan = HAN.test(prev);
  const nextHan = HAN.test(next);
  const prevPunct = CJK_PUNCT.test(prev);
  const nextPunct = CJK_PUNCT.test(next);
  const prevDigit = DIGIT.test(prev);
  const nextDigit = DIGIT.test(next);
  if (prevHan && nextHan) return true;
  if (prevHan && nextDigit) return true;
  if (prevDigit && nextHan) return true;
  if (prevPunct && (nextHan || nextPunct || nextDigit)) return true;
  if (nextPunct && (prevHan || prevDigit)) return true;
  return false;
}

/** 规范化 OCR 输出：去掉中文语境中的词间空格，保留英文词间与换行。 */
export function normalizeOcrText(raw: string): string {
  if (!raw) return raw;
  const chars = Array.from(raw);
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === " " || ch === "\t" || ch === "\u3000") {
      let j = i;
      while (j < chars.length && (chars[j] === " " || chars[j] === "\t" || chars[j] === "\u3000")) {
        j += 1;
      }
      const prevChar = out.length > 0 ? out[out.length - 1].slice(-1) : "";
      const nextChar = j < chars.length ? chars[j] : "";
      if (!shouldDropSpace(prevChar, nextChar)) out.push(chars.slice(i, j).join(""));
      i = j;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  // 每行行尾多余空格去掉（换行本身保留；\r\n 里的 \r 不在 [ \t] 里）
  return out.join("").replace(/[ \t]+\n/g, "\n");
}
