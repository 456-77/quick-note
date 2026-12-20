// GUI 回归（0.40.6 补充）：移动端三项反馈
//   1) 换仓库时标签页列表累积上一个仓库的标签（openNote 在途读盘跨仓库回填）
//      —— 断言：A 仓库打开 a-only → 切 B 后标签 sheet 为空（不含 a-only）→ B 打开
//      b-only → 标签只含 b-only → 切回 A 恢复 a-only（每仓各自的状态）；
//   2) 移动端 Markdown 工具栏新增 `/` 按钮（点击插入 `/` 并触发 slash 命令菜单）；
//   3) AI 历史对话弹窗透图 —— .ai-history / .ai-history-backdrop 压过 .ai-panel-head
//      且背景不透明。
//
// 移动仿真：UA override（Android）+ 390×844 视口 + 触屏（html.qn-mobile 类门）。
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1222-mobile-fixes.mjs [port]

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9530");
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体`);
  process.exit(2);
}
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = join(tmpdir(), `qn-mobilefix-${Date.now()}`);
const vaultA = join(work, "vault-a").replace(/\\/g, "/");
const vaultB = join(work, "vault-b").replace(/\\/g, "/");
const udf = join(work, "udf");
for (const dir of [vaultA, vaultB, udf]) mkdirSync(dir, { recursive: true });
writeFileSync(join(vaultA, "a-only.md"), "# A 仓库笔记\n\nAAA_ONLY_1222\n", "utf8");
writeFileSync(join(vaultB, "b-only.md"), "# B 仓库笔记\n\nBBB_ONLY_1222\n", "utf8");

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
// 移动端仓库 radio sheet 的清单来自 Rust list_vaults（扫基础目录 vault-home.txt）：
// 把基础目录临时指向测试工作区（含 vault-a / vault-b），结束时恢复原指针。
const homeFile = join(appConfigDir, "vault-home.txt");
let prevHome = null;
try {
  prevHome = readFileSync(homeFile, "utf8");
} catch {}
writeFileSync(homeFile, work, "utf8");

const child = spawn(exe, [vaultA], {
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

/** 打开 [N] 标签页 sheet 并读取标题与行文本。 */
const readTabSheet = async (ws) => {
  await evaluate(ws, `document.querySelector('.m-bottom-bar .m-tabcount')?.click()`);
  await waitFor(ws, `!!document.querySelector('.m-sheet-title')`, 3000);
  await sleep(250);
  const data = await evaluate(ws, `JSON.stringify({
    title: document.querySelector('.m-sheet-title')?.textContent ?? '',
    rows: [...document.querySelectorAll('.m-tab-row .m-tab-name')].map((el) => el.textContent),
  })`);
  await evaluate(ws, `document.querySelector('.m-sheet-backdrop')?.click()`);
  await sleep(200);
  return JSON.parse(data);
};

/** 打开左抽屉 → 仓库底行 → 仓库 radio sheet（等列表加载完）。 */
const openVaultSheet = async (ws) => {
  const drawer = await evaluate(
    ws,
    `(() => { const s = document.querySelector('aside.sidebar-left'); return s ? getComputedStyle(s).transform === 'none' : false; })()`,
  );
  if (!drawer) {
    await evaluate(ws, `document.querySelector('.m-top-pills .m-pill')?.click()`);
    await sleep(450);
  }
  const hasVaultBtn = await waitFor(ws, `!!document.querySelector('.m-drawer-vault')`, 3000);
  if (!hasVaultBtn) {
    const diag = await evaluate(
      ws,
      `JSON.stringify({
        aside: !!document.querySelector('aside.sidebar-left'),
        asideClass: document.querySelector('aside.sidebar-left')?.className ?? '',
        transform: document.querySelector('aside.sidebar-left')
          ? getComputedStyle(document.querySelector('aside.sidebar-left')).transform
          : '',
        pills: [...document.querySelectorAll('.m-top-pills .m-pill')].map((b) => b.title),
        vaultBtn: !!document.querySelector('.m-drawer-vault'),
        drawerFoot: !!document.querySelector('.m-drawer-foot'),
        bodyCls: document.body.className,
        sheets: [...document.querySelectorAll('.m-sheet')].map((el) => el.getAttribute('aria-label')),
      })`,
    );
    console.log("  [diag openVaultSheet]", diag);
    return false;
  }
  await evaluate(ws, `document.querySelector('.m-drawer-vault')?.click()`);
  return !!(await waitFor(
    ws,
    `[...document.querySelectorAll('.m-vault-row')].some((b) => b.textContent.includes('vault-'))`,
    6000,
  ));
};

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
  await cdp(ws, "Network.enable");
  // 移动仿真三件套（isMobile() 读 UA；html.qn-mobile 由 UA 判定）
  await cdp(ws, "Network.setUserAgentOverride", { userAgent: ANDROID_UA });
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp(ws, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  // 种最近仓库 A/B，重载让移动壳层生效
  await evaluate(
    ws,
    `(() => {
      localStorage.setItem('quicknote.vaultRecents', JSON.stringify([${JSON.stringify(vaultA)}, ${JSON.stringify(vaultB)}]));
      return true;
    })()`,
  ).catch(() => {});
  await cdp(ws, "Page.reload").catch(() => undefined);
  const ready = await waitFor(
    ws,
    `document.documentElement.classList.contains('qn-mobile') && !!document.querySelector('.m-bottom-bar') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "移动仿真就绪（qn-mobile + 底条 + 文件树）");

  // ------------------------------------------------ 1. 标签页按仓库隔离
  // 打开 A 仓库的 a-only
  await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll('.tree-file')].find((el) => el.textContent.includes('a-only'));
    row?.click();
    return !!row;
  })()`);
  await waitFor(ws, `document.querySelector('.cm-content')?.textContent.includes('A 仓库笔记')`, 8000);
  await sleep(500);
  const tabsA = await readTabSheet(ws);
  check(
    tabsA.title.includes("标签页（1）") && tabsA.rows.some((r) => r.includes("a-only.md")),
    "A 仓库打开 a-only 后标签页（1）含 a-only.md",
    JSON.stringify(tabsA),
  );

  // 切到 B 仓库（左抽屉 → 仓库底行 → radio sheet）
  const sheetB = await openVaultSheet(ws);
  check(!!sheetB, "仓库 radio sheet 打开（列出仓库列表）");
  const clickedB = await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll('.m-vault-row')].find((b) => b.textContent.includes('vault-b'));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  check(clickedB, "仓库 radio sheet 点击 vault-b");
  const switchedB = await waitFor(ws, `(localStorage.getItem('quicknote.vault') || '').includes('vault-b')`, 8000);
  check(switchedB, "已切到 B 仓库（quicknote.vault=vault-b）");
  await sleep(900);
  // 确保左抽屉关闭（切换后会自动收起；兜底再点一次抽屉胶囊）
  const drawerOpen = await evaluate(
    ws,
    `(() => { const s = document.querySelector('aside.sidebar-left'); return s ? getComputedStyle(s).transform === 'none' : false; })()`,
  );
  if (drawerOpen) {
    await evaluate(ws, `document.querySelector('.m-top-pills .m-pill')?.click()`);
    await sleep(400);
  }
  const tabsB = await readTabSheet(ws);
  check(
    tabsB.title.includes("标签页（0）") && tabsB.rows.length === 0,
    "切到 B 后标签页为空（不累积 A 仓库的标签）",
    JSON.stringify(tabsB),
  );
  // B 仓库打开 b-only
  await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll('.tree-file')].find((el) => el.textContent.includes('b-only'));
    row?.click();
    return !!row;
  })()`);
  await waitFor(ws, `document.querySelector('.cm-content')?.textContent.includes('B 仓库笔记')`, 8000);
  await sleep(500);
  const tabsB2 = await readTabSheet(ws);
  check(
    tabsB2.title.includes("标签页（1）") &&
      tabsB2.rows.some((r) => r.includes("b-only.md")) &&
      !tabsB2.rows.some((r) => r.includes("a-only.md")),
    "B 仓库只显示自己的标签 b-only.md（不混入 a-only.md）",
    JSON.stringify(tabsB2),
  );

  // 切回 A：恢复 A 自己的标签会话
  const sheetA = await openVaultSheet(ws);
  check(!!sheetA, "仓库 radio sheet 再次打开");
  const clickedA = await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll('.m-vault-row')].find((b) => b.textContent.includes('vault-a'));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  check(clickedA, "仓库 radio sheet 点回 vault-a");
  const switchedA = await waitFor(ws, `(localStorage.getItem('quicknote.vault') || '').includes('vault-a')`, 8000);
  check(switchedA, "已切回 A 仓库");
  await sleep(900);
  const tabsA2 = await readTabSheet(ws);
  check(
    tabsA2.title.includes("标签页（1）") && tabsA2.rows.some((r) => r.includes("a-only.md")),
    "切回 A 恢复 A 自己的标签会话（a-only.md，仍不含 b-only）",
    JSON.stringify(tabsA2),
  );

  // ------------------------------------------------ 2. 移动端工具栏 `/` 按钮 + slash 菜单
  await evaluate(ws, `(() => {
    const btn = [...document.querySelectorAll('.m-pill')].find((b) => b.title === '编辑这篇笔记');
    btn?.click();
    return !!btn;
  })()`);
  const editing = await waitFor(ws, `document.body.classList.contains('m-editing')`, 5000);
  check(!!editing, "进入移动端编辑态（body.m-editing）");
  const slashBtnReady = await waitFor(
    ws,
    `(() => { const b = [...document.querySelectorAll('.mobile-md-toolbar button')].find((x) => x.textContent.trim() === '/'); return b ? getComputedStyle(b.parentElement).display !== 'none' : false; })()`,
    4000,
  );
  check(!!slashBtnReady, "移动端 Markdown 工具栏出现 `/` 按钮");
  // 点 `/`（onMouseDown 处理）：插入 / 并弹出 slash 命令菜单
  await evaluate(ws, `(() => {
    const b = [...document.querySelectorAll('.mobile-md-toolbar button')].find((x) => x.textContent.trim() === '/');
    b?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    return !!b;
  })()`);
  const menuOpen = await waitFor(ws, `(() => {
    const m = document.querySelector('.qn-slash-menu');
    if (!m) return false;
    const r = m.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && m.querySelectorAll('.qn-slash-item').length >= 10;
  })()`, 4000, 150);
  check(!!menuOpen, "点 `/` 后弹出 slash 命令菜单（.qn-slash-menu，含完整命令项）");
  // Esc 关闭菜单，退出编辑态
  await evaluate(ws, `document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await sleep(200);
  const menuClosed = await evaluate(ws, `!document.querySelector('.qn-slash-menu')`);
  check(menuClosed, "slash 菜单可关闭（不残留）");
  await evaluate(ws, `(() => {
    const btn = [...document.querySelectorAll('.m-pill')].find((b) => b.title === '完成编辑');
    btn?.click();
    return !!btn;
  })()`);
  await sleep(350);

  // ------------------------------------------------ 3. AI 历史对话弹窗不透图
  await evaluate(ws, `[...document.querySelectorAll('.m-bottom-bar .m-pill')].find((b) => b.title === '更多')?.click()`);
  await sleep(450);
  await evaluate(ws, `[...document.querySelectorAll('.m-sheet-row')].find((b) => b.textContent.includes('右侧面板'))?.click()`);
  await sleep(600);
  const aiTab = await evaluate(ws, `(() => {
    const tabs = [...document.querySelectorAll('aside.sidebar-right .sidebar-tab')];
    const t = tabs.find((el) => el.textContent.trim() === 'AI');
    t?.click();
    return !!t;
  })()`);
  check(aiTab, "右抽屉 AI 页签可点击");
  const openedHead = await evaluate(ws, `(() => {
    const b = document.querySelector('.ai-head-btn[title="历史对话"]');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  const historyOpened = !!openedHead && !!(await waitFor(ws, `!!document.querySelector('.ai-history')`, 4000));
  check(historyOpened, "AI 历史对话弹窗打开");
  if (historyOpened) {
    await sleep(350);
    const hz = Number(await evaluate(ws, `getComputedStyle(document.querySelector('.ai-history')).zIndex`)) || 0;
    const bz = Number(await evaluate(ws, `getComputedStyle(document.querySelector('.ai-history-backdrop')).zIndex`)) || 0;
    const headz = Number(await evaluate(ws, `getComputedStyle(document.querySelector('.ai-panel-head')).zIndex`)) || 0;
    const headH = await evaluate(ws, `Math.round(document.querySelector('.ai-panel-head').getBoundingClientRect().height)`);
    const bg = await evaluate(ws, `getComputedStyle(document.querySelector('.ai-history')).backgroundColor`);
    const m = String(bg).match(/rgba?\(([^)]+)\)/);
    const parts = m ? m[1].split(",").map((s) => parseFloat(s.trim())) : [];
    const alpha = parts.length >= 4 ? parts[3] : 1;
    check(hz > headz, `历史弹窗的 z-index 压过 AI 面板头部（history=${hz}, head=${headz}；头部高 ${headH}px）`);
    check(bz > headz, `历史弹窗遮罩的 z-index 也压过头部（backdrop=${bz}, head=${headz}）`);
    check(alpha === 1, `历史弹窗背景不透明（${bg}）`);
  }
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
  if (prevHome !== null) writeFileSync(homeFile, prevHome, "utf8");
  else rmSync(homeFile, { force: true });
} catch {}
try {
  cleanup();
} catch {}
try {
  rmSync(work, { recursive: true, force: true });
} catch {}

console.log(failures === 0 ? "\n移动端三项反馈验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
