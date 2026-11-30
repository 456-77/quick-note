// 0.39.38 AI agent P1 冒烟（隔离实例 + 临时仓库 + 本地 mock SSE 网关）：
// 验证 plugin-http 流式传输、xsAI 工具循环、写工具确认、编辑器插入、UI 卡片。
// 前置：npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9499";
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
  const r = await cdp(ws, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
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
const requests = [];
const mock = http.createServer((req, res) => {
  if (req.method !== "POST" || !String(req.url).endsWith("/chat/completions")) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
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
    const chunk = (delta, finish = null) =>
      send({
        id: "mock-1",
        object: "chat.completion.chunk",
        created: Date.now(),
        model: "mock",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = messages.some((message) => message?.role === "tool");
    if (!hasToolResult) {
      chunk({ role: "assistant", content: "我来把标记插入当前笔记。" });
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_mock_1",
            type: "function",
            function: { name: "insert_at_cursor", arguments: "" },
          },
        ],
      });
      const args = JSON.stringify({ text: "\n\nAI-AGENT-SMOKE\n" });
      chunk({ role: "assistant", tool_calls: [{ index: 0, function: { arguments: args.slice(0, 9) } }] });
      chunk({ role: "assistant", tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }] });
      chunk({ role: "assistant" }, "tool_calls");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    chunk({ role: "assistant", content: "已插入到当前笔记末尾。" });
    chunk({ role: "assistant" }, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-ai-${Date.now()}`);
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
    // 本机 mock 网关不走系统代理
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

  // 写入 AI 设置（mock 网关）后 reload 让 getSettings 重新读取
  const seeded = await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "mock-model",
        aiExtraHeaders: ""
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  check(!!seeded, "写入 mock AI 设置");
  await evaluate(ws, "location.reload(); true");
  await sleep(800);
  const reloaded = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!reloaded, "重载后文件树恢复");
  if (!reloaded) throw new Error("重载失败");

  // 打开笔记
  await evaluate(
    ws,
    `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记')); row?.click(); return !!row; })()`,
  );
  const opened = await waitFor(
    ws,
    `!!(document.querySelectorAll('.cm-line').length > 1 && document.querySelector('.tabbar .tab'))`,
    20000,
  );
  check(!!opened, "打开测试笔记");
  await sleep(500);

  // 切到 AI 面板（IDEA 语义：未激活才点）
  await evaluate(
    ws,
    `(() => { const btn = document.querySelector('.side-strip-right button[title="AI"]'); btn?.click(); return !!btn; })()`,
  );
  let aiReady = await waitFor(
    ws,
    `!!document.querySelector('.ai-panel.is-active .ai-input')`,
    10000,
  );
  if (!aiReady) {
    // 默认面板恰好是 AI 时第一次点击=收起（IDEA 语义），再点一次展开
    await evaluate(
      ws,
      `(() => { document.querySelector('.side-strip-right button[title="AI"]')?.click(); return true; })()`,
    );
    aiReady = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 10000);
  }
  check(!!aiReady, "AI 面板激活");
  if (!aiReady) throw new Error("AI 面板未激活");

  // 输入并发送（先模拟粘贴一张图片）
  const pasted = await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.ai-input');
      if (!input) return false;
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'paste.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: dt });
      input.dispatchEvent(event);
      return true;
    })()`,
  );
  check(!!pasted, "模拟粘贴图片");
  const attachShown = await waitFor(ws, `!!document.querySelector('.ai-inputwrap .ai-attach-card')`, 8000);
  check(!!attachShown, "粘贴后出现附件卡片");
  const attachName = await evaluate(
    ws,
    `document.querySelector('.ai-inputwrap .ai-attach-name')?.textContent ?? ''`,
  );
  check(String(attachName).includes("paste.png"), "附件卡片显示文件名", String(attachName));

  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.ai-input');
      if (!el) return false;
      const proto = HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter?.call(el, '插入冒烟标记');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  const sendReady = await waitFor(ws, `!!document.querySelector('.ai-send:not(:disabled)')`, 5000);
  check(!!sendReady, "发送按钮可用");
  await evaluate(ws, `document.querySelector('.ai-send')?.click(); true`);

  const confirmShown = await waitFor(ws, `!!document.querySelector('.ai-confirm')`, 20000);
  check(!!confirmShown, "写工具弹出确认条");
  const confirmInput = await evaluate(ws, `!!document.querySelector('.ai-confirm-input')`);
  check(!!confirmInput, "确认条带修改意见输入框");
  const modifyDisabled = await evaluate(
    ws,
    `(() => { const b = [...document.querySelectorAll('.ai-confirm-actions button')].find((x) => x.textContent.includes('让 AI 修改')); return b ? b.disabled : null; })()`,
  );
  check(modifyDisabled === true, "未填意见时「让 AI 修改」禁用");
  const preText = await evaluate(
    ws,
    `document.querySelector('.ai-blocks')?.textContent?.includes('我来把标记插入当前笔记') ?? false`,
  );
  check(!!preText, "工具调用前的流式正文已上屏");
  const confirmTitle = await evaluate(
    ws,
    `document.querySelector('.ai-confirm-title')?.textContent ?? ''`,
  );
  check(String(confirmTitle).includes("insert_at_cursor"), "确认条显示工具名");

  await evaluate(ws, `document.querySelector('.ai-confirm-actions .is-primary')?.click(); true`);

  const done = await waitFor(
    ws,
    `(() => {
      const status = document.querySelector('.ai-tool-card .ai-tool-status')?.textContent ?? '';
      const texts = [...document.querySelectorAll('.ai-md')].map((el) => el.textContent ?? '');
      return status.includes('完成') && texts.some((text) => text.includes('已插入到当前笔记末尾'));
    })()`,
    20000,
  );
  check(!!done, "工具执行完成并产出最终回答");

  const editorHasMarker = await evaluate(
    ws,
    `document.querySelector('.cm-content')?.textContent?.includes('AI-AGENT-SMOKE') ?? false`,
  );
  check(!!editorHasMarker, "插入工具改到了编辑器内容");

  const errorText = await evaluate(ws, `document.querySelector('.ai-error')?.textContent ?? ''`);
  check(errorText === "", "没有错误横幅", String(errorText).slice(0, 200));

  check(requests.length >= 2, "mock 收到两轮请求", `实际 ${requests.length}`);
  const first = requests[0] ?? {};
  check(Array.isArray(first.tools) && first.tools.some((t) => t.function?.name === "insert_at_cursor"), "请求带工具契约");
  check(first.parallel_tool_calls === false, "parallel_tool_calls=false");
  const firstUser = (first.messages ?? []).find((message) => message?.role === "user");
  const firstParts = Array.isArray(firstUser?.content) ? firstUser.content : [];
  check(
    firstParts.some((part) => part?.type === "image_url"),
    "图片附件以 image_url 进入请求",
  );
  check(
    firstParts.some((part) => String(part?.image_url?.url ?? "").startsWith("data:image/png;base64,")),
    "图片附件 data URL",
  );
  check(JSON.stringify(firstUser?.content ?? "").includes("paste.png"), "请求文本含附件名");
  const sentAttach = await evaluate(ws, `!!document.querySelector('.ai-msg-attach-row .ai-attach-card')`);
  check(!!sentAttach, "发送后用户消息保留附件卡片");
  const second = requests[1] ?? {};
  const toolMessage = (second.messages ?? []).find((message) => message?.role === "tool");
  check(
    !!toolMessage && String(toolMessage.content).includes("已插入到"),
    "工具结果已回填给模型",
    String(toolMessage?.content ?? "").slice(0, 200),
  );

  if (failures > 0) {
    console.error(`\nAI agent 冒烟失败：${failures} 条`);
    process.exitCode = 1;
  } else {
    console.log("\nAI agent 冒烟全部通过 ✓");
  }
} catch (error) {
  console.error(`\n冒烟异常：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
