// 0.39.41 反馈批冒烟（隔离实例 + mock 模型列表/对话网关）：
// ①模型下拉在窄右栏里不被裁切、chip 不被压缩成单字符
// ②AI 回复表格上滚轮能滚动对话（overscroll-behavior 只锁横向）
// ③run_shell_command 仍正常（CREATE_NO_WINDOW 不影响管道输出）
// 前置：npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9495";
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
const MODELS = ["deepseek-v4.1-flash", "glm-4v-flash", "very-long-model-name-for-layout-check"];
const tableHeader = "| 序号 | 类型 | 描述 | 优先级 | 处理方式 | 责任方 | 备注 | 状态 |\n| --- | --- | --- | --- | --- | --- | --- | --- |";
const tableRows = Array.from({ length: 14 }, (_, i) =>
  `| ${i + 1} | 系统级检查点 | 这是一段较长的表格描述用于撑开横向滚动宽度 ${i + 1} | 高 | 不接入 | 业务团队 | 备注说明 ${i + 1} | 待确认 |`,
).join("\n");
const reply = [
  "下面是筛选规则表：",
  "",
  tableHeader,
  tableRows,
  "",
  "补充说明：",
  ...Array.from({ length: 16 }, (_, i) => `第 ${i + 1} 段说明文字，用于让对话区域产生足够的纵向滚动空间。`),
].join("\n");

const mock = http.createServer((req, res) => {
  const url = String(req.url);
  if (req.method === "GET" && url.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: MODELS.map((id) => ({ id })) }));
    return;
  }
  if (req.method === "POST" && url.endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const chunk = (delta, finish = null) =>
        send({
          id: "mock-41",
          object: "chat.completion.chunk",
          created: Date.now(),
          model: "mock",
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
      chunk({ role: "assistant", content: reply });
      chunk({ role: "assistant" }, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03941-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n正文。\n", "utf8");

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

  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "deepseek-v4.1-flash",
        aiModelList: ${JSON.stringify(MODELS)},
        aiExtraHeaders: ""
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

  // ---------------------------------------------------------- ① 模型菜单不越界 + chip 宽度
  await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true, bubbles: true }))`);
  const aiPanelUp = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 6000);
  check(!!aiPanelUp, "打开 AI 对话面板");
  const chipBox = await evaluate(
    ws,
    `(() => {
      const chip = document.querySelector('.ai-model-chip');
      const label = document.querySelector('.ai-model-label');
      if (!chip) return null;
      const r = chip.getBoundingClientRect();
      return { width: Math.round(r.width), text: label?.textContent ?? "" };
    })()`,
  );
  check(!!chipBox && chipBox.width >= 64 && String(chipBox.text).includes("deepseek"), "模型 chip 不再被压成单字符", JSON.stringify(chipBox));
  await evaluate(ws, `document.querySelector('.ai-model-chip')?.click(); true`);
  const menuUp = await waitFor(ws, `!!document.querySelector('.ai-model-menu')`, 4000);
  check(!!menuUp, "模型下拉打开");
  const layout = await evaluate(
    ws,
    `(() => {
      const menu = document.querySelector('.ai-model-menu');
      const panel = document.querySelector('.ai-panel');
      if (!menu || !panel) return null;
      const m = menu.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      const firstRow = menu.querySelector('.ai-model-name');
      return {
        menu: { left: Math.round(m.left), right: Math.round(m.right), width: Math.round(m.width) },
        panel: { left: Math.round(p.left), right: Math.round(p.right), width: Math.round(p.width) },
        rowText: firstRow?.textContent ?? "",
        rowOverflow: firstRow ? firstRow.scrollWidth - firstRow.clientWidth : 0,
      };
    })()`,
  );
  check(
    !!layout && layout.menu.left >= layout.panel.left - 1 && layout.menu.right <= layout.panel.right + 1,
    "菜单整体落在右栏面板内（不再被 aside 裁掉左缘）",
    JSON.stringify(layout),
  );
  check(!!layout && layout.menu.width >= 190, "菜单宽度可用（不小于 190px）", JSON.stringify(layout?.menu));
  await evaluate(ws, `document.querySelector('.ai-model-backdrop')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); true`);
  await sleep(200);

  // ---------------------------------------------------------- ② 表格上滚轮滚动对话
  const inputSpot = await evaluate(
    ws,
    `(() => { const r = document.querySelector('.ai-input').getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`,
  );
  await clickReal(ws, inputSpot.x, inputSpot.y);
  await sleep(150);
  await cdp(ws, "Input.insertText", { text: "给我一个表格" });
  await sleep(150);
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const tableUp = await waitFor(ws, `!!document.querySelector('.ai-table-wrap table')`, 12000);
  check(!!tableUp, "mock 回复渲染出表格");
  const wheelBefore = await evaluate(
    ws,
    `(() => {
      const log = document.querySelector('.ai-log');
      const wrap = document.querySelector('.ai-table-wrap');
      if (!log || !wrap) return null;
      log.scrollTop = 0;
      const r = wrap.getBoundingClientRect();
      const cs = getComputedStyle(wrap);
      return {
        x: r.left + Math.min(120, r.width / 2),
        y: r.top + 16,
        scrollTop: log.scrollTop,
        overscrollX: cs.overscrollBehaviorX,
        overscrollY: cs.overscrollBehaviorY,
        tableScrollable: wrap.scrollWidth > wrap.clientWidth,
      };
    })()`,
  );
  check(!!wheelBefore && wheelBefore.overscrollY !== "contain", "表格容器不再锁纵向滚动链", JSON.stringify(wheelBefore));
  if (wheelBefore) {
    // 模拟「光标聚焦到表格上」：先点击表格，再滚轮
    await clickReal(ws, wheelBefore.x, wheelBefore.y);
    await sleep(200);
    await cdp(ws, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: wheelBefore.x,
      y: wheelBefore.y,
      deltaX: 0,
      deltaY: 320,
      modifiers: 0,
    });
    await sleep(400);
    const wheelAfter = await evaluate(ws, `document.querySelector('.ai-log')?.scrollTop ?? 0`);
    check(wheelAfter > 0, "表格上滚轮能滚动对话（页面可上下移动）", `scrollTop=${wheelAfter}`);
  }

  // ---------------------------------------------------------- ③ run_shell_command 正常
  const shellResult = await evaluate(
    ws,
    `window.__TAURI_INTERNALS__.invoke("run_shell_command", { command: "echo smoke-ok", cwd: null, timeoutMs: 10000 })`,
  );
  check(
    !!shellResult && shellResult.exitCode === 0 && String(shellResult.stdout).includes("smoke-ok"),
    "run_shell_command 输出正常（CREATE_NO_WINDOW 不影响管道）",
    JSON.stringify(shellResult),
  );
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  cleanup();
}

console.log(failures === 0 ? "\n0.39.41 冒烟全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
