// GUI 回归（0.40.19→0.40.20，12-25 晚反馈 + 12-26 报表改版）：
//   1) 顶栏左上角按钮与左侧图标条、右上角关闭按钮与右侧图标条竖向中心对齐
//      （1400 与 1100 视口都对齐）。
//   2) 单词本图标与知识库图标不同（新笔记本+字母 A）；定位当前文件图标与
//      目录图标不同（准星）；AI 图标换成方框 AI 字标（不再是四角星）。
//   3) 工时记录页报表（0.40.20 起为页面内视图，不再是弹窗）：「列表 / 报表」
//      切换；KPI 卡（16 小时/2 天/6 条/日均 8）；环形图 4 段占比 62.5%/12.5%×3；
//      每日趋势堆叠柱（12.20 满高 10h = 60/20/20%，12.21 60% 高 6h = 66.7/33.3%）；
//      星期分布 7 柱；条目排行 Top5（开发 4h 满条、自习/写文档/评审 2h 50%）；
//      Esc 从报表退回列表（不关整页），列表再 Esc 关整页。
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

  // ============ ③ 工时记录页「报表」（0.40.20：页面内视图 + 多样图表） ============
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
  check(await waitFor(`!!document.querySelector(".wl-view-switch")`, 3000), "工具栏出现「列表 / 报表」视图切换");
  const switched = await evaluate(
    `(() => {
      const tab = [...document.querySelectorAll(".wl-view-tab")].find((b) => (b.textContent || "").includes("报表"));
      if (!tab) return false;
      tab.click();
      return true;
    })()`,
  );
  check(switched === true, "点「报表」切到报表视图");
  check(await waitFor(`!!document.querySelector(".wl-report-view")`, 3000), "报表在页面内展示（.wl-report-view）");
  const viewMode = JSON.parse(
    await evaluate(
      `JSON.stringify({
        dialog: !!document.querySelector(".wl-report-dialog"),
        list: !!document.querySelector(".cm-list"),
        backdrop: !!document.querySelector(".menu-backdrop"),
      })`,
    ),
  );
  check(
    viewMode.dialog === false && viewMode.list === false && viewMode.backdrop === false,
    "报表不是弹窗（无 dialog/backdrop，列表让位）",
    JSON.stringify(viewMode),
  );

  const rep = JSON.parse(
    await evaluate(
      `(() => {
        const view = document.querySelector(".wl-report-view");
        if (!view) return JSON.stringify(null);
        const norm = (s) => (s || "").replace(/\\s+/g, "");
        const kpis = [...view.querySelectorAll(".wl-kpi")].map((el) => ({
          label: norm(el.querySelector(".wl-kpi-label")?.textContent),
          value: norm(el.querySelector(".wl-kpi-value")?.textContent),
        }));
        const C = 2 * Math.PI * 54;
        const donutSegs = [...view.querySelectorAll(".wl-donut-seg")].map((c) => {
          const len = Number.parseFloat(c.getAttribute("stroke-dasharray") || "0");
          return { len, ratio: len / C, stroke: getComputedStyle(c).stroke };
        });
        const rows = [...view.querySelectorAll(".wl-report-row")].map((row) => ({
          name: row.querySelector(".wl-report-name")?.textContent ?? "",
          pct: row.querySelector(".wl-report-pct")?.textContent ?? "",
          hours: row.querySelector(".wl-report-hours")?.textContent ?? "",
          count: row.querySelector(".wl-report-count")?.textContent ?? "",
          dot: getComputedStyle(row.querySelector(".wl-report-dot")).backgroundColor,
        }));
        const timelineCols = [...view.querySelectorAll(".wl-card-timeline .wl-bar-col")].map((col) => ({
          label: col.querySelector(".wl-bar-label")?.textContent ?? "",
          value: col.querySelector(".wl-bar-value")?.textContent ?? "",
          stackH: col.querySelector(".wl-bar-stack")?.style.height ?? "",
          segs: [...col.querySelectorAll(".wl-bar-seg")].map((s) => ({
            h: Number.parseFloat(s.style.height || "0"),
            bg: getComputedStyle(s).backgroundColor,
          })),
        }));
        const weekCols = [...view.querySelectorAll(".wl-week-col")].map((col) => ({
          label: col.querySelector(".wl-bar-label")?.textContent ?? "",
          title: col.getAttribute("title") ?? "",
          stackH: col.querySelector(".wl-bar-stack")?.style.height ?? "",
        }));
        const ranks = [...view.querySelectorAll(".wl-rank-row")].map((row) => ({
          text: row.querySelector(".wl-rank-text")?.textContent ?? "",
          date: row.querySelector(".wl-rank-date")?.textContent ?? "",
          hours: row.querySelector(".wl-rank-hours")?.textContent ?? "",
          barW: row.querySelector(".wl-rank-bar")?.style.width ?? "",
        }));
        return JSON.stringify({
          meta: norm(document.querySelector(".wl-page .cm-scan-meta")?.textContent),
          kpis,
          donutCenter: norm(view.querySelector(".wl-donut-center")?.textContent),
          donutCount: donutSegs.length,
          donutSegs,
          rows,
          timelineCols,
          weekCols,
          ranks,
        });
      })()`,
    ),
  );
  check(rep?.meta === "2天·6条·16小时", "工具栏统计：2 天 · 6 条 · 16 小时", JSON.stringify(rep?.meta));
  const kpiMap = rep ? Object.fromEntries(rep.kpis.map((k) => [k.label, k.value])) : {};
  check(
    kpiMap["总工时"] === "16小时" &&
      kpiMap["记录天数"] === "2天" &&
      kpiMap["条目数"] === "6条" &&
      kpiMap["日均工时"] === "8小时/天",
    "KPI 卡：总工时 16 小时 / 记录天数 2 天 / 条目数 6 条 / 日均 8 小时/天",
    JSON.stringify(kpiMap),
  );
  check(
    rep?.donutCenter === "16小时" && rep?.donutCount === 4,
    "环形图：4 段 + 中心合计 16 小时",
    JSON.stringify({ center: rep?.donutCenter, count: rep?.donutCount }),
  );
  check(
    rep?.donutSegs.length === 4 &&
      Math.abs(rep.donutSegs[0].ratio - 0.625) <= 0.002 &&
      rep.donutSegs.slice(1).every((s) => Math.abs(s.ratio - 0.125) <= 0.002) &&
      Math.abs(rep.donutSegs.reduce((sum, s) => sum + s.ratio, 0) - 1) <= 0.004,
    "环形图弧长按占比（62.5% / 12.5%×3，合计 100%）",
    JSON.stringify(rep?.donutSegs?.map((s) => Number(s.ratio.toFixed(4)))),
  );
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
    rep?.rows[3]?.name === "未分类" && rep.rows[3].hours === "2 小时" && rep.rows[3].pct === "12.5%",
    "未分类殿后：2 小时 12.5%",
    JSON.stringify(rep?.rows[3]),
  );
  check(
    !!rep && rep.donutSegs.length === 4 && rep.rows.every((row, i) => row.dot === rep.donutSegs[i]?.stroke && row.dot !== "rgba(0, 0, 0, 0)"),
    "图例色点与环形图分段同色（同一套色板）",
    JSON.stringify({ dots: rep?.rows.map((r) => r.dot), strokes: rep?.donutSegs.map((s) => s.stroke) }),
  );
  check(
    rep?.timelineCols.length === 2 &&
      rep.timelineCols[0].label === "12.20" &&
      rep.timelineCols[1].label === "12.21" &&
      Math.abs(Number.parseFloat(rep.timelineCols[0].stackH) - 100) <= 0.1 &&
      Math.abs(Number.parseFloat(rep.timelineCols[1].stackH) - 60) <= 0.1 &&
      rep.timelineCols[0].value === "10" &&
      rep.timelineCols[1].value === "6",
    "每日趋势柱状图：12.20 满高 10h / 12.21 60% 高 6h",
    JSON.stringify(rep?.timelineCols),
  );
  check(
    rep?.timelineCols[0]?.segs.length === 3 &&
      Math.abs(rep.timelineCols[0].segs[0].h - 60) <= 0.1 &&
      Math.abs(rep.timelineCols[0].segs[1].h - 20) <= 0.1 &&
      Math.abs(rep.timelineCols[0].segs[2].h - 20) <= 0.1 &&
      rep.timelineCols[1]?.segs.length === 2 &&
      Math.abs(rep.timelineCols[1].segs[0].h - 66.67) <= 0.1 &&
      Math.abs(rep.timelineCols[1].segs[1].h - 33.33) <= 0.1,
    "每日趋势柱内按标签堆叠（12.20：60/20/20%，12.21：66.7/33.3%）",
    JSON.stringify(rep?.timelineCols.map((c) => c.segs.map((s) => s.h))),
  );
  check(
    rep?.timelineCols[0]?.segs[0]?.bg === rep?.donutSegs[0]?.stroke &&
      rep?.timelineCols[0]?.segs[2]?.bg === rep?.donutSegs[3]?.stroke,
    "堆叠柱分段与环形图同标签同色（未分类同灰）",
    JSON.stringify({ segs: rep?.timelineCols[0]?.segs.map((s) => s.bg), donut: rep?.donutSegs.map((s) => s.stroke) }),
  );
  const wdIdx = (label) => {
    const [m, d] = label.split(".").map(Number);
    let year = new Date().getFullYear();
    const cand = new Date(year, m - 1, d);
    if (cand.getTime() - Date.now() > 60 * 86400000) year -= 1;
    return (new Date(year, m - 1, d).getDay() + 6) % 7;
  };
  const weekLabels = rep?.weekCols.map((c) => c.label) ?? [];
  const weekIdx20 = wdIdx("12.20");
  const weekIdx21 = wdIdx("12.21");
  check(
    weekLabels.length === 7 &&
      weekLabels[0] === "周一" &&
      weekLabels[6] === "周日" &&
      (rep.weekCols[weekIdx20]?.title ?? "").includes("10 小时") &&
      (rep.weekCols[weekIdx21]?.title ?? "").includes("6 小时") &&
      Math.abs(Number.parseFloat(rep.weekCols[weekIdx20]?.stackH || "0") - 100) <= 0.1 &&
      Math.abs(Number.parseFloat(rep.weekCols[weekIdx21]?.stackH || "0") - 60) <= 0.1,
    "星期分布：周一..周日 7 柱，两天落在对应星期（100% / 60%）",
    JSON.stringify(rep?.weekCols),
  );
  check(
    rep?.ranks.length === 5 &&
      rep.ranks[0].text === "开发" &&
      rep.ranks[0].date === "12.20" &&
      rep.ranks[0].hours === "4 小时" &&
      Math.abs(Number.parseFloat(rep.ranks[0].barW) - 100) <= 0.5 &&
      rep.ranks[1].text === "联调",
    "条目排行：Top5 首行 开发 4 小时（满条）",
    JSON.stringify(rep?.ranks),
  );
  check(
    rep?.ranks[2]?.text === "自习" &&
      rep.ranks[2].hours === "2 小时" &&
      Math.abs(Number.parseFloat(rep.ranks[2].barW) - 50) <= 0.5 &&
      rep.ranks[3]?.text === "写文档" &&
      rep.ranks[4]?.text === "评审",
    "条目排行：2 小时条目按日期升序（自习/写文档/评审）条宽 50%",
    JSON.stringify(rep?.ranks.slice(2)),
  );

  // Esc 从报表退回列表（不关整页）
  await evaluate(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(350);
  const escBack = JSON.parse(
    await evaluate(
      `JSON.stringify({ view: !!document.querySelector(".wl-report-view"), list: !!document.querySelector(".cm-list"), page: !!document.querySelector(".wl-page") })`,
    ),
  );
  check(
    escBack.view === false && escBack.list === true && escBack.page === true,
    "Esc 从报表退回列表（工时整页保留）",
    JSON.stringify(escBack),
  );

  // 再切报表 → 点「列表」页签也能回来
  await evaluate(
    `(() => {
      [...document.querySelectorAll(".wl-view-tab")].find((b) => (b.textContent || "").includes("报表"))?.click();
      return true;
    })()`,
  );
  await waitFor(`!!document.querySelector(".wl-report-view")`, 3000);
  await evaluate(
    `(() => {
      [...document.querySelectorAll(".wl-view-tab")].find((b) => (b.textContent || "").includes("列表"))?.click();
      return true;
    })()`,
  );
  await sleep(300);
  check(
    (await evaluate(`!!document.querySelector(".cm-list") && !document.querySelector(".wl-report-view")`)) === true,
    "点「列表」页签切回列表",
  );

  // 列表态按 Esc → 关闭工时整页
  await evaluate(
    `(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(350);
  check(
    (await evaluate(`!!document.querySelector(".wl-page")`)) === false,
    "列表态按 Esc 关闭工时整页",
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
