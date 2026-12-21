// 纯逻辑测试（0.40.7）：桌面三栏响应式宽度分配。
//
// 背景：用户 12-21 反馈「响应式布局发现右边栏内容被截断了」——左右栏偏好宽度
// （可拖到 560）+ 两侧 40px 外缘图标条在窄窗口下超过视口，编辑区被压成 0 后
// 整窗向右溢出，右栏与右侧图标条被窗口裁掉。
//
// 断言 fitSidebarLayout / dragSidebarLayout：
//   · 宽窗保持偏好；窄窗收缩到刚好不溢出、编辑区优先保留 220、面板地板 220；
//   · 偏好不变（窗口恢复变宽立即还原）；
//   · 拖拽按拖动前实际宽度起算、1:1 跟随，另一侧可让到地板；
//   · 随机扫描：任意视口/偏好下两栏 + 图标条 + 编辑区 = 视口（不溢出）。

import {
  RESPONSIVE_EDITOR_MIN,
  RESPONSIVE_PANEL_FLOOR,
  SIDEBAR_STRIP_WIDTH,
  dragSidebarLayout,
  fitSidebarLayout,
} from "../src/lib/sidebarLayout.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const summary = (l) => `${l.left}/${l.right} (editor ${l.editor})`;

console.log("侧栏响应式：宽窗口保持偏好");

{
  const l = fitSidebarLayout({
    viewport: 1100,
    leftPref: 272,
    rightPref: 272,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left === 272 && l.right === 272, "默认窗口 1100：左右 272/272 不变", summary(l));
  check(l.editor === 1100 - 80 - 544, "编辑区 = 视口 − 两侧图标条 − 两栏", summary(l));

  const wide = fitSidebarLayout({
    viewport: 1600,
    leftPref: 560,
    rightPref: 480,
    leftOpen: true,
    rightOpen: true,
  });
  check(wide.left === 560 && wide.right === 480, "宽窗保留拖出来的大偏好（560/480）", summary(wide));
}

console.log("\n侧栏响应式：窄窗口收缩不溢出");

{
  // 用户截图场景：766 CSS 宽的窗口（125% 缩放下的 958px 截图），左栏拖到 479、右栏 272
  const l = fitSidebarLayout({
    viewport: 766,
    leftPref: 479,
    rightPref: 272,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left + l.right + 80 + l.editor === 766, "766 视口：两栏+图标条+编辑区恰好 766，不溢出", summary(l));
  check(l.right >= RESPONSIVE_PANEL_FLOOR, "右栏不低于地板（日历内容完整显示）", summary(l));
  check(l.left >= RESPONSIVE_PANEL_FLOOR && l.left < 479, "偏大的左栏被收缩到视口内", summary(l));
  check(l.editor >= RESPONSIVE_EDITOR_MIN, "编辑区仍保留 ≥220", summary(l));
  check(l.left === 246 && l.right === 220, "766 视口：左 246 / 右 220（右栏钉地板、左栏吃剩余）", summary(l));
}

{
  const l = fitSidebarLayout({
    viewport: 820,
    leftPref: 272,
    rightPref: 272,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left === 260 && l.right === 260 && l.editor === 220, "820 视口：等比收缩 260/260，编辑区 220", summary(l));
}

{
  // 最小窗口 720：两个面板地板（440）优先于编辑区 220（编辑区让到 200）
  const l = fitSidebarLayout({
    viewport: 720,
    leftPref: 560,
    rightPref: 560,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left === 220 && l.right === 220, "720 视口：两侧都钉地板 220", summary(l));
  check(l.editor === 720 - 80 - 440, "720 视口：编辑区让到 200，总宽仍 = 720", summary(l));
}

{
  const l = fitSidebarLayout({
    viewport: 766,
    leftPref: 220,
    rightPref: 560,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left === 220 && l.right === 246, "右侧偏好过大时对称：左 220 / 右 246", summary(l));
}

console.log("\n侧栏响应式：收起与单栏");

{
  const bothClosed = fitSidebarLayout({
    viewport: 766,
    leftPref: 479,
    rightPref: 272,
    leftOpen: false,
    rightOpen: false,
  });
  check(bothClosed.left === 0 && bothClosed.right === 0, "两栏都收起：宽度 0", summary(bothClosed));
  check(bothClosed.editor === 766 - 80, "两栏都收起：编辑区吃满（除图标条）", summary(bothClosed));

  const onlyLeft = fitSidebarLayout({
    viewport: 720,
    leftPref: 560,
    rightPref: 272,
    leftOpen: true,
    rightOpen: false,
  });
  check(onlyLeft.left === 420 && onlyLeft.right === 0, "仅左栏打开：720 视口左栏收缩到 420", summary(onlyLeft));
  check(onlyLeft.editor === 220, "仅左栏打开：编辑区仍保留 220", summary(onlyLeft));

  const onlyRight = fitSidebarLayout({
    viewport: 766,
    leftPref: 479,
    rightPref: 560,
    leftOpen: false,
    rightOpen: true,
  });
  check(onlyRight.left === 0 && onlyRight.right === 466, "仅右栏打开：右栏上限 = 766−80−220", summary(onlyRight));

  const narrowSingle = fitSidebarLayout({
    viewport: 400,
    leftPref: 479,
    rightPref: 272,
    leftOpen: true,
    rightOpen: false,
  });
  check(narrowSingle.left === 220 && narrowSingle.editor === 100, "极窄 400（仅左栏）：地板 220 优先，编辑区 100", summary(narrowSingle));
}

console.log("\n侧栏响应式：拖拽");

{
  const start = fitSidebarLayout({
    viewport: 1400,
    leftPref: 272,
    rightPref: 272,
    leftOpen: true,
    rightOpen: true,
  });
  const wider = dragSidebarLayout({
    side: "left",
    delta: 100,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 1400,
  });
  check(wider.left === 372 && wider.right === 272, "宽窗拖左栏 +100：右栏不动", summary(wider));

  const maxed = dragSidebarLayout({
    side: "left",
    delta: 1000,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 1400,
  });
  check(maxed.left === 560 && maxed.right === 272, "拖左栏封顶 560", summary(maxed));

  const minned = dragSidebarLayout({
    side: "left",
    delta: -1000,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 1400,
  });
  check(minned.left === 220 && minned.right === 272, "拖左栏下限 220", summary(minned));

  const rightWider = dragSidebarLayout({
    side: "right",
    delta: 100,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 1400,
  });
  check(rightWider.left === 272 && rightWider.right === 372, "宽窗拖右栏 +100（向左）：左栏不动", summary(rightWider));
}

{
  // 窄窗口 766：fit 结果 246/220。拖动以「实际宽度」起算
  const start = fitSidebarLayout({
    viewport: 766,
    leftPref: 479,
    rightPref: 272,
    leftOpen: true,
    rightOpen: true,
  });
  const shrinkLeft = dragSidebarLayout({
    side: "left",
    delta: -10,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 766,
  });
  check(shrinkLeft.left === 236 && shrinkLeft.right === 220, "窄窗拖左栏收窄 10px：左 236、右不动", summary(shrinkLeft));

  const growLeft = dragSidebarLayout({
    side: "left",
    delta: 100,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 766,
  });
  check(growLeft.left === 246 && growLeft.right === 220, "窄窗拖左栏继续变宽：上限 = 预算−右栏地板（246）", summary(growLeft));

  const growRight = dragSidebarLayout({
    side: "right",
    delta: 100,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 766,
  });
  check(growRight.left === 220 && growRight.right === 246, "窄窗拖右栏变宽：左栏让到地板 220，右栏 246", summary(growRight));

  const shrinkRight = dragSidebarLayout({
    side: "right",
    delta: -50,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 766,
  });
  check(shrinkRight.left === 246 && shrinkRight.right === 220, "窄窗右栏已在地板：继续收窄无变化", summary(shrinkRight));

  const zeroDelta = dragSidebarLayout({
    side: "left",
    delta: 0,
    start,
    leftOpen: true,
    rightOpen: true,
    viewport: 766,
  });
  check(zeroDelta.left === start.left && zeroDelta.right === start.right, "原地点击（delta 0）布局不变", summary(zeroDelta));
}

{
  const start = fitSidebarLayout({
    viewport: 766,
    leftPref: 479,
    rightPref: 272,
    leftOpen: true,
    rightOpen: false,
  });
  const grow = dragSidebarLayout({
    side: "left",
    delta: 100,
    start,
    leftOpen: true,
    rightOpen: false,
    viewport: 766,
  });
  check(grow.left === 466 && grow.right === 0, "右栏收起时拖左栏：可到 466（−图标条−编辑区 220）", summary(grow));

  const shrink = dragSidebarLayout({
    side: "left",
    delta: -100,
    start,
    leftOpen: true,
    rightOpen: false,
    viewport: 766,
  });
  check(shrink.left === 366 && shrink.right === 0, "右栏收起时拖左栏收窄 100px", summary(shrink));
}

console.log("\n侧栏响应式：偏好不变量与随机扫描");

{
  // 随机扫描：任何视口/偏好下都不溢出，打开的面板不低于地板（视口足够时）
  let seed = 20261221;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  let bad = null;
  for (let i = 0; i < 500; i += 1) {
    const viewport = 360 + Math.floor(rnd() * 1500);
    const leftPref = 220 + Math.floor(rnd() * 341);
    const rightPref = 220 + Math.floor(rnd() * 341);
    const leftOpen = rnd() > 0.25;
    const rightOpen = rnd() > 0.25;
    const l = fitSidebarLayout({ viewport, leftPref, rightPref, leftOpen, rightOpen });
    const used = l.left + l.right + SIDEBAR_STRIP_WIDTH * 2 + l.editor;
    const openCount = (leftOpen ? 1 : 0) + (rightOpen ? 1 : 0);
    if (used !== viewport) {
      bad = { type: "flow", viewport, leftPref, rightPref, leftOpen, rightOpen, l, used };
      break;
    }
    if (leftOpen && l.left < RESPONSIVE_PANEL_FLOOR && viewport >= 80 + openCount * RESPONSIVE_PANEL_FLOOR) {
      bad = { type: "left floor", viewport, leftPref, rightPref, leftOpen, rightOpen, l };
      break;
    }
    if (rightOpen && l.right < RESPONSIVE_PANEL_FLOOR && viewport >= 80 + openCount * RESPONSIVE_PANEL_FLOOR) {
      bad = { type: "right floor", viewport, leftPref, rightPref, leftOpen, rightOpen, l };
      break;
    }
    if (!leftOpen && l.left !== 0) {
      bad = { type: "closed left", l };
      break;
    }
    if (!rightOpen && l.right !== 0) {
      bad = { type: "closed right", l };
      break;
    }
    // 拖拽随机扫描：同样不溢出、不低于地板
    const side = rnd() > 0.5 ? "left" : "right";
    const delta = Math.floor((rnd() - 0.5) * 1000);
    const d = dragSidebarLayout({
      side,
      delta,
      start: l,
      leftOpen,
      rightOpen,
      viewport,
      maxPref: 560,
    });
    const dUsed = d.left + d.right + SIDEBAR_STRIP_WIDTH * 2 + d.editor;
    if (dUsed !== viewport || (leftOpen && d.left < RESPONSIVE_PANEL_FLOOR && viewport >= 80 + openCount * RESPONSIVE_PANEL_FLOOR) || (rightOpen && d.right < RESPONSIVE_PANEL_FLOOR && viewport >= 80 + openCount * RESPONSIVE_PANEL_FLOOR)) {
      bad = { type: "drag", viewport, leftPref, rightPref, leftOpen, rightOpen, side, delta, l, d, dUsed };
      break;
    }
  }
  check(bad === null, "500 组随机视口/偏好/拖拽：总宽恰等于视口、不溢出、面板不低于地板", bad ? JSON.stringify(bad) : "");
}

{
  // 非法数值兜底
  const l = fitSidebarLayout({
    viewport: 1000,
    leftPref: Number.NaN,
    rightPref: -50,
    leftOpen: true,
    rightOpen: true,
  });
  check(l.left === 220 && l.right === 220, "NaN / 负数偏好回落到地板 220", summary(l));
}

console.log(failures === 0 ? "\n侧栏响应式布局验证通过 ✓" : `\n失败 ${failures} 项`);
process.exitCode = failures === 0 ? 0 : 1;
