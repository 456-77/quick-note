// 纯逻辑测试（0.40.8）：工时记录笔记的解析 / 写回 / 日期 / 统计。
//
// 背景：用户 12-21 13:58 反馈「类似语句库管理和速记管理页面，添加工时记录页面」。
// 数据源是仓库内的 `工时记录.md`：一张「时间 / 工时 / 内容」表，每天首行写日期
// 与当天合计工时，同一天的后续行日期列留空；条目内容开头的 `N：` 是条目工时，
// 单元格内换行用 `<br>`。

import {
  buildWorklogItemRanks,
  buildWorklogReport,
  buildWorklogTableLines,
  buildWorklogTimeline,
  buildWorklogWeekdayStats,
  composeWorklogContent,
  createWorklogNote,
  formatPercent,
  formatWorklogItem,
  normalizeWorklogTag,
  parseWorklogDateLabel,
  parseWorklogItem,
  parseWorklogNote,
  replaceWorklogTable,
  sortWorklogDays,
  stripWorklogTags,
  sumWorklogHours,
  todayWorklogLabel,
  worklogContentToLines,
  worklogDayHours,
  worklogDayTags,
  worklogItemText,
  worklogLinesToContent,
  worklogSearchText,
  worklogSortKey,
  worklogTagsOfContent,
  worklogWeekday,
} from "../src/lib/worklog.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const stripMeta = (days) => days.map(({ line: _line, ...rest }) => rest);

const FIXTURE = [
  "# 工时记录",
  "",
  "#待整理",
  "",
  "| 时间 | 工时 | 内容 |",
  "| --- | --- | --- |",
  "| 12.8 | | |",
  "| 12.9 | 6 | 编写技术方案 |",
  "| 12.10 | 8 | 4：国寿：<br>1. 熟悉开发环境<br>2. nginx配置 |",
  "| | | 2：学习：<br>了解map用法 |",
  "| | | 2：jzjf-130368 |",
  "| 12.21 | 8 | 4：jzjf-131467 解决QR识别问题 |",
  "| | | 4： |",
  "",
  "表格之后的说明段落。",
  "",
].join("\n");

console.log("工时记录：表格解析");

{
  const info = parseWorklogNote(FIXTURE);
  check(info.hasTable, "识别到工时记录表格");
  check(info.eol === "\n", "换行符 LF 识别");
  check(info.trailingNewline, "保留原始结尾换行");
  check(info.columns.time === 0 && info.columns.hours === 1 && info.columns.content === 2, "按表头识别三列", JSON.stringify(info.columns));
  check(info.before.length === 4 && info.before[2] === "#待整理", "表格前内容原样保留", JSON.stringify(info.before));
  check(info.after[0] === "" && info.after[1] === "表格之后的说明段落。" && info.after.length === 2, "表格后内容原样保留", JSON.stringify(info.after));
  check(info.firstDataLine === 6, "首个数据行行号（0 基）= 6", String(info.firstDataLine));

  check(info.days.length === 4, "按日期分组出 4 天", String(info.days.length));
  const [d8, d9, d10, d21] = [info.days[0], info.days[1], info.days[2], info.days[3]];
  check(d8.date === "12.8" && d8.hours === null && d8.items.length === 0, "空白天：12.8 无内容无工时", JSON.stringify(d8));
  check(d8.line === 6, "12.8 行号 6", String(d8.line));
  check(d9.date === "12.9" && d9.hours === 6 && d9.items.length === 1 && d9.items[0].hours === null && d9.items[0].content === "编写技术方案", "12.9：单条目无 N：前缀", JSON.stringify(d9));
  check(d10.date === "12.10" && d10.hours === 8 && d10.items.length === 3, "12.10：3 个条目", JSON.stringify(d10));
  check(d10.items.map((it) => it.hours).join(",") === "4,2,2", "12.10 条目工时 4/2/2", JSON.stringify(d10.items.map((it) => it.hours)));
  check(d10.items[0].content.startsWith("国寿：<br>1. 熟悉开发环境"), "12.10 首条正文去掉 N：前缀且保留 <br>", d10.items[0].content);
  check(d10.items[2].content === "jzjf-130368", "12.10 第三条正文", d10.items[2].content);
  check(d10.line === 8, "12.10 行号 8", String(d10.line));
  check(d21.date === "12.21" && d21.hours === 8, "继续分组到最后一天（12.21）", JSON.stringify(d21));

  check(sumWorklogHours(info.days) === 22, "累计工时 6+8+8=22（空白天不计）", String(sumWorklogHours(info.days)));
  check(worklogDayHours(d8) === null, "空白天的当天工时 null");
  check(
    worklogDayHours({ date: "12.30", hours: null, items: [{ hours: 3, content: "a" }, { hours: 1.5, content: "b" }] }) === 4.5,
    "当天工时为空时按条目工时兜底 4.5",
  );
  check(worklogSearchText(d10).includes("国寿") && worklogSearchText(d10).includes("12.10"), "搜索文本包含日期与内容");
  check(worklogSearchText(d10).includes("\n") && !worklogSearchText(d10).includes("<br>"), "搜索文本把 <br> 转成换行");
}

console.log("\n工时记录：条目小时前缀");

{
  const a = parseWorklogItem("4：国寿：<br>内容");
  check(a.hours === 4 && a.content === "国寿：<br>内容", "中文冒号 N： 解析", JSON.stringify(a));
  const b = parseWorklogItem("2:学习");
  check(b.hours === 2 && b.content === "学习", "ASCII 冒号 2: 解析", JSON.stringify(b));
  const c = parseWorklogItem("12:30 开会");
  check(c.hours === null && c.content === "12:30 开会", "时间 12:30 不当作工时前缀", JSON.stringify(c));
  const d = parseWorklogItem("4.5：半天");
  check(d.hours === 4.5 && d.content === "半天", "小数工时 4.5", JSON.stringify(d));
  const e = parseWorklogItem("编写方案");
  check(e.hours === null && e.content === "编写方案", "无前缀保持原样", JSON.stringify(e));
  check(formatWorklogItem(a) === "4：国寿：<br>内容", "条目写回恢复 N： 前缀");
  check(formatWorklogItem(e) === "编写方案", "无工时条目写回不加前缀");
  check(formatWorklogItem({ hours: 4, content: "" }) === "4：", "仅工时条目写回 4：");
}

console.log("\n工时记录：写回与保真");

{
  const info = parseWorklogNote(FIXTURE);
  const out = replaceWorklogTable(FIXTURE, info.days);
  const info2 = parseWorklogNote(out);
  check(info2.hasTable && JSON.stringify(stripMeta(info2.days)) === JSON.stringify(stripMeta(info.days)), "未修改数据往返后解析结果一致");
  check(info2.before.join("\n") === info.before.join("\n"), "表前内容（标题/标签）原样保留", JSON.stringify(info2.before));
  check(info2.after.join("\n") === info.after.join("\n"), "表后说明段落原样保留", JSON.stringify(info2.after));
  check(out.endsWith("\n"), "结尾换行保留");
  check(/\|\s*12\.10\s*\|\s*8\s*\|\s*4：国寿：<br>1\. 熟悉开发环境<br>2\. nginx配置\s*\|/.test(out), "写回保留 12.10 的 N： 前缀与 <br>", out.slice(0, 600));

  // 编辑：12.9 工时 6→7、内容改；新增一天 12.22（两条）；删除 12.8
  const edited = stripMeta(info.days).filter((d) => d.date !== "12.8");
  const d9 = edited.find((d) => d.date === "12.9");
  d9.hours = 7;
  d9.items = [{ hours: 7, content: "编写技术方案<br>补充说明" }];
  edited.push({
    date: "12.22",
    hours: 8,
    items: [
      { hours: 4, content: "A<br>B" },
      { hours: null, content: "C" },
    ],
  });
  const out2 = replaceWorklogTable(FIXTURE, edited);
  const info3 = parseWorklogNote(out2);
  check(info3.days.length === 4, "删 1 天加 1 天 → 4 天", String(info3.days.length));
  check(!info3.days.some((d) => d.date === "12.8"), "12.8 已删除");
  const nd9 = info3.days.find((d) => d.date === "12.9");
  check(nd9.hours === 7 && nd9.items[0].hours === 7 && nd9.items[0].content === "编写技术方案<br>补充说明", "12.9 编辑写回（含新增 N： 前缀）", JSON.stringify(nd9));
  const n22 = info3.days.find((d) => d.date === "12.22");
  check(n22.hours === 8 && n22.items.length === 2 && n22.items[0].hours === 4 && n22.items[1].hours === null && n22.items[1].content === "C", "新增 12.22 两条条目正确", JSON.stringify(n22));

  // 竖线转义
  const pipeDays = [{ date: "12.23", hours: 1, items: [{ hours: 1, content: "A|B" }] }];
  const pipeText = replaceWorklogTable("# 工时记录\n", pipeDays);
  check(pipeText.includes("A\\|B"), "单元格里的竖线写回时转义为 \\|", pipeText);
  check(parseWorklogNote(pipeText).days[0].items[0].content === "A|B", "转义竖线读回原样");

  // CRLF 保真
  const crlf = FIXTURE.replace(/\n/g, "\r\n");
  const crlfInfo = parseWorklogNote(crlf);
  check(crlfInfo.eol === "\r\n", "CRLF 笔记识别 eol");
  const crlfOut = replaceWorklogTable(crlf, crlfInfo.days);
  check(crlfOut.includes("\r\n") && !crlfOut.replace(/\r\n/g, "").includes("\n"), "写回保持 CRLF（无裸 LF）");
  check(stripMeta(parseWorklogNote(crlfOut).days).length === crlfInfo.days.length, "CRLF 写回可再解析");

  // 没有表格的笔记：追加表格并保留原文
  const plain = "# 工时记录\n\n随手写的一段说明。\n";
  const added = replaceWorklogTable(plain, [{ date: "12.24", hours: 2, items: [{ hours: 2, content: "初建表格" }] }]);
  check(added.includes("随手写的一段说明。"), "无表笔记追加时保留原内容");
  const addedInfo = parseWorklogNote(added);
  check(addedInfo.hasTable && addedInfo.days.length === 1 && addedInfo.days[0].date === "12.24", "无表笔记追加后解析到新数据", JSON.stringify(addedInfo.days));

  // 新建模板
  const created = createWorklogNote();
  const createdInfo = parseWorklogNote(created);
  check(createdInfo.hasTable && createdInfo.days.length === 0, "新建模板包含空表格");
  check(created.startsWith("# 工时记录"), "新建模板带标题");
}

console.log("\n工时记录：日期与排序");

{
  check(JSON.stringify(parseWorklogDateLabel("12.10")) === JSON.stringify({ month: 12, day: 10 }), "解析 12.10");
  check(JSON.stringify(parseWorklogDateLabel("1-5")) === JSON.stringify({ month: 1, day: 5 }), "解析 1-5");
  check(parseWorklogDateLabel("13.40") === null, "非法月日返回 null");
  check(parseWorklogDateLabel("今天") === null, "非数字日期返回 null");
  check(worklogSortKey("12.9") === 1209 && worklogSortKey("12.10") === 1210, "排序键 12.9 < 12.10");
  check(todayWorklogLabel(new Date(2026, 11, 21)) === "12.21", "todayWorklogLabel = 12.21");
  check(worklogWeekday("12.21", new Date(2026, 11, 21)) === "周一", "2026-12-21 是周一", worklogWeekday("12.21", new Date(2026, 11, 21)));
  check(worklogWeekday("12.8", new Date(2026, 11, 21)) === "周二", "2026-12-08 是周二", worklogWeekday("12.8", new Date(2026, 11, 21)));

  const days = [
    { date: "12.8", hours: 1, items: [] },
    { date: "坏日期", hours: 1, items: [] },
    { date: "12.21", hours: 1, items: [] },
    { date: "12.10", hours: 1, items: [] },
  ];
  check(sortWorklogDays(days, "newest").map((d) => d.date).join(",") === "12.21,12.10,12.8,坏日期", "最新在前（坏日期殿后）", sortWorklogDays(days, "newest").map((d) => d.date).join(","));
  check(sortWorklogDays(days, "oldest").map((d) => d.date).join(",") === "12.8,12.10,12.21,坏日期", "最早在前", sortWorklogDays(days, "oldest").map((d) => d.date).join(","));
  check(days[0].date === "12.8", "排序不改原数组");
}

console.log("\n工时记录：文本换算");

{
  check(worklogContentToLines("a<br>b<BR/>c<BR />d") === "a\nb\nc\nd", "<br>/<BR/>/<BR /> 都转成换行");
  check(worklogLinesToContent("a\nb\r\nc") === "a<br>b<br>c", "多行转回 <br>");
  check(worklogContentToLines(worklogLinesToContent("行1\n行2")) === "行1\n行2", "换行换算往返");
  check(buildWorklogTableLines([]).length === 2, "空表格生成表头+分隔行");
}

console.log("\n工时记录：标签（0.40.11）");

{
  check(
    JSON.stringify(worklogTagsOfContent("国寿：<br>1. 熟悉环境 #海亮 #国寿")) ===
      JSON.stringify(["海亮", "国寿"]),
    "提取正文里的 #标签（按出现顺序去重）",
    JSON.stringify(worklogTagsOfContent("国寿：<br>1. 熟悉环境 #海亮 #国寿")),
  );
  check(
    JSON.stringify(worklogTagsOfContent("4：国寿：<br>#海亮 学习")) === JSON.stringify(["海亮"]),
    "<br> 后行首的 #标签 也算（按行扫描）",
  );
  check(
    worklogTagsOfContent("国寿：#海亮").length === 0,
    "紧贴非空白的 # 不算标签（与笔记标签规则一致）",
  );
  check(normalizeWorklogTag("#海亮 ") === "海亮", "normalizeWorklogTag 去 # 与空白");
  check(normalizeWorklogTag("a b") === null, "normalizeWorklogTag 拒绝空格");
  check(normalizeWorklogTag("127736") === "127736", "正常数字标签允许（同 tags 口径）");

  const composed = composeWorklogContent("国寿：<br>1. 熟悉环境", ["海亮", "#国寿", "海亮"]);
  check(
    composed === "国寿：<br>1. 熟悉环境 #海亮 #国寿",
    "composeWorklogContent：去重规范化并追加到正文末尾",
    composed,
  );
  check(
    JSON.stringify(worklogTagsOfContent(composed)) === JSON.stringify(["海亮", "国寿"]),
    "compose → 提取 往返",
  );
  check(
    stripWorklogTags("国寿：<br>1. 熟悉环境 #海亮 #国寿") === "国寿：<br>1. 熟悉环境",
    "stripWorklogTags 剥掉标签保留内容与 <br>",
    stripWorklogTags("国寿：<br>1. 熟悉环境 #海亮 #国寿"),
  );
  check(
    worklogItemText({ hours: 4, content: "国寿：<br>1. x #海亮" }) === "国寿：<br>1. x",
    "worklogItemText 显示文本不带标签",
  );
  check(
    worklogItemText({ hours: 4, content: "没有标签的内容" }) === "没有标签的内容",
    "无标签条目原样返回",
  );
  check(
    composeWorklogContent("", ["海亮"]) === "#海亮" && composeWorklogContent("纯内容", []) === "纯内容",
    "标签-only / 纯内容两种极端",
  );

  const taggedDay = {
    date: "12.22",
    hours: 6,
    items: [
      { hours: 4, content: composeWorklogContent("国寿：<br>1. x", ["海亮", "国寿"]) },
      { hours: 2, content: composeWorklogContent("学习", ["学习", "海亮"]) },
    ],
  };
  check(
    JSON.stringify(worklogDayTags(taggedDay)) === JSON.stringify(["海亮", "国寿", "学习"]),
    "worklogDayTags 跨条目去重合并",
    JSON.stringify(worklogDayTags(taggedDay)),
  );
  check(
    worklogSearchText(taggedDay).includes("海亮") && worklogSearchText(taggedDay).includes("国寿"),
    "搜索文本包含标签名",
  );

  const table = buildWorklogTableLines([taggedDay]);
  const parsedBack = parseWorklogNote(replaceWorklogTable("", [taggedDay])).days[0];
  check(parsedBack.items.length === 2, "带标签的表格写回→解析条目数一致");
  check(
    JSON.stringify(worklogDayTags(parsedBack)) === JSON.stringify(["海亮", "国寿", "学习"]),
    "带标签的表格写回→解析后标签保持一致",
    JSON.stringify(worklogDayTags(parsedBack)),
  );
  check(
    parsedBack.items[0].content === "国寿：<br>1. x #海亮 #国寿",
    "标签随表格内容单元格落盘（Obsidian 兼容）",
    parsedBack.items[0].content,
  );
  check(table.length === 4, "表头+分隔+2 数据行", String(table.length));

  // 只有标签没有正文的条目也能显示 / 写回
  const tagOnly = parseWorklogNote(replaceWorklogTable("", [
    { date: "12.23", hours: 1, items: [{ hours: 1, content: composeWorklogContent("", ["海亮"]) }] },
  ])).days[0];
  check(
    tagOnly.items[0].content === "#海亮" && worklogItemText(tagOnly.items[0]) === "",
    "标签-only 条目：正文为空、标签保留",
    JSON.stringify(tagOnly.items[0]),
  );

  // ---- 工时报表（0.40.19，12-25 需求「工时记录页添加报表选项」）----
  // 12.20：海亮 4 + (国寿/海亮 均分 4 → 2+2) + 未分类 2 = 10h；
  // 12.21：两条无前缀条目按当天合计 6 与已知 2 的差额均摊 = 各 2h（海亮 2 + 学习 2）。
  // 合计：海亮 4+2+2+2 = 10、国寿 2、学习 2、未分类 2（总 16h / 6 条目）。
  const repDays = [
    {
      date: "12.20",
      hours: 10,
      items: [
        { hours: 4, content: composeWorklogContent("开发", ["海亮"]) },
        { hours: 4, content: composeWorklogContent("联调", ["国寿", "海亮"]) },
        { hours: 2, content: composeWorklogContent("自习", []) },
      ],
    },
    {
      date: "12.21",
      hours: 6,
      items: [
        { hours: null, content: composeWorklogContent("写文档", ["海亮"]) },
        { hours: 2, content: composeWorklogContent("评审", ["海亮"]) },
        { hours: null, content: composeWorklogContent("杂项", ["学习"]) },
      ],
    },
  ];
  const rep = buildWorklogReport(repDays);
  check(
    rep.entries.length === 4 && Math.abs(rep.totalHours - 16) < 1e-9 && rep.totalItems === 6,
    "报表：4 类 / 总工时 16h / 6 条目",
    JSON.stringify(rep),
  );
  const hail = rep.entries.find((e) => e.tag === "海亮");
  const guo = rep.entries.find((e) => e.tag === "国寿");
  const xue = rep.entries.find((e) => e.tag === "学习");
  check(
    rep.entries[0]?.tag === "海亮" && Math.abs((hail?.hours ?? 0) - 10) < 1e-9 && hail?.items === 4,
    "报表：多标签均分 + 无前缀按当天合计分摊 → 海亮 10h 排第一（4 条）",
    JSON.stringify(rep.entries),
  );
  check(
    Math.abs((guo?.hours ?? 0) - 2) < 1e-9 && Math.abs((xue?.hours ?? 0) - 2) < 1e-9,
    "报表：多标签条目均分给每个标签（国寿 2h / 学习 2h）",
    JSON.stringify({ guo, xue }),
  );
  const repLast = rep.entries[rep.entries.length - 1];
  check(
    repLast.tag === null && Math.abs(repLast.hours - 2) < 1e-9 && repLast.items === 1,
    "报表：未分类（无标签条目）殿后",
    JSON.stringify(repLast),
  );
  check(
    Math.abs(rep.entries.reduce((sum, entry) => sum + entry.ratio, 0) - 1) < 1e-9 &&
      Math.abs((hail?.ratio ?? 0) - 0.625) < 1e-9,
    "报表：占比之和 = 1（海亮 62.5%）",
    JSON.stringify(rep.entries.map((e) => e.ratio)),
  );
  check(
    formatPercent(0.625) === "62.5%" &&
      formatPercent(0.5) === "50%" &&
      formatPercent(1 / 3) === "33.3%" &&
      formatPercent(0) === "0%" &&
      formatPercent(1) === "100%",
    "formatPercent 百分比文案（一位小数，整数不带 .0）",
    [formatPercent(0.625), formatPercent(0.5), formatPercent(1 / 3), formatPercent(0), formatPercent(1)].join(","),
  );
  // 只有当天合计、没有条目的天 → 整笔计入未分类
  const withDayOnly = buildWorklogReport([
    ...repDays,
    { date: "12.22", hours: 3, items: [] },
  ]);
  const dayOnlyLast = withDayOnly.entries[withDayOnly.entries.length - 1];
  check(
    Math.abs(withDayOnly.totalHours - 19) < 1e-9 &&
      dayOnlyLast.tag === null &&
      Math.abs(dayOnlyLast.hours - 5) < 1e-9,
    "报表：只有当天合计的天整笔计入未分类（2+3=5h）",
    JSON.stringify({ total: withDayOnly.totalHours, last: dayOnlyLast }),
  );
  const emptyRep = buildWorklogReport([]);
  check(
    emptyRep.entries.length === 0 && emptyRep.totalHours === 0 && emptyRep.totalItems === 0,
    "报表：无数据返回空条目",
    JSON.stringify(emptyRep),
  );

  // ---- 多维报表（0.40.20：图表化 / 页面内展示）----
  const tl = buildWorklogTimeline(repDays);
  check(
    tl.length === 2 && tl[0].date === "12.20" && tl[1].date === "12.21",
    "timeline：按日期升序 2 天",
    JSON.stringify(tl.map((d) => d.date)),
  );
  check(
    tl[0].hours === 10 &&
      tl[0].segments.length === 3 &&
      tl[0].segments[0].tag === "海亮" &&
      Math.abs(tl[0].segments[0].hours - 6) < 1e-9 &&
      Math.abs(tl[0].segments[1].hours - 2) < 1e-9 &&
      tl[0].segments[2].tag === null &&
      Math.abs(tl[0].segments[2].hours - 2) < 1e-9,
    "timeline：12.20 三段 海亮 6h / 2h / 未分类 2h（多标签均分，未分类殿后）",
    JSON.stringify(tl[0]),
  );
  check(
    tl[1].segments.length === 2 &&
      tl[1].segments[0].tag === "海亮" &&
      Math.abs(tl[1].segments[0].hours - 4) < 1e-9 &&
      tl[1].segments[1].tag === "学习" &&
      Math.abs(tl[1].segments[1].hours - 2) < 1e-9,
    "timeline：12.21 无前缀条目按当天合计分摊 → 海亮 4h / 学习 2h",
    JSON.stringify(tl[1]),
  );
  const tlDayOnly = buildWorklogTimeline([{ date: "12.22", hours: 3, items: [] }]);
  check(
    tlDayOnly.length === 1 &&
      tlDayOnly[0].hours === 3 &&
      tlDayOnly[0].segments.length === 1 &&
      tlDayOnly[0].segments[0].tag === null,
    "timeline：只有当天合计的天 = 未分类单段",
    JSON.stringify(tlDayOnly),
  );
  const rank = buildWorklogItemRanks(repDays, 5);
  check(
    rank.length === 5 &&
      rank[0].text === "开发" &&
      rank[0].hours === 4 &&
      rank[0].tags[0] === "海亮" &&
      rank[1].text === "联调" &&
      rank[1].hours === 4,
    "ranks：Top5 按工时降序（开发/联调 4h 并列在前）",
    JSON.stringify(rank.map((r) => `${r.text}:${r.hours}`)),
  );
  check(
    rank[2].text === "自习" &&
      rank[3].text === "写文档" &&
      rank[4].text === "评审" &&
      rank.every((r) => !r.text.includes("#")),
    "ranks：2h 组按日期升序（12.20 自习在前），摘要已剥标签",
    JSON.stringify(rank.map((r) => `${r.date}:${r.text}`)),
  );
  const rankAll = buildWorklogItemRanks(repDays, 10);
  check(
    rankAll.length === 6 && rankAll[5].text === "杂项",
    "ranks：放宽 limit 后 6 条全部（含末位杂项）",
    JSON.stringify(rankAll.map((r) => r.text)),
  );
  const wd = buildWorklogWeekdayStats(repDays, new Date(2026, 11, 26));
  const wdIdx = (month, day) => (new Date(2026, month - 1, day).getDay() + 6) % 7;
  const idx20 = wdIdx(12, 20);
  const idx21 = wdIdx(12, 21);
  check(
    wd.length === 7 &&
      wd[0].label === "周一" &&
      wd[6].label === "周日" &&
      Math.abs(wd[idx20].hours - 10) < 1e-9 &&
      Math.abs(wd[idx21].hours - 6) < 1e-9 &&
      Math.abs(wd.reduce((sum, stat) => sum + stat.hours, 0) - 16) < 1e-9,
    "weekday：周一..周日 7 项，12.20/12.21 工时落到对应星期（合计 16h）",
    JSON.stringify(wd),
  );
}

console.log(failures === 0 ? "\n工时记录纯逻辑验证通过 ✓" : `\n失败 ${failures} 项`);
process.exitCode = failures === 0 ? 0 : 1;
