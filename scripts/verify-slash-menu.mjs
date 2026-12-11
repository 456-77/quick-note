// slash 命令菜单的纯逻辑验证（无需 DOM、无需启动应用）。
//
// 覆盖 `src/lib/slashMenu.ts` 的三个纯函数：
//   - slashAnchorAt：触发判定（行首/空白后 `/` 命中；URL/路径/含空格不命中）；
//   - filterSlashItems：按中文 label / 英文别名过滤；
//   - slashCommandChanges：各功能项的替换文本、光标落点与越界防御。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-slash-menu.mjs

import {
  SLASH_ITEMS,
  slashAnchorAt,
  filterSlashItems,
  slashCommandChanges,
  stripSlashLinePrefix,
} from "../src/lib/slashMenu.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};
const eq = (a, b, label) => check(JSON.stringify(a) === JSON.stringify(b), label, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);

console.log("触发判定 slashAnchorAt\n");
{
  eq(slashAnchorAt("/", 1), { slashOffset: 0, query: "" }, "行首单独的 /");
  eq(slashAnchorAt("/标题", 3), { slashOffset: 0, query: "标题" }, "行首 / + 中文查询词");
  eq(slashAnchorAt("你好，我是 /", 7), { slashOffset: 6, query: "" }, "「你好，我是 /」（飞书截图场景）");
  eq(slashAnchorAt("a /b", 4), { slashOffset: 2, query: "b" }, "空白后的 /b");
  eq(slashAnchorAt("  /ti", 5), { slashOffset: 2, query: "ti" }, "缩进后的 /ti");
  eq(slashAnchorAt("http://x", 8), null, "URL 里的 // 不触发");
  eq(slashAnchorAt("a/b", 3), null, "路径里的 / 不触发（前无空白）");
  eq(slashAnchorAt("/a b", 4), null, "查询词含空格视为放弃");
  eq(slashAnchorAt("//", 2), null, "连续斜杠不触发");
  eq(slashAnchorAt("x", 1), null, "普通文本不触发");
  eq(slashAnchorAt("", 0), null, "空行空位置不触发");
}

console.log("\n过滤 filterSlashItems\n");
{
  eq(filterSlashItems("").length, SLASH_ITEMS.length, "空查询 = 全部功能项");
  eq(filterSlashItems("标题").map((i) => i.id), ["h1", "h2", "h3"], "「标题」命中三级标题");
  eq(filterSlashItems("列表").map((i) => i.id), ["ol", "ul"], "「列表」命中有序/无序");
  eq(filterSlashItems("task").map((i) => i.id), ["task"], "英文别名 task 命中任务");
  eq(filterSlashItems("图片").map((i) => i.id), ["image"], "「图片」命中图片");
  eq(filterSlashItems("zzz").length, 0, "无匹配返回空");
  check(filterSlashItems("TABLE").map((i) => i.id).join() === "table", "过滤大小写不敏感");
}

console.log("\n行首标记剥离 stripSlashLinePrefix\n");
{
  eq(stripSlashLinePrefix("# 标题"), "标题", "剥一级标题");
  eq(stripSlashLinePrefix("- [ ] 待办"), "待办", "剥任务标记");
  eq(stripSlashLinePrefix("> - [ ] x"), "x", "剥嵌套引用+任务");
  eq(stripSlashLinePrefix("2. 第二项"), "第二项", "剥有序列表");
  eq(stripSlashLinePrefix("普通正文"), "普通正文", "无标记不动");
}

// 帮助：为「光标在行尾、行文本已知」的场景构造 slashCommandChanges 调用
const applyAt = (lineText, id, query = "", trailing = "") => {
  // trailing：光标之后的行内文本（本应用里 slash 判定要求查询词到行尾，这里
  // 保持 trailing 为空即可；保留参数是为了断言越界防御时复用）
  const from = lineText.length - query.length - 1;
  return slashCommandChanges(lineText + trailing, 0, lineText.length + trailing.length, from, from + query.length + 1, id);
};

console.log("\n行级命令 slashCommandChanges\n");
{
  eq(applyAt("/", "h1").changes, [{ from: 0, to: 1, insert: "# " }], "空行 / → 「# 」");
  eq(applyAt("/", "h1").anchor, 2, "一级标题光标落在行尾");
  eq(applyAt("你好，我是 /", "h1").changes[0].insert, "# 你好，我是", "「你好，我是 /」→ 「# 你好，我是」（前方空格一并删）");
  eq(applyAt("- 旧项 /", "h2").changes[0].insert, "## 旧项", "列表行选二级标题：剥列表标记、换标题");
  eq(applyAt("# 标题 /", "text").changes[0].insert, "标题", "「文本」剥掉标题标记");
  eq(applyAt("  /", "ul").changes[0].insert, "  - ", "无序列表保留缩进");
  eq(applyAt("/", "ol").changes[0].insert, "1. ", "有序列表前缀");
  eq(applyAt("/", "task").changes[0].insert, "- [ ] ", "任务前缀");
  eq(applyAt("/", "quote").changes[0].insert, "> ", "引用前缀");
  eq(applyAt("/", "text").changes[0].insert, "", "空行选「文本」= 清空整行");
}

console.log("\n块级命令 slashCommandChanges\n");
{
  const codeEmpty = applyAt("/", "code");
  eq(codeEmpty.changes[0].insert, "```\n\n```", "空行选代码块 = 围栏模板");
  eq(codeEmpty.anchor, 4, "代码块光标落在围栏之间的空行");
  const codeBody = applyAt("abc /", "code");
  eq(codeBody.changes[0].insert, "abc\n```\n\n```", "有内容：内容保留、代码块另起一行");
  eq(codeBody.anchor, 8, "有内容时代码块光标位置（abc\\n 后 + 4）");

  const hrEmpty = applyAt("/", "hr");
  eq(hrEmpty.changes[0].insert, "---", "空行选分隔线");
  eq(hrEmpty.anchor, 3, "分隔线光标在行尾");
  eq(applyAt("前文 /", "hr").changes[0].insert, "前文\n---", "有内容：分隔线另起一行");

  const table = applyAt("/", "table");
  eq(table.changes[0].insert, "| 列 1 | 列 2 |\n| --- | --- |\n|  |  |", "表格模板");
  eq([table.anchor, table.head], [2, 5], "表格选中表头「列 1」");
  eq(applyAt("说明 /", "table").changes[0].insert.startsWith("说明\n| 列 1"), true, "有内容：表格另起一行");
}

console.log("\n行内命令 slashCommandChanges\n");
{
  const link = slashCommandChanges("see /", 0, 5, 4, 5, "link");
  eq(link.changes, [{ from: 3, to: 5, insert: "[链接文字](url)" }], "链接替换 / 段（含前导空格）");
  eq([link.anchor, link.head], [4, 8], "链接选中「链接文字」");
  const image = slashCommandChanges("/", 0, 1, 0, 1, "image");
  eq(image.changes, [{ from: 0, to: 1, insert: "![](图片路径)" }], "图片替换 / 段");
  eq([image.anchor, image.head], [4, 8], "图片选中「图片路径」");
  const linkBody = slashCommandChanges("中间 /x 尾", 0, 8, 3, 5, "link");
  eq(linkBody.changes[0].insert, "[链接文字](url)", "行内链接保留前后内容（前空格被吃）");
  eq(linkBody.changes[0].from, 2, "替换起点在前导空白");
}

console.log("\n防御\n");
{
  eq(slashCommandChanges("/", 0, 1, 0, 1, "unknown"), null, "未知命令返回 null");
  eq(slashCommandChanges("/", 0, 1, 0, 1, ""), null, "空 id 返回 null");
  eq(slashCommandChanges("x", 0, 1, 0, 1, "h1"), null, "slashFrom 处不是 / 时返回 null");
  eq(slashCommandChanges("/", 0, 1, 2, 3, "h1"), null, "坐标越界返回 null");
}

console.log("\n功能项清单\n");
{
  const ids = SLASH_ITEMS.map((i) => i.id);
  eq(new Set(ids).size, ids.length, "id 无重复");
  check(ids.includes("table") && ids.includes("task") && ids.includes("code"), "包含表格/任务/代码块");
  const groups = [...new Set(SLASH_ITEMS.map((i) => i.group))];
  eq(groups, ["基础", "常用"], "分组顺序：基础 → 常用");
  check(SLASH_ITEMS.every((i) => i.glyph.startsWith("<svg")), "每项都有 SVG 图标");
  check(SLASH_ITEMS.every((i) => i.label && i.keywords && i.desc !== undefined), "label/keywords/desc 齐全");
}

console.log(failures === 0 ? "\nslash 菜单逻辑验证通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
