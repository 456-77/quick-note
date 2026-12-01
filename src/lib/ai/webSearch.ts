/** 联网搜索的 RSS 解析（Bing `&format=rss`，纯函数可单测）。 */

export interface WebSearchHit {
  title: string;
  link: string;
  snippet: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const value = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    if (code.startsWith("#")) {
      const value = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(block: string, name: string): string {
  const match = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return match?.[1] ?? "";
}

function stripCdata(text: string): string {
  return text.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "");
}

/** 解析 Bing RSS：每个 `<item>` 取 title/link/description，description 去 HTML。 */
export function parseBingRss(xml: string, limit = 5): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    if (hits.length >= limit) break;
    const block = match[1];
    const title = decodeEntities(stripCdata(tag(block, "title"))).trim();
    const link = decodeEntities(stripCdata(tag(block, "link"))).trim();
    const snippet = decodeEntities(stripHtml(stripCdata(tag(block, "description"))));
    if (!title || !link) continue;
    hits.push({ title, link, snippet });
  }
  return hits;
}

/**
 * 0.39.43 用户反馈「websearch 工具用起来好像每次只命中第一个关键词」：Bing
 * RSS 对多词查询是 AND 语义，长查询常常只剩首个词的结果。查询序列=先完整
 * 查询，多词时再补一条 `词1 OR 词2 …`（调用方合并去重后截到 limit）。
 */
export function buildBingQueries(query: string): string[] {
  const base = query.trim().replace(/\s+/g, " ");
  if (base === "") return [];
  const words = [...new Set(base.split(" ").filter((word) => word.length > 0))];
  if (words.length <= 1) return [base];
  return [base, words.slice(0, 8).join(" OR ")];
}
