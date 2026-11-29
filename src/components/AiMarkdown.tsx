/**
 * AI 回复的 Markdown 视图（0.39.37：用户反馈「ai 输出的 md 内容没有渲染」）。
 *
 * 渐进增强：
 * 1. 先用纯文本占位（不闪空白）；
 * 2. markdown-it 懒加载完成 → 换成渲染好的 HTML；
 * 3. 再按语言懒加载 Lezer 语法树，把每个代码块原地着色。
 *
 * 工具条对齐 ZCode（0.39.37）：
 * - 代码块：自动换行 / 复制 / 放大（放大打开覆盖层，Esc 关闭）；
 * - 表格：复制 TSV / 复制 CSV / 放大；横向超出时容器底部有可拖的滑杆；
 * - http(s) 链接点击交给系统浏览器（Tauri 里直接导航会把应用页面带走）。
 * 原始 HTML 在 markdown-it 层就转义，不引入 XSS 面。
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { escapeHtml, highlightAiCode, renderAiMarkdown } from "../lib/aiMarkdown";

type Overlay = { kind: "code" | "table"; title: string; html: string; text: string };

function tableToTsv(table: HTMLTableElement): string {
  return [...table.rows]
    .map((row) =>
      [...row.cells]
        .map((cell) => (cell.innerText ?? cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join("\t"),
    )
    .join("\n");
}

function tableToCsv(table: HTMLTableElement): string {
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  return [...table.rows]
    .map((row) =>
      [...row.cells]
        .map((cell) => quote((cell.innerText ?? cell.textContent ?? "").replace(/\s+/g, " ").trim()))
        .join(","),
    )
    .join("\n");
}

/** 复制按钮的短暂反馈（图标按钮用伪元素显示「已复制」）。 */
function flash(button: HTMLElement, label = "已复制"): void {
  button.classList.add("is-done");
  button.setAttribute("data-flash", label);
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.classList.remove("is-done");
    button.removeAttribute("data-flash");
  }, 1400);
}

function copyWithFeedback(text: string, button: HTMLElement): void {
  void navigator.clipboard.writeText(text).then(
    () => flash(button),
    () => flash(button, "复制失败"),
  );
}

export default function AiMarkdown({ text }: { text: string }) {
  const [html, setHtml] = useState(() => `<p class="ai-md-plain">${escapeHtml(text)}</p>`);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    // 文本变化（重试/重载历史）先回到纯文本，避免短暂显示上一版
    setHtml(`<p class="ai-md-plain">${escapeHtml(text)}</p>`);
    void renderAiMarkdown(text).then((next) => {
      if (alive) setHtml(next);
    });
    return () => {
      alive = false;
    };
  }, [text]);

  // HTML 落地后给代码块补语法高亮（同一个 code 元素只处理一次）
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let cancelled = false;
    const blocks = [...root.querySelectorAll<HTMLElement>(".ai-code code[class*='language-']")];
    for (const codeEl of blocks) {
      if (codeEl.dataset.hl === "1") continue;
      const lang =
        [...codeEl.classList].find((name) => name.startsWith("language-"))?.slice("language-".length) ?? "";
      const raw = codeEl.textContent ?? "";
      void highlightAiCode(raw, lang).then((highlighted) => {
        if (cancelled || !highlighted || !codeEl.isConnected) return;
        codeEl.innerHTML = highlighted;
        codeEl.dataset.hl = "1";
      });
    }
    return () => {
      cancelled = true;
    };
  }, [html]);

  // 放大覆盖层：Esc 关闭并独占（不让 App 的全局 Esc 链接着关别的）
  useEffect(() => {
    if (!overlay) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOverlay(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [overlay]);

  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;

    // 代码块：自动换行开关
    const wrap = target.closest<HTMLElement>(".ai-code-wrap");
    if (wrap) {
      const block = wrap.closest(".ai-code");
      const on = block?.classList.toggle("is-wrap") ?? false;
      wrap.classList.toggle("is-on", on);
      wrap.setAttribute("aria-pressed", on ? "true" : "false");
      wrap.title = on ? "取消自动换行" : "自动换行";
      return;
    }

    // 代码块：复制
    const copy = target.closest<HTMLElement>(".ai-code-copy");
    if (copy) {
      const code = copy.closest(".ai-code")?.querySelector("code")?.textContent ?? "";
      copyWithFeedback(code, copy);
      return;
    }

    // 代码块：放大（覆盖层用当前已着色的 HTML，颜色不丢）
    const expand = target.closest<HTMLElement>(".ai-code-expand");
    if (expand) {
      const block = expand.closest(".ai-code");
      const codeEl = block?.querySelector("code") as HTMLElement | null;
      const code = codeEl?.textContent ?? "";
      const lang = block?.querySelector(".ai-code-lang")?.textContent ?? "代码";
      const inner = codeEl?.innerHTML ?? escapeHtml(code);
      setOverlay({
        kind: "code",
        title: lang,
        html: `<pre class="ai-overlay-code"><code>${inner}</code></pre>`,
        text: code,
      });
      return;
    }

    // 表格：复制 TSV / CSV / 放大
    const tableCopy = target.closest<HTMLElement>(".ai-table-copy");
    if (tableCopy) {
      const table = tableCopy.closest(".ai-table")?.querySelector("table") as HTMLTableElement | null;
      if (table) copyWithFeedback(tableToTsv(table), tableCopy);
      return;
    }
    const tableCsv = target.closest<HTMLElement>(".ai-table-csv");
    if (tableCsv) {
      const table = tableCsv.closest(".ai-table")?.querySelector("table") as HTMLTableElement | null;
      if (table) copyWithFeedback(tableToCsv(table), tableCsv);
      return;
    }
    const tableExpand = target.closest<HTMLElement>(".ai-table-expand");
    if (tableExpand) {
      const table = tableExpand.closest(".ai-table")?.querySelector("table") as HTMLTableElement | null;
      if (table) {
        setOverlay({
          kind: "table",
          title: "表格",
          html: `<div class="ai-overlay-table">${table.outerHTML}</div>`,
          text: tableToTsv(table),
        });
      }
      return;
    }

    // 放大覆盖层：复制
    const overlayCopy = target.closest<HTMLElement>(".ai-overlay-copy");
    if (overlayCopy && overlay) {
      copyWithFeedback(overlay.text, overlayCopy);
      return;
    }

    // 外链：Tauri WebView 内直接导航不可恢复，统一交给系统浏览器
    const link = target.closest<HTMLElement>(".ai-link[data-href]");
    if (link) {
      event.preventDefault();
      const href = link.dataset.href ?? "";
      if (/^https?:\/\//i.test(href)) {
        void import("@tauri-apps/plugin-opener")
          .then(({ openUrl }) => openUrl(href))
          .catch(() => {
            // 打开失败保持无操作，链接本身可见
          });
      }
    }
  };

  return (
    <>
      <div ref={rootRef} className="ai-md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
      {overlay &&
        createPortal(
          <div className="ai-overlay" role="dialog" aria-label={overlay.title}>
            <div className="ai-overlay-backdrop" onClick={() => setOverlay(null)} />
            <div className="ai-overlay-panel">
              <div className="ai-overlay-head">
                <span className="ai-overlay-title">{overlay.kind === "code" ? `代码 · ${overlay.title}` : "表格"}</span>
                <span className="spacer" />
                <button type="button" className="ai-overlay-copy" title="复制内容">
                  复制
                </button>
                <button
                  type="button"
                  className="ai-overlay-close"
                  title="关闭 (Esc)"
                  aria-label="关闭"
                  onClick={() => setOverlay(null)}
                >
                  ×
                </button>
              </div>
              <div className="ai-overlay-body" dangerouslySetInnerHTML={{ __html: overlay.html }} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
