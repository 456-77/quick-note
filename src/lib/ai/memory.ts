/**
 * agent 长期记忆（0.39.47 用户需求「agent 添加记忆功能，参考 zcode」）。
 *
 * 记忆存成仓库内一篇普通 Markdown（默认 `.quicknote/AI 记忆.md`，跟仓库同步、跨设备），
 * 每次运行前把全文注入系统提示词（截断防膨胀）；agent 通过 remember / forget
 * 工具追加或删除条目。这里全部是纯字符串函数，便于 verify-ai-agent 断言。
 */

import { DEFAULT_AI_MEMORY_PATH } from "../functionalFiles.ts";

export const DEFAULT_MEMORY_PATH = DEFAULT_AI_MEMORY_PATH;

/** 记忆文件总长上限（字符）：超了拒绝继续追加。 */
export const MEMORY_MAX_CHARS = 20_000;

/** 注入提示词的上限（字符）：防止记忆把上下文吃穿。 */
export const MEMORY_INJECT_MAX_CHARS = 8_000;

/** 记忆分节（与 UI/工具参数对齐）。 */
export const MEMORY_SECTIONS = ["用户偏好", "项目约定", "其他"] as const;
export type MemorySection = (typeof MEMORY_SECTIONS)[number];

/** 记忆文件路径归一：空串回落默认；反斜杠统一成 /。 */
export function resolveMemoryPath(raw: string | null | undefined): string {
  const text = (raw ?? "").trim().replace(/\\/g, "/");
  return text === "" ? DEFAULT_MEMORY_PATH : text;
}

/** 工具参数/用户输入的分节归一（支持自然语言别名，未知一律归「其他」）。 */
export function normalizeMemorySection(raw: string | null | undefined): MemorySection {
  const text = (raw ?? "").trim();
  if (text === "") return "其他";
  if ((MEMORY_SECTIONS as readonly string[]).includes(text)) return text as MemorySection;
  if (/偏好|习惯|prefer/i.test(text)) return "用户偏好";
  if (/项目|约定|规范|project|convention/i.test(text)) return "项目约定";
  return "其他";
}

/** 一条记忆必须是单行短句：多行压成空格，超长截断。 */
export function cleanMemoryEntry(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 500);
}

interface MemoryCount {
  total: number;
  sections: Record<MemorySection, number>;
}

/** 统计记忆条目（`## 分节` 下的 `- 条目`；顶层无分节的 `- 条目` 记「其他」）。 */
export function countMemoryEntries(text: string): MemoryCount {
  const sections: Record<MemorySection, number> = { 用户偏好: 0, 项目约定: 0, 其他: 0 };
  let current: MemorySection = "其他";
  let total = 0;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const name = heading[1].trim();
      current = (MEMORY_SECTIONS as readonly string[]).includes(name) ? (name as MemorySection) : "其他";
      continue;
    }
    if (/^-\s+\S/.test(line)) {
      sections[current] += 1;
      total += 1;
    }
  }
  return { total, sections };
}

function headingRegex(section: MemorySection): RegExp {
  return new RegExp(`^##\\s*${section}\\s*$`, "m");
}

/**
 * 追加一条记忆。返回新正文与是否真的写入（完全相同的一行已存在时不重复追加）。
 * 超上限抛错（调用方转成工具错误，不静默丢内容）。
 */
export function appendMemoryEntry(
  text: string,
  rawEntry: string,
  rawSection: string | null | undefined,
): { text: string; added: boolean; section: MemorySection } {
  const entry = cleanMemoryEntry(rawEntry);
  const section = normalizeMemorySection(rawSection);
  if (entry === "") throw new Error("记忆内容不能为空");
  const body = (text ?? "").replace(/\r\n?/g, "\n");
  const bullet = `- ${entry}`;
  if (body.split("\n").some((line) => line.trim() === bullet)) {
    return { text: body, added: false, section };
  }

  let next: string;
  const match = headingRegex(section).exec(body);
  if (match) {
    // 分节已存在：插到该节最后一个列表项之后（没有列表项就紧跟标题）
    const start = match.index + match[0].length;
    const rest = body.slice(start);
    const lines = rest.split("\n");
    let insertAt = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^#{1,2}\s/.test(line)) break;
      if (/^\s*-\s+\S/.test(line)) insertAt = index + 1;
    }
    if (insertAt === 0) {
      // 标题行后直接插：跳过紧跟的空行
      while (lines[insertAt] !== undefined && lines[insertAt].trim() === "") insertAt += 1;
      lines.splice(insertAt, 0, bullet);
      // 在条目后补一个空行，和后面的分节隔开
      if (lines[insertAt + 1] !== undefined && lines[insertAt + 1].trim() !== "") {
        lines.splice(insertAt + 1, 0, "");
      }
    } else {
      lines.splice(insertAt, 0, bullet);
    }
    next = body.slice(0, start) + lines.join("\n");
  } else {
    const base = body.trim() === "" ? "" : body.replace(/\s+$/, "");
    const prefix = base === "" ? "# AI 记忆\n" : `${base}\n`;
    next = `${prefix}\n## ${section}\n${bullet}\n`;
  }
  next = next.replace(/\n{3,}/g, "\n\n").replace(/[ \t]+$/gm, "");
  if (!next.endsWith("\n")) next += "\n";
  if (next.length > MEMORY_MAX_CHARS) {
    throw new Error(`记忆文件已达上限（${MEMORY_MAX_CHARS} 字符），请先清理旧条目`);
  }
  return { text: next, added: true, section };
}

/** 精确删除一条记忆（按去空白后的行文本匹配）；返回是否删到。 */
export function removeMemoryEntry(text: string, rawEntry: string): { text: string; removed: boolean } {
  const entry = cleanMemoryEntry(rawEntry);
  if (entry === "") return { text, removed: false };
  const lines = (text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const index = lines.findIndex((line) => line.trim() === `- ${entry}`);
  if (index < 0) return { text, removed: false };
  lines.splice(index, 1);
  const next = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  return { text: next, removed: true };
}

/** 注入系统提示词的记忆正文（空/无条目返回 null）。 */
export function memoryForPrompt(text: string | null | undefined): string | null {
  const body = (text ?? "").replace(/\r\n?/g, "\n").trim();
  if (body === "" || countMemoryEntries(body).total === 0) return null;
  return body.length > MEMORY_INJECT_MAX_CHARS
    ? `${body.slice(0, MEMORY_INJECT_MAX_CHARS)}\n（记忆较长，已截断）`
    : body;
}
