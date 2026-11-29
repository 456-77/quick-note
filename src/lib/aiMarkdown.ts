/**
 * AI 对话的 Markdown 渲染（0.39.37 用户反馈「现在 ai 输出的 md 内容没有渲染。
 * 注意优化代码块以及表格的渲染效果，参考 zcode 的实现」）。
 *
 * - markdown-it 按需加载（html:false —— AI 回复是外部文本，原始 HTML 一律转义，
 *   这也是嵌入渲染的安全口径）；
 * - 代码块输出「语言签 + 复制按钮 + pre>code」，表格外包一层可横向滚动的容器
 *   （右侧面板很窄，宽表必须能横滑）；链接渲染成不可导航的 span，点击由
 *   AiMarkdown 组件接管（http(s) 走系统打开）；
 * - 代码高亮是渐进增强：先输出转义后的纯文本，AiMarkdown 挂载后再用
 *   @codemirror/language-data 按需加载对应语言、@lezer/highlight 着色。
 *   语言加载失败/不认识就保持纯文本（绝不阻塞内容显示）。
 */

import { highlightTree, tags as t, type Tag } from "@lezer/highlight";

interface MdToken {
  info?: string;
  content: string;
  attrGet(name: string): string | null;
}

interface MarkdownRenderer {
  render: (markdown: string) => string;
  renderer: { rules: Record<string, (tokens: MdToken[], idx: number) => string> };
}

const TOKEN_CLASSES: Array<[Tag, string]> = [
  [t.keyword, "ai-tok-keyword"],
  [t.operatorKeyword, "ai-tok-keyword"],
  [t.modifier, "ai-tok-keyword"],
  [t.controlKeyword, "ai-tok-keyword"],
  [t.atom, "ai-tok-atom"],
  [t.bool, "ai-tok-atom"],
  [t.null, "ai-tok-atom"],
  [t.url, "ai-tok-atom"],
  [t.labelName, "ai-tok-atom"],
  [t.literal, "ai-tok-string"],
  [t.inserted, "ai-tok-string"],
  [t.string, "ai-tok-string"],
  [t.special(t.string), "ai-tok-string"],
  [t.regexp, "ai-tok-regexp"],
  [t.escape, "ai-tok-regexp"],
  [t.definition(t.variableName), "ai-tok-def"],
  [t.definition(t.propertyName), "ai-tok-def"],
  [t.local(t.variableName), "ai-tok-local"],
  [t.typeName, "ai-tok-type"],
  [t.namespace, "ai-tok-type"],
  [t.className, "ai-tok-class"],
  [t.definition(t.className), "ai-tok-class"],
  [t.special(t.variableName), "ai-tok-special"],
  [t.macroName, "ai-tok-special"],
  [t.comment, "ai-tok-comment"],
  [t.lineComment, "ai-tok-comment"],
  [t.blockComment, "ai-tok-comment"],
  [t.docComment, "ai-tok-comment"],
  [t.meta, "ai-tok-meta"],
  [t.annotation, "ai-tok-meta"],
  [t.invalid, "ai-tok-invalid"],
];

/** @lezer/highlight 的 Highlighter：按标签查一个 CSS 类（与编辑器配色同一套变量）。 */
const tokenHighlighter = {
  style(tags: readonly Tag[]): string | null {
    for (const tag of tags) {
      for (const [candidate, cls] of TOKEN_CLASSES) {
        // Tag.set 包含自身与所有父标签：子标签（如 special(string)）也能落到
        // string 的配色，避免各语言的特化标签全部无色
        if (tag === candidate || tag.set.includes(candidate)) return cls;
      }
    }
    return null;
  },
};

let rendererPromise: Promise<MarkdownRenderer> | null = null;

/** 代码块头部的小图标（行内 SVG，避免为几个按钮引入图标依赖）。 */
const ICON_WRAP =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2 4h12M2 8h7a2 2 0 0 1 0 4H7m2 0-2 2 2 2M2 12h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_COPY =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 5.5V3.8A1.8 1.8 0 0 0 8.7 2H3.8A1.8 1.8 0 0 0 2 3.8v4.9a1.8 1.8 0 0 0 1.8 1.8h1.7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const ICON_EXPAND =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M6 2H2v4M10 14h4v-4M14 6V2h-4M2 10v4h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** markdown-it 的 HTML 转义（代码/属性共用）。 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function loadRenderer(): Promise<MarkdownRenderer> {
  if (!rendererPromise) {
    rendererPromise = import("markdown-it").then((mod) => {
      const MarkdownIt = (mod as unknown as { default: new (options: unknown) => MarkdownRenderer })
        .default;
      const md = new MarkdownIt({ html: false, linkify: true, breaks: true });

      // 代码块：语言签 + 换行/复制/放大（对齐 ZCode 的代码块工具条）。高亮在
      // 组件挂载后补；复制/换行/放大由 AiMarkdown 的点击委托处理。
      md.renderer.rules.fence = (tokens, idx) => {
        const token = tokens[idx];
        const rawInfo = (token.info ?? "").trim();
        const lang = rawInfo.split(/\s+/)[0].toLowerCase();
        const label = lang || "text";
        const code = token.content ?? "";
        const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : "";
        return (
          `<div class="ai-code">` +
          `<div class="ai-code-head"><span class="ai-code-lang">${escapeHtml(label)}</span>` +
          `<span class="ai-code-actions">` +
          `<button type="button" class="ai-code-ico ai-code-wrap" title="自动换行" aria-label="自动换行">${ICON_WRAP}</button>` +
          `<button type="button" class="ai-code-ico ai-code-copy" title="复制代码" aria-label="复制代码">${ICON_COPY}</button>` +
          `<button type="button" class="ai-code-ico ai-code-expand" title="放大查看" aria-label="放大查看">${ICON_EXPAND}</button>` +
          `</span></div>` +
          `<pre><code${langClass}>${escapeHtml(code)}</code></pre>` +
          `</div>`
        );
      };

      // 表格：工具条（复制/CSV/放大）+ 横向滚动容器。右侧面板窄，宽表必须能
      // 横滑，且底部的滑杆要一直可见（见 styles.css 对右栏隐藏滚动条的覆盖）。
      md.renderer.rules.table_open = () =>
        '<div class="ai-table"><div class="ai-table-head"><span class="ai-table-label">表格</span>' +
        '<span class="ai-table-actions">' +
        '<button type="button" class="ai-table-btn ai-table-copy" title="复制表格（TSV，可直接粘贴到 Excel）">复制</button>' +
        '<button type="button" class="ai-table-btn ai-table-csv" title="复制为 CSV">CSV</button>' +
        '<button type="button" class="ai-table-btn ai-table-expand" title="放大查看">展开</button>' +
        "</span></div><div class=\"ai-table-wrap\"><table>";
      md.renderer.rules.table_close = () => "</table></div></div>";

      // 链接：一律不可导航（Tauri 里点 <a> 会把应用导航走）；http(s) 带
      // data-href 由组件点击后交给系统浏览器。
      md.renderer.rules.link_open = (tokens, idx) => {
        const href = tokens[idx].attrGet("href") ?? "";
        const title = tokens[idx].attrGet("title") ?? href;
        const external = /^https?:\/\//i.test(href);
        return `<span class="ai-link${external ? "" : " is-plain"}"${
          external ? ` data-href="${escapeHtml(href)}"` : ""
        } title="${escapeHtml(title)}">`;
      };
      md.renderer.rules.link_close = () => "</span>";

      // 图片：聊天里不加载远程/本地图片（会请求外部资源），只显示说明。
      md.renderer.rules.image = (tokens, idx) => {
        const alt = tokens[idx].content ?? "";
        return `<span class="ai-image-chip" title="${escapeHtml(alt)}">🖼 ${escapeHtml(alt || "图片")}</span>`;
      };

      return md as unknown as MarkdownRenderer;
    });
  }
  return rendererPromise;
}

/** 把 AI 回复的 Markdown 渲染成 HTML 片段（首次调用懒加载 markdown-it）。 */
export async function renderAiMarkdown(markdown: string): Promise<string> {
  const md = await loadRenderer();
  return md.render(markdown);
}

const UNKNOWN_LANGUAGES = new Set<string>();

/** 把 fence 语言名映射到 @codemirror/language-data 的描述（别名/扩展名都认）。 */
async function findLanguage(lang: string) {
  const wanted = lang.toLowerCase().replace(/^\./, "");
  const { languages } = await import("@codemirror/language-data");
  return (
    languages.find((item) => {
      if (item.name.toLowerCase() === wanted) return true;
      if (item.alias.some((alias) => alias.toLowerCase() === wanted)) return true;
      if (item.extensions.some((ext) => ext.toLowerCase() === wanted || ext.toLowerCase() === `.${wanted}`)) {
        return true;
      }
      return false;
    }) ?? null
  );
}

/**
 * 对一段代码做高亮，返回 HTML（调用方写回 code 元素）。不认识的语言/加载失败
 * 返回 null（保持已渲染的纯文本）。同一语言只加载一次。
 */
export async function highlightAiCode(code: string, lang: string): Promise<string | null> {
  const wanted = lang.trim().toLowerCase();
  if (!wanted || wanted === "text" || wanted === "plain" || wanted === "plaintext") return null;
  if (UNKNOWN_LANGUAGES.has(wanted)) return null;

  let support: { language: { parser: { parse(input: string): unknown } } } | null = null;
  try {
    const desc = await findLanguage(wanted);
    if (!desc) {
      UNKNOWN_LANGUAGES.add(wanted);
      return null;
    }
    const loaded = await desc.load();
    support = loaded as unknown as { language: { parser: { parse(input: string): unknown } } };
  } catch {
    UNKNOWN_LANGUAGES.add(wanted);
    return null;
  }
  if (!support) return null;

  try {
    const tree = support.language.parser.parse(code) as Parameters<typeof highlightTree>[0];
    let pos = 0;
    let out = "";
    highlightTree(tree, tokenHighlighter, (from, to, classes) => {
      if (from > pos) out += escapeHtml(code.slice(pos, from));
      out += `<span class="${classes}">${escapeHtml(code.slice(from, to))}</span>`;
      pos = to;
    });
    out += escapeHtml(code.slice(pos));
    return out;
  } catch {
    return null;
  }
}
