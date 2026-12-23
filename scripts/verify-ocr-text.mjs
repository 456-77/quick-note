// 纯逻辑验收（0.40.12）：OCR 识别结果的中文空格清理（12-23 反馈「识别图片时，
// 发现识别的中文之间会有空格」）。
//
// 运行：node --experimental-strip-types --no-warnings scripts/verify-ocr-text.mjs

import { normalizeOcrText } from "../src/lib/ocrText.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const eq = (actual, expected, label) =>
  check(actual === expected, label, `实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`);

// 1) 典型 WinRT 中文输出：单字间空格全部去掉
eq(
  normalizeOcrText("您 的 刷 以 机 已 经 运 行 1 天 ， 议 重 启 以 提 升 性 能 。"),
  "您的刷以机已经运行1天，议重启以提升性能。",
  "中文单字间空格去掉（含数字前后与标点前后）",
);

// 2) 中英混排：英文单词间空格保留、中英之间空格保留
eq(
  normalizeOcrText("打 开 Chrome 浏 览 器 访 问 https://example.com"),
  "打开 Chrome 浏览器访问 https://example.com",
  "中英混排：中文合并、英文之间与中英之间保留空格",
);

// 3) 英文/代码文本原样保留
eq(
  normalizeOcrText("SELECT * FROM users WHERE id = 1"),
  "SELECT * FROM users WHERE id = 1",
  "纯英文/数字文本不误删空格",
);

// 4) 中文与数字相邻（OCR 常把数字拆成独立词）
eq(
  normalizeOcrText("运 行 10 天 后 重 启 ， 耗 时 2 小 时"),
  "运行10天后重启，耗时2小时",
  "中文与数字之间的空格去掉",
);

// 5) 多行与行尾空格保留换行
eq(
  normalizeOcrText("第 一 行   \n第 二 行 OK \nHello World"),
  "第一行\n第二行 OK\nHello World",
  "换行保留、行尾空格去掉",
);

// 6) 中文标点（全角括号/冒号/顿号/引号/省略号）贴合无空格
eq(
  normalizeOcrText("识 别 结 果 ： （ 框 内 可 能 没 有 文 本 ） “ 好 ” 、 完 了 …"),
  "识别结果：（框内可能没有文本）“好”、完了…",
  "中文标点两侧空格去掉",
);

// 7) 多个连续空格 / Tab 一起处理
eq(
  normalizeOcrText("中   文\t测试"),
  "中文测试",
  "连续空格与 Tab 在中文字间被去掉",
);

// 8) 空串与纯空格不炸
eq(normalizeOcrText(""), "", "空串原样返回");
eq(normalizeOcrText("   "), "   ", "纯空格原样返回（行尾规则不命中换行外内容）");

// 9) 全角空格（OCR 偶尔输出）也按空白处理
eq(normalizeOcrText("中\u3000文"), "中文", "全角空格在中文之间去掉");

// 10) 中英混排但中文在前、英文单词独立成词：只合并中文
eq(
  normalizeOcrText("错 误 error code 403 返 回 空 body"),
  "错误 error code 403返回空 body",
  "中文短语合并、英文错误信息保持原样",
);

if (failures > 0) {
  console.log(`\n失败 ${failures} 项`);
  process.exit(1);
}
console.log("\n全部通过 ✓");
