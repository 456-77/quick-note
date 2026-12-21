// GUI 回归（0.40.8）：右键左右功能栏图标 → 设置摆放位置（左边栏 / 右边栏），
// 打开后展示位置随设置变化（12-21 16:18 反馈）。
//
// 覆盖：
//   · 默认图标条分组不变（左 6 项 / 右 6 项）；
//   · 右键「日历」→ 菜单显示当前摆放（✓ 放在右边栏），选「放在左边栏」：
//     图标搬到左侧条、正在展示的日历面板一起搬到左栏，右栏回落到目录；
//     localStorage quicknote.ui.tabSides.v1 落盘；
//   · 左栏日历图标 点激活=收起 / 再点=展开；
//   · 右键「知识库」→ 放在右边栏：图标搬到右侧条；点击后知识库文件树在右栏渲染；
//   · 右键非当前项「终端」→ 放在左边栏：图标搬到左侧条但不抢当前面板，
//     点击后才在左栏展开终端；
//   · 重载后摆放偏好保持，两侧激活面板都合法。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1223-tab-placement.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9558");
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

const work = join(tmpdir(), `qn-tabplace-${Date.now()}`);
const vault = join(work, "vault-place").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "笔记A.md"), "# 笔记A\n\n内容A。\n", "utf8");
writeFileSync(join(vault, "笔记B.md"), "# 笔记B\n\n内容B。\n", "utf8");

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
const waitFor = async (ws, expr, timeoutMs, pollMs = 200) => {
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

const stripTitles = (selector) =>
  evaluate(ws, `[...document.querySelectorAll(${JSON.stringify(selector)})].map((b) => b.textContent.trim())`);

/** 右键指定侧的某个图标条项，等摆放菜单出现并返回菜单文本信息。 */
const openStripMenu = async (side, title) => {
  const ok = await evaluate(
    ws,
    `(() => {
      const rootSel = ${JSON.stringify(`.side-strip-${""}`)} + ${JSON.stringify(side)};
      const btn = [...document.querySelectorAll(rootSel + ' [role="tab"]')].find((b) => b.title === ${JSON.stringify(title)});
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
      }));
      return true;
    })()`,
  );
  if (!ok) return null;
  const shown = await waitFor(ws, `!!document.querySelector('.strip-placement-menu')`, 3000, 100);
  if (!shown) return null;
  return JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const menu = document.querySelector('.strip-placement-menu');
        return JSON.stringify({
          caption: menu.querySelector('.context-menu-caption')?.textContent ?? '',
          items: [...menu.querySelectorAll('button')].map((b) => ({
            text: b.textContent.trim(),
            checked: b.getAttribute('aria-checked') === 'true' || b.classList.contains('is-checked'),
            disabled: b.disabled,
          })),
        });
      })()`,
    ),
  );
};

const clickStripMenuItem = async (text) =>
  evaluate(
    ws,
    `(() => {
      const menu = document.querySelector('.strip-placement-menu');
      if (!menu) return false;
      const btn = [...menu.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(text)}));
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`,
  );

const tabSides = async () =>
  JSON.parse(await evaluate(ws, `localStorage.getItem('quicknote.ui.tabSides.v1') || '{}'`));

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
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch {}
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "应用启动并打开测试仓库");

  // ---- 默认分组 ----
  check(
    JSON.stringify(await stripTitles(".side-strip-left .left-view-tab")) ===
      JSON.stringify(["知识库", "收藏", "工作文件", "草稿", "最近", "标签"]),
    "默认左侧图标条 6 项顺序不变",
    JSON.stringify(await stripTitles(".side-strip-left .left-view-tab")),
  );
  check(
    JSON.stringify(await stripTitles(".side-strip-right .sidebar-tab")) ===
      JSON.stringify(["日历", "目录", "统计", "单词", "AI", "终端"]),
    "默认右侧图标条 6 项顺序不变",
    JSON.stringify(await stripTitles(".side-strip-right .sidebar-tab")),
  );
  check(
    await evaluate(ws, `!!document.querySelector('.sidebar-right .calendar') && !!document.querySelector('.sidebar-left .tree')`),
    "默认左侧知识库、右侧日历面板正常显示",
  );

  // ---- 右键日历：菜单 + 移到左边栏 ----
  const calMenu = await openStripMenu("right", "日历");
  check(!!calMenu, "右键「日历」弹出摆放菜单", JSON.stringify(calMenu));
  check(String(calMenu?.caption ?? "").includes("日历"), "菜单标题指明功能项「日历」", JSON.stringify(calMenu));
  check(
    (calMenu?.items?.length ?? 0) === 2 &&
      calMenu.items.some((i) => i.text.includes("放在左边栏") && !i.checked && !i.disabled) &&
      calMenu.items.some((i) => i.text.includes("放在右边栏") && i.checked),
    "菜单两项：当前「✓ 放在右边栏」、可移「放在左边栏」",
    JSON.stringify(calMenu),
  );
  await clickStripMenuItem("放在左边栏");
  await sleep(500);
  check(
    await evaluate(
      ws,
      `(() => {
        const left = [...document.querySelectorAll('.side-strip-left [role="tab"]')].some((b) => b.title === '日历');
        const right = [...document.querySelectorAll('.side-strip-right [role="tab"]')].some((b) => b.title === '日历');
        return left && !right;
      })()`,
    ),
    "日历图标从右侧条搬到左侧条",
  );
  check((await tabSides()).daily === "left", "摆放偏好落盘 localStorage（daily=left）", JSON.stringify(await tabSides()));
  check(
    await evaluate(
      ws,
      `(() => {
        const calLeft = !!document.querySelector('.sidebar-left .calendar');
        const outlineRight = !!document.querySelector('.sidebar-right .outline');
        const collapsed = document.querySelector('.body')?.classList.contains('left-collapsed') ?? true;
        return calLeft && outlineRight && !collapsed;
      })()`,
    ),
    "正在展示的日历面板随设置移到左栏，右栏回落到目录",
  );

  // ---- 左栏日历图标：点激活收起、再点展开 ----
  await evaluate(
    ws,
    `([...document.querySelectorAll('.side-strip-left [role="tab"]')].find((b) => b.title === '日历'))?.click(); true`,
  );
  await sleep(350);
  const collapseState = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const body = document.querySelector('.body');
        const aside = document.querySelector('.sidebar-left');
        const cal = document.querySelector('.sidebar-left .calendar');
        const btn = [...document.querySelectorAll('.side-strip-left [role="tab"]')].find((b) => b.title === '日历');
        return JSON.stringify({
          bodyClass: body?.className ?? '',
          asideW: aside ? Math.round(aside.getBoundingClientRect().width) : -1,
          calInDom: !!cal,
          btnOn: btn?.classList.contains('is-on') ?? false,
        });
      })()`,
    ),
  );
  check(
    collapseState.bodyClass.includes("left-collapsed") && !collapseState.btnOn,
    "点击已激活的左栏日历图标 → 收起左栏（left-collapsed、图标取消激活）",
    JSON.stringify(collapseState),
  );
  await evaluate(
    ws,
    `([...document.querySelectorAll('.side-strip-left [role="tab"]')].find((b) => b.title === '日历'))?.click(); true`,
  );
  await sleep(450);
  check(
    await evaluate(ws, `!!document.querySelector('.sidebar-left .calendar') && !document.querySelector('.body')?.classList.contains('left-collapsed')`),
    "再点左栏日历图标 → 在左栏重新展开日历",
  );

  // ---- 右键知识库：移到右边栏 ----
  const filesMenu = await openStripMenu("left", "知识库");
  check(!!filesMenu && filesMenu.items.some((i) => i.text.includes("放在右边栏") && !i.checked), "右键「知识库」菜单可移右边栏", JSON.stringify(filesMenu));
  await clickStripMenuItem("放在右边栏");
  await sleep(500);
  check(
    await evaluate(
      ws,
      `(() => {
        const left = [...document.querySelectorAll('.side-strip-left [role="tab"]')].some((b) => b.title === '知识库');
        const right = [...document.querySelectorAll('.side-strip-right [role="tab"]')].some((b) => b.title === '知识库');
        return !left && right;
      })()`,
    ),
    "知识库图标搬到右侧条",
  );
  check((await tabSides()).files === "right", "摆放偏好落盘（files=right）", JSON.stringify(await tabSides()));
  check(
    await evaluate(ws, `!!document.querySelector('.sidebar-left .calendar') && !document.querySelector('.sidebar-right .tree')`),
    "移动非当前项不抢当前面板（左栏仍是日历，右栏仍是目录）",
  );
  await evaluate(
    ws,
    `([...document.querySelectorAll('.side-strip-right [role="tab"]')].find((b) => b.title === '知识库'))?.click(); true`,
  );
  await sleep(500);
  const filesInRight = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const right = document.querySelector('.sidebar-right');
        return JSON.stringify({
          tree: !!right?.querySelector('.tree'),
          title: right?.querySelector('.panel-title')?.textContent ?? '',
          leftCalendar: !!document.querySelector('.sidebar-left .calendar'),
        });
      })()`,
    ),
  );
  check(filesInRight.tree && filesInRight.title === "知识库", "点击右侧条的知识库图标 → 文件树在右栏展开", JSON.stringify(filesInRight));
  check(filesInRight.leftCalendar, "左栏当前日历不受影响");

  // ---- 右键终端（非当前项）移到左边栏 ----
  const termMenu = await openStripMenu("right", "终端");
  check(!!termMenu, "右键「终端」弹出摆放菜单");
  await clickStripMenuItem("放在左边栏");
  await sleep(500);
  check(
    await evaluate(
      ws,
      `(() => {
        const left = [...document.querySelectorAll('.side-strip-left [role="tab"]')].some((b) => b.title === '终端');
        const right = [...document.querySelectorAll('.side-strip-right [role="tab"]')].some((b) => b.title === '终端');
        return left && !right;
      })()`,
    ),
    "终端图标搬到左侧条",
  );
  check(
    await evaluate(
      ws,
      `(() => {
        const left = document.querySelector('.sidebar-left');
        const tp = left?.querySelector('.terminal-panel');
        return !!document.querySelector('.sidebar-left .calendar') && (!tp || getComputedStyle(tp).display === 'none');
      })()`,
    ),
    "终端未激活，不抢左栏当前日历（终端面板隐藏挂载）",
  );
  await evaluate(
    ws,
    `([...document.querySelectorAll('.side-strip-left [role="tab"]')].find((b) => b.title === '终端'))?.click(); true`,
  );
  await sleep(500);
  const terminalLeft = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const left = document.querySelector('.sidebar-left');
        const tp = left?.querySelector('.terminal-panel');
        return JSON.stringify({
          visible: !!tp && getComputedStyle(tp).display !== 'none',
          calGone: !left?.querySelector('.calendar'),
          active: [...document.querySelectorAll('.side-strip-left [role="tab"]')].some((b) => b.title === '终端' && b.classList.contains('is-on')),
        });
      })()`,
    ),
  );
  check(terminalLeft.visible && terminalLeft.calGone && terminalLeft.active, "点击左栏终端图标 → 终端在左栏展开并成为激活项", JSON.stringify(terminalLeft));

  // ---- 重载后摆放偏好保持 ----
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(900);
  await waitFor(ws, `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`, 20000);
  await sleep(400);
  const leftAfter = await stripTitles(".side-strip-left [role='tab']");
  const rightAfter = await stripTitles(".side-strip-right [role='tab']");
  check(
    JSON.stringify(leftAfter) === JSON.stringify(["收藏", "工作文件", "草稿", "最近", "标签", "日历", "终端"]),
    "重载后左侧条按摆放偏好排列",
    JSON.stringify(leftAfter),
  );
  check(
    JSON.stringify(rightAfter) === JSON.stringify(["知识库", "目录", "统计", "单词", "AI"]),
    "重载后右侧条按摆放偏好排列",
    JSON.stringify(rightAfter),
  );
  check(
    await evaluate(
      ws,
      `(() => {
        const right = document.querySelector('.sidebar-right');
        const left = document.querySelector('.sidebar-left');
        const rightOk = right?.querySelector('.tree') && right?.querySelector('.panel-title')?.textContent === '知识库';
        const leftOk = left?.querySelector('.tree') && left?.querySelector('.panel-title')?.textContent === '收藏';
        return !!rightOk && !!leftOk;
      })()`,
    ),
    "重载后两侧激活面板都合法（右栏知识库、左栏回落到收藏）",
  );
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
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
    rmSync(work, { recursive: true, force: true });
  } catch {}
}

console.log(failures === 0 ? "\n左右功能栏摆放位置验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
