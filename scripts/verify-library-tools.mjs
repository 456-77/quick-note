// 纯逻辑测试（0.40.11）：语句库关键字搜索 + 详情抽屉宽度夹取。
//
// 背景：用户 12-22 下午反馈「语句库进行搜索时，默认搜索表加实体，点击这个按钮
// 进行切换」「这个支持拖动修改宽度」「添加关键字搜索功能」「鼠标长按选中内容时，
// 不要打开右侧抽屉」。这里断言可纯函数化的部分（关键词匹配区间 / 命中循环 /
// 抽屉宽度夹取）；UI 交互在 GUI 冒烟/手测里验证。

import { keywordMatchRanges, stepKeywordHit } from "../src/lib/codeSearch.ts";
import { clampDrawerWidth } from "../src/lib/drawerWidth.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

console.log("语句库：语句内关键字搜索");

{
  const code = "CREATE TABLE `ids_task_itf` (\n  `task_id` bigint NOT NULL,\n  `task_result` varchar(30)\n);";
  const hits = keywordMatchRanges(code, "task");
  check(hits.length === 3, "忽略大小写找出全部 3 处 task", JSON.stringify(hits));
  check(
    hits.every((hit) => code.slice(hit.from, hit.to).toLowerCase() === "task"),
    "区间下标落在原文的 task 上",
  );
  check(hits[0].from === 18, "首处命中在 ids_task_itf（下标 18）", String(hits[0].from));

  const upper = keywordMatchRanges(code, "  TASK  ");
  check(upper.length === 3 && upper[0].from === hits[0].from, "查询首尾空白忽略 + 大小写不敏感");

  check(keywordMatchRanges(code, "").length === 0, "空查询无命中");
  check(keywordMatchRanges(code, "   ").length === 0, "纯空白查询无命中");
  check(keywordMatchRanges(code, "不存在").length === 0, "无匹配返回空数组");

  // 正则特殊字符按字面量匹配
  const special = "SELECT varchar(30) FROM t WHERE a = 'x(y)'";
  const specialHits = keywordMatchRanges(special, "(30)");
  check(
    specialHits.length === 1 && special.slice(specialHits[0].from, specialHits[0].to) === "(30)",
    "括号等正则特殊字符按字面量匹配",
    JSON.stringify(specialHits),
  );
  check(keywordMatchRanges("a.b aXb a.b", "a.b").length === 2, "点号按字面量匹配不误配任意字符");
  check(keywordMatchRanges("", "x").length === 0, "空代码无命中");

  // 不重叠：query 自身重复时按原文下标依次前进
  const overlap = keywordMatchRanges("aaaa", "aa");
  check(overlap.length === 2 && overlap[0].from === 0 && overlap[1].from === 2, "不重叠匹配", JSON.stringify(overlap));

  // 命中循环
  check(stepKeywordHit(0, 3, 1) === 1 && stepKeywordHit(2, 3, 1) === 0, "下一处循环（末→首）");
  check(stepKeywordHit(0, 3, -1) === 2, "上一处循环（首→末）");
  check(stepKeywordHit(-1, 3, 1) === 1 && stepKeywordHit(5, 3, 1) === 1, "越界下标规整后前进");
  check(stepKeywordHit(0, 0, 1) === 0, "无命中时稳定返回 0");
}

console.log("\n详情抽屉：宽度夹取");

{
  check(clampDrawerWidth(420, 320, 960, 1440) === 420, "正常宽度原样返回");
  check(clampDrawerWidth(200, 320, 960, 1440) === 320, "低于下限夹到 min");
  check(clampDrawerWidth(2000, 320, 960, 1440) === 960, "高于上限夹到 max");
  check(clampDrawerWidth(900, 320, 960, 800) === 740, "窄窗口上限 = 视口 - 60", String(clampDrawerWidth(900, 320, 960, 800)));
  check(clampDrawerWidth(900, 320, 960, 500) === 440, "更窄窗口跟着收缩", String(clampDrawerWidth(900, 320, 960, 500)));
  check(clampDrawerWidth(900, 320, 960, 300) === 320, "视口比 min+60 还小时保底 min", String(clampDrawerWidth(900, 320, 960, 300)));
  check(clampDrawerWidth(420.6, 320, 960, 1440) === 421, "四舍五入到整数像素");
  check(clampDrawerWidth(Number.NaN, 320, 960, 1440) === 320, "NaN 兜底 min");
}

console.log(failures === 0 ? "\n语句库工具纯逻辑验证通过 ✓" : `\n失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
