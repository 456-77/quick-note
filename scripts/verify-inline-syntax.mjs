// 额外行内语法的扫描函数（纯函数，无需 DOM）。
//
// 这里的边界最容易出错：`$100` 不能当公式、`<https://…>` 不能当标签、
// 没有结束标签的 `<font>` 不能瞎渲染。所以逐条钉住。
//
// 用法：node --experimental-strip-types scripts/verify-inline-syntax.mjs

import {
  findComments,
  findHighlights,
  findInlineHtml,
  findInlineMath,
  findTags,
  parseCalloutLine,
} from "../src/lib/inlineSyntax.ts";
import { noteTags, tagRenameEdits, tagAddEdit } from "../src/lib/tags.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};

/** 对一段文本跑扫描，返回匹配到的片段原文。 */
const scan = (finder, text, excluded = []) =>
  finder(text, 0, excluded).map((item) => text.slice(item.from, item.to));

// ---------------------------------------------------------------- HTML
console.log("手写 HTML\n");
check(
  JSON.stringify(scan(findInlineHtml, "换行<br/>之后")) === JSON.stringify(["<br/>"]),
  "void 标签 <br/> 被识别",
);
check(
  JSON.stringify(scan(findInlineHtml, "换行<br>之后")) === JSON.stringify(["<br>"]),
  "void 标签 <br> 被识别",
);
check(
  JSON.stringify(scan(findInlineHtml, '图 <img src="a.png" width="20"> 结束')) ===
    JSON.stringify(['<img src="a.png" width="20">']),
  "带属性的自闭合 <img> 整段识别",
);
check(
  JSON.stringify(scan(findInlineHtml, '颜色 <font color="#c00">红字</font> 之后')) ===
    JSON.stringify(['<font color="#c00">红字</font>']),
  "成对标签连同内容和结束标签一起接管（只渲染开标签是不生效的）",
);
check(
  JSON.stringify(scan(findInlineHtml, "<span>a<span>b</span></span>")) ===
    JSON.stringify(["<span>a<span>b</span>"]),
  "遇到结束标签即收尾（不处理嵌套）",
);
check(
  JSON.stringify(scan(findInlineHtml, "<font color=red>没有结束标签")) === "[]",
  "没有结束标签时跳过（宁可按源码显示，不瞎渲染）",
);
check(
  JSON.stringify(scan(findInlineHtml, "自动链接 <https://example.com> 不算标签")) === "[]",
  "<https://…> 不被当成 HTML 标签",
);
check(
  JSON.stringify(scan(findInlineHtml, "比较 3 < 5 且 7 > 2")) === "[]",
  "数学比较符不被当成标签",
);
check(
  JSON.stringify(scan(findInlineHtml, "代码 `<br/>` 里不算", [[3, 11]])) === "[]",
  "代码区域里的标签被排除",
);

// ---------------------------------------------------------------- 公式
console.log("\n行内公式\n");
check(JSON.stringify(scan(findInlineMath, "$E = mc^2$")) === JSON.stringify(["$E = mc^2$"]), "常规公式");
check(JSON.stringify(scan(findInlineMath, "$x$")) === JSON.stringify(["$x$"]), "单字符公式");
check(
  JSON.stringify(scan(findInlineMath, "$a^2 + b^2 = c^2$。")) === JSON.stringify(["$a^2 + b^2 = c^2$"]),
  "含下标的公式",
);
check(JSON.stringify(scan(findInlineMath, "价格 $100 和 $200 元")) === "[]", "货币 $100 / $200 不当公式");
check(JSON.stringify(scan(findInlineMath, "$$块公式$$")) === "[]", "$$ 块公式不按行内处理（暂不支持）");
check(JSON.stringify(scan(findInlineMath, "转义 \\$x$ 不算")) === "[]", "转义的 \\$ 不当公式");
check(
  JSON.stringify(scan(findInlineMath, "$a\nb$ 跨行")) === "[]",
  "跨行的 $ 不当公式",
);
check(
  JSON.stringify(scan(findInlineMath, "`$x$` 代码里", [[0, 5]])) === "[]",
  "代码区域里的公式被排除",
);

// ---------------------------------------------------------------- 高亮
console.log("\n高亮\n");
check(JSON.stringify(scan(findHighlights, "==重点==")) === JSON.stringify(["==重点=="]), "常规高亮");
check(JSON.stringify(scan(findHighlights, "a==b==c")) === JSON.stringify(["==b=="]), "夹在文字中间的高亮");
check(JSON.stringify(scan(findHighlights, "==== 空内容")) === "[]", "空高亮不匹配");
check(JSON.stringify(scan(findHighlights, "==跨\n行==")) === "[]", "跨行不匹配");
check(JSON.stringify(scan(findHighlights, "`==x==`", [[0, 7]])) === "[]", "代码区域里的高亮被排除");

// ---------------------------------------------------------------- 注释
console.log("\n注释\n");
check(JSON.stringify(scan(findComments, "%%隐藏我%% 之后的文字")) === JSON.stringify(["%%隐藏我%%"]), "单行注释");
check(JSON.stringify(scan(findComments, "%%多\n行%%")) === "[]", "跨行注释不处理（插件不能替换换行符）");
check(JSON.stringify(scan(findComments, "`%%x%%`", [[0, 7]])) === "[]", "代码区域里的注释被排除");

// ---------------------------------------------------------------- 标签
console.log("\n标签\n");
check(
  JSON.stringify(scan(findTags, "正文里的 #标签 很好")) === JSON.stringify(["#标签"]),
  "普通标签",
);
check(
  JSON.stringify(scan(findTags, "子路径 #嵌套/标签 也算")) === JSON.stringify(["#嵌套/标签"]),
  "带子路径的标签",
);
check(JSON.stringify(scan(findTags, "#a1 字母数字")) === JSON.stringify(["#a1"]), "字母数字标签");
// 0.39.51（12-08 用户反馈「# 符号前面紧跟内容的话就不应该识别成标签」）：
// 规则从「前面不是字母数字」收紧为「前面必须是行首/空白」，与 Obsidian 一致
check(
  JSON.stringify(scan(findTags, "正文、#标签、还有")) === "[]",
  "中文顿号后紧贴的 # 不算标签（0.39.51 收紧）",
);
check(JSON.stringify(scan(findTags, "(#括号里的)")) === "[]", "括号里紧贴的 # 不算标签（0.39.51 收紧）");
check(
  JSON.stringify(scan(findTags, "密码：Baoxiao@#67|")) === "[]",
  "密码里的 @#67 不算标签（12-08 截图锚点）",
);
check(
  JSON.stringify(scan(findTags, "正文、 #标签、还有")) === JSON.stringify(["#标签"]),
  "顿号后有空格仍算标签",
);
check(JSON.stringify(scan(findTags, "#行首标签")) === JSON.stringify(["#行首标签"]), "行首标签");
check(JSON.stringify(scan(findTags, "# 我是标题")) === "[]", "ATX 标题（# 后跟空格）不算标签");
check(JSON.stringify(scan(findTags, "### 三级标题")) === "[]", "多级 ATX 标题不算标签");
// 0.39.28 用户实锤「标签行 #127736 # 面板显示还没有标签」：首字符锁死字母/下划线
// 把工单号类纯数字标签整条拦掉——放宽后数字开头的标签命中（ATX 标题仍不误伤）
check(JSON.stringify(scan(findTags, "#127736 #")) === JSON.stringify(["#127736"]), "纯数字标签（0.39.28 事故锚点）");
check(JSON.stringify(scan(findTags, "编号 #1 现在算标签")) === JSON.stringify(["#1"]), "纯数字短标签也算");
check(JSON.stringify(scan(findTags, "C#10 不算（前面贴着字母）")) === "[]", "字母后贴的 # 仍不算标签");
check(JSON.stringify(scan(findTags, "[[笔记#小节]]")) === "[]", "wiki 链接里的小节标记不算标签");
check(JSON.stringify(scan(findTags, "`#代码里`", [[0, 5]])) === "[]", "代码区域里的不算标签");

// 0.28：标签索引自己也要跳过代码（此前只靠装饰层传排除区间，索引侧全扫）
const fencedDoc = [
  "# 笔记",
  "",
  "正文 #真标签",
  "",
  "```text",
  "#文件识别内容",
  "```",
  "",
  "行内 `#行内代码` 不算，但 #结尾标签 算",
].join("\n");
check(
  JSON.stringify(noteTags(fencedDoc)) === JSON.stringify(["真标签", "结尾标签"]),
  "标签索引跳过围栏代码块与行内代码",
  JSON.stringify(noteTags(fencedDoc)),
);
check(
  JSON.stringify(noteTags("```\n#文件识别内容\n```")) === "[]",
  "只有代码块里出现时不算标签",
  JSON.stringify(noteTags("```\n#文件识别内容\n```")),
);
check(
  JSON.stringify(noteTags("~~~\n#围栏波浪\n~~~\n\n#正文")) === JSON.stringify(["正文"]),
  "波浪号围栏同样跳过",
);
check(
  tagRenameEdits("正文 #旧 与 `#旧` 与\n```\n#旧\n```", "旧", "新").length === 1,
  "重命名只改正文里的标签，不动代码里的同名字符串",
);
check(
  JSON.stringify(noteTags("``反引号 #不算`` 但 #算")) === JSON.stringify(["算"]),
  "多反引号行内代码整段跳过",
);
// 0.39.51（12-08 用户需求「只扫描文件顶部几行中定义的标签」）：headLines 限行
const headDoc = ["# 标题", "", "正文 #顶部标签", "", "后续 #正文标签", "", "#行首标签"].join("\n");
check(
  JSON.stringify(noteTags(headDoc, 3)) === JSON.stringify(["顶部标签"]),
  "只扫顶部 3 行：正文后半段的标签不进索引",
  JSON.stringify(noteTags(headDoc, 3)),
);
check(
  JSON.stringify(noteTags(headDoc, 0)) === JSON.stringify(["顶部标签", "正文标签", "行首标签"]),
  "0 = 全文扫描（旧行为）",
);
check(
  JSON.stringify(noteTags(headDoc, 99)) === JSON.stringify(["顶部标签", "正文标签", "行首标签"]),
  "行数超过文件行数时等同全文",
);
// HTML 属性里的 #c00：排除区间由**调用方**传入（装饰层会把已被 HTML 接管的区间传进来）
const htmlText = '属性 <font color="#c00">红字</font>';
const htmlSpan = findInlineHtml(htmlText, 0, [])[0];
check(htmlSpan !== undefined, "先能扫出这段 HTML", JSON.stringify(htmlSpan?.inner));
check(
  scan(findTags, htmlText, [[htmlSpan.from, htmlSpan.to]]).length === 0,
  "把 HTML 区间排除掉之后，属性里的 #c00 不再算标签",
);

// ---------------------------------------------------------------- callout 首行
console.log("\ncallout 首行解析\n");
const note = parseCalloutLine("> [!note] 提示标题", 100);
check(note?.type === "note", "解析出类型", JSON.stringify(note?.type));
check(note?.title === "提示标题", "解析出标题");
check(
  note?.markerFrom === 102 && note?.markerTo === 109,
  "`[!note]` 标记范围准确",
  JSON.stringify([note?.markerFrom, note?.markerTo]),
);
check(note?.titleFrom === 110 && note?.titleTo === 114, "标题范围准确", JSON.stringify([note?.titleFrom, note?.titleTo]));

const noTitle = parseCalloutLine("> [!warning]", 200);
check(noTitle?.type === "warning" && noTitle?.title === "", "没有标题时 title 为空");
check(noTitle?.titleFrom === noTitle?.titleTo, "无标题时标题范围为空（不会误加粗后面的内容）");

check(parseCalloutLine("> 普通引用", 0) === null, "普通引用不被当成 callout");
check(parseCalloutLine("普通段落 [!note]", 0) === null, "不在引用里的不算 callout");
check(parseCalloutLine("> [!NOTE] 大写也行", 0)?.type === "note", "类型大小写归一化");
check(parseCalloutLine(">  [!tip]  空格多一些", 0)?.title === "空格多一些", "容忍多余空格");

// ---------------------------------------------------------------- 标签行落点
// 标签行约定第 3 行（标题/天气之后）。0.39.3 用户反馈「文件第二行没内容时，
// 添加标签会把第一个标签放到第二行」——「标题+尾随空行」两行文件旧逻辑追加
// 文末，标签接在空行上。逐形状钉住。
console.log("\n标签行落点（tagAddEdit）\n");
const applied = (text, tag = "测试", br = "\n") => {
  const edit = tagAddEdit(text, tag, br);
  if (!edit) return null;
  return text.slice(0, edit.at) + edit.insert + text.slice(edit.to);
};

// 常规：标题/空行/内容 → 插到第 3 行，内容被顶下去
check(applied("# 标题\n\n正文") === "# 标题\n\n#测试\n正文", "常规三行文件：标签落第 3 行");
// 0.39.3 修复形状：标题+尾随空行（两行）→ 补空行，标签仍落第 3 行
check(
  applied("# 标题\n") === "# 标题\n\n#测试",
  "标题+尾随空行：标签顶到第 3 行（不再落第 2 行）",
  JSON.stringify(applied("# 标题\n")),
);
// 单行无尾随换行 → 补两个换行，第 2 行留空（天气槽位）
check(
  applied("# 标题") === "# 标题\n\n#测试",
  "单行文件：标签落第 3 行，第 2 行留空",
  JSON.stringify(applied("# 标题")),
);
// 已有标签行（第 3 行）→ 并入行尾
check(applied("# 标题\n\n#甲", "乙") === "# 标题\n\n#甲 #乙", "第 3 行已是标签行：并入行尾");
// 第 2 行是天气引用行 → 标签落第 3 行（天气行之后）
check(
  applied("# 标题\n> 🌤 晴 25°C\n正文") === "# 标题\n> 🌤 晴 25°C\n#测试\n正文",
  "有天气行：标签紧跟其后（第 3 行）",
  JSON.stringify(applied("# 标题\n> 🌤 晴 25°C\n正文")),
);
// frontmatter → 落闭合 --- 之后
check(
  applied("---\ntitle: x\n---\n正文") === "---\ntitle: x\n---\n#测试\n正文",
  "frontmatter：标签落闭合 --- 之后",
);
// 空文档 → 标签放第 1 行（不造前导空行）
check(applied("") === "#测试", "空文档：标签放第 1 行");
// CRLF：行数统计按行边界，插入用 \r\n
check(
  applied("# 标题\r\n", "测试", "\r\n") === "# 标题\r\n\r\n#测试",
  "CRLF 文件：同样顶到第 3 行",
  JSON.stringify(applied("# 标题\r\n", "测试", "\r\n")),
);
// 已有同名标签 → 不动文档
check(tagAddEdit("# 标题\n\n#测试\n正文", "测试", "\n") === null, "已有同名标签返回 null");
// 0.39.28 事故锚点：第 3 行是 `#127736 #`（纯数字标签 + 尾部裸 #）时，
// 追加新标签要并入行尾（isTagLine 容忍尾部裸 #），而不是错位插一行
check(
  applied("# 标题\n\n#127736 #", "工作") === "# 标题\n\n#127736 # #工作",
  "裸 # 尾巴的数字标签行：并入行尾不插行",
  JSON.stringify(applied("# 标题\n\n#127736 #", "工作")),
);
// 纯数字标签可以被面板直接添加（normalizeTagName 放宽后）
check(
  applied("# 标题\n\n正文", "127736") === "# 标题\n\n#127736\n正文",
  "纯数字标签落第 3 行",
  JSON.stringify(applied("# 标题\n\n正文", "127736")),
);


console.log(failures === 0 ? "\n额外行内语法扫描验证通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);