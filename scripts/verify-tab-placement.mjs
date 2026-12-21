// 纯逻辑测试（0.40.8）：左右功能栏摆放位置。
//
// 背景：用户 12-21 16:18 反馈「右键左右功能栏选项可以设置其摆放位置（放在
// 左边栏还是右边栏），点开后展示位置也要相应地变化」。

import {
  ALL_FEATURE_TABS,
  DEFAULT_TAB_SIDES,
  LEFT_ORIGIN_TABS,
  RIGHT_ORIGIN_TABS,
  TAB_LABELS,
  applyTabMove,
  canMoveTab,
  fallbackTabForSide,
  firstTabOnSide,
  isFeatureTabKey,
  isLeftOriginTab,
  isRightOriginTab,
  normalizeTabSides,
  tabsOnSide,
} from "../src/lib/tabPlacement.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

console.log("摆放位置：默认与归一化");

{
  check(DEFAULT_TAB_SIDES.files === "left" && DEFAULT_TAB_SIDES.ai === "right", "默认：知识库左、AI 右");
  check(tabsOnSide(DEFAULT_TAB_SIDES, "left").join(",") === LEFT_ORIGIN_TABS.join(","), "默认左栏 6 项顺序不变", tabsOnSide(DEFAULT_TAB_SIDES, "left").join(","));
  check(tabsOnSide(DEFAULT_TAB_SIDES, "right").join(",") === RIGHT_ORIGIN_TABS.join(","), "默认右栏 6 项顺序不变", tabsOnSide(DEFAULT_TAB_SIDES, "right").join(","));
  check(ALL_FEATURE_TABS.length === 12 && new Set(ALL_FEATURE_TABS).size === 12, "共 12 个功能项不重复");
  check(Object.keys(TAB_LABELS).length === 12 && TAB_LABELS.files === "知识库" && TAB_LABELS.daily === "日历", "标签文案齐全");
  check(isFeatureTabKey("ai") && !isFeatureTabKey("files2") && !isFeatureTabKey(null), "isFeatureTabKey 校验");
  check(isLeftOriginTab("tags") && !isLeftOriginTab("daily") && isRightOriginTab("terminal") && !isRightOriginTab("files"), "原始归属判断");

  const n1 = normalizeTabSides(undefined);
  check(JSON.stringify(n1) === JSON.stringify(DEFAULT_TAB_SIDES), "undefined 回落到默认");
  const n2 = normalizeTabSides({ ai: "left", unknown: "left", daily: "middle" });
  check(n2.ai === "left" && n2.daily === "right" && n2.files === "left", "部分覆盖保留、非法值忽略", JSON.stringify(n2));
  const allLeft = Object.fromEntries(ALL_FEATURE_TABS.map((k) => [k, "left"]));
  check(JSON.stringify(normalizeTabSides(allLeft)) === JSON.stringify(DEFAULT_TAB_SIDES), "把右栏搬空时回落默认（两侧至少各一项）");
  const allRight = Object.fromEntries(ALL_FEATURE_TABS.map((k) => [k, "right"]));
  check(JSON.stringify(normalizeTabSides(allRight)) === JSON.stringify(DEFAULT_TAB_SIDES), "把左栏搬空时回落默认");
}

console.log("\n摆放位置：移动/顺序/默认激活项");

{
  const moved = applyTabMove(DEFAULT_TAB_SIDES, "daily", "left");
  check(!!moved && moved.daily === "left", "日历移到左边栏");
  check(DEFAULT_TAB_SIDES.daily === "right", "applyTabMove 不修改原对象");
  check(tabsOnSide(moved, "left").join(",") === `${LEFT_ORIGIN_TABS.join(",")},daily`, "左栏顺序：原左栏项在前 + 移入项", tabsOnSide(moved, "left").join(","));
  check(tabsOnSide(moved, "right").join(",") === "outline,stats,vocab,ai,terminal", "右栏移除日历", tabsOnSide(moved, "right").join(","));
  check(applyTabMove(DEFAULT_TAB_SIDES, "daily", "right") === null && !canMoveTab(DEFAULT_TAB_SIDES, "daily", "right"), "已经在目标侧不能移");
  check(canMoveTab(DEFAULT_TAB_SIDES, "daily", "left"), "默认可以移到左边栏");

  // 搬空守卫：右侧只剩一项时不能移走
  let sides = { ...DEFAULT_TAB_SIDES };
  for (const key of ["daily", "outline", "stats", "vocab", "ai"]) {
    sides = applyTabMove(sides, key, "left");
  }
  check(tabsOnSide(sides, "right").join(",") === "terminal", "右侧只剩终端");
  check(!canMoveTab(sides, "terminal", "left") && applyTabMove(sides, "terminal", "left") === null, "最后一项不能移走（防止一侧空掉）");
  check(tabsOnSide(sides, "left").length === 11, "左侧此时 11 项");

  // 把知识库移到右侧
  const filesRight = applyTabMove(DEFAULT_TAB_SIDES, "files", "right");
  check(filesRight.files === "right" && tabsOnSide(filesRight, "right")[0] === "files", "知识库移到右边栏且排右侧首位（原左栏项在前）", tabsOnSide(filesRight, "right").join(","));
  check(tabsOnSide(filesRight, "left").join(",") === "favorites,working,drafts,recents,tags", "左侧移除知识库");

  // 默认激活项
  check(firstTabOnSide(DEFAULT_TAB_SIDES, "left", "files") === "files", "firstTabOnSide 优先默认项");
  check(firstTabOnSide(DEFAULT_TAB_SIDES, "right", "files") === "daily", "prefer 不在该侧时忽略");
  check(firstTabOnSide(filesRight, "left", "files") === "favorites", "知识库移走后左栏默认激活回落到收藏");
  check(firstTabOnSide(moved, "right", "daily") === "outline", "日历移走后右栏默认激活回落到目录");
  check(fallbackTabForSide("left") === "files" && fallbackTabForSide("right") === "daily", "兜底项");
}

console.log(failures === 0 ? "\n摆放位置纯逻辑验证通过 ✓" : `\n失败 ${failures} 项`);
process.exitCode = failures === 0 ? 0 : 1;
