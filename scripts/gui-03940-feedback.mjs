// 0.39.40 反馈批冒烟（隔离实例 + 临时仓库 + 本地 mock 模型列表网关）：
// ①AI 供应商只填 Base URL/API Key → 自动获取模型列表并默认选中；对话框可切换模型
// ②表名后紧跟「.」悬停也能出 DDL 弹窗
// ③代码块编辑/聚焦态取消自动换行（行内横滑 + 滑杆 + 光标跟随）
// 前置：npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9497";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "release", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先 npm run tauri build -- --no-bundle --config ...）");
  process.exit(2);
}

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ws, expression, timeoutMs, pollMs = 250) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expression).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

// ---------------------------------------------------------------- mock 网关
const LONG_LINE = `const veryLongLine = "${"x".repeat(420)}"; // 长行`;
const mock = http.createServer((req, res) => {
  if (req.method === "GET" && String(req.url).endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model-a" }, { id: "mock-model-b" }] }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03940-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
const note = [
  "# 测试笔记",
  "",
  "hsdt_basic_data_table.",
  "",
  "```js",
  LONG_LINE,
  "const second = 2;",
  "```",
  "",
].join("\n");
writeFileSync(join(vault, "测试笔记.md"), note, "utf8");
writeFileSync(
  join(vault, ".quicknote", "数据库表DDL.md"),
  [
    "# 数据库表 DDL",
    "",
    "```sql",
    "-- @tags: 中粮",
    "CREATE TABLE hsdt_basic_data_table (",
    "  id bigint primary key,",
    "  doc_type_code varchar(64)",
    ");",
    "```",
    "",
  ].join("\n"),
  "utf8",
);

const child = spawn(exe, [vault], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  },
  stdio: "ignore",
  detached: false,
});

let ws = null;
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    mock.close();
  } catch {}
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

const clickReal = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};

try {
  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    await sleep(400);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const list = await res.json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target =
        pages.find((t) => String(t.url).includes("tauri.localhost")) ??
        pages.find((t) => /quick\s*note/i.test(String(t.title))) ??
        pages[0] ??
        null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现（WebView2 端口未开）");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp(ws, "Runtime.enable");

  const treeReady = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!treeReady, "应用启动并列出测试笔记");
  if (!treeReady) throw new Error("文件树未就绪");

  // AI 供应商：只填 Base URL / API Key，模型留空（模型列表应由程序自动获取）
  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "",
        aiModelList: [],
        aiExtraHeaders: "",
        codeBlockWrap: false
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await evaluate(ws, "location.reload(); true");
  await sleep(900);
  const reloaded = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!reloaded, "重载后文件树恢复");
  if (!reloaded) throw new Error("重载失败");

  // ---------------------------------------------------------- ① 设置页自动获取模型列表
  await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true }))`);
  const settingsUp = await waitFor(ws, `!!document.querySelector('.settings-panel')`, 6000);
  check(!!settingsUp, "打开设置面板");
  await evaluate(ws, `(() => { [...document.querySelectorAll('.settings-nav-item')].find((b) => b.textContent.trim() === 'AI')?.click(); return true; })()`);
  const autoFilled = await waitFor(
    ws,
    `(() => {
      const input = document.querySelector('.settings-ai-model input');
      return !!input && input.value === "mock-model-a";
    })()`,
    10000,
  );
  check(!!autoFilled, "只填 Base URL/API Key 后自动获取列表并选中第一个模型");
  const modelUi = await evaluate(
    ws,
    `({
      options: [...document.querySelectorAll('#qn-ai-model-options option')].map((o) => o.value),
      hint: document.querySelector('.settings-ai-model')?.parentElement?.textContent ?? "",
    })`,
  );
  check(
    Array.isArray(modelUi.options) && modelUi.options.length === 2 && modelUi.options.includes("mock-model-b"),
    "模型 datalist 渲染供应商全部模型",
    JSON.stringify(modelUi),
  );
  const persisted = await evaluate(
    ws,
    `(() => { const s = JSON.parse(localStorage.getItem("quicknote.settings") || "{}"); return { model: s.aiModel, list: s.aiModelList }; })()`,
  );
  check(persisted.model === "mock-model-a" && Array.isArray(persisted.list) && persisted.list.length === 2, "模型列表与选中项写回设置", JSON.stringify(persisted));
  // 刷新按钮存在且可用
  const refreshBtn = await evaluate(ws, `[...document.querySelectorAll('.settings-ai-model button')].map((b) => b.textContent).join("|")`);
  check(String(refreshBtn).includes("获取模型列表") || String(refreshBtn).includes("刷新"), "设置页有获取模型列表按钮", String(refreshBtn));
  await evaluate(ws, `document.querySelector('.settings-close')?.click(); true`);
  await sleep(400);

  // ---------------------------------------------------------- ① 对话框切换模型
  await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true, bubbles: true }))`);
  const aiPanelUp = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 6000);
  check(!!aiPanelUp, "打开 AI 对话面板");
  await evaluate(ws, `document.querySelector('.ai-model-chip')?.click(); true`);
  const menuUp = await waitFor(ws, `!!document.querySelector('.ai-model-menu')`, 4000);
  check(!!menuUp, "模型 chip 打开切换下拉");
  const menuRows = await evaluate(ws, `[...document.querySelectorAll('.ai-model-row .ai-model-name')].map((el) => el.textContent)`);
  check(Array.isArray(menuRows) && menuRows.length === 2, "下拉列出全部模型（来自缓存列表）", JSON.stringify(menuRows));
  await evaluate(ws, `(() => { [...document.querySelectorAll('.ai-model-row')].find((r) => r.textContent.includes('mock-model-b'))?.click(); return true; })()`);
  await sleep(300);
  const chipAfter = await evaluate(ws, `document.querySelector('.ai-model-chip .ai-model-label')?.textContent`);
  const modelAfter = await evaluate(ws, `JSON.parse(localStorage.getItem("quicknote.settings") || "{}").aiModel`);
  check(chipAfter === "mock-model-b" && modelAfter === "mock-model-b", "对话框切换模型生效并写回设置", `${chipAfter}/${modelAfter}`);

  // ---------------------------------------------------------- ② DDL 尾点弹窗
  await evaluate(ws, `document.querySelector('.ai-panel-head .icon-btn[title="历史对话"]')?.click(); true`);
  await evaluate(
    ws,
    `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记')); row?.click(); return !!row; })()`,
  );
  const ddlMarked = await waitFor(ws, `!!document.querySelector('.qn-ddl-known')`, 12000);
  check(!!ddlMarked, "DDL 库加载后正文表名高亮");
  if (ddlMarked) {
    const spot = await evaluate(
      ws,
      `(() => {
        const span = [...document.querySelectorAll('.qn-ddl-known')].find((el) => el.textContent.includes('hsdt_basic_data_table'));
        if (!span) return null;
        const r = span.getBoundingClientRect();
        return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
      })()`,
    );
    if (spot) {
      // 两次不同位置的 mouseMoved：浏览器只在位置变化时派发事件
      await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4, button: "none" });
      await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none" });
      let tipUp = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip')`, 2500, 150);
      if (!tipUp) {
        // 兜底：页面内合成 mousemove（坐标相同，CM hoverTooltip 直接消费）
        await evaluate(
          ws,
          `(() => {
            const span = [...document.querySelectorAll('.qn-ddl-known')].find((el) => el.textContent.includes('hsdt_basic_data_table'));
            const r = span.getBoundingClientRect();
            const opts = { bubbles: true, clientX: r.left + Math.min(40, r.width / 2), clientY: r.top + r.height / 2 };
            span.dispatchEvent(new MouseEvent('mousemove', opts));
            span.dispatchEvent(new MouseEvent('mouseover', opts));
            return true;
          })()`,
        );
        tipUp = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip')`, 2500, 150);
      }
      check(!!tipUp, "表名后紧跟「.」悬停仍弹出 DDL 卡");
      const tipText = await evaluate(ws, `document.querySelector('.qn-ddl-tip')?.textContent?.slice(0, 120) ?? ""`);
      check(String(tipText).includes("hsdt_basic_data_table") && String(tipText).includes("CREATE TABLE"), "弹窗内容是这张表的建表语句", String(tipText));
      await evaluate(ws, `document.querySelector('.qn-ddl-tip')?.remove(); true`);
    } else {
      check(false, "未找到表名高亮节点（无法悬停）");
    }
  }

  // ---------------------------------------------------------- ③ 代码块编辑态不折行
  const wrapOff = await waitFor(ws, `!!document.querySelector('.cm-line.cm-lp-codewrap-off[data-codewrap]')`, 8000);
  check(!!wrapOff, "全局关换行后代码块渲染态不折行");
  const codeLineSpot = await evaluate(
    ws,
    `(() => {
      const line = [...document.querySelectorAll('.cm-line.cm-lp-codewrap-off')].find((el) => el.textContent.includes('const veryLongLine'));
      if (!line) return null;
      const r = line.getBoundingClientRect();
      return { x: r.left + 120, y: r.top + r.height / 2 };
    })()`,
  );
  if (codeLineSpot) {
    await clickReal(ws, codeLineSpot.x, codeLineSpot.y);
    await sleep(500);
    const editState = await evaluate(
      ws,
      `({
        off: document.querySelectorAll('.cm-line.cm-lp-codewrap-off[data-codewrap]').length,
        inlineBar: document.querySelectorAll('.cm-lp-codescroll.is-inline').length,
        selectionInBlock: (() => {
          const el = document.querySelector('.cm-line.cm-lp-codewrap-off[data-codewrap]');
          return !!el;
        })(),
      })`,
    );
    check(editState.off >= 4 && editState.inlineBar >= 1, "聚焦/编辑代码块时仍不折行，且行内滑杆在", JSON.stringify(editState));
    // 光标移到行尾：行内偏移应跟随（End 键）
    await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await sleep(600);
    const scrolled = await evaluate(
      ws,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line.cm-lp-codewrap-off')].find((el) => el.textContent.includes('const veryLongLine'));
        const scroller = document.querySelector('.cm-scroller');
        return {
          line: line?.scrollLeft ?? 0,
          page: scroller?.scrollLeft ?? 0,
          overflow: (scroller?.scrollWidth ?? 0) - (scroller?.clientWidth ?? 0),
        };
      })()`,
    );
    check(scrolled.line > 0, "光标到长行行尾时行内自动横移（可见性跟随）", JSON.stringify(scrolled));
    // 页面级零横滚：scrollLeft 允许亚像素（CM 光标定位会留 <1px），关键是无横向溢出
    check(Math.abs(scrolled.page) < 2 && scrolled.overflow <= 1, "页面级零横滚（只有代码块内部滑动）", JSON.stringify(scrolled));
    // 纵向 Shift+滚轮横滑仍然可用
    const beforeWheel = scrolled.line;
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: codeLineSpot.x,
      y: codeLineSpot.y,
      deltaX: -160,
      deltaY: 0,
      modifiers: 0,
    });
    await sleep(300);
    const afterWheel = await evaluate(
      ws,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line.cm-lp-codewrap-off')].find((el) => el.textContent.includes('const veryLongLine'));
        return line?.scrollLeft ?? 0;
      })()`,
    );
    check(afterWheel !== beforeWheel, "编辑态横向滚轮可继续平移块内内容", `${beforeWheel} -> ${afterWheel}`);
  } else {
    check(false, "未找到长行代码行");
  }
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  cleanup();
}

console.log(failures === 0 ? "\n0.39.40 冒烟全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
