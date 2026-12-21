// GUI 回归（0.40.7）：桌面响应式布局——窗口缩窄时右栏内容不再被截断。
//
// 背景（用户 12-21 反馈「响应式布局发现右边栏内容被截断了」+ 截图）：左栏拖到
// 479px、右栏 272px，窗口缩到 ~766 CSS px 时，左右栏 + 两侧 40px 图标条把编辑区
// 挤成 0 后继续向右溢出：日历/当天日记/待办被窗口右缘裁掉，右侧图标条整条看不见。
//
// 本脚本在桌面 gui-test 实例上复现同一组偏好（模拟 125% 缩放的 958 物理像素窗口
// = 766 CSS px）：
//   · 左栏收缩到 246、右栏 220、编辑区 220，全部落在视口内；右侧图标条完整可见；
//   · 日历网格/卡片/统计在 220 宽右栏内不横向溢出；
//   · 窗口拉宽回 1400 后偏好 479/272 原样恢复（响应式收缩不写坏偏好）；
//   · 拖右栏分界线 60px 后右栏 332、左侧偏好不变、localStorage 写回；
//   · 收起左栏后再缩到 766：右栏保持偏好 332（不被无谓压缩），编辑区吃剩余。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1221-sidebar-layout.mjs [port]

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9555");
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体`);
  process.exit(2);
}

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- 临时仓库

const work = join(tmpdir(), `qn-sidebarlayout-${Date.now()}`);
const vault = join(work, "vault-layout").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "笔记.md"), "# 响应式布局\n\n测试正文。\n", "utf8");
writeFileSync(join(vault, "2026-12-18 草稿.md"), "# 2026-12-18 草稿\n\n当天日记。\n", "utf8");
writeFileSync(join(vault, "2026-12-18 检查清单.md"), "# 2026-12-18 检查清单\n\n正文。\n", "utf8");

// 清理 gui-test 同步状态（测试实例不能连真实服务器；结束恢复）
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
for (const name of existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : []) {
  copyFileSync(join(appConfigDir, name), join(backupDir, name));
  rmSync(join(appConfigDir, name), { force: true });
}

const child = spawn(exe, [vault], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  },
  stdio: "ignore",
});

let ws = null;
let nextId = 1;
const cdp = (ws, method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const onMessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== id) return;
      ws.removeEventListener("message", onMessage);
      msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result);
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (ws, expression) => {
  const r = await cdp(ws, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (ws, expr, timeoutMs, pollMs = 250) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
};
process.on("exit", cleanup);

const setViewport = (width, height) =>
  cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });

/** 读取三栏与右栏日历的几何信息。 */
const measure = async () =>
  JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const vw = window.innerWidth;
        const r = (el) => (el ? el.getBoundingClientRect() : null);
        const left = document.querySelector('.sidebar-left');
        const right = document.querySelector('.sidebar-right');
        const editor = document.querySelector('.editor-pane');
        const stripL = document.querySelector('.side-strip-left');
        const stripR = document.querySelector('.side-strip-right');
        const calendar = document.querySelector('.calendar');
        const card = document.querySelector('.calendar .cal-card');
        const grid = document.querySelector('.cal-grid');
        const stats = document.querySelector('.cal-stats');
        const lr = r(left), rr = r(right), er = r(editor), slr = r(stripL), srr = r(stripR);
        const cr = r(card), gr = r(grid), car = r(calendar), str = r(stats);
        const gridCells = [...document.querySelectorAll('.cal-grid .cal-day, .cal-grid .cal-weekday')].map((el) => {
          const b = el.getBoundingClientRect();
          return { left: b.left, right: b.right, w: b.width };
        });
        const statChips = stats ? [...stats.children].map((el) => {
          const b = el.getBoundingClientRect();
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
        }) : [];
        return JSON.stringify({
          vw,
          bodyScrollW: document.body.scrollWidth,
          docScrollW: document.documentElement.scrollWidth,
          left: { w: lr?.width ?? 0, left: lr?.left ?? 0, right: lr?.right ?? 0 },
          right: { w: rr?.width ?? 0, left: rr?.left ?? 0, right: rr?.right ?? 0 },
          editor: { w: er?.width ?? 0, left: er?.left ?? 0, right: er?.right ?? 0 },
          stripL: slr ? { w: slr.width, left: slr.left, right: slr.right } : null,
          stripR: srr ? { w: srr.width, left: srr.left, right: srr.right } : null,
          stripRButtons: document.querySelectorAll('.side-strip-right .sidebar-tab').length,
          calendar: car ? { left: car.left, right: car.right, scrollW: calendar.scrollWidth, clientW: calendar.clientWidth } : null,
          card: cr ? { left: cr.left, right: cr.right, w: cr.width } : null,
          grid: gr ? { left: gr.left, right: gr.right, w: gr.width } : null,
          stats: str ? { left: str.left, right: str.right, w: str.width } : null,
          gridCells,
          statChips,
          leftVar: left?.style.getPropertyValue('--sidebar-width') ?? '',
          rightVar: right?.style.getPropertyValue('--sidebar-width') ?? '',
          rightCls: right?.className ?? '',
          leftCls: left?.className ?? '',
          lsLeft: localStorage.getItem('quicknote.ui.sidebarWidth'),
          lsRight: localStorage.getItem('quicknote.ui.rightSidebarWidth'),
          leftCollapsed: document.querySelector('.body')?.classList.contains('left-collapsed') ?? false,
          rightCollapsed: document.querySelector('.body')?.classList.contains('right-collapsed') ?? false,
        });
      })()`,
    ),
  );

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target = pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp(ws, "Runtime.enable");
  await waitFor(ws, `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`, 30000);
  check(true, "应用启动并打开测试仓库");

  // 复现用户偏好：左栏 479、右栏 272；窗口 766 CSS px（≈125% 缩放下的 958 物理像素）
  await evaluate(
    ws,
    `(() => {
      localStorage.setItem('quicknote.ui.sidebarWidth', '479');
      localStorage.setItem('quicknote.ui.rightSidebarWidth', '272');
      localStorage.setItem('quicknote.ui.leftCollapsed', '0');
      localStorage.setItem('quicknote.ui.rightCollapsed', '0');
      return true;
    })()`,
  );
  await setViewport(766, 814);
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(800);
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && !!document.querySelector('.calendar .cal-grid') && !!document.querySelector('.cm-content')`,
    20000,
  );
  check(ready, "窄窗 766 重载后日历/编辑器就绪");
  await sleep(500);
  const narrow = await measure();

  // ---- 1. 766 视口：两栏收缩进视口、右侧图标条完整可见 ----
  check(near(narrow.left.w, 246, 2), "766 视口：左栏收缩到 246", JSON.stringify(narrow.left));
  check(near(narrow.right.w, 220, 2), "766 视口：右栏收缩到地板 220", JSON.stringify(narrow.right));
  check(near(narrow.editor.w, 220, 2), "766 视口：编辑区保留 220", JSON.stringify(narrow.editor));
  check(
    near(narrow.left.w + narrow.right.w + narrow.editor.w + 80, 766, 2),
    "三栏 + 两侧图标条合计 = 视口（不溢出）",
    JSON.stringify({ left: narrow.left.w, right: narrow.right.w, editor: narrow.editor.w }),
  );
  check(narrow.right.right <= narrow.vw + 0.5, "右栏右缘在视口内（不再被窗口裁掉）", JSON.stringify({ rightRight: narrow.right.right, vw: narrow.vw }));
  check(
    narrow.stripR && near(narrow.stripR.w, 40, 1) && narrow.stripR.right <= narrow.vw + 0.5 && narrow.stripR.left >= narrow.right.right - 0.5,
    "右侧图标条完整可见（40px，贴在右栏外侧）",
    JSON.stringify(narrow.stripR),
  );
  check(narrow.stripRButtons === 6, "右侧图标条 6 个面板入口齐全", String(narrow.stripRButtons));
  check(narrow.bodyScrollW <= narrow.vw + 1 && narrow.docScrollW <= narrow.vw + 1, "页面无横向溢出（body/doc scrollWidth ≤ 视口）", JSON.stringify({ body: narrow.bodyScrollW, doc: narrow.docScrollW, vw: narrow.vw }));
  check(narrow.left.left >= 39 && near(narrow.stripL?.w ?? 0, 40, 1), "左侧图标条 40px 在左栏外侧", JSON.stringify(narrow.stripL));
  check(!narrow.leftCollapsed && !narrow.rightCollapsed, "两侧面板均展开");
  check(narrow.lsLeft === "479" && narrow.lsRight === "272", "响应式收缩不改写 localStorage 偏好（479/272）", JSON.stringify({ left: narrow.lsLeft, right: narrow.lsRight }));

  // ---- 2. 右栏 220 宽内日历内容完整 ----
  check(
    narrow.card && narrow.card.left >= narrow.right.left && narrow.card.right <= narrow.right.right + 0.5,
    "日历卡片完整落在右栏内",
    JSON.stringify({ card: narrow.card, right: narrow.right }),
  );
  check(
    narrow.calendar && narrow.calendar.scrollW <= narrow.calendar.clientW + 1,
    "日历面板无横向溢出（scrollWidth ≤ clientWidth）",
    JSON.stringify(narrow.calendar),
  );
  check(
    narrow.grid && narrow.grid.left >= narrow.card.left && narrow.grid.right <= narrow.card.right + 0.5,
    "月历网格不超出卡片",
    JSON.stringify({ grid: narrow.grid, card: narrow.card }),
  );
  const cellsOut = (narrow.gridCells || []).filter(
    (c) => c.w <= 0 || c.left < (narrow.card?.left ?? 0) - 0.5 || c.right > (narrow.card?.right ?? 0) + 0.5,
  );
  check(
    (narrow.gridCells?.length ?? 0) >= 14 && cellsOut.length === 0,
    "月历 8 列（周数+7 天）全部在卡片内（含周六/周日列）",
    JSON.stringify({ count: narrow.gridCells?.length ?? 0, out: cellsOut.slice(0, 4) }),
  );
  const chipsOut = (narrow.statChips || []).filter(
    (c) => c.right > (narrow.card?.right ?? 0) + 0.5 || c.left < (narrow.card?.left ?? 0) - 0.5,
  );
  check(
    (narrow.statChips?.length ?? 0) >= 2 && chipsOut.length === 0,
    "统计胶囊在右栏卡片内（窄宽自动换行不截断）",
    JSON.stringify({ count: narrow.statChips?.length ?? 0, out: chipsOut }),
  );
  // 当天日记标题省略而不是把行撑出卡片
  const daynoteOk = await evaluate(
    ws,
    `(() => {
      const card = document.querySelector('.calendar .cal-card');
      if (!card) return false;
      const rows = [...card.querySelectorAll('.cal-daynote')];
      const cr = card.getBoundingClientRect();
      return rows.every((row) => row.getBoundingClientRect().right <= cr.right + 0.5);
    })()`,
  );
  check(!!daynoteOk, "当天日记行不超出卡片右缘");

  // ---- 3. 窗口拉宽回 1400：偏好 479/272 原样恢复 ----
  await setViewport(1400, 900);
  await sleep(500);
  const wide = await measure();
  check(near(wide.left.w, 479, 2), "拉宽到 1400：左栏恢复偏好 479", JSON.stringify(wide.left));
  check(near(wide.right.w, 272, 2), "拉宽到 1400：右栏恢复偏好 272", JSON.stringify(wide.right));
  check(near(wide.editor.w, 1400 - 80 - 479 - 272, 2), "编辑区 = 1400−80−479−272", JSON.stringify(wide.editor));
  check(wide.stripR && near(wide.stripR.right, 1400, 1.5), "右侧图标条贴齐窗口右缘", JSON.stringify(wide.stripR));

  // ---- 4. 拖右栏分界线 60px（向左拖 = 变宽）：实际宽度 1:1 跟随并写回偏好 ----
  const resizer = await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.sidebar-resizer-right');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  check(!!resizer, "右栏分界线手柄存在");
  if (resizer) {
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: resizer.x,
      y: resizer.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: resizer.x - 30,
      y: resizer.y,
      button: "left",
      buttons: 1,
    });
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: resizer.x - 60,
      y: resizer.y,
      button: "left",
      buttons: 1,
    });
    await sleep(150);
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: resizer.x - 60,
      y: resizer.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await sleep(450);
    const dragged = await measure();
    check(near(dragged.right.w, 332, 3), "拖右栏分界线向左 60px：右栏 272 → 332", JSON.stringify(dragged.right));
    check(near(dragged.left.w, 479, 2), "拖右栏时左栏偏好不变（479）", JSON.stringify(dragged.left));
    check(dragged.lsRight === String(Math.round(dragged.right.w)), "右栏新宽度写回 localStorage", JSON.stringify({ lsRight: dragged.lsRight, width: dragged.right.w }));
    check(dragged.lsLeft === "479", "左栏 localStorage 偏好保持 479", String(dragged.lsLeft));
  }

  // ---- 5. 收起左栏后再缩到 766：右栏保持 272，编辑区吃剩余 ----
  await evaluate(
    ws,
    `(() => {
      const btn = document.querySelector('.side-strip-left .left-view-tab.is-on');
      btn?.click();
      return !!btn;
    })()`,
  );
  await sleep(500);
  const collapsed = await measure();
  check(collapsed.leftCollapsed, "点击左侧激活图标收起左栏");
  await setViewport(766, 814);
  await sleep(500);
  const narrowOne = await measure();
  check(narrowOne.leftCollapsed, "窄窗下左栏保持收起");
  check(near(narrowOne.left.w, 0, 1), "左栏收起宽度 0", JSON.stringify(narrowOne.left));
  check(near(narrowOne.right.w, 332, 2), "仅右栏打开时 766 视口右栏保持偏好 332（≤466，不被无谓压缩）", JSON.stringify(narrowOne.right));
  check(near(narrowOne.editor.w, 766 - 80 - narrowOne.right.w, 2), "编辑区吃满剩余宽度", JSON.stringify({ editor: narrowOne.editor.w, right: narrowOne.right.w }));
  check(narrowOne.right.right <= narrowOne.vw + 0.5 && narrowOne.stripR && narrowOne.stripR.right <= narrowOne.vw + 0.5, "收起左栏后右栏与图标条仍在视口内");

  // 展开左栏：回到 246/220/220（收起时没有 is-on 按钮，点第一个图标即展开到文件列表）
  await evaluate(
    ws,
    `(() => {
      const btn = document.querySelector('.side-strip-left .left-view-tab');
      btn?.click();
      return !!btn;
    })()`,
  );
  await sleep(500);
  const reopened = await measure();
  check(!reopened.leftCollapsed && near(reopened.left.w, 246, 2) && near(reopened.right.w, 220, 2), "重新展开左栏：766 视口恢复 246/220 收缩", JSON.stringify({ left: reopened.left.w, right: reopened.right.w }));
} catch (error) {
  failures += 1;
  console.error(error);
}

// 恢复测试前的 sync-state 文件
try {
  for (const name of readdirSync(appConfigDir)) {
    if (name.startsWith("sync-state") && !readdirSync(backupDir).includes(name)) {
      rmSync(join(appConfigDir, name), { force: true });
    }
  }
  for (const name of readdirSync(backupDir)) {
    copyFileSync(join(backupDir, name), join(appConfigDir, name));
  }
} catch {}
try {
  cleanup();
} catch {}
try {
  rmSync(work, { recursive: true, force: true });
} catch {}

console.log(failures === 0 ? "\n桌面响应式侧栏布局验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
