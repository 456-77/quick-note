/**
 * 已收录名称（DDL 表/视图名 + Java 实体类名）的整词匹配（0.40.30）。
 *
 * 0.34.2 起正文的 `.qn-ddl-known` 高亮由 ddlMark 插件用同一套规则绘制；
 * 0.40.30（01-01 反馈）表格单元格里的 inline code 是 TableWidget 自建的 DOM，
 * CM 的 mark 装饰进不去 → 表格读不到高亮。把「库 → 整词交替正则」抽成纯函数，
 * ddlMark 与 TableWidget 共用，口径一致（表名/类名、词边界、大小写不敏感）。
 *
 * 纯函数模块（不碰 CM/DOM），Node 侧 verify 可直接断言。
 */

const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
/** 参与交替正则的名称上限：防异常大库把正则撑爆（超过的部分不着色，悬浮仍可用）。 */
export const KNOWN_NAME_MAX = 400;

/** 名称库版本号：库更新（loadDdlLibrary）时递增，让表格 widget 的 eq 判定为「不等」并重建 DOM。 */
let knownNamesVersionValue = 0;

export function bumpKnownNamesVersion(): void {
  knownNamesVersionValue += 1;
}

export function knownNamesVersion(): number {
  return knownNamesVersionValue;
}

/** 表名/类名库 → 整词交替正则（gi）；库空返回 null。 */
export function buildKnownNameRegex(
  tables: Map<string, unknown> | null | undefined,
  classes: Map<string, unknown> | null | undefined,
): RegExp | null {
  const seen = new Set<string>();
  if (tables) {
    for (const key of tables.keys()) seen.add(key);
  }
  if (classes) {
    for (const key of classes.keys()) seen.add(key.toLowerCase());
  }
  const names = [...seen]
    .filter((name) => name.length >= 2 && name.length <= 64)
    .sort((a, b) => b.length - a.length)
    .slice(0, KNOWN_NAME_MAX)
    .map((name) => name.replace(ESCAPE_RE, "\\$&"));
  if (names.length === 0) return null;
  // 表名字符集两侧封边（lookbehind Chromium 88+/Node 16.4+ 都支持）
  // 0.39.16：库键已归一到裸表名，文本里常写 `schema.表名`——左侧不能把点当
  // 边界（否则点后面的表名永远不着色）。
  // 0.39.40：右侧也放开点——句尾点、`表名.字段` 都要能命中。
  return new RegExp(`(?<![A-Za-z0-9_$#])(?:${names.join("|")})(?![A-Za-z0-9_$#])`, "gi");
}

export interface KnownNamePart {
  text: string;
  known: boolean;
}

/** 按已知名称把一段文本切成「命中 / 未命中」交替段（保留原文顺序）。 */
export function splitKnownNames(text: string, re: RegExp | null): KnownNamePart[] {
  if (!re || !text) return [{ text, known: false }];
  const out: KnownNamePart[] = [];
  re.lastIndex = 0;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), known: false });
    out.push({ text: match[0], known: true });
    last = match.index + match[0].length;
    if (match.index === re.lastIndex) re.lastIndex += 1;
  }
  if (last < text.length) out.push({ text: text.slice(last), known: false });
  re.lastIndex = 0;
  return out.length > 0 ? out : [{ text, known: false }];
}
