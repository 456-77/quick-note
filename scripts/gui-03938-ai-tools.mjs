// 0.39.38 AI agent 新工具冒烟：list_note_images → web_search → recognize_image（mock 视觉端点）
// 前置：npm run tauri build -- --no-bundle（正式 identifier，临时 UDF + 临时仓库隔离）
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9495";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "release", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先 npm run tauri build -- --no-bundle）");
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
const waitFor = async (ws, expression, timeoutMs, pollMs = 300) => {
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
let visionSeen = false;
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

    // 识图链路（aiRecognizeImage）是非流式 JSON 请求
    if (body.stream !== true) {
      const hasImage = raw.includes("image_url");
      if (hasImage) visionSeen = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "mock-vision",
          object: "chat.completion",
          created: Date.now(),
          model: "mock",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "图片里是一张测试图，里面有文字 TEST-IMAGE。" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }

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
    const callTool = (id, name, args) => {
      chunk({
        role: "assistant",
        tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }],
      });
      const text = JSON.stringify(args);
      chunk({ role: "assistant", tool_calls: [{ index: 0, function: { arguments: text.slice(0, 7) } }] });
      chunk({ role: "assistant", tool_calls: [{ index: 0, function: { arguments: text.slice(7) } }] });
      chunk({ role: "assistant" }, "tool_calls");
      res.write("data: [DONE]\n\n");
      res.end();
    };

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const toolMessages = messages.filter((message) => message?.role === "tool");
    if (toolMessages.length === 0) {
      callTool("call_images_1", "list_note_images", { path: "测试笔记.md" });
      return;
    }
    if (toolMessages.length === 1) {
      callTool("call_search_1", "web_search", { query: "OpenAI", limit: 3 });
      return;
    }
    if (toolMessages.length === 2) {
      callTool("call_recognize_1", "recognize_image", {
        path: "images/pic.png",
        question: "图里有什么文字？",
      });
      return;
    }
    if (toolMessages.length === 3) {
      callTool("call_command_1", "run_command", { command: "echo QUICK-NOTE-SHELL" });
      return;
    }
    chunk({ role: "assistant", content: "图片、搜索、识别和命令都完成了。" });
    chunk({ role: "assistant" }, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-ai-tools-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(join(vault, "images"), { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(
  join(vault, "测试笔记.md"),
  ["# 测试笔记", "", "![截图](images/pic.png)", "", "正文。", ""].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, "images", "pic.png"),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  ),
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
});
let ws = null;
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child.kill(); } catch {}
  try { mock.close(); } catch {}
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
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
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  await cdp(ws, "Runtime.enable");

  const tree = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!tree, "应用启动并列出测试笔记");
  if (!tree) throw new Error("文件树未就绪");

  await evaluate(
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
  await evaluate(ws, "location.reload(); true");
  await sleep(800);
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );

  await evaluate(
    ws,
    `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记')); row?.click(); return !!row; })()`,
  );
  await waitFor(ws, `document.querySelectorAll('.cm-line').length > 1`, 20000);
  await sleep(400);

  await evaluate(ws, `(() => { document.querySelector('.side-strip-right button[title="AI"]')?.click(); return true; })()`);
  let aiReady = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 8000);
  if (!aiReady) {
    await evaluate(ws, `(() => { document.querySelector('.side-strip-right button[title="AI"]')?.click(); return true; })()`);
    aiReady = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 8000);
  }
  check(!!aiReady, "AI 面板激活");
  if (!aiReady) throw new Error("AI 面板未激活");

  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.ai-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(el, '看看笔记里的图片，再搜一下 OpenAI');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await waitFor(ws, `!!document.querySelector('.ai-send:not(:disabled)')`, 5000);
  await evaluate(ws, `document.querySelector('.ai-send')?.click(); true`);

  const commandConsent = await waitFor(
    ws,
    `document.querySelector('.ai-confirm-title')?.textContent?.includes('run_command') ?? false`,
    45000,
  );
  check(!!commandConsent, "run_command 弹出确认条");
  if (commandConsent) {
    await evaluate(ws, `document.querySelector('.ai-confirm-actions .is-primary')?.click(); true`);
  }

  const finished = await waitFor(
    ws,
    `(() => {
      const cards = [...document.querySelectorAll('.ai-tool-card')];
      const names = cards.map((c) => c.querySelector('.ai-tool-name')?.textContent ?? '');
      const statuses = cards.map((c) => c.querySelector('.ai-tool-status')?.textContent ?? '');
      const texts = [...document.querySelectorAll('.ai-md')].map((el) => el.textContent ?? '');
      return names.length >= 4 && statuses.every((s) => s.includes('完成')) &&
        texts.some((t) => t.includes('图片、搜索、识别和命令都完成了')) ? { names, statuses } : false;
    })()`,
    60000,
  );
  check(!!finished, "四个工具依次完成并产出最终回答", JSON.stringify(finished));

  const names = finished && Array.isArray(finished.names) ? finished.names : [];
  check(names.includes("list_note_images"), "出现 list_note_images 卡片");
  check(names.includes("web_search"), "出现 web_search 卡片");
  check(names.includes("recognize_image"), "出现 recognize_image 卡片");
  check(names.includes("run_command"), "出现 run_command 卡片");

  const errorText = await evaluate(ws, `document.querySelector('.ai-error')?.textContent ?? ''`);
  check(errorText === "", "没有错误横幅", String(errorText).slice(0, 300));

  const toolResults = requests
    .flatMap((body) => (Array.isArray(body.messages) ? body.messages : []))
    .filter((message) => message?.role === "tool")
    .map((message) => String(message.content));
  check(toolResults.some((text) => text.includes("images/pic.png")), "列图片结果含 images/pic.png");
  check(toolResults.some((text) => text.includes("搜索「OpenAI」") && text.includes("https://")), "搜索返回链接");
  check(toolResults.some((text) => text.includes("TEST-IMAGE")), "识图结果回填");
  check(visionSeen, "识图请求带 image_url");
  check(toolResults.some((text) => text.includes("QUICK-NOTE-SHELL")), "shell 命令输出回填");

  if (failures > 0) {
    console.error(`\nAI 工具冒烟失败：${failures} 条`);
    process.exitCode = 1;
  } else {
    console.log("\nAI 工具冒烟全部通过 ✓");
  }
} catch (error) {
  console.error(`\n冒烟异常：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
