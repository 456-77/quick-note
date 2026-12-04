// 0.39.43 反馈批冒烟（隔离实例 + mock 对话网关）：
// ①「模型自带联网」模式：系统提示自带优先，但 web_search 仍注入做兜底
//    （0.39.48 用户反馈「模型自带的联网搜索功能为什么用不了」——多数网关模型
//    没有内置联网，去掉工具后 native 模式完全无法联网）
// ②「Bing 工具」模式（默认）仍注入 web_search
// ③移动端（UA 仿真）发送后输入框失焦、回复结束后不自动聚焦（不弹键盘）
// 前置：npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9491";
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
const clickReal = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
const enterSend = async (ws) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
};

// ---------------------------------------------------------------- mock 网关
const requests = [];
const mock = http.createServer((req, res) => {
  if (req.method === "GET" && String(req.url).endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
    return;
  }
  if (req.method === "POST" && String(req.url).endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      requests.push(body);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({
        id: "mock-43",
        object: "chat.completion.chunk",
        created: Date.now(),
        model: "mock",
        choices: [{ index: 0, delta: { role: "assistant", content: "收到，这是测试回复。" }, finish_reason: null }],
      });
      send({
        id: "mock-43",
        object: "chat.completion.chunk",
        created: Date.now(),
        model: "mock",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      });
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
const work = join(tmpdir(), `qn-03943-${Date.now()}`);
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

const seedSettings = (webMode) =>
  evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "mock-model",
        aiModelList: ["mock-model"],
        aiExtraHeaders: "",
        aiWebMode: "${webMode}"
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );

const waitAppReady = async () =>
  waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );

/** 打开 AI 面板、发一条消息、等回复。 */
const sendMessage = async (text) => {
  // 面板可能已是激活态（reload 后右栏状态持久化）：快捷键在激活态是"收起"，
  // 只在未激活时才按
  const active = await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
  if (!active) {
    await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true, bubbles: true }))`);
  }
  const panel = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 8000);
  if (!panel) return false;
  const spot = await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.ai-input');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 8) return null;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return { x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height), hit: String(hit?.className ?? hit?.tagName ?? "") };
    })()`,
  );
  if (!spot) return false;
  console.log(`  [send spot] ${text} ${JSON.stringify(spot)}`);
  await clickReal(ws, spot.x, spot.y);
  await sleep(200);
  const focused = await evaluate(ws, `document.activeElement === document.querySelector('.ai-input')`);
  if (!focused) {
    // 抽屉入场动画/遮罩吃掉首次点击：再点一次
    await clickReal(ws, spot.x, spot.y);
    await sleep(250);
  }
  await cdp(ws, "Input.insertText", { text });
  await sleep(150);
  const diag = await evaluate(
    ws,
    `({
      panel: !!document.querySelector('.ai-panel.is-active'),
      input: document.querySelector('.ai-input')?.value ?? null,
      active: String(document.activeElement?.className ?? ""),
    })`,
  );
  console.log(`  [send diag] ${text} ${JSON.stringify(diag)}`);
  await enterSend(ws);
  await sleep(700);
  const afterSend = await evaluate(
    ws,
    `({
      input: document.querySelector('.ai-input')?.value ?? null,
      users: [...document.querySelectorAll('.ai-msg.is-user')].map((el) => el.textContent?.slice(0, 30)),
      error: document.querySelector('.ai-error')?.textContent ?? null,
    })`,
  );
  console.log(`  [send after] ${text} ${JSON.stringify(afterSend)}`);
  return true;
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

  check(!!(await waitAppReady()), "应用启动并列出测试笔记");

  // ---------------------------------------------------------- ① Bing 工具模式（默认）
  await seedSettings("tool");
  await evaluate(ws, "location.reload(); true");
  await sleep(900);
  check(!!(await waitAppReady()), "重载后文件树恢复");
  await sendMessage("工具模式测试");
  const toolReply = await waitFor(ws, `(document.querySelector('.ai-log')?.textContent ?? '').includes('测试回复')`, 12000);
  check(!!toolReply, "工具模式：mock 回复渲染");  const toolReq = requests[requests.length - 1] ?? {};
  const toolNames = Array.isArray(toolReq.tools) ? toolReq.tools.map((t) => t.function?.name ?? t.name) : [];
  const toolSystem = Array.isArray(toolReq.messages) ? String(toolReq.messages[0]?.content ?? "") : "";
  check(toolNames.includes("web_search"), "Bing 工具模式：请求注入 web_search", JSON.stringify(toolNames));
  check(toolSystem.includes("web_search"), "Bing 工具模式：系统提示引导调用工具");

  // ---------------------------------------------------------- ② 模型自带联网
  await seedSettings("native");
  await evaluate(ws, "location.reload(); true");
  await sleep(900);
  check(!!(await waitAppReady()), "native 模式重载恢复");
  const storedMode = await evaluate(
    ws,
    `JSON.parse(localStorage.getItem("quicknote.settings") || "{}").aiWebMode`,
  );
  console.log("  [native stored aiWebMode]", storedMode);
  // 诊断：设置面板里的「联网搜索」分段选中态（与 localStorage 对照）
  await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true }))`);
  await sleep(400);
  await evaluate(ws, `(() => { [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.trim() === 'AI')?.click(); return true; })()`);
  await sleep(300);
  const segState = await evaluate(
    ws,
    `[...document.querySelectorAll('.settings-segmented [role="tab"]')].map((b) => ({ t: b.textContent, on: b.getAttribute('aria-selected') }))`,
  );
  console.log("  [seg]", JSON.stringify(segState));
  // 点一次「模型自带」走正常的 applySettings 通道（排除「直接写 localStorage
  // 与内存 settings 不同步」的可能）
  await evaluate(
    ws,
    `(() => { [...document.querySelectorAll('.settings-segmented [role="tab"]')].find((b) => b.textContent === '模型自带')?.click(); return true; })()`,
  );
  await sleep(300);
  await evaluate(ws, `document.querySelector('.settings-close')?.click(); true`);
  await sleep(300);
  const requestsBefore = requests.length;
  await sendMessage("模型自带联网测试");
  const nativeReply = await waitFor(
    ws,
    `(document.querySelector('.ai-log')?.textContent ?? '').includes('测试回复')`,
    12000,
  );
  check(!!nativeReply, "native 模式：mock 回复渲染");
  const nativeReq = requests[requests.length - 1] ?? {};
  console.log("  [native request index]", requests.length - requestsBefore, "model=", String(nativeReq.model ?? ""), "system8=", String(nativeReq.messages?.[0]?.content ?? "").split("\n")[10]);
  const nativeTools = Array.isArray(nativeReq.tools) ? nativeReq.tools.map((t) => t.function?.name ?? t.name) : [];
  const nativeSystem = Array.isArray(nativeReq.messages) ? String(nativeReq.messages[0]?.content ?? "") : "";
  check(nativeTools.includes("web_search"), "模型自带联网：仍保留 web_search 兜底（多数网关模型没有内置联网）", JSON.stringify(nativeTools));
  check(
    nativeSystem.includes("自带联网搜索能力") && nativeSystem.includes("web_search"),
    "模型自带联网：系统提示改为自带优先、工具兜底",
    nativeSystem.slice(0, 160),
  );

  // ---------------------------------------------------------- ③ 移动端发送后不自动聚焦
  await cdp(ws, "Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    platform: "Android",
  });
  await evaluate(ws, "location.reload(); true");
  await sleep(1200);
  const mobileReady = await waitFor(ws, `document.documentElement.classList.contains('qn-mobile')`, 15000);
  check(!!mobileReady, "移动端 UA 仿真生效（html.qn-mobile）");
  if (mobileReady) {
    // 移动端右抽屉在无头仿真下未滑入视口（输入框坐标在屏外），改为程序化
    // 聚焦 + Enter：验证的是发送路径里的 blur / finally 不 focus 行为本身
    const usersBefore = await evaluate(ws, `document.querySelectorAll('.ai-msg.is-user').length`);
    const assistantsBefore = await evaluate(ws, `document.querySelectorAll('.ai-msg.is-assistant').length`);
    const reqBefore = requests.length;
    const sent = await evaluate(
      ws,
      `(() => {
        const input = document.querySelector('.ai-input');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, '移动端键盘测试');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    check(!!sent, "移动端：输入框聚焦并触发发送");
    await sleep(800);
    const during = await evaluate(
      ws,
      `({ tag: document.activeElement?.tagName ?? "", cls: document.activeElement?.className ?? "" })`,
    );
    check(
      !(during.tag === "TEXTAREA" && String(during.cls).includes("ai-input")),
      "发送后输入框失焦（键盘收起）",
      JSON.stringify(during),
    );
    const sentReq = requests.length - reqBefore;
    const usersNow = await evaluate(ws, `document.querySelectorAll('.ai-msg.is-user').length`);
    check(sentReq >= 1 && usersNow > usersBefore, "移动端：消息已发出（请求 + 用户气泡）", `req=${sentReq} users=${usersBefore}->${usersNow}`);
    const replied = await waitFor(
      ws,
      `document.querySelectorAll('.ai-msg.is-assistant').length > ${assistantsBefore}`,
      12000,
    );
    check(!!replied, "移动端：回复渲染");
    await sleep(600);
    const after = await evaluate(
      ws,
      `({ tag: document.activeElement?.tagName ?? "", cls: document.activeElement?.className ?? "" })`,
    );
    check(
      !(after.tag === "TEXTAREA" && String(after.cls).includes("ai-input")),
      "回复结束后不自动聚焦输入框（不弹键盘）",
      JSON.stringify(after),
    );
  }
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  cleanup();
}

console.log(failures === 0 ? "\n0.39.43 冒烟全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
