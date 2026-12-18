// Live Preview 装饰层的单元验证（无需 DOM、无需启动应用）。
//
// 装饰计算是这套方案里最容易出错的部分，所以核心逻辑被写成不依赖 EditorView 的
// 纯函数 buildLivePreviewDecorations，可以在这里直接断言。
//
// 装饰的分类依据 CM6 的 spec 字段（不额外塞测试专用元数据）：
//   from === to && class          → 行装饰（Decoration.line）
//   from <  to && widget          → 小部件替换
//   from <  to && class           → 内容标记（Decoration.mark）
//   from <  to && 空 spec         → 纯隐藏
//
// 注意用例的写法：断言「某片段内的隐藏装饰」要用 hidesWithin（装饰落在片段范围内），
// 不能用「覆盖整个片段」——例如标题只隐藏 `"# "` 两个字符，并不会覆盖整个标题文字。
// 行装饰的 class 是多个类名拼接（`"cm-lp-heading cm-lp-h1"`），要用 includes 判断。
//
// 用法：node scripts/verify-livepreview.mjs [file]

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { buildLivePreviewDecorations, codeBlockWrapField, computeBlockDecorations, setCodeBlockWrap } from "../src/lib/livePreview.ts";
import { prepareEmbedMarkdown, sliceSection, splitEmbedTarget } from "../src/lib/embed.ts";
import { externalUrlAt } from "../src/lib/markdownExtras.ts";
import { localAbsolutePath, resolveResource, resolveWikiTarget } from "../src/lib/paths.ts";

const file = process.argv[2] ?? "test-vault/features.md";
const doc = readFileSync(file, "utf8");

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};

/** 把装饰集整理成可断言的项目列表。 */
function collect(set) {
  const items = [];
  set.between(0, doc.length, (from, to, value) => {
    const spec = value.spec ?? {};
    const hasWidget = spec.widget !== undefined;
    const cls = spec.class;
    const kind = from === to ? "line" : hasWidget ? "widget" : cls ? "mark" : "hide";
    items.push({
      from,
      to,
      kind,
      cls,
      widget: spec.widget,
      widgetName: hasWidget ? spec.widget.constructor.name : null,
      block: spec.block === true,
      text: doc.slice(from, to),
    });
  });
  return items;
}

/** 构造状态并取出装饰，分类整理。 */
function decorate(cursorPos) {
  const state = EditorState.create({
    doc,
    selection: { anchor: cursorPos },
    extensions: [markdown({ base: markdownLanguage })],
  });
  return { state, items: collect(buildLivePreviewDecorations(state, 0, doc.length)) };
}

/** 某个片段内的隐藏装饰（语法标记通常只占片段的一小部分）。 */
function hidesWithin(items, needle) {
  const at = doc.indexOf(needle);
  if (at < 0) throw new Error(`fixture 里找不到 ${JSON.stringify(needle)}`);
  return items.filter((d) => d.kind === "hide" && d.from >= at && d.to <= at + needle.length);
}

/** 加了某样式类的装饰。 */
const withClass = (items, cls) => items.filter((d) => d.cls?.includes(cls));
const widgetOf = (items, name) => items.filter((d) => d.widgetName === name);

/** 含指定文字的整行范围（用于把断言限定在"当前光标所在行"）。 */
function lineRange(needle) {
  const at = doc.indexOf(needle);
  const start = doc.lastIndexOf("\n", at - 1) + 1;
  const end = doc.indexOf("\n", at);
  return [start, end < 0 ? doc.length : end];
}

/** 与给定范围相交的装饰。 */
const overlapOf = (items, [a, b]) => items.filter((d) => d.from < b && d.to > a);

// ============================================================ 光标不在正文行
console.log("场景 A：光标停在文末（正文各行都处于渲染态）\n");
const A = decorate(doc.length);

// 1. 标题（ATX + `===` setext 各一个；`---` setext 按分隔线渲染，不算标题）
check(withClass(A.items, "cm-lp-h1").length === 2, "一级标题行装饰：ATX 一个 + setext 一个", `实际=${withClass(A.items, "cm-lp-h1").length}`);
check(withClass(A.items, "cm-lp-h2").length === 1, "二级标题行装饰：只有 ATX（`---` 不再产 H2）", `实际=${withClass(A.items, "cm-lp-h2").length}`);
check(hidesWithin(A.items, "# 语法覆盖").length === 1, "标题的 `#` 连同其后空格被隐藏");
check(hidesWithin(A.items, "## 列表与分割线").length === 1, "二级标题的 `##` 被隐藏");
// setext：正文在上一行，`=====` 独占下一行——藏掉它之后必须压掉行高，否则留空行
check(
  withClass(A.items, "cm-lp-collapsed").length === 1,
  "`===` setext 标题的下划线行被压掉高度",
  `实际=${withClass(A.items, "cm-lp-collapsed").length}`,
);
check(
  hidesWithin(A.items, "===============").length === 1,
  "setext 的 `=====` 被隐藏",
);
// 0.39.31 用户反馈「分割线上面一行文字会渲染成标题」：`---` 下划线换成 <hr>，
// 上面一行保持正文
check(
  A.items.some((d) => d.widgetName === "RuleWidget" && d.from === doc.indexOf("---------------")),
  "`---` setext 下划线渲染成分隔线",
);

// 2. 行内样式
const strongMark = A.items.find((d) => d.cls === "cm-lp-strong");
check(strongMark?.text === "粗体", "**粗体** 的内容被标为 cm-lp-strong", `实际=${strongMark?.text}`);
check(hidesWithin(A.items, "**粗体**").length === 2, "**粗体** 两侧的 `**` 都被隐藏");
check(A.items.find((d) => d.cls === "cm-lp-em")?.text === "斜体", "*斜体* 的内容被标为 cm-lp-em");
check(
  A.items.find((d) => d.cls === "cm-lp-strike")?.text === "删除线",
  "~~删除线~~ 的内容被标为 cm-lp-strike",
);
check(A.items.find((d) => d.cls === "cm-lp-code")?.text === "code", "`code` 的内容被标为 cm-lp-code");
check(hidesWithin(A.items, "`code`").length === 2, "`code` 两侧的反引号都被隐藏");

// 3. 复选框
const boxes = widgetOf(A.items, "TaskCheckboxWidget");
check(boxes.length === 2, "两个任务标记都换成了复选框", `实际=${boxes.length}`);
check(boxes[0]?.widget?.checked === false, "第一个复选框为未勾选");
check(boxes[1]?.widget?.checked === true, "第二个复选框为已勾选");
check(boxes[0]?.text === "[ ]" && boxes[1]?.text === "[x]", "复选框恰好覆盖 [ ] / [x] 标记");
check(hidesWithin(A.items, "- [ ]").length === 1, "任务项的 `-` 被隐藏（由复选框代表）");
const bullets = widgetOf(A.items, "BulletWidget");
check(bullets.length === 2, "普通列表项换成圆点小部件", `实际=${bullets.length}`);

// 4. 分割线（独立 `---` + 0.39.31 起 setext 的 `---` 下划线也走 <hr>）
const rules = widgetOf(A.items, "RuleWidget");
check(rules.length === 2, "分割线换成 <hr> 小部件（含 setext 下划线）", `实际=${rules.length}`);
check(rules.some((d) => d.text === "---"), "分割线只替换 `---` 本身，保留行尾换行");
check(rules.some((d) => d.text === "---------------"), "setext 下划线整段被 <hr> 替换");
// 回归断言：CM6 禁止插件产生两类装饰，一旦违反会让装饰集整体抛异常、
// 编辑器渲染成空白（错误只显示在界面的提示条里，很容易漏掉）：
//   1. 块级装饰 → "Block decorations may not be specified via plugins"
//   2. 替换换行符 → "Decorations that replace line breaks may not be specified via plugins"
check(
  !A.items.some((d) => d.block === true),
  "不存在块级装饰（CM6 不允许插件产生块级装饰）",
);
check(
  !A.items.some((d) => d.kind !== "line" && d.text.includes("\n")),
  "不存在替换换行符的装饰（CM6 不允许插件替换换行符）",
  JSON.stringify(A.items.filter((d) => d.kind !== "line" && d.text.includes("\n")).map((d) => d.text)),
);

// 5. 围栏代码块。
// 注意：mermaid 块由 StateField 整块替换成图，插件会跳过它们，
// 所以这里只剩下普通代码块的装饰。
const infos = widgetOf(A.items, "CodeHeaderWidget");
check(
  infos.length === 1,
  "只有普通代码块的头部条换成小部件（语言名+复制；mermaid 已整块替换成图）",
  `实际=${infos.length}`,
);
check(infos[0]?.widget?.info === "ts", "该代码块语言为 ts", `实际=${infos[0]?.widget?.info}`);
check(
  typeof infos[0]?.widget?.code === "string" && infos[0].widget.code.includes("answer"),
  "头部条携带代码文本（复制按钮的数据源）",
  `实际=${infos[0]?.widget?.code?.slice(0, 40)}`,
);
check(
  withClass(A.items, "cm-lp-codeblock").length >= 3,
  "普通代码块各行都有底色装饰",
  `实际=${withClass(A.items, "cm-lp-codeblock").length}`,
);
check(hidesWithin(A.items, "```ts").length >= 1, "普通代码块围栏被隐藏");

// 收尾围栏行被隐藏后就成了空行，必须压掉高度，否则每个代码块底部多一条空行
/** 取某个位置所在行的整行文本（这里的 doc 是字符串，不能用 CM6 的 Text API）。 */
function lineTextAt(pos) {
  const start = doc.lastIndexOf("\n", pos - 1) + 1;
  const end = doc.indexOf("\n", pos);
  return doc.slice(start, end < 0 ? doc.length : end);
}

const fenceLines = withClass(A.items, "cm-lp-fence");
check(fenceLines.length === 1, "收尾围栏行加上压缩类", `实际=${fenceLines.length}`);
check(
  lineTextAt(fenceLines[0]?.from ?? 0) === "```",
  "被压缩的正是收尾围栏那一行",
  JSON.stringify(lineTextAt(fenceLines[0]?.from ?? 0)),
);

// 6. 链接
check(A.items.find((d) => d.cls === "cm-lp-link")?.text === "示例", "链接文字被标为 cm-lp-link");
check(
  A.items.some((d) => d.kind === "hide" && d.text === "](https://example.com)"),
  "`](https://example.com)` 被整段隐藏",
);

// 7. 图片（markdown 语法三处 + wiki 嵌入三处）
const images = widgetOf(A.items, "ImageWidget");
check(
  images.length === 6,
  "六个图片引用都换成小部件（3 个 markdown 语法 + 3 个 wiki 嵌入）",
  `实际=${images.length}`,
);

const localImage = images.find((d) => d.widget?.target === "attachments/pic.png");
check(localImage?.text === "![图](attachments/pic.png)", "图片部件覆盖整个语法片段");
check(localImage?.widget?.alt === "图", "取到 alt 文字");
// 场景 A 的状态里没有资源上下文，此时不能硬猜本地路径
check(localImage?.widget?.local === null, "没有仓库上下文时不猜路径（降级为标签）");

const remoteImage = images.find((d) => d.widget?.target === "https://example.com/remote.png");
check(remoteImage?.widget?.remote === "https://example.com/remote.png", "远程图片原样透传");
check(remoteImage?.widget?.local === null, "远程图片不做本地解析");

check(
  images.some((d) => d.widget?.target === "attachments/missing.png"),
  "指向缺失文件的引用同样渲染（是否降级由 toDOM 决定）",
);

// 8. 引用
check(hidesWithin(A.items, "> 引用块").length === 1, "引用的 `>` 被隐藏");
check(withClass(A.items, "cm-lp-quote").length === 1, "引用行加了行装饰 cm-lp-quote");

// 9. 手写 HTML：由 StateField 整块替换成清洗后的 widget
// fixture 里有三个 HTML 块：一个讲"会被清洗后渲染"，一个含脚本，一个含 <script>
const htmlBlock = collect(
  computeBlockDecorations(
    EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [markdown({ base: markdownLanguage })],
    }),
  ),
).filter((d) => d.widgetName === "HtmlWidget");
check(htmlBlock.length === 3, "三个 HTML 块都换成清洗后的 widget", `实际=${htmlBlock.length}`);
check(
  htmlBlock.every((d) => d.block === true),
  "HTML 块用块级替换（整行接管）",
);
check(
  htmlBlock.some((d) => d.text.includes("会被清洗后渲染")),
  "widget 拿到的是原始 HTML 源码（清洗发生在渲染时，源码不动）",
);
check(
  htmlBlock.some((d) => d.text.includes("<script>")),
  "含脚本的块同样交给 widget——清洗是渲染层的责任，源码保持不变",
);
// 插件不得在 HTML 块内部产生装饰：块级替换与内部装饰重叠会让 CM6 抛异常
const insideHtmlBlock = A.items.filter((d) =>
  htmlBlock.some((block) => d.from < block.to && d.to > block.from),
);
check(
  insideHtmlBlock.length === 0,
  "插件不在 HTML 块范围内产生装饰（避免与块级替换重叠）",
  JSON.stringify(insideHtmlBlock.map((d) => d.text)),
);

// ============================================================ 光标所在的行内元素
console.log("\n场景 B：光标停在某个行内元素内（只展开该元素，同行的其他元素照常渲染）\n");
// 0.5 起行内标记按「元素级激活」：光标在哪个元素里，就只展开哪个元素——
// 曾经光标一进行就整行退回源码，点行内代码会把同行的 `**` 全部弹出来。
const B = decorate(doc.indexOf("**粗体**") + 4); // 光标落在「粗体」两字中间

check(hidesWithin(B.items, "**粗体**").length === 0, "光标在粗体元素内：该元素的 `**` 显形");
check(
  // 只看该元素所在行：0.5.1 起 callout 内部也渲染行内样式，文档里别处的粗体有样式是正常的
  !overlapOf(B.items, lineRange("**粗体**")).some((d) => d.cls === "cm-lp-strong"),
  "光标在粗体元素内：该元素不再有粗体样式（不能「看着像源码却已加粗」）",
);
// 同行的其他元素保持渲染（元素级激活的核心）
check(hidesWithin(B.items, "`code`").length === 2, "同行的行内代码反引号照常隐藏");
check(B.items.some((d) => d.cls === "cm-lp-code"), "同行的行内代码照常有样式");
check(hidesWithin(B.items, "*斜体*").length === 2, "同行的斜体星号照常隐藏");
check(B.items.some((d) => d.cls === "cm-lp-em"), "同行的斜体照常有样式");
check(B.items.some((d) => d.cls === "cm-lp-strike"), "同行的删除线照常有样式");
check(widgetOf(B.items, "TaskCheckboxWidget").length === 2, "其他行照常渲染（复选框不受影响）");
check(hidesWithin(B.items, "# 语法覆盖").length === 1, "标题行不在光标处，`#` 仍被隐藏");
check(withClass(B.items, "cm-lp-h1").length === 2, "标题行样式不受影响（ATX + setext）");

// 光标落在行内代码里：只展开代码元素，同行的粗体照常渲染
const B2 = decorate(doc.indexOf("`code`") + 2);
check(hidesWithin(B2.items, "`code`").length === 0, "光标在行内代码内：反引号显形");
check(
  !overlapOf(B2.items, lineRange("`code`")).some((d) => d.cls === "cm-lp-code"),
  "光标在行内代码内：该元素不再有代码样式",
);
check(hidesWithin(B2.items, "**粗体**").length === 2, "同行的粗体 `**` 照常隐藏");
check(B2.items.some((d) => d.cls === "cm-lp-strong"), "同行的粗体照常有样式");

// 光标落在链接元素内时，链接退回源码
const C = decorate(doc.indexOf("[示例](https://example.com)") + 3);
check(hidesWithin(C.items, "[示例](https://example.com)").length === 0, "光标在链接元素内时不隐藏");
check(
  !overlapOf(C.items, lineRange("链接：[示例]")).some((d) => d.cls?.includes("cm-lp-link")),
  "光标在链接元素内时不加链接样式",
);
check(hidesWithin(C.items, "**粗体**").length === 2, "链接行的改动不影响其他行");

// ============================================================ 稳定性
console.log("\n场景 D：重复计算应得到相同结果（无随机性）\n");
const again = decorate(doc.length);
check(
  JSON.stringify(again.items) === JSON.stringify(A.items),
  "两次构建的装饰集完全一致",
);

// ============================================================ 表格
console.log("\n场景 E：表格（由 StateField 做块级替换）\n");
const tableText = "| 左对齐 | 居中 | 右对齐 |";
const tableStart = doc.indexOf(tableText);
const tableLastRow = "| ~~删除~~ | 普通 | 1 |";
const tableEnd = doc.indexOf(tableLastRow) + tableLastRow.length;

const stateAt = (pos) =>
  EditorState.create({
    doc,
    selection: { anchor: pos },
    extensions: [markdown({ base: markdownLanguage })],
  });

// 光标在块外 → 表格与 mermaid 图都应被整块替换
const blockItems = collect(computeBlockDecorations(stateAt(doc.length)));
const tables = blockItems.filter((d) => d.widgetName === "TableWidget");
const mermaids = blockItems.filter((d) => d.widgetName === "MermaidWidget");
check(tables.length === 1, "产生 1 个表格块级替换", `实际=${tables.length}`);
const table = tables[0];
check(table?.block === true, "是块级替换（StateField 允许，插件不允许）");
check(table?.widgetName === "TableWidget", "替换成 TableWidget");
check(
  table?.from === doc.lastIndexOf("\n", tableStart) + 1,
  "替换范围从一个完整行开始",
);
check(table?.text.endsWith("\n"), "替换范围含行尾换行（块级装饰必须覆盖整行）");

const rows = table?.widget?.rows;
check(rows?.length === 3, "解析出 1 个表头行 + 2 个数据行", `实际=${rows?.length}`);
// rows 是三层结构：行 → 单元格 → 文本段。取文字要把一个单元格的文本段拼起来。
const cellText = (row, col) => (rows?.[row]?.[col] ?? []).map((r) => r.text).join("");
check(
  JSON.stringify([cellText(0, 0), cellText(0, 1), cellText(0, 2)]) ===
    JSON.stringify(["左对齐", "居中", "右对齐"]),
  "表头文字正确",
  JSON.stringify([cellText(0, 0), cellText(0, 1), cellText(0, 2)]),
);
check(rows?.[1]?.[0]?.[0]?.bold === true, "单元格内的 `**粗体**` 识别为加粗");
check(rows?.[1]?.[1]?.[0]?.code === true, "单元格内的反引号识别为行内代码");
check(
  rows?.[1]?.[2]?.[0]?.link === true && rows?.[1]?.[2]?.[0]?.text === "链接",
  "单元格内的链接只保留可见文字",
  JSON.stringify(rows?.[1]?.[2]),
);
check(rows?.[2]?.[0]?.[0]?.strike === true, "单元格内的 `~~删除~~` 识别为删除线");

// 只断言样式标记是不够的：必须同时断言文字里不含原始标记。
// 曾经因为漏了前一条，出现「bold=true 但文字是 `**粗体**`」也能通过的情况。
check(cellText(1, 0) === "粗体", "加粗单元格的文字不含 `**`", `实际=${JSON.stringify(cellText(1, 0))}`);
check(cellText(1, 1) === "code", "行内代码单元格的文字不含反引号", `实际=${JSON.stringify(cellText(1, 1))}`);
check(cellText(1, 2) === "链接", "链接单元格的文字不含 `](url)`", `实际=${JSON.stringify(cellText(1, 2))}`);
check(cellText(2, 0) === "删除", "删除线单元格的文字不含 `~~`", `实际=${JSON.stringify(cellText(2, 0))}`);
check(
  rows?.every((row) => row.every((cell) => cell.every((run) => !/[*`~]/.test(run.text)))),
  "所有单元格都不残留任何行内标记符号",
  JSON.stringify(rows),
);
check(
  JSON.stringify(table?.widget?.align) === JSON.stringify(["left", "center", "right"]),
  "对齐方式从分隔行解析正确",
  JSON.stringify(table?.widget?.align),
);

// 光标在表格内 → 表格不替换，退回源码
const insideTable = collect(computeBlockDecorations(stateAt(tableStart + 2))).filter(
  (d) => d.widgetName === "TableWidget",
);
check(insideTable.length === 0, "光标在表格内时不做替换（退回源码，便于改 Markdown）");

// 重叠防护：表格被块级替换时，行内装饰插件不得在表格范围内产生任何装饰，
// 否则 CM6 会因 replace 区间重叠抛异常、编辑器整体空白。
const overlapping = A.items.filter((d) => d.from < tableEnd && d.to > tableStart);
check(
  overlapping.length === 0,
  "表格被替换时插件不在表格范围内产生装饰",
  JSON.stringify(overlapping.map((d) => d.text)),
);

// 0.39.32 用户反馈「表格头第一个为空时，渲染结果有问题」：lezer 不给空单元格
// 产出 TableCell 节点，按 push 顺序排会整体左移一列——按管道计数落位后，
// 空首格/空中间格都要留出空数组，后续列不得左移。
{
  const collectIn = (docText) => {
    const state = EditorState.create({
      doc: docText,
      // 光标必须在表格外，否则 touched() 判定「在表格内」会退回源码不给 widget
      selection: { anchor: docText.length },
      extensions: [markdown({ base: markdownLanguage })],
    });
    const items = [];
    computeBlockDecorations(state).between(0, docText.length, (from, to, value) => {
      items.push({ from, to, widget: value.spec?.widget, widgetName: value.spec?.widget?.constructor.name });
    });
    return items.find((d) => d.widgetName === "TableWidget");
  };
  const cell = (t, row, col) => (t?.widget?.rows?.[row]?.[col] ?? []).map((r) => r.text).join("");

  const emptyFirst = collectIn(
    "| | fileOcr | fileAIGC |\n| --- | --- | --- |\n| 通道 | hzero | AIP |\n",
  );
  check(cell(emptyFirst, 0, 0) === "", "空首列表头：第一格留空", JSON.stringify(cell(emptyFirst, 0, 0)));
  check(cell(emptyFirst, 0, 1) === "fileOcr", "空首列表头：第二格不左移", JSON.stringify(cell(emptyFirst, 0, 1)));
  check(cell(emptyFirst, 0, 2) === "fileAIGC", "空首列表头：第三格不左移", JSON.stringify(cell(emptyFirst, 0, 2)));
  check(cell(emptyFirst, 1, 0) === "通道", "空首列表头：数据行首格正常");
  check(
    emptyFirst?.widget?.rawRows?.[0]?.[1] === "fileOcr" &&
      emptyFirst?.widget?.rawRows?.[0]?.[0] === undefined,
    "空首列表头：rawRows 同样按列落位（就地编辑写回不串列）",
    JSON.stringify(emptyFirst?.widget?.rawRows?.[0]),
  );

  const emptyMiddle = collectIn("| a | b | c |\n| --- | --- | --- |\n| 1 | | 3 |\n");
  check(cell(emptyMiddle, 1, 0) === "1", "空中间格：左列不右移");
  check(cell(emptyMiddle, 1, 1) === "", "空中间格：中间留空");
  check(cell(emptyMiddle, 1, 2) === "3", "空中间格：右列不左移", JSON.stringify(cell(emptyMiddle, 1, 2)));
}

// ============================================================ mermaid 图
console.log("\n场景 F：mermaid 图（与表格同为块级替换）\n");

check(mermaids.length === 2, "两个 mermaid 块都被替换（含一个故意写错的）", `实际=${mermaids.length}`);

const diagram = mermaids.find((d) => (d.widget?.code ?? "").includes("graph TD"));
check(diagram !== undefined, "图表的 widget 拿到了图定义源码");
check(
  (diagram?.widget?.code ?? "").includes("A[开始] --> B[结束]"),
  "图定义内容完整",
  JSON.stringify(diagram?.widget?.code),
);
check(diagram?.block === true, "mermaid 使用块级替换");
check(diagram?.text.startsWith("```mermaid"), "替换范围从围栏行开始");
check(diagram?.text.endsWith("\n"), "替换范围含行尾换行");

// 普通代码块绝不能被当成图
const tsAt = doc.indexOf("```ts");
check(
  !blockItems.some((d) => d.from <= tsAt && d.to > tsAt),
  "ts 代码块不被替换（只有 mermaid 才渲染成图）",
);

// 光标落在某个图内时，只有它退回源码，另一个照常渲染
const mermaidAt = doc.indexOf("```mermaid");
const insideDiagram = collect(computeBlockDecorations(stateAt(mermaidAt + 15))).filter(
  (d) => d.widgetName === "MermaidWidget",
);
check(insideDiagram.length === 1, "光标所在的那个图退回源码，另一个仍渲染", `实际=${insideDiagram.length}`);

// 关键防护：被块级替换的范围内不能有任何来自插件的装饰。
// 行装饰与块级替换落在同一行会让 CM6 抛异常、编辑器整体空白。
const insideReplaced = A.items.filter(
  (d) => d.from < (diagram?.to ?? 0) && d.to > (diagram?.from ?? 0),
);
check(
  insideReplaced.length === 0,
  "mermaid 块被替换时插件不在其范围内产生任何装饰（含行装饰）",
  JSON.stringify(insideReplaced.map((d) => d.cls ?? d.text)),
);

// ============================================================ 图片路径解析
console.log("\n场景 G：图片路径解析（纯字符串，不需要 DOM）\n");

const ctx = { vaultPath: "H:/vault", notePath: "notes/sub/a.md" };
const at = (url, context = ctx) => resolveResource(context, url);

check(at("pic.png").local === "H:/vault/notes/sub/pic.png", "相对路径按笔记所在目录解析", at("pic.png").local);
check(at("attachments/pic.png").local === "H:/vault/notes/sub/attachments/pic.png", "多级相对路径");
check(at("/attachments/pic.png").local === "H:/vault/attachments/pic.png", "以 / 开头按仓库根解析");
check(at("../pic.png").local === "H:/vault/notes/pic.png", "`..` 正确回退一层");
check(at("../../pic.png").local === "H:/vault/pic.png", "多级 `..` 回退");
check(at("./pic.png").local === "H:/vault/notes/sub/pic.png", "`./` 前缀被忽略");
check(at("my%20pic.png").local === "H:/vault/notes/sub/my pic.png", "URL 编码（%20）会解码");
check(
  at("https://example.com/b.png").remote === "https://example.com/b.png" &&
    at("https://example.com/b.png").local === null,
  "http 地址原样透传，不做本地解析",
);
check(at("data:image/png;base64,AAAA").remote === "data:image/png;base64,AAAA", "data URL 原样透传");
check(at("blob:abc").remote === "blob:abc", "blob URL 原样透传");
check(at("pic.png", { vaultPath: null, notePath: null }).local === null, "没有仓库路径时返回 null");
check(at("pic.png", { vaultPath: "H:/vault", notePath: null }).local === "H:/vault/pic.png", "笔记在仓库根时直接拼在根下");
check(
  at("pic.png", { vaultPath: "H:\\vault\\", notePath: "a.md" }).local === "H:/vault/pic.png",
  "反斜杠与结尾斜杠被规范化",
);
check(
  at("a/%2E%2E/pic.png").local === "H:/vault/notes/sub/pic.png",
  "编码后的 `..` 也会还原并回退（只抵消 `a` 一层）",
  at("a/%2E%2E/pic.png").local,
);
// 安全边界：`..` 不能把路径带出仓库（asset 白名单是第二道防线，但解析本身就该夹住）
check(
  at("../../../../../../Windows/System32/x.png").local === "H:/vault/Windows/System32/x.png",
  "`..` 不允许越过仓库根",
  at("../../../../../../Windows/System32/x.png").local,
);

// 0.39.32 本地文件链接：绝对路径识别（D:\ / D:/ / UNC / file://），
// 普通相对路径与 / 开头（仓库根）必须返回 null，语义不能互相吞
check(localAbsolutePath("D:\\hand\\a\\b.java") === "D:\\hand\\a\\b.java", "盘符 + 反斜杠识别为本地绝对路径");
check(localAbsolutePath("D:/hand/a/b.java") === "D:/hand/a/b.java", "盘符 + 正斜杠识别为本地绝对路径");
check(localAbsolutePath("\\\\srv\\share\\a.png") === "\\\\srv\\share\\a.png", "UNC 路径识别为本地绝对路径");
check(localAbsolutePath("file:///D:/hand/a.png") === "D:/hand/a.png", "file:/// 盘符路径剥掉 scheme 与根斜杠");
check(
  localAbsolutePath("file:///storage/emulated/0/a.png") === "/storage/emulated/0/a.png",
  "file:/// POSIX 路径保留前导斜杠（安卓）",
);
check(localAbsolutePath("my%20file.pdf") === null, "相对路径不是绝对路径");
check(localAbsolutePath("/attachments/a.png") === null, "`/` 开头按仓库根解析，不当作 OS 绝对路径");
check(localAbsolutePath("https://example.com/a") === null, "http 地址不是本地路径");

// ============================================================ Obsidian wiki 语法
console.log("\n场景 H：Obsidian wiki 语法\n");

// `![[x]]` 会被 Markdown 解析器拆成一个目标为空的 Image 节点，
// 这正是最初"图片只显示成 [Pasted image ...] 占位标签"的原因。wiki 分支必须接管它。
const wikiImages = images.filter((d) => d.widget?.target === "pic.png");
check(wikiImages.length === 3, "三个 wiki 嵌入都渲染成图片部件", `实际=${wikiImages.length}`);
check(
  wikiImages.every((d) => d.text.startsWith("![[") && d.text.endsWith("]]")),
  "替换范围覆盖整个 `![[...]]`",
  JSON.stringify(wikiImages.map((d) => d.text)),
);

const plainEmbed = wikiImages.find((d) => d.text === "![[pic.png]]");
check(plainEmbed !== undefined, "无修饰的嵌入被识别", JSON.stringify(wikiImages.map((d) => d.text)));
check(
  plainEmbed?.widget?.width === null && plainEmbed?.widget?.alt === "",
  "无修饰的嵌入没有宽度、没有 alt",
);

const sized = wikiImages.find((d) => d.widget?.width === 80);
check(sized !== undefined, "`![[pic.png|80]]` 的数字被识别为宽度", JSON.stringify(wikiImages.map((d) => d.widget?.width)));
check(sized?.widget?.alt === "", "宽度数字不会被误当成 alt");

const captioned = wikiImages.find((d) => d.widget?.alt === "示意图");
check(captioned !== undefined, "`![[pic.png|示意图]]` 的文字被识别为 alt");
check(captioned?.widget?.width === null, "文字说明不会被误当成宽度");

// 笔记嵌入（内容嵌入 transclusion）
const noteEmbeds = widgetOf(A.items, "NoteEmbedWidget");
check(noteEmbeds.length === 4, "四处笔记嵌入都换成嵌入部件", `实际=${noteEmbeds.length}`);
const embedTargets = noteEmbeds.map((d) => d.widget?.target);
check(embedTargets.includes("嵌入目标"), "整篇嵌入的目标正确", JSON.stringify(embedTargets));
check(embedTargets.includes("嵌入目标#小节甲"), "小节嵌入的目标正确");
check(embedTargets.includes("嵌入目标#^blockid"), "块引用嵌入的目标正确");
check(embedTargets.includes("并不存在的笔记"), "不存在的目标也生成部件（渲染时才报错）");
check(
  noteEmbeds.find((d) => d.widget?.target === "嵌入目标#小节甲")?.widget?.text === "嵌入目标 › 小节甲",
  "小节嵌入的标题带上小节名",
  noteEmbeds.find((d) => d.widget?.target === "嵌入目标#小节甲")?.widget?.text,
);
check(
  noteEmbeds.every((d) => typeof d.widget?.generation === "number"),
  "嵌入部件带代际（内容变化后据此重建）",
);

// wiki 链接：只隐藏方括号，文字保留为可编辑文本
check(
  hidesWithin(A.items, "[[某笔记]]").length === 2,
  "`[[某笔记]]` 两侧方括号被隐藏",
  JSON.stringify(hidesWithin(A.items, "[[某笔记]]").map((d) => d.text)),
);
check(
  A.items.some((d) => d.cls?.includes("cm-lp-link") && d.text === "某笔记"),
  "wiki 链接文字加了链接样式",
  JSON.stringify(A.items.filter((d) => d.cls?.includes("cm-lp-link")).map((d) => d.text)),
);
check(
  A.items.some((d) => d.cls?.includes("cm-lp-link") && d.text === "别名"),
  "`[[某笔记|别名]]` 只显示别名",
);
check(hidesWithin(A.items, "[[某笔记|别名]]").length === 2, "别名写法也隐藏了方括号");

// 代码区域里的不算语法
const codeMarker = doc.indexOf("行内代码里不算语法");
check(
  !A.items.some((d) => d.from > codeMarker && (d.widgetName === "ImageWidget" || d.widgetName === "NoteEmbedWidget")),
  "行内代码里的 `![[...]]` 不被当作 wiki 语法",
  JSON.stringify(A.items.filter((d) => d.from > codeMarker && d.widgetName).map((d) => d.text)),
);

// 按文件名在全库索引里解析（Obsidian 的查找方式）
const wikiCtx = {
  vaultPath: "H:/vault",
  notePath: "notes/a.md",
  embedIndex: new Map([["pic.png", "attachments/pic.png"]]),
};
check(
  resolveWikiTarget(wikiCtx, "pic.png").local === "H:/vault/attachments/pic.png",
  "wiki 目标按文件名在全库索引里解析",
  resolveWikiTarget(wikiCtx, "pic.png").local,
);
check(
  resolveWikiTarget(wikiCtx, "missing.png").local === "H:/vault/notes/missing.png",
  "索引里找不到时退回相对笔记目录（不崩）",
  resolveWikiTarget(wikiCtx, "missing.png").local,
);
check(
  resolveWikiTarget(wikiCtx, "sub/a.png").local === "H:/vault/notes/sub/a.png",
  "带路径分隔符的目标按路径解析",
  resolveWikiTarget(wikiCtx, "sub/a.png").local,
);
check(
  resolveWikiTarget(wikiCtx, "https://x/y.png").remote === "https://x/y.png",
  "远程目标原样透传",
);
// 索引的键统一是小写（由 App 建立索引时归一化），但笔记里可能写成别的大小写
check(
  resolveWikiTarget(wikiCtx, "PIC.PNG").local === "H:/vault/attachments/pic.png",
  "笔记里的大小写与文件名不一致也能找到",
  resolveWikiTarget(wikiCtx, "PIC.PNG").local,
);

// ============================================================ 内容嵌入
console.log("\n场景 I：内容嵌入的切片与预处理\n");

const embedded = readFileSync(join(dirname(file), "嵌入目标.md"), "utf8");

// sliceSection：整篇 / 标题小节 / 块引用 / 找不到
check(sliceSection(embedded, "") === embedded, "不指定小节时返回整篇");
const sectionA = sliceSection(embedded, "小节甲");
check(sectionA.startsWith("## 小节甲"), "小节从标题行开始", JSON.stringify(sectionA.slice(0, 20)));
check(sectionA.includes("小节甲的内容"), "小节内容被取出");
check(!sectionA.includes("小节乙的内容"), "下一个同级标题之后的内容被排除");
check(
  sliceSection(embedded, "  小节甲  ") === sectionA,
  "小节名首尾空格被忽略",
);
const sectionB = sliceSection(embedded, "小节乙");
check(sectionB.includes("小节乙的内容"), "第二个小节也能取到");
check(sectionB.includes("| 表头 | 值 |"), "小节里的表格一并取出");
check(sectionB.includes("子节内容"), "更深的标题不会截断小节（只有同级或更高级才截断）");
// 小节乙是文件里最后一个二级标题，因此它一直取到文件末尾——这是符合预期的行为
check(sectionB.includes("结尾段落"), "最后一个小节会取到文件末尾");
check(sliceSection(embedded, "不存在的标题") === "", "找不到小节返回空串");
check(
  sliceSection(embedded, "^blockid").includes("按块引用"),
  "块引用取到包含标记的段落",
  JSON.stringify(sliceSection(embedded, "^blockid")),
);
check(!sliceSection(embedded, "^blockid").includes("结尾段落"), "块引用不会取到后面的段落");
check(sliceSection(embedded, "^nosuchblock") === "", "找不到块引用返回空串");

// splitEmbedTarget：`[[笔记### 标题]]` 的宽容写法要剥掉前导 #（0.35.3 用户反馈
// 「当前链接文件的段落功能没有实现」——不清洗的话带着 "## " 前缀，标题匹配永远落空）
check(splitEmbedTarget("资料/某笔记.md").section === "", "无小节");
check(splitEmbedTarget("资料/某笔记.md#标题文本").section === "标题文本", "标准单 # 语法");
check(
  splitEmbedTarget("资料/某笔记.md### 标题文本").section === "标题文本",
  "### 宽容写法剥前导 #",
  JSON.stringify(splitEmbedTarget("资料/某笔记.md### 标题文本")),
);
check(splitEmbedTarget("笔记.md###标题").section === "标题", "### 紧贴不剥空格");
check(splitEmbedTarget("某笔记.md##generatorTask 方法").section === "generatorTask 方法", "## 前缀剥掉");
check(splitEmbedTarget("某笔记.md#^blockid").section === "^blockid", "块引用 ^id 不剥");
check(
  splitEmbedTarget("资料/智能审核二开方法-海亮.md### generatorTask 方法").path ===
    "资料/智能审核二开方法-海亮.md",
  "# 切分取第一处（path 保留）",
);

// prepareEmbedMarkdown：把嵌入内容里的 wiki 语法转成 Markdown
const prepared = prepareEmbedMarkdown(
  "图 ![[pic.png]] 宽 ![[pic.png|80]] 说明 ![[pic.png|图说]]\n笔记 ![[嵌入目标]] 链接 [[某笔记|别名]]",
);
check(prepared.includes("![](<wiki:pic.png>)"), "wiki 图片转成 Markdown 图片（无修饰时 alt 为空）", prepared);
check(prepared.includes("![80](<wiki:pic.png>)"), "宽度保留在 alt 里（纯数字即宽度）");
check(prepared.includes("![图说](<wiki:pic.png>)"), "说明文字保留在 alt 里");
check(prepared.includes("[📄 嵌入目标](<wiki-link:嵌入目标>)"), "嵌套的笔记嵌入转成占位（不递归展开）");
check(prepared.includes("[别名](<wiki-link:某笔记>)"), "wiki 链接用别名作为显示文字");

// ============================================================ 链接、callout、标签
console.log("\n场景 J：裸链接 / callout / 标签\n");

// 裸链接（GFM 自动链接）：38% 的笔记里有，必须当链接处理
const bareLinks = A.items.filter((d) => d.cls?.includes("cm-lp-link") && d.text.startsWith("http"));
check(bareLinks.length === 2, "两个裸链接都被标成链接", `实际=${bareLinks.length}`);
check(
  bareLinks.every((d) => (d.widget === undefined ? true : true)) && bareLinks.some((d) => d.text === "https://example.com/bare"),
  "裸链接 `https://example.com/bare` 被识别",
);
check(
  A.items.some((d) => d.cls?.includes("cm-lp-link") && d.text === "外链"),
  "普通 Markdown 链接的文字仍按链接渲染",
);

// callout：整块容器 + 图标标签 + 标题
const noteLines = withClass(A.items, "cm-lp-callout-note");
const warnLines = withClass(A.items, "cm-lp-callout-warning");
check(noteLines.length === 3, "note callout 的三行都加了容器样式", `实际=${noteLines.length}`);
check(warnLines.length === 2, "warning callout 的两行都加了容器样式", `实际=${warnLines.length}`);
const calloutLabels = widgetOf(A.items, "CalloutLabelWidget");
check(calloutLabels.length === 2, "两个 callout 的 `[!type]` 都换成了标签", `实际=${calloutLabels.length}`);
check(
  calloutLabels.some((d) => d.widget?.type === "note" && d.widget?.title === "提示标题"),
  "带标题的 callout 取到了标题文字",
  JSON.stringify(calloutLabels.map((d) => d.widget)),
);
check(
  calloutLabels.some((d) => d.widget?.type === "warning" && d.widget?.title === ""),
  "没写标题时 title 为空（由 widget 回落到默认标题）",
);
check(
  withClass(A.items, "cm-lp-quote").length === 1,
  "callout 行不会同时拿到普通引用样式（只有文末那个真引用）",
  `实际=${withClass(A.items, "cm-lp-quote").length}`,
);
check(
  A.items.filter((d) => d.kind === "hide" && d.text.startsWith(">")).length === 6,
  "callout 的 5 个 `>` 与文末引用的 1 个 `>` 都被隐藏",
  `实际=${A.items.filter((d) => d.kind === "hide" && d.text.startsWith(">")).length}`,
);

// 反斜杠转义（`\$`、`\*`）：渲染态藏掉反斜杠、被转义字符回普通正文色
// （盖掉 escape 语法主题的橙色，对齐 Obsidian 的转义观感）
const escapes = withClass(A.items, "cm-lp-plain");
check(
  escapes.some((d) => d.text === "$") && escapes.some((d) => d.text === "*"),
  "被转义的 `$` 与 `*` 保留并标为普通正文色",
  JSON.stringify(escapes.map((d) => d.text)),
);
check(
  hidesWithin(A.items, "\\$5").some((d) => d.text === "\\"),
  "`\\$` 的反斜杠被隐藏",
);
check(
  !withClass(A.items, "cm-lp-strong").some((d) => d.text === "5"),
  "转义的星号不会产生粗体样式",
);
const Besc = decorate(doc.indexOf("\\$5") + 1); // 光标落在反斜杠上
check(
  hidesWithin(Besc.items, "\\$5").length === 0 && withClass(Besc.items, "cm-lp-plain").length === 0,
  "光标在转义上：显出源码可编辑",
);

// 标签
const tags = withClass(A.items, "cm-lp-tag");
check(tags.length === 3, "三个标签都加了样式", `实际=${tags.length}`);
check(
  JSON.stringify(tags.map((d) => d.text)) === JSON.stringify(["#标签", "#嵌套/标签", "#a1"]),
  "标签范围正确（含中文、子路径与字母数字）",
  JSON.stringify(tags.map((d) => d.text)),
);
check(
  !tags.some((d) => d.text.startsWith("### ")),
  "ATX 标题的 `#` 没有被当成标签",
);

// Ctrl+点击链接时用：从文档位置反查 URL（纯函数）
const urlState = EditorState.create({
  doc,
  extensions: [markdown({ base: markdownLanguage })],
});
check(
  externalUrlAt(urlState, doc.indexOf("https://example.com/bare") + 3) ===
    "https://example.com/bare",
  "从裸链接位置反查到 URL",
);
check(
  externalUrlAt(urlState, doc.indexOf("[外链]") + 2) === "https://example.com/normal",
  "从 Markdown 链接文字反查到 URL",
);
check(externalUrlAt(urlState, doc.indexOf("普通项目一")) === null, "普通文字位置反查不到 URL");
check(
  externalUrlAt(urlState, doc.indexOf("attachments/pic.png")) === null,
  "本地图片路径不会被当成外部链接",
);

// ============================================================ 阅读态（0.33.0 批C）
console.log("\n场景 F：阅读态（editable=false）——光标落行不显源码（停点2 反馈回归）\n");
const readingState = EditorState.create({
  doc,
  selection: { anchor: doc.indexOf("[外链]") + 2 },
  extensions: [markdown({ base: markdownLanguage }), EditorView.editable.of(false)],
});
const F = { items: collect(buildLivePreviewDecorations(readingState, 0, doc.length)) };
check(
  hidesWithin(F.items, "](https://example.com/normal)").length === 1,
  "阅读态光标落在链接文字上：`](url)` 标记仍隐藏（点击行不该裸露源码）",
);
check(hidesWithin(F.items, "**粗体**").length === 2, "阅读态：粗体 `**` 标记照常隐藏");
check(hidesWithin(F.items, "# 语法覆盖").length === 1, "阅读态：标题 `#` 照常隐藏");
// 对照组：编辑态（editable 缺省 true）光标行的 url 不隐藏——LivePreview 行为不回归
const editCursorState = EditorState.create({
  doc,
  selection: { anchor: doc.indexOf("[外链]") + 2 },
  extensions: [markdown({ base: markdownLanguage })],
});
const G = { items: collect(buildLivePreviewDecorations(editCursorState, 0, doc.length)) };
check(
  hidesWithin(G.items, "](https://example.com/normal)").length === 0,
  "对照组：编辑态光标行仍显源码（LivePreview 既有行为不回归）",
);

// ============================================================ 0.35.1 链接两修
console.log("\n场景 I：0.35.1 链接修复——非空选区保持源码 + 含空格目标放宽\n");
{
  // 自带文档，不碰 fixture：避免影响前面按数量断言的场景
  const doc2 = "改这行 [[目标笔记|别名]] 和 [[另一篇]]，还有 [汇报](2026-10-28 海亮-问题.md) 与 [尖](<括号 目标.md>)。";
  const collect2 = (state) => {
    const items = [];
    buildLivePreviewDecorations(state, 0, doc2.length).between(0, doc2.length, (from, to, value) => {
      const spec = value.spec ?? {};
      items.push({
        from,
        to,
        kind: from === to ? "line" : spec.widget !== undefined ? "widget" : spec.class ? "mark" : "hide",
        cls: spec.class,
        attrs: spec.attributes,
        text: doc2.slice(from, to),
      });
    });
    return items;
  };
  const mk = (anchor, head) => {
    const state = EditorState.create({
      doc: doc2,
      selection: { anchor, head: head ?? anchor },
      extensions: [markdown({ base: markdownLanguage })],
    });
    return { state, items: collect2(state) };
  };
  const hidesIn2 = (items, needle) => {
    const at = doc2.indexOf(needle);
    if (at < 0) throw new Error(`doc2 里找不到 ${JSON.stringify(needle)}`);
    return items.filter((d) => d.kind === "hide" && d.from >= at && d.to <= at + needle.length);
  };
  const linksIn2 = (items, needle) => {
    const at = doc2.indexOf(needle);
    if (at < 0) throw new Error(`doc2 里找不到 ${JSON.stringify(needle)}`);
    return items.filter((d) => d.cls?.includes("cm-lp-link") && d.from >= at && d.to <= at + needle.length);
  };

  // 渲染态基线（光标在文末）
  const R = mk(doc2.length);
  check(hidesIn2(R.items, "[[目标笔记|别名]]").length === 2, "带别名 wiki 链接渲染：括号+目标区隐藏", `实际=${hidesIn2(R.items, "[[目标笔记|别名]]").length}`);
  check(linksIn2(R.items, "[[目标笔记|别名]]")[0]?.text === "别名", "带别名 wiki 链接渲染：只留别名做链接文字");
  check(hidesIn2(R.items, "[[另一篇]]").length === 2, "无别名 wiki 链接渲染：两侧括号隐藏");
  check(
    linksIn2(R.items, "[汇报](2026-10-28 海亮-问题.md)")[0]?.attrs?.["data-md-link"] === "2026-10-28 海亮-问题.md",
    "含空格目标被放宽吸收：整条渲染成链接并携带目标",
  );
  check(hidesIn2(R.items, "[汇报](2026-10-28 海亮-问题.md)").length === 2, "含空格目标：`[` 与 `](…)` 都隐藏");
  check(
    linksIn2(R.items, "[尖](<括号 目标.md>)")[0]?.attrs?.["data-md-link"] === "括号 目标.md",
    "`<>` 包裹目标剥掉尖括号再解析",
  );

  // 非空选区落在 wiki 链接内 → 保持源码态（0.35.1 用户反馈）
  const selWiki = mk(doc2.indexOf("目标笔记"), doc2.indexOf("目标笔记") + 4);
  check(hidesIn2(selWiki.items, "[[目标笔记|别名]]").length === 0, "选区落在 wiki 链接内：括号不隐藏（源码态）");
  check(linksIn2(selWiki.items, "[[目标笔记|别名]]").length === 0, "选区落在 wiki 链接内：不加链接样式");
  // 非空选区落在含空格目标的 md 链接内 → 同样保持源码态
  const selMd = mk(doc2.indexOf("汇报"), doc2.indexOf("汇报") + 2);
  check(hidesIn2(selMd.items, "[汇报](2026-10-28 海亮-问题.md)").length === 0, "选区落在 md 链接（含空格目标）内：源码态");
  // 对照：选区只罩住链接外面的普通文字 → 链接照常渲染
  const selOut = mk(doc2.indexOf("改这行"), doc2.indexOf("改这行") + 3);
  check(hidesIn2(selOut.items, "[[目标笔记|别名]]").length === 2, "选区在链接外：wiki 链接照常渲染");
  // 折叠光标在链接文字中部 → 源码态（0.35.1 起整段判定，与 md Link 分支拉齐；
  // 渲染态下点击委托 preventDefault，鼠标放不进光标，能落进来的只有键盘/拖选）
  const midWiki = mk(doc2.indexOf("另一篇") + 1);
  check(hidesIn2(midWiki.items, "[[另一篇]]").length === 0, "折叠光标在链接文字中部：源码态（整段判定）");

  // 盲打防线：光标落在渲染态下被隐藏的区域（目标区/目标槽位）必须保持源码，
  // 否则往 `[[` 后打目标名打到一半链接翻渲染态，后续字符不可见
  {
    const mkAt = (docText, pos) => {
      const state = EditorState.create({
        doc: docText,
        selection: { anchor: pos },
        extensions: [markdown({ base: markdownLanguage })],
      });
      const items = [];
      buildLivePreviewDecorations(state, 0, docText.length).between(0, docText.length, (from, to, value) => {
        const spec = value.spec ?? {};
        items.push({
          from, to,
          kind: from === to ? "line" : spec.widget !== undefined ? "widget" : spec.class ? "mark" : "hide",
          cls: spec.class,
        });
      });
      return items;
    };
    const hidesInDoc = (items, docText, needle) => {
      const at = docText.indexOf(needle);
      return items.filter((d) => d.kind === "hide" && d.from >= at && d.to <= at + needle.length);
    };
    const typingTarget = "看 [[目标|别名]] 这";
    check(
      hidesInDoc(mkAt(typingTarget, typingTarget.indexOf("标")), typingTarget, "[[目标|别名]]").length === 0,
      "光标落在目标区中间：源码态（盲打防线）",
    );
    const aliasSlot = "看 [[|别名]] 这";
    check(
      hidesInDoc(mkAt(aliasSlot, aliasSlot.indexOf("|")), aliasSlot, "[[|别名]]").length === 0,
      "光标停在 [[| 的目标槽位：源码态（别名流打目标不翻渲染）",
    );
  }

  // 0.39.32 本地文件链接：`] (D:\…)` 的空格也要放宽吸收，绝对路径原样带进
  // data-md-link（App 交给系统默认程序打开）——用户笔记的真实写法
  {
    const doc3 = "看 [X.java:414](D:\\hand\\a\\b.java) 与 [Y] (D:\\hand\\c\\d.java) 两处";
    const items3 = [];
    const state3 = EditorState.create({
      doc: doc3,
      selection: { anchor: doc3.length },
      extensions: [markdown({ base: markdownLanguage })],
    });
    buildLivePreviewDecorations(state3, 0, doc3.length).between(0, doc3.length, (from, to, value) => {
      const spec = value.spec ?? {};
      items3.push({
        from,
        to,
        kind: from === to ? "line" : spec.widget !== undefined ? "widget" : spec.class ? "mark" : "hide",
        cls: spec.class,
        attrs: spec.attributes,
        text: doc3.slice(from, to),
      });
    });
    const linkOf = (needle) => {
      const at = doc3.indexOf(needle);
      return items3.find(
        (d) => d.kind === "mark" && d.cls?.includes("cm-lp-link") && d.from >= at && d.to <= at + needle.length,
      );
    };
    const hidesOf = (needle) => {
      const at = doc3.indexOf(needle);
      return items3.filter((d) => d.kind === "hide" && d.from >= at && d.to <= at + needle.length);
    };
    check(
      linkOf("[X.java:414](D:\\hand\\a\\b.java)")?.attrs?.["data-md-link"] === "D:\\hand\\a\\b.java",
      "绝对本地路径链接：data-md-link 保留盘符路径",
      JSON.stringify(linkOf("[X.java:414](D:\\hand\\a\\b.java)")?.attrs),
    );
    check(
      linkOf("[Y] (D:\\hand\\c\\d.java)")?.attrs?.["data-md-link"] === "D:\\hand\\c\\d.java",
      "`] (路径)` 空格写法被放宽吸收并携带目标",
      JSON.stringify(linkOf("[Y] (D:\\hand\\c\\d.java)")?.attrs),
    );
    check(
      hidesOf("[Y] (D:\\hand\\c\\d.java)").length === 2,
      "`] (路径)`：`[` 与 `] (路径)` 都隐藏（空格一并藏掉）",
      JSON.stringify(hidesOf("[Y] (D:\\hand\\c\\d.java)")),
    );
  }

  // 0.39.36 用户反馈「这个文件链接为什么会失效」：链接文字本身是行内代码
  // （[`名字`](D:\…#L58)，AI 生成写法）时，`]` 前一个子节点是 InlineCode
  // 而不是 LinkMark——旧逻辑整条链接被放弃，反引号裸露且点了没反应。
  {
    const doc4 = "看 [`DtHocrTask.java:58-77`](D:\\hand\\x\\DtHocrTask.java#L58) 尾巴";
    const state4 = EditorState.create({
      doc: doc4,
      selection: { anchor: doc4.length },
      extensions: [markdown({ base: markdownLanguage })],
    });
    const items4 = [];
    buildLivePreviewDecorations(state4, 0, doc4.length).between(0, doc4.length, (from, to, value) => {
      const spec = value.spec ?? {};
      items4.push({
        from,
        to,
        kind: from === to ? "line" : spec.widget !== undefined ? "widget" : spec.class ? "mark" : "hide",
        cls: spec.class,
        attrs: spec.attributes,
        text: doc4.slice(from, to),
      });
    });
    const labelAt = doc4.indexOf("`DtHocrTask");
    const linkMark = items4.find(
      (d) => d.kind === "mark" && d.cls?.includes("cm-lp-link") && d.from <= labelAt && d.to >= labelAt,
    );
    check(
      linkMark?.attrs?.["data-md-link"] === "D:\\hand\\x\\DtHocrTask.java#L58",
      "行内代码标签的链接：仍生成 cm-lp-link 并携带目标（不再整条失效）",
      JSON.stringify(linkMark ?? items4),
    );
    check(
      items4.some((d) => d.kind === "hide" && d.from === doc4.indexOf("[") && d.to === doc4.indexOf("[") + 1),
      "行内代码标签的链接：`[` 照常隐藏",
    );
    check(
      items4.some((d) => d.kind === "hide" && d.from === doc4.lastIndexOf("]")),
      "行内代码标签的链接：`](url)` 整段隐藏",
      JSON.stringify(items4.filter((d) => d.kind === "hide")),
    );
    check(
      items4.some((d) => d.kind === "hide" && d.from === labelAt && d.to === labelAt + 1),
      "行内代码标签的反引号也被隐藏（标签按代码样式渲染）",
      JSON.stringify(items4.filter((d) => d.kind === "hide")),
    );
  }
}

console.log("\n场景 K：裸围栏代码块头部条 + 块级换行覆盖 + 块内横滑（0.39.33/0.39.34）\n");
{
  // 用户反馈：没有写明语言的代码块也要有复制按钮；头部还要有换行切换钮；
  // 关掉换行后只在代码块内部左右滑动（行内滚动容器 + 行尾占位 + 底部滑杆）。
  const bareDoc =
    "# 标题\n\n```\n第一行代码\n第二行代码\n```\n\n```ts\nconst a = 1;\n```\n\n正文\n";
  const openAt = bareDoc.indexOf("```");
  const closeAt = bareDoc.indexOf("```", openAt + 3);
  const tsOpenAt = bareDoc.lastIndexOf("```ts");

  const mkState = () =>
    EditorState.create({
      doc: bareDoc,
      selection: { anchor: bareDoc.length },
      extensions: [markdown({ base: markdownLanguage }), codeBlockWrapField],
    });
  const collectDoc = (state) => {
    const out = [];
    buildLivePreviewDecorations(state, 0, bareDoc.length).between(0, bareDoc.length, (from, to, value) => {
      const spec = value.spec ?? {};
      out.push({
        from,
        to,
        kind: from === to ? "line" : spec.widget !== undefined ? "widget" : spec.class ? "mark" : "hide",
        cls: spec.class,
        attrs: spec.attributes,
        widget: spec.widget,
        widgetName: spec.widget ? spec.widget.constructor.name : null,
      });
    });
    return out;
  };

  let state = mkState();
  let items = collectDoc(state);
  const bareHeader = items.find(
    (d) => d.kind === "widget" && d.from === openAt && d.widgetName === "CodeHeaderWidget",
  );
  check(!!bareHeader, "裸围栏也有头部条（CodeHeaderWidget）", JSON.stringify(items.filter((d) => d.kind === "widget")));
  check(
    bareHeader?.widget?.info === "" && bareHeader?.widget?.code === "第一行代码\n第二行代码",
    "头部条携带代码全文、语言名为空",
  );
  check(bareHeader?.widget?.wrap === true, "默认跟随设置=自动换行开");
  check(
    bareHeader?.widget?.blockTo === closeAt + 3,
    "头部条携带整块结束位置（删除钮按整块删除）",
    String(bareHeader?.widget?.blockTo),
  );
  check(bareHeader?.widget?.editing === false, "渲染态头部不是编辑态");
  check(
    items.some((d) => d.kind === "hide" && d.from === closeAt && d.to === closeAt + 3),
    "收尾围栏照旧隐藏",
  );
  check(!items.some((d) => d.cls?.includes("cm-lp-codewrap-off")), "默认折行：没有 codewrap-off 行装饰");

  // 块级关掉换行：行装饰出现，头部 widget 的 wrap 变 false（eq 不相等会重建 DOM）
  state = state.update({ effects: setCodeBlockWrap.of({ pos: openAt, wrap: false }) }).state;
  items = collectDoc(state);
  const offLines = items.filter((d) => d.kind === "line" && d.cls?.includes("cm-lp-codewrap-off"));
  check(offLines.length === 4, "关闭本块换行：整块 4 行都挂 codewrap-off", JSON.stringify(offLines.map((d) => d.from)));
  check(
    offLines.every((d) => d.attrs?.["data-codewrap"] === String(openAt)),
    "codewrap-off 行都带 data-codewrap（滚动同步分组键）",
    JSON.stringify(offLines.map((d) => d.attrs)),
  );
  check(
    items.find((d) => d.from === openAt && d.widgetName === "CodeHeaderWidget")?.widget?.wrap === false,
    "头部按钮同步为「关」",
  );
  check(
    offLines.some((d) => d.cls?.includes("cm-lp-scrollrow")),
    "收尾围栏行挂 cm-lp-scrollrow（滑杆行）",
  );
  check(
    items.some((d) => d.kind === "widget" && d.from === closeAt && d.widgetName === "CodeScrollBarWidget"),
    "收尾围栏替换成底部滑杆 widget",
  );
  check(
    items.filter((d) => d.widgetName === "CodeScrollPadWidget").length === 2,
    "每个代码行尾都有超宽占位（短行也能等量平移）",
    JSON.stringify(items.filter((d) => d.widgetName === "CodeScrollPadWidget")),
  );
  check(
    !items.some((d) => d.kind === "hide" && d.from === closeAt),
    "滑杆行的收尾围栏不再单独隐藏",
  );
  check(
    !items.some((d) => d.kind === "line" && d.cls?.includes("cm-lp-codewrap-off") && d.from > tsOpenAt),
    "另一块（ts）不受影响",
  );

  // 点回「开」= 删除覆盖，恢复跟设置（滑杆/占位全部退场，收尾围栏回到压缩隐藏）
  state = state.update({ effects: setCodeBlockWrap.of({ pos: openAt, wrap: true }) }).state;
  items = collectDoc(state);
  check(!items.some((d) => d.cls?.includes("cm-lp-codewrap-off")), "点回「开」恢复默认折行");
  check(
    items.find((d) => d.from === openAt && d.widgetName === "CodeHeaderWidget")?.widget?.wrap === true,
    "头部按钮回到「开」",
  );
  check(
    !items.some((d) => d.widgetName === "CodeScrollPadWidget" || d.widgetName === "CodeScrollBarWidget"),
    "恢复折行后块内滚动结构清理干净",
  );

  // 0.39.36 用户反馈「点击代码块中内容或者编辑时，这些功能选项不要消失」：
  // 光标进入块内（编辑态）后，开围栏源码照常可见，头部功能钮作为行内 widget
  // 贴在开围栏行尾（float:right），不占额外行、块内换行不受影响。
  {
    const openLineEnd = bareDoc.indexOf("\n", openAt);
    const activeState = EditorState.create({
      doc: bareDoc,
      selection: { anchor: bareDoc.indexOf("第一行代码") + 2 },
      extensions: [markdown({ base: markdownLanguage }), codeBlockWrapField],
    });
    const activeItems = collectDoc(activeState);
    const editHead = activeItems.find(
      (d) => d.widgetName === "CodeHeaderWidget" && d.widget?.editing === true,
    );
    check(!!editHead, "编辑态仍渲染头部功能钮（editing=true）", JSON.stringify(activeItems.filter((d) => d.widgetName)));
    check(
      editHead?.from === openLineEnd && editHead?.to === openLineEnd,
      "编辑态头部挂在开围栏行尾（点装饰、不占额外行）",
      `${editHead?.from}/${editHead?.to} vs ${openLineEnd}`,
    );
    check(
      editHead?.widget?.blockPos === openAt && editHead?.widget?.blockTo === closeAt + 3,
      "编辑态头部携带整块范围（复制/删除可用）",
      `${editHead?.widget?.blockPos}/${editHead?.widget?.blockTo}`,
    );
    check(
      !activeItems.some((d) => d.kind === "hide" && d.from === openAt),
      "编辑态开围栏源码不被隐藏/替换",
    );
    check(
      !activeItems.some(
        (d) =>
          d.widgetName === "CodeHeaderWidget" &&
          d.widget?.editing === false &&
          d.widget?.blockPos === openAt,
      ),
      "编辑态不再有替换式头部（不会一进块功能钮就消失）",
    );

    // 0.39.40 用户反馈「点击代码块中内容，或者编辑代码块内容时，点击取消自动
    // 换行，代码块内内容也需要取消自动换行」：编辑态关掉换行同样生效——行装饰、
    // 行尾占位、底部滑杆都在，开围栏源码保持可见（滑杆挂行尾、不替换）。
    const activeOff = activeState.update({
      effects: setCodeBlockWrap.of({ pos: openAt, wrap: false }),
    }).state;
    const offItems = collectDoc(activeOff);
    const editOffLines = offItems.filter((d) => d.kind === "line" && d.cls?.includes("cm-lp-codewrap-off"));
    check(editOffLines.length === 4, "编辑态关换行：整块 4 行都挂 codewrap-off", JSON.stringify(editOffLines.map((d) => d.from)));
    check(
      editOffLines.every((d) => d.attrs?.["data-codewrap"] === String(openAt)),
      "编辑态 codewrap-off 行也带 data-codewrap",
    );
    check(
      offItems.filter((d) => d.widgetName === "CodeScrollPadWidget").length === 2,
      "编辑态每个代码行尾仍有超宽占位",
    );
    const editBar = offItems.find(
      (d) => d.widgetName === "CodeScrollBarWidget" && d.widget?.blockPos === openAt,
    );
    check(!!editBar, "编辑态底部滑杆仍在（挂在收尾围栏行尾）", JSON.stringify(offItems.filter((d) => d.widgetName)));
    check(editBar?.widget?.inline === true && editBar?.to === closeAt + 3, "编辑态滑杆是行内模式、位置在收尾围栏之后");
    check(
      !offItems.some((d) => d.kind === "hide" && d.from === closeAt),
      "编辑态收尾围栏源码不被隐藏（滑杆不替换它）",
    );
    check(
      !offItems.some((d) => d.kind === "line" && d.cls?.includes("cm-lp-scrollrow")),
      "编辑态收尾行不加 scrollrow（line-height:0 会压掉源码）",
    );
  }
}

// ============================================================ 有序列表序号（0.40.4，12-18 用户反馈）
{
  const olDoc = "# 草稿\n\n1. 第一项\n![[image.png]]\n\n3. 第二项\n";
  const olWidgets = (cursor) => {
    const st = EditorState.create({
      doc: olDoc,
      selection: { anchor: cursor },
      extensions: [markdown({ base: markdownLanguage })],
    });
    const set = buildLivePreviewDecorations(st, 0, olDoc.length);
    const out = [];
    set.between(0, olDoc.length, (from, to, value) => {
      const w = value.spec?.widget;
      if (w?.constructor?.name === "OrderedMarkWidget") out.push({ from, to, num: w.num });
    });
    return out;
  };
  // 光标停在第二项正文（编辑态）：仍按位置渲染序号 2.，不露出源码残留的 3.
  const bodyWidgets = olWidgets(olDoc.indexOf("第二项"));
  check(bodyWidgets.length === 2, "有序列表：编辑态两项序号都渲染为小部件", JSON.stringify(bodyWidgets));
  check(
    bodyWidgets[0]?.num === 1 && bodyWidgets[1]?.num === 2,
    "有序列表：源码残留 3. 在编辑态仍渲染为 2.（与渲染态一致）",
    JSON.stringify(bodyWidgets),
  );
  check(
    bodyWidgets[1]?.to - bodyWidgets[1]?.from === 2 && olDoc.slice(bodyWidgets[1].from, bodyWidgets[1].to) === "3.",
    "有序列表：小部件覆盖的是源码 `3.` 两位",
  );
  // 光标落在序号标记本身：该项露出源码（可改起始值），另一项照常渲染
  const markWidgets = olWidgets(olDoc.indexOf("3.") + 1);
  check(
    markWidgets.length === 1 && markWidgets[0].num === 1,
    "有序列表：光标落在序号标记上时该项露出源码、另一项仍渲染",
    JSON.stringify(markWidgets),
  );
}

console.log(failures === 0 ? "\nLive Preview 装饰层验证通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
