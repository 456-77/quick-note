/**
 * 语句/源码关键字搜索的纯逻辑（0.40.11，12-22 下午用户需求「添加关键字搜索功能」）。
 *
 * 详情抽屉里的语句块本来就用 tokenizeSql/tokenizeJava 上色；那里是 React 节点
 * 列表，关键字高亮不能简单 replace 原文，改为先算出「按键不敏感的原文匹配区间」，
 * 渲染时再按区间切分 token / 普通文本并包 <mark>。纯函数、可 Node 断言。
 */

export interface KeywordMatchRange {
  from: number;
  to: number;
}

/**
 * 在 code 里找 query 的所有匹配区间（忽略大小写、按原文下标、不重叠）。
 * query 首尾空白忽略；空查询返回空数组；正则特殊字符按字面量匹配。
 */
export function keywordMatchRanges(code: string, query: string): KeywordMatchRange[] {
  const needle = query.trim();
  if (needle === "" || code === "") return [];
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "gi");
  const out: KeywordMatchRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    out.push({ from: match.index, to: match.index + match[0].length });
  }
  return out;
}

/** 当前匹配的下一处下标（循环；count=0 返回 0；step=-1 反向）。 */
export function stepKeywordHit(current: number, count: number, step: 1 | -1): number {
  if (count <= 0) return 0;
  const base = current < 0 || current >= count ? 0 : current;
  return (base + step + count) % count;
}
