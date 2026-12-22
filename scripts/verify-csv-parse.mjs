// CSV 预览解析的纯函数断言（12-17 用户反馈「添加对 csv 文件的预览支持」）。
//
// 用法：node --experimental-strip-types scripts/verify-csv-parse.mjs

import { csvToParsedSheet, decodeCsvBytes, parseCsvRows, updateCsvCellText } from "../src/lib/csvParse.ts";
import { fileKindOf, isOpenable, PREVIEW_EXTS } from "../src/lib/fileTypes.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};
const eq = (actual, expected, label) =>
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    label,
    `got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`,
  );

// --- parseCsvRows：基础与尾部空行
eq(parseCsvRows("a,b\n1,2\n"), [["a", "b"], ["1", "2"]], "简单两行 + 尾随换行不产生空行");
eq(parseCsvRows("a,b\r\n1,2\r\n"), [["a", "b"], ["1", "2"]], "CRLF 行结束");
eq(parseCsvRows("a,b\n\n1,2\n"), [["a", "b"], [""], ["1", "2"]], "中间空行保留");
eq(parseCsvRows("a,b\n1,2\n\n\n"), [["a", "b"], ["1", "2"]], "尾部纯空行丢弃");
eq(parseCsvRows(""), [], "空输入返回空数组");
eq(parseCsvRows("a,b,\n"), [["a", "b", ""]], "尾随空字段保留");

// --- 引号规则
eq(parseCsvRows('"a,b",c\n'), [["a,b", "c"]], "引号内的分隔符不切列");
eq(parseCsvRows('"he said ""hi""",x\n'), [['he said "hi"', "x"]], "双引号转义");
eq(parseCsvRows('"line1\nline2",x\n'), [["line1\nline2", "x"]], "引号内换行保留在字段");
eq(parseCsvRows('"a"\n"b"\n'), [["a"], ["b"]], "整字段引号");
eq(parseCsvRows('"",x\n'), [["", "x"]], "空引号字段");
eq(parseCsvRows('a"b,c\n'), [['a"b', "c"]], "非引号字段里的裸引号当普通字符");
eq(parseCsvRows('"a\r\nb",x\n'), [["a\r\nb", "x"]], "引号内 CRLF 原样保留");

// --- BOM 与分隔符自动识别
eq(parseCsvRows("\uFEFFa,b\n1,2\n"), [["a", "b"], ["1", "2"]], "UTF-8 BOM 去除");
eq(parseCsvRows("a;b;c\n1;2;3\n"), [["a", "b", "c"], ["1", "2", "3"]], "分号分隔自动识别");
eq(parseCsvRows("a\tb\tc\n1\t2\t3\n"), [["a", "b", "c"], ["1", "2", "3"]], "Tab 分隔自动识别");
eq(parseCsvRows('"a;b";c\n1;2\n'), [["a;b", "c"], ["1", "2"]], "引号内分号不参与分隔符判定");

// --- decodeCsvBytes：UTF-8 / BOM / GB18030 兜底
const enc = new TextEncoder();
const utf8 = enc.encode("名称,数量\n苹果,3\n");
check(decodeCsvBytes(utf8) === "名称,数量\n苹果,3\n", "UTF-8 解码");
check(
  decodeCsvBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("a,b")])) === "a,b",
  "UTF-8 BOM 剥离",
);
// "中文" 的 GBK/GB18030 字节：D6 D0 CE C4（非法 UTF-8 → 走 GB18030 兜底）
check(decodeCsvBytes(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])) === "中文", "GB18030 兜底解码");
check(
  decodeCsvBytes(new Uint8Array([0xff, 0xfe, ...enc.encode("x")].map((b) => b))) !== "",
  "UTF-16LE BOM 分支不抛错",
);

// --- csvToParsedSheet：与 xlsx 同口径
const sheet = csvToParsedSheet("id,name,remark\n1,苹果,\n2,香蕉,好\n", "水果");
check(sheet.name === "水果", "sheet 名沿用传入名");
check(sheet.rows.length === 3 && sheet.rows[0].length === 3, "行数与列数");
check(sheet.rows.every((r) => r.length === 3), "各行补空对齐到同宽");
check(sheet.totalRows === 3 && sheet.truncated === false, "totalRows 与 truncated");
check(sheet.headerRow === 0, "普通 CSV 表头行=0");
check(sheet.merges.length === 0 && sheet.startRow === 0 && sheet.startCol === 0, "merges/start 默认值");
// 稀疏横幅行 + 字段名行：沿用 detectHeaderRow
const twoHead = csvToParsedSheet("大标题,,,,\n字段A,字段B,字段C,字段D,字段E\n1,2,3,4,5\n", "双行头");
check(twoHead.headerRow === 1, "横幅 + 字段名两行头识别到第 2 行", `headerRow=${twoHead.headerRow}`);
// 超宽截断（> 80 列）
const wide = csvToParsedSheet(Array.from({ length: 120 }, (_, i) => `c${i}`).join(",") + "\n", "宽");
check(wide.rows[0].length === 80 && wide.truncated === true, "超 80 列截断并标 truncated");

// --- fileTypes 路由：CSV 走表格预览
check(PREVIEW_EXTS.has("csv"), "PREVIEW_EXTS 含 csv");
check(fileKindOf("report.csv") === "spreadsheet", "fileKindOf(csv) = spreadsheet");
check(fileKindOf("DATA.CSV") === "spreadsheet", "扩展名大小写不敏感");
check(isOpenable("report.csv") === true, "csv 可打开");

// --- updateCsvCellText（0.40.10 CSV 单元格编辑：保留分隔符/行尾/尾随换行，RFC4180 引号往返）
const csvSrc = "id,name,remark\r\n1,苹果,\r\n2,香蕉,好\r\n";
check(
  updateCsvCellText(csvSrc, 1, 1, "橘子") === "id,name,remark\r\n1,橘子,\r\n2,香蕉,好\r\n",
  "编辑单元格保留 CRLF 与尾随换行",
  JSON.stringify(updateCsvCellText(csvSrc, 1, 1, "橘子")),
);
eq(
  parseCsvRows(updateCsvCellText("a,b\n1,2\n", 1, 1, 'x,y"z\nw')),
  [["a", "b"], ["1", 'x,y"z\nw']],
  "编辑值含分隔符/引号/换行：引号转义往返",
);
check(updateCsvCellText(csvSrc, 0, 1, "name") === csvSrc, "值未变返回原字符串（不触发无谓写盘）");
check(
  updateCsvCellText("a;b\n1;2\n", 1, 1, "3;4") === 'a;b\n1;"3;4"\n',
  "分号分隔符保留 + 新值含分号加引号",
);
check(updateCsvCellText("a\tb\n1\t2\n", 1, 0, "3") === "a\tb\n3\t2\n", "Tab 分隔符保留");
check(updateCsvCellText("a,b\n1,2", 1, 1, "3") === "a,b\n1,3", "原文件无尾随换行则不补");
check(
  updateCsvCellText("a,b\n1,2\n", 2, 2, "z") === "a,b\n1,2\n,,z\n",
  "超出当前行/列时自动补齐",
);
// 整篇写回编辑不丢其余行
const longCsv = ["h1,h2", ...Array.from({ length: 30 }, (_, i) => `${i},v${i}`)].join("\n") + "\n";
const longEdited = updateCsvCellText(longCsv, 0, 0, "标题");
check(
  longEdited.split("\n").length === 32 &&
    longEdited.endsWith("29,v29\n") &&
    longEdited.startsWith("标题,h2\n"),
  "编辑表头不丢其余行",
);

console.log(failures === 0 ? "\nCSV 预览解析验证通过 ✓" : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
