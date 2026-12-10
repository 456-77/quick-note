/**
 * 单词本（0.23 用户反馈"添加单词学习功能，类似 IDEA"；0.24 按用户提示词升级为
 * "快速记录 + 快速查词"工具：词条支持释义与备注；0.25 释义自动获取，行格式
 * v3 增加第 4 个可选字段——音标）。
 *
 * 形态：一份普通 Markdown 文本。0.28 起存在**应用配置目录**（vocabulary.md，
 * 所有仓库共用，见 vocabStore.ts），内容仍是用户可手编的纯文本；旧的
 * 仓库根 `单词本.md` 只在迁移时读取（VOCAB_FILENAME 保留给迁移逻辑）。
 * 结构化的"待学习/已掌握"两个小节，每行一条：
 *
 *   # 单词本
 *
 *   ## 待学习
 *
 *   - word — 2026-10-15 · 来源笔记名
 *   - hello
 *   - hscs_hsdt | 数据传输任务接口表 | 测试库用的 — 2026-10-16 · 数据库表清单
 *   - scenario | n. 设想，方案 | 备注可以留空 | /sɪˈnɑːriəʊ/ — 2026-10-17 · 手动添加
 *
 * 行格式 v3（0.25）：词后面可带 ` | 释义 | 备注 | 音标`（都可省略、按需截断）；
 * v2（无音标）与 v1（裸 `- word — meta`）行完全兼容。全部函数是**纯内容变换**
 * （字符串进字符串出），Node 可直接断言；读写文件由调用方（App）负责。
 */

/** 单词本笔记的旧文件名（仓库根，仅迁移时读取）。 */
export const VOCAB_FILENAME = "单词本.md";
/** 0.39.53 起旧单词本随其它功能文件迁进 `.quicknote/`，迁移读取两处都看。 */
export const VOCAB_QUICKNOTE_PATH = ".quicknote/单词本.md";

export const VOCAB_SECTION_TODO = "## 待学习";
export const VOCAB_SECTION_DONE = "## 已掌握";

/**
 * 删除墓碑（0.39.54，12-09 用户反馈「单词本里这个内容反复出现，每次删完
 * 还是会出现」）：单词本是账户级**并集合并**（只加不删），物理删掉一行在
 * 别的设备看来只是「它没有这个词」，下一轮同步又并回来。删除改为把行改写成
 * `- word ^deleted <时间>` 的墓碑，合并时墓碑把删除传播出去。
 *
 * 时间用于裁决「先删后加」：重新添加的词（行 meta 里的时间）晚于墓碑时以活词
 * 为准并清掉墓碑——否则用户在另一台设备重新添加的词会被旧删除反复吃掉。
 */
export const VOCAB_TOMBSTONE = "^deleted";

/** `- word ^deleted` 或 `- word ^deleted 2026-12-09 10:45`。 */
const TOMBSTONE_RE = /^-\s+(.+?)\s+\^deleted(?:\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}))?\s*$/;

/** 词条 meta 开头的时间（`2026-12-09 10:45 · 来源`）；手写/无时间返回 null。 */
function vocabTimeOf(meta: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(meta.trim());
  if (!m) return null;
  const ms = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
  ).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** 墓碑里的时间字段（本地 `YYYY-MM-DD HH:mm`）。 */
function tombstoneStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours(),
  )}:${pad(now.getMinutes())}`;
}

/** 该行是否墓碑。 */
function isTombstoneLine(line: string): boolean {
  return TOMBSTONE_RE.test(line.trim());
}

/** 墓碑行里的词与删除时间；不是墓碑或词为空返回 null。 */
function tombstoneWord(line: string): { key: string; word: string; at: number | null } | null {
  const m = TOMBSTONE_RE.exec(line.trim());
  if (!m) return null;
  const word = m[1].split("|")[0].trim();
  if (!word) return null;
  const at = m[2]
    ? new Date(
        Number(m[2]),
        Number(m[3]) - 1,
        Number(m[4]),
        Number(m[5]),
        Number(m[6]),
      ).getTime()
    : null;
  return { key: word.toLowerCase(), word, at: Number.isFinite(at) ? at : null };
}

/** 内容里的全部墓碑：词键 → 原词与删除时间（合并时的「删除通知」集合）。 */
export function parseVocabTombstones(
  content: string,
): Map<string, { word: string; at: number | null }> {
  const out = new Map<string, { word: string; at: number | null }>();
  for (const line of content.split(/\r?\n/)) {
    const hit = tombstoneWord(line);
    if (hit) out.set(hit.key, { word: hit.word, at: hit.at });
  }
  return out;
}

/** 去掉某个词的墓碑行（重新添加同词前调用）；没有墓碑时原样返回。 */
function removeVocabTombstone(content: string, word: string): string {
  const key = word.toLowerCase();
  const lines = content.split(/\r?\n/);
  const kept = lines.filter((line) => tombstoneWord(line)?.key !== key);
  return kept.length === lines.length ? content : kept.join("\n");
}

export interface VocabEntry {
  word: string;
  /** 中文释义（v2 字段；手写/旧行可能没有）。 */
  meaning: string;
  /** 备注（v2 字段）。 */
  note: string;
  /** 音标（v3 字段，形如 `/sɪˈnɑːriəʊ/`；旧行/在线查询失败时没有）。 */
  phonetic: string;
  /** 记录时间与来源（"2026-10-15 · 来源笔记"）；手写的行可能没有。 */
  meta: string;
  learned: boolean;
  /** 源文件里的行号（0 基，供按行删除对账）。 */
  line: number;
}

/** 一条记录的源码行：`- word | 释义 | 备注 | 音标 — meta`，空字段按需截断。 */
function entryLine(entry: {
  word: string;
  meaning?: string;
  note?: string;
  phonetic?: string;
  meta: string;
}): string {
  const parts = [
    entry.word,
    entry.meaning?.trim() ?? "",
    entry.note?.trim() ?? "",
    entry.phonetic?.trim() ?? "",
  ];
  while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
  const left = parts.join(" | ");
  return entry.meta ? `- ${left} — ${entry.meta}` : `- ${left}`;
}

/** 全新单词本的初始内容。 */
export function initialVocabulary(): string {
  return `# 单词本\n\n${VOCAB_SECTION_TODO}\n\n${VOCAB_SECTION_DONE}\n`;
}

/**
 * 解析单词本内容。宽容解析：小节缺失、行格式有出入都尽量收进来——文件是用户
 * 可手编的，解析器不该比编辑器还严格。词为空的行跳过；小节之外的条目归入
 * "待学习"；同词后写者胜（重录即更新）。
 */
export function parseVocabulary(content: string): VocabEntry[] {
  const out: VocabEntry[] = [];
  const seen = new Map<string, VocabEntry>();
  let learned = false;
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === VOCAB_SECTION_DONE) {
      learned = true;
      continue;
    }
    if (line === VOCAB_SECTION_TODO) {
      learned = false;
      continue;
    }
    if (!line.startsWith("- ")) continue;
    // 墓碑行只是同步用的删除通知，不进界面（parseVocabTombstones 单独收）
    if (isTombstoneLine(line)) continue;
    const body = line.slice(2).trim();
    if (!body) continue;
    const dash = body.indexOf(" — ");
    const left = (dash >= 0 ? body.slice(0, dash) : body).trim();
    const meta = dash >= 0 ? body.slice(dash + 3).trim() : "";
    // v2/v3：词后面可带 ` | 释义 | 备注 | 音标`；v1 的裸词行没有竖线，拆出来就是单项。
    // 按竖线拆再逐段 trim：entryLine 写出的「备注留空」行是 ` |  | `（两个相邻
    // 空格），按完整分隔串 " | " 拆会把音标并进备注、音标字段丢失（0.27 批测
    // 抓到的往返 bug：在线查到的音标保存后自己都读不回来）。
    const fields = left.split("|").map((field) => field.trim());
    const word = fields[0] ?? "";
    if (!word) continue;
    const entry: VocabEntry = {
      word,
      meaning: fields[1] ?? "",
      note: fields[2] ?? "",
      phonetic: fields[3] ?? "",
      meta,
      learned,
      line: index,
    };
    const key = word.toLowerCase();
    const old = seen.get(key);
    if (old) {
      // 同词重录：替换原条目（out 里的位置不变，行号取新值）
      out.splice(out.indexOf(old), 1, entry);
    } else {
      seen.set(key, entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * 追加一个词到「待学习」。已有同词（大小写不敏感）时不动内容——重复快捷键
 * 不产生重复行；返回 (新内容, 是否真的新增)。
 */
export function addVocabEntry(
  content: string,
  word: string,
  meta: string,
  meaning = "",
  note = "",
  phonetic = "",
): { content: string; added: boolean } {
  const cleaned = word.trim();
  if (!cleaned) return { content, added: false };
  // 重新添加一个删过的词：先清掉旧墓碑（否则合并时墓碑会把这次添加再删掉）
  content = removeVocabTombstone(content, cleaned);
  if (parseVocabulary(content).some((entry) => entry.word.toLowerCase() === cleaned.toLowerCase())) {
    return { content, added: false };
  }
  const line = entryLine({ word: cleaned, meaning, note, phonetic, meta: meta.trim() });
  const lines = content.split(/\r?\n/);
  const todoIndex = lines.findIndex((row) => row.trim() === VOCAB_SECTION_TODO);
  if (todoIndex >= 0) {
    // 插到待学习小节的末尾：跳过小节标题后的空行，走到下一个空行/标题之前
    let end = todoIndex + 1;
    while (end < lines.length && lines[end].trim() === "") end += 1;
    while (end < lines.length && lines[end].trim() !== "" && !lines[end].trim().startsWith("## ")) {
      end += 1;
    }
    lines.splice(end, 0, line);
    return { content: lines.join("\n"), added: true };
  }
  // 没有待学习小节：保留原内容（含已掌握节），补建待学习节
  const base = content.replace(/\s*$/, "");
  const hasDone = base.includes(VOCAB_SECTION_DONE);
  return {
    content: `${base}\n\n${VOCAB_SECTION_TODO}\n\n${line}\n${hasDone ? "" : `${VOCAB_SECTION_DONE}\n`}`,
    added: true,
  };
}

/** 把一个词移入/移出「已掌握」。词不存在或状态没变时原样返回（changed=false）。 */
export function setVocabLearned(
  content: string,
  word: string,
  learned: boolean,
): { content: string; changed: boolean } {
  const entries = parseVocabulary(content);
  const key = word.toLowerCase();
  const hit = entries.find((entry) => entry.word.toLowerCase() === key);
  if (!hit || hit.learned === learned) return { content, changed: false };
  const lines = content.split(/\r?\n/);
  // 移动 = 原行删掉、目标节的开头插一行（刚操作的词最先看到）
  lines.splice(hit.line, 1);
  const targetSection = learned ? VOCAB_SECTION_DONE : VOCAB_SECTION_TODO;
  const sectionIndex = lines.findIndex((row) => row.trim() === targetSection);
  if (sectionIndex >= 0) {
    let insertAt = sectionIndex + 1;
    while (insertAt < lines.length && lines[insertAt].trim() === "") insertAt += 1;
    lines.splice(insertAt, 0, entryLine(hit));
    return { content: lines.join("\n"), changed: true };
  }
  // 目标小节不存在：补建一个（放到文档末尾）
  const base = content.replace(/\s*$/, "");
  return { content: `${base}\n\n${targetSection}\n\n${entryLine(hit)}\n`, changed: true };
}

/** 从单词本删除一个词（两个节都找）。删除写成墓碑，让云同步把删除带到其他设备。 */
export function removeVocabEntry(
  content: string,
  word: string,
): { content: string; changed: boolean } {
  const key = word.toLowerCase();
  const hit = parseVocabulary(content).find((entry) => entry.word.toLowerCase() === key);
  if (!hit) return { content, changed: false };
  const lines = content.split(/\r?\n/);
  // 原位改写成墓碑（保留词本身即可，释义/备注/音标不需要跟着传播；
  // 时间用于裁决「先删后加」——重新添加的词晚于它时以活词为准）
  const tombstone = `- ${hit.word} ${VOCAB_TOMBSTONE} ${tombstoneStamp()}`;
  if (lines[hit.line]?.trim().startsWith("- ")) {
    lines[hit.line] = tombstone;
    return { content: lines.join("\n"), changed: true };
  }
  // 行号对不上（内容被并发改过）：按完整行文本兜底找
  const fallback = lines.findIndex((row) => row.trim() === entryLine(hit));
  if (fallback < 0) return { content, changed: false };
  lines[fallback] = tombstone;
  return { content: lines.join("\n"), changed: true };
}

/**
 * 更新一个词的释义/备注（0.24 详情面板的「编辑」）。原行就地重写（meta 保留）；
 * 行号对不上时按完整行文本兜底。词不存在或内容没变时 changed=false。
 */
export function updateVocabEntry(
  content: string,
  word: string,
  patch: { meaning?: string; note?: string; phonetic?: string },
): { content: string; changed: boolean } {
  const key = word.toLowerCase();
  const hit = parseVocabulary(content).find((entry) => entry.word.toLowerCase() === key);
  if (!hit) return { content, changed: false };
  const meaning = patch.meaning !== undefined ? patch.meaning.trim() : hit.meaning;
  const note = patch.note !== undefined ? patch.note.trim() : hit.note;
  const phonetic = patch.phonetic !== undefined ? patch.phonetic.trim() : hit.phonetic;
  if (meaning === hit.meaning && note === hit.note && phonetic === hit.phonetic) {
    return { content, changed: false };
  }
  const rebuilt = entryLine({ ...hit, meaning, note, phonetic });
  const lines = content.split(/\r?\n/);
  if (lines[hit.line]?.trim().startsWith("- ")) {
    lines[hit.line] = rebuilt;
    return { content: lines.join("\n"), changed: true };
  }
  const fallback = lines.findIndex((row) => row.trim() === entryLine(hit));
  if (fallback < 0) return { content, changed: false };
  lines[fallback] = rebuilt;
  return { content: lines.join("\n"), changed: true };
}

/**
 * 把 `incoming` 并进 `base`（0.28 旧库迁移与 0.29 云同步共用）：
 *
 * - 活词：同词保留 base 的释义/备注/状态；incoming 侧新增的词若标记「已掌握」
 *   则落进对应小节。
 * - 墓碑（0.39.54）：带时间的删除通知。incoming 的墓碑删除 base 里的同词
 *   活条目；但 base 活词的记录时间**晚于**墓碑时以活词为准（另一台设备删完
 *   之后本机又重新添加过）。墓碑本身也会落进 base，随下一次推送继续传播。
 *   反向同理：base 墓碑早于 incoming 活词时清掉墓碑、把词加回来。
 *
 * 返回值与 base 相同表示没有变化（调用方据此决定是否回推）。
 */
export function mergeVocabulary(base: string, incoming: string): string {
  const baseEntries = parseVocabulary(base);
  const baseWords = new Set(baseEntries.map((entry) => entry.word.toLowerCase()));
  const baseTombs = parseVocabTombstones(base);
  const incomingTombs = parseVocabTombstones(incoming);
  let content = base;
  // 1) 远端墓碑：删除本地同词活条目；本地本就无该词时把墓碑落下来继续传播。
  for (const [key, tomb] of incomingTombs) {
    const local = baseEntries.find((entry) => entry.word.toLowerCase() === key);
    if (local) {
      const localAt = vocabTimeOf(local.meta);
      const reAddedLater = tomb.at !== null && localAt !== null && localAt > tomb.at;
      if (reAddedLater) continue;
      content = removeVocabLine(content, local);
      baseWords.delete(key);
    }
    if (!baseTombs.has(key)) {
      content = appendVocabTombstone(content, tomb.word, tomb.at);
      baseTombs.set(key, tomb);
    }
  }
  // 2) 远端活词：本地已有活词保留本地；本地墓碑晚于远端添加则维持删除。
  for (const entry of parseVocabulary(incoming)) {
    const key = entry.word.toLowerCase();
    if (baseWords.has(key)) continue;
    const tomb = baseTombs.get(key);
    if (tomb) {
      const incomingAt = vocabTimeOf(entry.meta);
      const reAddedLater = tomb.at !== null && incomingAt !== null && incomingAt > tomb.at;
      if (!reAddedLater) continue;
      // 远端在删除之后重新添加：清墓碑、把词加回来
      content = removeVocabTombstone(content, entry.word);
      baseTombs.delete(key);
    }
    const added = addVocabEntry(content, entry.word, entry.meta, entry.meaning, entry.note, entry.phonetic);
    if (!added.added) continue;
    content = added.content;
    baseWords.add(key);
    if (entry.learned) {
      content = setVocabLearned(content, entry.word, true).content;
    }
  }
  return content;
}

/** 物理删掉一条活词（合并时删除用；墓碑由调用方另行追加）。 */
function removeVocabLine(content: string, entry: VocabEntry): string {
  const lines = content.split(/\r?\n/);
  if (lines[entry.line]?.trim().startsWith("- ")) {
    lines.splice(entry.line, 1);
    return lines.join("\n");
  }
  const fallback = lines.findIndex((row) => row.trim() === entryLine(entry));
  if (fallback < 0) return content;
  lines.splice(fallback, 1);
  return lines.join("\n");
}

/** 把一条墓碑追加到文件末尾（不在任何小节里；解析器会跳过它）。 */
function appendVocabTombstone(content: string, word: string, at: number | null): string {
  const stamp = at !== null ? ` ${tombstoneStamp(new Date(at))}` : "";
  const base = content.replace(/\s*$/, "");
  return `${base}\n\n- ${word.trim()} ${VOCAB_TOMBSTONE}${stamp}\n`;
}
