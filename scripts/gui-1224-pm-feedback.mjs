// GUI 回归（0.40.16，12-24 下午需求两条）：
//   1) 语句库响应式布局：页头 ⋯ / ✕ 图标不再掉到第二行——桌面（>960）单行到底
//      （标题/统计/搜索可收缩省略，操作图标与搜索同一行）；窄屏（<=960）走两行
//      （标题独占一行，搜索 + 刷新 / ⋯ / ✕ 一行），且不横向溢出；
//   2) Inbox 界面支持打开侧边栏：窄窗下左右侧栏不再被强制 display:none；左侧
//      图标条切换视图并展开/收起；右侧图标在 Inbox 下切换面板并保留 Inbox（不
//      退出）；再点当前图标收起；关闭 Inbox 后右栏停在该面板；重新打开回到
//      「今日整理」。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1224-pm-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9562");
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

const work = join(tmpdir(), `qn-pmfeedback-${Date.now()}`);
const vault = join(work, "vault-pmfeedback").replaceAll("\\", "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n内容。\n", "utf8");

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
const cdp = (method, params = {}) =>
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
const evaluate = async (_ws, expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (_ws, expr, timeoutMs, pollMs = 150) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(_ws, expr).catch(() => false);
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

const dispatchKey = async (key, code, mods = {}) => {
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(code)}, ctrlKey: ${mods.ctrl ? "true" : "false"}, altKey: ${mods.alt ? "true" : "false"}, shiftKey: ${mods.shift ? "true" : "false"}, bubbles: true })); true`,
  );
};

const waitReady = async () => {
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  return !!ready;
};

/** Inbox / 左右侧栏布局快照。 */
const inboxSnap = async () =>
  JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const app = document.querySelector('.app');
        const body = document.querySelector('.body');
        const sl = document.querySelector('.sidebar-left');
        const sr = document.querySelector('.sidebar-right');
        const cs = (el) => el ? getComputedStyle(el).display : 'missing';
        const w = (el) => el ? Math.round(el.getBoundingClientRect().width) : 0;
        return JSON.stringify({
          inbox: app ? app.className.includes('inbox-open') : false,
          body: body ? body.className : '',
          leftDisplay: cs(sl), leftW: w(sl),
          rightDisplay: cs(sr), rightW: w(sr),
          inboxSide: !!document.querySelector('.sidebar-right .inbox-side'),
          calCard: !!document.querySelector('.sidebar-right .cal-card'),
          aiActive: !!document.querySelector('.sidebar-right .ai-panel.is-active'),
          cmRoot: !!document.querySelector('.cm-root'),
        });
      })()`,
    ),
  );

/** 语句库页头子元素矩形。 */
const libHeadSnap = async () =>
  JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const head = document.querySelector('.lib-page .cm-head');
        if (!head) return JSON.stringify({ missing: true });
        const hr = head.getBoundingClientRect();
        const kids = [...head.children]
          .map((el) => {
            const r = el.getBoundingClientRect();
            const display = getComputedStyle(el).display;
            return { cls: el.className.toString().split(' ').slice(0, 2).join('.'), top: Math.round(r.top), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height), cy: Math.round(r.top + r.height / 2), display };
          })
          .filter((k) => k.display !== 'none' && k.w > 0);
        const titles = kids.find((k) => k.cls.includes('cm-head-titles'));
        const search = kids.find((k) => k.cls.includes('cm-search'));
        const tool = kids.find((k) => k.cls.includes('cm-tool'));
        const closes = kids.filter((k) => k.cls.includes('cm-icon-btn'));
        const stats = kids.find((k) => k.cls.includes('cm-head-stats'));
        return JSON.stringify({
          headW: Math.round(hr.width), headH: Math.round(hr.height),
          headLeft: Math.round(hr.left), headRight: Math.round(hr.right),
          titles, search, tool, stats,
          buttons: closes,
          kids: kids.map((k) => ({ cls: k.cls, top: k.top, cy: k.cy, w: k.w })),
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
  await cdp("Runtime.enable");
  // 窄窗（<1000，旧 CSS 会把左右侧栏都隐藏）
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 900,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  check(await waitReady(), "应用启动并打开测试仓库");

  // ================================================================ ① Inbox 侧边栏
  await dispatchKey("m", "KeyM", { ctrl: true, alt: true });
  await waitFor(ws, `!!document.querySelector('.app.inbox-open') && !!document.querySelector('.cm-root')`, 6000);
  await sleep(400);
  const s0 = await inboxSnap();
  check(s0.inbox && s0.cmRoot, "Ctrl+Alt+M 打开 Inbox");
  check(s0.leftDisplay !== "none" && s0.leftW > 0, "窄窗（900）下 Inbox 打开时左栏不再被隐藏", JSON.stringify(s0));
  check(s0.rightDisplay !== "none" && s0.rightW > 0, "窄窗（900）下 Inbox 打开时右栏不再被隐藏", JSON.stringify(s0));
  check(s0.inboxSide, "Inbox 打开时右栏默认显示「今日整理」", JSON.stringify(s0));

  // 左侧图标条：切到非激活项 → 展开左栏（记住这个图标的 title，后面收起/展开都点它）
  const leftPick = await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.getAttribute('aria-selected') !== 'true');
      return btn ? btn.getAttribute('title') : '';
    })()`,
  );
  const clickLeftByTitle = async () => {
    await evaluate(
      ws,
      `(() => {
        const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.getAttribute('title') === ${JSON.stringify(leftPick)});
        btn?.click();
        return !!btn;
      })()`,
    );
    await sleep(400);
  };
  await clickLeftByTitle();
  const l1 = await inboxSnap();
  check(!!leftPick, "找到左侧非激活图标项", String(leftPick));
  check(l1.inbox && l1.leftW > 0 && !l1.body.includes("left-collapsed"), "点左侧未激活图标：Inbox 保留并展开左栏", JSON.stringify(l1));
  check(
    await evaluate(ws, `!!document.querySelector('.side-strip-left .left-view-tab[aria-selected="true"]')`),
    "左侧图标出现激活态",
  );
  // 点当前激活图标 → 收起；再点 → 展开
  await clickLeftByTitle();
  const l2 = await inboxSnap();
  check(l2.body.includes("left-collapsed") && l2.leftW === 0 && l2.inbox, "点左侧激活图标：收起左栏（Inbox 保留）", JSON.stringify(l2));
  await clickLeftByTitle();
  const l3 = await inboxSnap();
  check(l3.leftW > 0 && !l3.body.includes("left-collapsed"), "再点左侧图标：重新展开左栏", JSON.stringify(l3));

  // 右侧图标条：点「日历」→ 在 Inbox 里切到日历面板（不退出 Inbox）
  await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="日历"]')?.click(); true`);
  await sleep(500);
  const r1 = await inboxSnap();
  check(r1.inbox && r1.cmRoot, "点右侧「日历」图标：Inbox 仍保留（不退出）", JSON.stringify(r1));
  check(r1.rightDisplay !== "none" && r1.rightW > 0, "右栏已展开", JSON.stringify(r1));
  check(r1.calCard && !r1.inboxSide, "右栏显示日历面板（不再是今日整理）", JSON.stringify(r1));
  check(
    await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="日历"]')?.getAttribute('aria-selected') === 'true'`),
    "右侧「日历」图标显示激活态",
  );
  // 再点「日历」→ 收起右栏；再点 → 展开
  await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="日历"]')?.click(); true`);
  await sleep(400);
  const r2 = await inboxSnap();
  check(r2.body.includes("right-collapsed") && r2.rightW === 0 && r2.inbox, "再点右侧「日历」：收起右栏（Inbox 保留）", JSON.stringify(r2));
  await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="日历"]')?.click(); true`);
  await sleep(400);
  const r3 = await inboxSnap();
  check(r3.rightW > 0 && r3.calCard && r3.inbox, "再点右侧图标：右栏重新展开显示日历", JSON.stringify(r3));

  // 切到 AI 面板（保留 Inbox）
  await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="AI"]')?.click(); true`);
  await sleep(500);
  const r4 = await inboxSnap();
  check(r4.inbox && r4.cmRoot, "Inbox 下点右侧「AI」图标：Inbox 仍保留", JSON.stringify(r4));
  check(r4.aiActive, "右栏显示 AI 面板（active）", JSON.stringify(r4));
  check(
    await evaluate(ws, `document.querySelector('.side-strip-right .sidebar-tab[title="AI"]')?.getAttribute('aria-selected') === 'true'`),
    "右侧「AI」图标显示激活态",
  );

  // 关闭 Inbox：右栏停在刚选的面板（AI）
  await evaluate(ws, `document.querySelector('.cm-icon-btn[title*="返回笔记"]')?.click(); true`);
  await sleep(500);
  const c1 = await inboxSnap();
  check(!c1.inbox && !c1.cmRoot, "✕ 关闭 Inbox", JSON.stringify(c1));
  check(c1.aiActive && c1.rightW > 0, "关闭 Inbox 后右栏仍停在刚选的面板（AI）", JSON.stringify(c1));

  // 重新打开 Inbox：右栏回到「今日整理」（并重置面板选择），点日历再验证跨次
  await dispatchKey("m", "KeyM", { ctrl: true, alt: true });
  await waitFor(ws, `!!document.querySelector('.app.inbox-open')`, 5000);
  await sleep(400);
  const c2 = await inboxSnap();
  check(c2.inbox && c2.inboxSide, "重新打开 Inbox：右栏回到「今日整理」默认", JSON.stringify(c2));
  check(!c2.aiActive, "重新打开 Inbox：AI 面板不再激活", JSON.stringify(c2));
  await dispatchKey("Escape", "Escape");
  await sleep(400);

  // ================================================================ ② 语句库响应式页头
  // 模拟截图场景：1100 视口 + 右栏 420 + 左栏收起 → 主区约 600（旧 CSS 会把 ⋯/✕ 折到第二行）
  await evaluate(
    ws,
    `(() => { try { localStorage.setItem('quicknote.ui.rightSidebarWidth', '420'); } catch {} return true; })()`,
  );
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1100,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp("Page.reload", { ignoreCache: true });
  await sleep(900);
  check(await waitReady(), "重载并应用右栏宽 420");
  // 收起左栏（点当前激活的左侧图标）
  await evaluate(
    ws,
    `(() => { const b = document.querySelector('.side-strip-left .left-view-tab[aria-selected="true"]'); b?.click(); return !!b; })()`,
  );
  await sleep(400);
  // 打开语句库
  await dispatchKey("k", "KeyK", { ctrl: true, alt: true });
  const libOpen = await waitFor(ws, `!!document.querySelector('.lib-page .cm-head')`, 6000);
  check(!!libOpen, "Ctrl+Alt+K 打开语句库");
  await sleep(300);

  const h1 = await libHeadSnap();
  check(!h1.missing && h1.headW < 700, "语句库主区处于中等宽度（模拟截图场景）", JSON.stringify({ headW: h1.headW }));
  const h1Cys = h1.kids.map((k) => k.cy);
  check(
    h1.kids.length >= 5 && Math.max(...h1Cys) - Math.min(...h1Cys) <= 6,
    "中等宽度桌面：页头所有控件同一行（⋯ / ✕ 不再换行）",
    JSON.stringify(h1.kids),
  );
  check(h1.headH <= 46, "页头为单行高度", `headH=${h1.headH}`);
  const h1Btns = [h1.search, ...(h1.buttons ?? []), h1.tool].filter(Boolean);
  const h1BtnCys = h1Btns.map((k) => k.cy);
  check(
    h1Btns.length >= 4 && Math.max(...h1BtnCys) - Math.min(...h1BtnCys) <= 4,
    "搜索框与刷新 / ⋯ / ✕ 中心线对齐",
    JSON.stringify(h1Btns.map((k) => ({ cls: k.cls, cy: k.cy }))),
  );
  const h1Overflow = await evaluate(
    ws,
    `(() => {
      const head = document.querySelector('.lib-page .cm-head');
      const hr = head.getBoundingClientRect();
      const bad = [...head.children].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > hr.right + 1 || r.left < hr.left - 1);
      }).map((el) => el.className);
      return JSON.stringify(bad);
    })()`,
  );
  check(h1Overflow === "[]", "中等宽度页头无横向溢出", h1Overflow);
  const h1SearchW = h1.search?.w ?? 0;
  check(h1SearchW >= 100, "搜索框保留可用宽度（可收缩但不消失）", `w=${h1SearchW}`);

  // 窄屏（<=960）：两行布局——标题独占一行，搜索 + 刷新 / ⋯ / ✕ 一行
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 820,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(500);
  const h2 = await libHeadSnap();
  check(!h2.missing && h2.titles && h2.search, "窄屏（820）语句库页头仍在", JSON.stringify(h2));
  check(
    h2.titles && h2.search && h2.search.top - h2.titles.top > 10,
    "窄屏：标题独占第一行（搜索在下一行）",
    JSON.stringify({ titles: h2.titles?.top, search: h2.search?.top }),
  );
  const secondRow = [h2.search, ...(h2.buttons ?? []), h2.tool].filter(Boolean);
  const secondRowTops = secondRow.map((k) => k.top);
  check(
    secondRow.length >= 4 && Math.max(...secondRowTops) - Math.min(...secondRowTops) <= 4,
    "窄屏：搜索 / 刷新 / ⋯ / ✕ 同一行（图标不掉队）",
    JSON.stringify(secondRow.map((k) => ({ cls: k.cls, top: k.top, w: k.w }))),
  );
  check(h2.stats === undefined, "窄屏：统计文字隐藏");
  const h2Overflow = await evaluate(
    ws,
    `(() => {
      const head = document.querySelector('.lib-page .cm-head');
      const hr = head.getBoundingClientRect();
      const bad = [...head.children].filter((el) => {
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && r.width > 0 && (r.right > hr.right + 1 || r.left < hr.left - 1);
      }).map((el) => el.className);
      return JSON.stringify(bad);
    })()`,
  );
  check(h2Overflow === "[]", "窄屏（820）：页头无横向溢出", h2Overflow);

  // 更窄（640）同样两行不溢出
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 640,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(500);
  const h3 = await libHeadSnap();
  const second3 = [h3.search, ...(h3.buttons ?? []), h3.tool].filter(Boolean);
  const second3Tops = second3.map((k) => k.top);
  check(
    second3.length >= 4 && Math.max(...second3Tops) - Math.min(...second3Tops) <= 4,
    "更窄（640）：搜索 / 刷新 / ⋯ / ✕ 同一行",
    JSON.stringify(second3.map((k) => ({ cls: k.cls, top: k.top, w: k.w }))),
  );
  const h3Overflow = await evaluate(
    ws,
    `(() => {
      const head = document.querySelector('.lib-page .cm-head');
      const hr = head.getBoundingClientRect();
      const bad = [...head.children].filter((el) => {
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && r.width > 0 && (r.right > hr.right + 1 || r.left < hr.left - 1);
      }).map((el) => el.className);
      return JSON.stringify(bad);
    })()`,
  );
  check(h3Overflow === "[]", "更窄（640）：页头无横向溢出", h3Overflow);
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

console.log(failures === 0 ? "\n语句库响应式页头 + Inbox 侧边栏切换验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
