// GUI 回归（0.40.19，12-25 晚反馈 5 条）：
//   1) 顶栏左上角按钮与左侧图标条、右上角关闭按钮与右侧图标条竖向中心对齐
//      （1400 与 1100 视口都对齐）。
//   2) 单词本图标与知识库图标不同（新笔记本+字母 A）；定位当前文件图标与
//      目录图标不同（准星）；AI 图标换成方框 AI 字标（不再是四角星）。
//   3) 工时记录页新增「报表」选项：弹窗按标签汇总工时占比（类似 GitHub
//      Languages 的堆叠色条 + 图例：海亮 10h 62.5% / 国寿 2h 12.5% /
//      学习 2h 12.5% / 未分类 2h 12.5%，6 条合计 16h）；Esc 只关报表不关整页。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1226-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9565");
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

// ---------------------------------------------------------------- 临时仓库
const WORKLOG_REL = "工作文件/工作记录/工时记录.md";
const WORKLOG_NOTE = [
  "# 工时记录",
  "",
  "| 时间 | 工时 | 内容 |",
  "| --- | --- | --- |",
  "| 12.20 | 10 | 4：开发 #海亮 |",
  "|  |  | 4：联调 #海亮 #国寿 |",
  "|  |  | 2：自习 |",
  "| 12.21 | 6 | 写文档 #海亮 |",
  "|  |  | 2：评审 #海亮 |",
  "|  |  | 杂项 #学习 |",
  "",
].join("\n");

const work = join(tmpdir(), `qn-1226-feedback-${Date.now()}`);
const vault = join(work, "vault-1226").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, "工作文件", "工作记录"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, WORKLOG_REL), WORKLOG_NOTE, "utf8");
writeFileSync(join(vault, "其他笔记.md"), "# 其他笔记\n\n内容。\n", "utf8");

// 隔离同步状态（测试实例不能连真实服务器；结束恢复）
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
const backupNames = existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : [];
for (const name of backupNames) {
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
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (expr, timeoutMs, pollMs = 180) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child.kill(); } catch {}
  for (const name of backupNames) {
    try { copyFileSync(join(backupDir, name), join(appConfigDir, name)); } catch {}
  }
};
process.on("exit", cleanup);

const setViewport = async (width, height) => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(650);
};

const waitReady = async () => {
  const ready = await waitFor(
    `!!document.querySelector(".vault-pill") && !!document.querySelector(".side-strip-left > *") && !!document.querySelector(".side-strip-right > *")`,
    30000,
  );
  return !!ready;
};

const alignment = async () =>
  JSON.parse(
    await evaluate(
      `(() => {
        const c = (el) => { const r = el.getBoundingClientRect(); return Math.round((r.left + r.right) * 5) / 10; };
        const leftTop = document.querySelector(".topbar .icon-btn");
        const rightTop = document.querySelector(".window-controls .win-btn:last-child");
        const leftStrip = document.querySelector(".side-strip-left > *:first-child");
        const rightStrip = document.querySelector(".side-strip-right > *:first-child");
        if (!leftTop || !rightTop || !leftStrip || !rightStrip) return JSON.stringify({ error: "missing" });
        return JSON.stringify({
          leftTop: c(leftTop), leftStrip: c(leftStrip),
          rightTop: c(rightTop), rightStrip: c(rightStrip),
          winW: innerWidth,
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
  try {
    await setViewport(1400, 900);
  } catch {}
  check(await waitReady(), "应用启动并打开测试仓库（左右图标条就绪）");

  // ============ ① 顶栏左右角与侧边栏图标条对齐 ============
  const a1400 = await alignment();
  check(
    !a1400.error && Math.abs(a1400.leftTop - a1400.leftStrip) <= 1,
    "1400 视口：左上角顶栏按钮与左侧图标条竖向中心对齐",
    JSON.stringify(a1400),
  );
  check(
    !a1400.error && Math.abs(a1400.rightTop - a1400.rightStrip) <= 1,
    "1400 视口：右上角关闭按钮与右侧图标条竖向中心对齐",
    JSON.stringify(a1400),
  );
  await setViewport(1100, 720);
  const a1100 = await alignment();
  check(
    !a1100.error &&
      Math.abs(a1100.leftTop - a1100.leftStrip) <= 1 &&
      Math.abs(a1100.rightTop - a1100.rightStrip) <= 1,
    "1100 视口：左上/右上仍与侧栏图标条对齐",
    JSON.stringify(a1100),
  );
  await setViewport(1400, 900);

  // ============ ② 图标更换（单词本 / 定位 / AI） ============
  const icons = JSON.parse(
    await evaluate(
      `(() => {
        const s = (sel) => document.querySelector(sel)?.querySelector("svg")?.innerHTML ?? "";
        const locateBtn = [...document.querySelectorAll(".panel-head .icon-btn")].find((b) =>
          (b.getAttribute("title") || "").startsWith("定位当前文件"),
        );
        return JSON.stringify({
          files: s('.side-strip-left [title="知识库"]'),
          vocab: s('.side-strip-right [title="单词"]'),
          outline: s('.side-strip-right [title="目录"]'),
          ai: s('.side-strip-right [title="AI"]'),
          locate: locateBtn?.querySelector("svg")?.innerHTML ?? "",
          locateFound: !!locateBtn,
        });
      })()`,
    ),
  );
  check(
    !!icons.vocab && !!icons.files && icons.vocab !== icons.files && icons.files.includes("M4 20h16") && !icons.vocab.includes("M4 20h16"),
    "单词本图标已换成笔记本+字母 A（区别于知识库的建筑图标）",
    JSON.stringify({ vocab: icons.vocab.slice(0, 90), files: icons.files.slice(0, 90) }),
  );
  check(
    icons.locateFound && !!icons.locate && !!icons.outline && icons.locate !== icons.outline && icons.locate.includes("<circle") && !icons.outline.includes("<circle"),
    "定位当前文件图标已换成准星（区别于目录的列表图标）",
    JSON.stringify({ locate: icons.locate.slice(0, 90), outline: icons.outline.slice(0, 90) }),
  );
  check(
    !!icons.ai && !icons.ai.includes("m12 3-1.9") && icons.ai.includes("<rect"),
    "AI 图标已换成方框 AI 字标（不再是四角星）",
    JSON.stringify({ ai: icons.ai.slice(0, 120) }),
  );

  // ============ ③ 工时记录页「报表」 ============
  // 派发 Ctrl+Alt+W（与全局 keydown 监听同一通道；headless 下 CDP 按键常丢焦点）
  await evaluate(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "w", code: "KeyW", ctrlKey: true, altKey: true, bubbles: true, cancelable: true,
      }));
      return true;
    })()`,
  );
  check(await waitFor(`!!document.querySelector(".wl-page")`, 6000), "Ctrl+Alt+W 打开工时记录整页");
  check(await waitFor(`document.querySelectorAll(".wl-day").length === 2`, 6000), "工时记录笔记加载完成（2 天）");

  const reportBtn = await evaluate(
    `(() => {
      const btn = [...document.querySelectorAll(".wl-page .cm-toolbar button")].find((b) =>
        (b.textContent || "").includes("报表"),
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  check(reportBtn === true, "工具栏出现「报表」按钮并已点击");
  check(await waitFor(`!!document.querySelector(".wl-report-dialog")`, 4000), "工时报表弹窗打开");

  const rep = JSON.parse(
    await evaluate(
      `(() => {
        const dlg = document.querySelector(".wl-report-dialog");
        if (!dlg) return JSON.stringify(null);
        const bar = dlg.querySelector(".wl-report-bar");
        const segs = [...dlg.querySelectorAll(".wl-report-seg")].map((s) => {
          const r = s.getBoundingClientRect();
          return { w: Math.round(r.width * 10) / 10, bg: getComputedStyle(s).backgroundColor };
        });
        const rows = [...dlg.querySelectorAll(".wl-report-row")].map((row) => ({
          name: row.querySelector(".wl-report-name")?.textContent ?? "",
          pct: row.querySelector(".wl-report-pct")?.textContent ?? "",
          hours: row.querySelector(".wl-report-hours")?.textContent ?? "",
          count: row.querySelector(".wl-report-count")?.textContent ?? "",
          dot: getComputedStyle(row.querySelector(".wl-report-dot")).backgroundColor,
        }));
        return JSON.stringify({
          title: dlg.querySelector(".quick-capture-title")?.textContent ?? "",
          meta: dlg.querySelector(".wl-report-meta")?.textContent ?? "",
          barW: bar ? Math.round(bar.getBoundingClientRect().width * 10) / 10 : 0,
          segs,
          rows,
        });
      })()`,
    ),
  );
  check(rep?.title === "工时报表" && rep.meta.includes("6 条") && rep.meta.includes("16") && rep.meta.includes("小时"), "报表标题与合计（6 条 · 合计 16 小时）", JSON.stringify({ title: rep?.title, meta: rep?.meta }));
  check(
    rep?.rows.length === 4 && rep.rows[0].name === "#海亮" && rep.rows[0].hours === "10 小时" && rep.rows[0].pct === "62.5%" && rep.rows[0].count === "4 条",
    "图例第一行：#海亮 10 小时 62.5%（4 条）",
    JSON.stringify(rep?.rows),
  );
  const midRows = rep ? rep.rows.slice(1, 3).map((r) => `${r.name}|${r.hours}|${r.pct}|${r.count}`).sort() : [];
  check(
    JSON.stringify(midRows) === JSON.stringify(["#国寿|2 小时|12.5%|1 条", "#学习|2 小时|12.5%|1 条"].sort()),
    "图例中间行：#国寿 / #学习 各 2 小时 12.5%（多标签均分 / 无前缀按当天合计分摊）",
    JSON.stringify(midRows),
  );
  check(
    rep?.rows[3]?.name === "未分类" && rep.rows[3].hours === "2 小时" && rep.rows[3].pct === "12.5%" && rep.rows[3].count === "1 条",
    "未分类殿后：2 小时 12.5%",
    JSON.stringify(rep?.rows[3]),
  );
  const seg0 = rep?.segs[0]?.w ?? 0;
  const segRest = rep ? rep.segs.slice(1) : [];
  check(
    rep?.segs.length === 4 &&
      Math.abs(seg0 - rep.barW * 0.625) <= 1.5 &&
      segRest.length === 3 &&
      segRest.every((s) => Math.abs(s.w - rep.barW * 0.125) <= 1.5) &&
      Math.abs(rep.segs.reduce((sum, s) => sum + s.w, 0) - rep.barW) <= 1.5,
    "堆叠色条宽度按占比（62.5% / 12.5%×3，合计=条宽）",
    JSON.stringify({ barW: rep?.barW, segs: rep?.segs }),
  );
  check(
    !!rep && rep.segs.length === 4 && rep.rows.every((row, i) => row.dot === rep.segs[i]?.bg && row.dot !== "rgba(0, 0, 0, 0)"),
    "图例色点与色条分段颜色一致（同一套色板）",
    JSON.stringify({ dots: rep?.rows.map((r) => r.dot), segs: rep?.segs.map((s) => s.bg) }),
  );

  // Esc 只关报表弹窗，不关工时整页
  await evaluate(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(350);
  const afterEsc = await evaluate(
    `JSON.stringify({ dlg: !!document.querySelector(".wl-report-dialog"), page: !!document.querySelector(".wl-page") })`,
  ).then((s) => JSON.parse(s));
  check(afterEsc.dlg === false && afterEsc.page === true, "Esc 只关闭报表弹窗（工时整页保留）", JSON.stringify(afterEsc));

  // 再打开一次：点 backdrop 关闭也能工作
  await evaluate(
    `(() => {
      const btn = [...document.querySelectorAll(".wl-page .cm-toolbar button")].find((b) =>
        (b.textContent || "").includes("报表"),
      );
      btn?.click();
      return true;
    })()`,
  );
  await waitFor(`!!document.querySelector(".wl-report-dialog")`, 3000);
  await evaluate(`document.querySelector(".menu-backdrop")?.click(); true`);
  await sleep(300);
  check(
    (await evaluate(`!!document.querySelector(".wl-report-dialog")`)) === false,
    "点遮罩关闭报表弹窗",
  );
} catch (err) {
  console.error("脚本异常：", err);
  failures += 1;
} finally {
  cleanup();
}

if (failures > 0) {
  console.log(`\n失败 ${failures} 项`);
  process.exit(1);
}
console.log("\n全部通过 ✓");
