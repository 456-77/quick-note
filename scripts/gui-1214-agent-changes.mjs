// 0.39.61（12-14 21:33 需求）：「agent 修改文件不要备份，太占空间了。参考 zcode，
// 列出哪部分修改了」。
//
// 场景：mock 网关一轮里让 agent 调两个写工具（append_to_note 改已打开笔记、
// run_command 用 shell 新建文件），验证：
//   - 回复下方出现「N 个文件已更改」卡片（默认展开）；
//   - append_to_note 的行数是精确的（+2），run_command 新建的文件标「新建」；
//   - **没有产生任何备份文件**（vault 里只多出 agent 明确写的那一个文件）；
//   - 折叠/展开、行尾「打开」可用。
//
// 前置：npm run dev（debug exe 走 devUrl）+ gui-test 标识 debug 构建。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9521";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先构建 gui-test 标识的 debug 版本）");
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
        id: "mock-61",
        object: "chat.completion.chunk",
        created: Date.now(),
        model: "mock",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = messages.some((message) => message?.role === "tool");
    if (!hasToolResult) {
      chunk({ role: "assistant", content: "我来改两处。" });
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_append",
            type: "function",
            function: { name: "append_to_note", arguments: "" },
          },
        ],
      });
      const args1 = JSON.stringify({ path: "测试笔记.md", text: "追加第一行\n追加第二行" });
      chunk({ role: "assistant", tool_calls: [{ index: 0, function: { arguments: args1 } }] });
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 1,
            id: "call_shell",
            type: "function",
            function: { name: "run_command", arguments: "" },
          },
        ],
      });
      const args2 = JSON.stringify({
        command: "printf 'shell-line-1\\nshell-line-2\\n' > agent-new.md",
        timeout_ms: 15000,
      });
      chunk({ role: "assistant", tool_calls: [{ index: 1, function: { arguments: args2 } }] });
      chunk({ role: "assistant" }, "tool_calls");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    const toolMessages = messages.filter((message) => message?.role === "tool");
    chunk({ role: "assistant", content: `已完成 ${toolMessages.length} 个工具调用。` });
    chunk({ role: "assistant" }, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-changes-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n正文段落。\n", "utf8");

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
        pages.find((t) => String(t.url).includes("localhost:1420")) ??
        pages.find((t) => String(t.url).includes("tauri.localhost")) ??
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
  check(
    !!await waitFor(ws, `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`, 20000),
    "应用启动并列出测试笔记",
  );
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  check(!!vaultKey, "仓库键写盘");

  // 写入 AI 设置（mock 网关）后 reload
  await evaluate(ws, `(() => {
    const raw = localStorage.getItem("quicknote.settings");
    const settings = raw ? JSON.parse(raw) : {};
    Object.assign(settings, {
      aiProviders: [{
        id: "mock", name: "mock", baseUrl: "http://127.0.0.1:${mockPort}/v1",
        apiKey: "smoke-key", extraHeaders: "",
        models: [{ id: "mock-model", vision: false, contextWindow: 0 }],
      }],
      aiActive: { providerId: "mock", modelId: "mock-model" },
      aiModel: "mock-model",
      aiWebMode: "off",
    });
    localStorage.setItem("quicknote.settings", JSON.stringify(settings));
    return true;
  })()`);
  await evaluate(ws, `location.reload()`);
  check(
    !!await waitFor(ws, `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`, 20000),
    "重载后文件树恢复",
  );

  // 打开测试笔记（append_to_note 走编辑器通道，行数由 App 精确给出）
  await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记'));
    row?.click();
    return !!row;
  })()`);
  check(
    !!await waitFor(ws, `!!(document.querySelectorAll('.cm-line').length > 1 && document.querySelector('.tabbar .tab'))`, 20000),
    "打开测试笔记",
  );
  await sleep(600);

  // 打开 AI 面板（Ctrl+Alt+I 走全局快捷键；IDEA 图标有 ghost DOM 坑）
  await evaluate(ws, `(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", code: "KeyI", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`);
  check(!!await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 10000), "打开 AI 面板");

  // 切「完全访问」，避免两条写工具弹确认
  check(
    await evaluate(ws, `(() => {
      const chip = document.querySelector('.ai-mode-chip');
      if (!chip) return false;
      chip.click();
      return true;
    })()`),
    "点击权限按钮",
  );
  await sleep(300);
  check(
    (await evaluate(ws, `document.querySelector('.ai-mode-chip')?.textContent ?? ''`)).includes("完全访问"),
    "已切到完全访问",
  );

  // 发送消息（受控 textarea：原型 setter + input，再 Enter）
  const typed = await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-panel.is-active .ai-input');
    if (!input) return false;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, "帮我改两处文件");
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    return true;
  })()`);
  check(!!typed, "输入并发送");

  const cardReady = await waitFor(ws, `!!document.querySelector('.ai-changes')`, 30000);
  check(!!cardReady, "回复下方出现「N 个文件已更改」卡片");
  if (cardReady) {
    await sleep(400);
    const card = await evaluate(ws, `(() => {
      const root = document.querySelector('.ai-changes');
      if (!root) return null;
      const head = root.querySelector('.ai-changes-head')?.textContent ?? '';
      const rows = [...root.querySelectorAll('.ai-changes-row')].map((row) => ({
        text: row.textContent ?? '',
        name: row.querySelector('.ai-changes-name')?.textContent ?? '',
        mark: row.querySelector('.ai-changes-mark')?.textContent ?? '',
      }));
      return { head, rows, open: !root.classList.contains('is-collapsed') };
    })()`);
    console.log("  卡片:", JSON.stringify(card));
    check(/2\s*个文件已更改/.test(card.head), "卡片标题 2 个文件已更改", card.head);
    check(card.open, "默认展开");
    const noteRow = card.rows.find((row) => row.name === "测试笔记.md");
    const newRow = card.rows.find((row) => row.name === "agent-new.md");
    check(!!noteRow, "列出被修改的笔记", JSON.stringify(card.rows));
    check(/\+2/.test(noteRow?.mark ?? ""), "append_to_note 行数精确 +2", noteRow?.mark);
    check(!!newRow && newRow.mark.includes("新建"), "shell 新建的文件标「新建」", JSON.stringify(newRow));
    check(requests.length >= 2, "mock 收到两轮请求（工具结果已回填）", String(requests.length));

    // 磁盘核对：shell 写的文件存在且两行；没有备份文件
    const newFile = join(vault, "agent-new.md");
    check(existsSync(newFile), "agent-new.md 已落盘");
    if (existsSync(newFile)) {
      const text = readFileSync(newFile, "utf8");
      check(text.includes("shell-line-1") && text.includes("shell-line-2"), "shell 文件内容正确", text);
    }
    // append_to_note 走的是编辑器 buffer（正在打开的文件），自动保存后才落盘 —
    // 轮询等待，别按「调用返回即写盘」断言
    let noteText = "";
    for (let waited = 0; waited < 10000; waited += 300) {
      noteText = readFileSync(join(vault, "测试笔记.md"), "utf8");
      if (noteText.includes("追加第一行") && noteText.includes("追加第二行")) break;
      await sleep(300);
    }
    check(noteText.includes("追加第一行") && noteText.includes("追加第二行"), "笔记追加成功（自动保存落盘）", noteText.slice(-80));
    const allFiles = readdirSync(vault, { recursive: true }).map((p) => String(p).replace(/\\/g, "/"));
    const backups = allFiles.filter((p) => /\.(bak|backup|orig|qntmp)$/i.test(p) || /backup|快照/i.test(p));
    check(backups.length === 0, "没有产生任何备份文件", backups.join(", "));
    console.log("  仓库文件:", allFiles.join(" | "));

    // 折叠 / 展开
    await evaluate(ws, `document.querySelector('.ai-changes-head')?.click(); true`);
    await sleep(300);
    check(
      !(await evaluate(ws, `!!document.querySelector('.ai-changes-list')`)),
      "点击折叠头收起清单",
    );
    await evaluate(ws, `document.querySelector('.ai-changes-head')?.click(); true`);
    await sleep(300);
    check(!!(await evaluate(ws, `!!document.querySelector('.ai-changes-list')`)), "再点展开");

    // 行尾「打开」：点 agent-new.md 那一行的按钮
    const opened = await evaluate(ws, `(() => {
      const row = [...document.querySelectorAll('.ai-changes-row')].find((r) =>
        (r.querySelector('.ai-changes-name')?.textContent ?? '') === 'agent-new.md');
      const btn = row?.querySelector('.ai-changes-open');
      btn?.click();
      return !!btn;
    })()`);
    check(!!opened, "点击「打开」按钮");
    await sleep(1200);
    check(
      !!(await waitFor(ws, `!!document.querySelector('.ai-panel.is-active') && [...document.querySelectorAll('.tabbar .tab-title, .tabbar .tab')].some(t => (t.textContent ?? '').includes('agent-new'))`, 6000)),
      "agent-new.md 已在新标签打开",
    );
  }

  console.log(failures === 0 ? "\nagent 变更汇总验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
