// GUI 回归（0.40.8）：AI 面板两项反馈
//   1) 选中文本提问时用户消息显式标注「选中文本」（15:54 反馈：不然还以为是直接对话）
//      —— 发送后用户气泡上方出现选中文本卡片（标签「选中文本」+ 来源 + 预览），
//      内容进入请求；刷新/重载后仍保留（selections 落进会话历史）。
//   2) 模型流式输出时用户上滑阅读历史不再被拉回底部（16:02 反馈）
//      —— 上滑后输出继续增长但 scrollTop 保持；滚回底部后恢复自动跟随。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1222-ai-context-scroll.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9557");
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

// ---------------------------------------------------------------- mock 网关
const state = { requests: [], longDone: 0 };
const LONG_LINES = 120;
const mock = createServer((req, res) => {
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
      state.requests.push(body);
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
      const text =
        typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      const isLong = text.includes("长回复测试");
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({
            id: "mock-ai",
            object: "chat.completion.chunk",
            created: Date.now(),
            model: "mock-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      if (!isLong) {
        setTimeout(() => {
          send({ content: "这是参数名：iterable 表示可迭代对象。" });
          send({}, "stop");
          res.write("data: [DONE]\n\n");
          res.end();
        }, 250);
        return;
      }
      // 长回复：流式输出 120 行（每 50ms 一块，约 6s）——足够用户中途上滑
      let i = 0;
      const timer = setInterval(() => {
        i += 1;
        const piece = `第 ${i} 行流式输出内容，用来撑高对话区域并验证上滑不被拉回。\n`;
        send({ content: piece });
        if (i >= LONG_LINES) {
          clearInterval(timer);
          send({}, "stop");
          res.write("data: [DONE]\n\n");
          res.end();
          state.longDone += 1;
        }
      }, 50);
      res.on("close", () => clearInterval(timer));
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-aictx-${Date.now()}`);
const vault = join(work, "vault-ai").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(
  join(vault, "测试笔记.md"),
  [
    "# 测试笔记",
    "",
    "Promise.all 方法签名里的参数名是 iterable，表示可迭代对象。",
    "",
    "第二段普通内容。",
    "",
  ].join("\n"),
  "utf8",
);

// 隔离同步状态（测试实例不能连真实服务器；结束恢复）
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
const waitFor = async (ws, expr, timeoutMs, pollMs = 150) => {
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
  try {
    mock.close();
  } catch {}
};
process.on("exit", cleanup);

const enterKey = async () => {
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await sleep(120);
};

const logMetrics = async () =>
  JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const list = document.querySelector('.ai-log');
        if (!list) return JSON.stringify({ ok: false });
        return JSON.stringify({
          ok: true,
          top: list.scrollTop,
          sh: list.scrollHeight,
          ch: list.clientHeight,
          dist: list.scrollHeight - list.scrollTop - list.clientHeight,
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
  await cdp(ws, "Runtime.enable");
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch {}
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "应用启动并打开测试仓库");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 15000);
  check(!!vaultKey, "仓库键已落盘");

  // 注入 AI 网关配置（旧字段迁移路径同 gui-1210）后 reload
  await evaluate(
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
        aiWebMode: "tool",
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(900);
  await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    20000,
  );

  // 打开测试笔记
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes('测试笔记.md'));
      row?.click();
      return !!row;
    })()`,
  );
  await sleep(800);
  const noteOpen = await waitFor(
    ws,
    `!!window.__qnView && window.__qnView.state.doc.toString().includes("Promise.all 方法签名里的参数名")`,
    10000,
  );
  check(!!noteOpen, "测试笔记已打开");

  // 确保 AI 面板展开
  await evaluate(
    ws,
    `(() => {
      const on = !!document.querySelector('.ai-panel.is-active');
      if (!on) {
        const btn = [...document.querySelectorAll('.side-strip-right .sidebar-tab')].find((b) => b.textContent.includes('AI'));
        btn?.click();
      }
      return !on;
    })()`,
  );
  await sleep(500);
  check(await evaluate(ws, `!!document.querySelector('.ai-panel.is-active') && !!document.querySelector('.ai-input')`), "AI 面板已展开");

  // 在编辑器里选中一行（程序化选区，触发「选中文本」入口）
  const selected = await evaluate(
    ws,
    `(() => {
      const view = window.__qnView;
      const text = view.state.doc.toString();
      const phrase = "Promise.all 方法签名里的参数名是 iterable";
      const idx = text.indexOf(phrase);
      if (idx < 0) return false;
      view.dispatch({ selection: { anchor: idx, head: idx + phrase.length } });
      view.focus();
      return phrase;
    })()`,
  );
  check(!!selected, "已在编辑器中选中一段文本");
  const selectBtnShown = await waitFor(ws, `!!document.querySelector('.ai-select-btn')`, 5000);
  check(!!selectBtnShown, "选中文本后出现「＋选中文本」按钮");
  await evaluate(ws, `document.querySelector('.ai-select-btn')?.click(); true`);
  await sleep(300);
  const chipInfo = await evaluate(
    ws,
    `(() => ({
      inInput: !!document.querySelector('.ai-inputwrap .ai-context-chip'),
      label: document.querySelector('.ai-inputwrap .ai-context-chip .ai-context-label')?.textContent ?? '',
    }))()`,
  );
  check(chipInfo.inInput, "「选中文本」chip 出现在输入框内部", JSON.stringify(chipInfo));
  check(chipInfo.label.includes("测试笔记.md") && chipInfo.label.includes("第"), "chip 标注来源文件名与行号", JSON.stringify(chipInfo));

  // 发送提问（带选中文本）
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await cdp(ws, "Input.insertText", { text: "这是啥参数" });
  await sleep(150);
  await enterKey();
  for (let waited = 0; waited < 8000 && state.requests.length < 1; waited += 100) await sleep(100);
  check(state.requests.length >= 1, "mock 网关收到第一轮请求", `count=${state.requests.length}`);
  const firstReq = state.requests[0];
  const firstUser = [...(firstReq?.messages ?? [])].reverse().find((m) => m.role === "user");
  const firstContent = typeof firstUser?.content === "string" ? firstUser.content : JSON.stringify(firstUser?.content ?? "");
  check(
    firstContent.includes("[用户附带的选中文本]") && firstContent.includes("Promise.all 方法签名里的参数名是 iterable"),
    "发给模型的请求里带有选中文本上下文",
    firstContent.slice(0, 300),
  );

  // 等回复完成
  await waitFor(
    ws,
    `(() => {
      const msgs = [...document.querySelectorAll('.ai-msg.is-assistant .ai-md')];
      return msgs.some((m) => m.textContent.includes("这是参数名")) && !document.querySelector('.ai-send.is-stop');
    })()`,
    10000,
  );
  await sleep(300);

  // ---- ① 用户消息旁显式标注「选中文本」 ----
  const annotate = await evaluate(
    ws,
    `(() => {
      const userMsg = document.querySelector('.ai-msg.is-user');
      if (!userMsg) return null;
      const card = userMsg.querySelector('.ai-msg-selection');
      return {
        hasCard: !!card,
        tag: card?.querySelector('.ai-msg-selection-tag')?.textContent ?? '',
        label: card?.querySelector('.ai-msg-selection-label')?.textContent ?? '',
        text: card?.querySelector('.ai-msg-selection-text')?.textContent ?? '',
        chars: card?.querySelector('.ai-msg-selection-chars')?.textContent ?? '',
        bubble: userMsg.querySelector('.ai-bubble')?.textContent ?? '',
        beforeBubble: card && userMsg.querySelector('.ai-bubble')
          ? !!(card.compareDocumentPosition(userMsg.querySelector('.ai-bubble')) & Node.DOCUMENT_POSITION_FOLLOWING)
          : false,
      };
    })()`,
  );
  check(!!annotate?.hasCard, "用户消息里出现选中文本标注卡片", JSON.stringify(annotate));
  check(annotate?.tag === "选中文本", "卡片标签写明「选中文本」", JSON.stringify(annotate));
  check(
    String(annotate?.label ?? "").includes("测试笔记.md") && String(annotate?.label ?? "").includes("第"),
    "卡片显示选中文本来源（文件名 · 行）",
    JSON.stringify(annotate),
  );
  check(String(annotate?.text ?? "").includes("Promise.all 方法签名里的参数名是 iterable"), "卡片预览显示被选中的文本", JSON.stringify(annotate));
  check(/^\d+ 字$/.test(String(annotate?.chars ?? "")), "卡片显示选中字数", JSON.stringify(annotate));
  check(annotate?.bubble === "这是啥参数", "普通提问气泡保持纯文本（标注独立在卡片里）", JSON.stringify(annotate));
  check(!!annotate?.beforeBubble, "卡片位于提问气泡上方");

  // 落盘（防抖 600ms）后会话历史里保留 selections
  await sleep(900);
  const storedSel = await evaluate(
    ws,
    `(() => {
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("quicknote.aiChatSessions.v1"));
      for (const k of keys) {
        try {
          const raw = JSON.parse(localStorage.getItem(k) || "null");
          const sessions = raw?.sessions ?? [];
          for (const s of sessions) {
            for (const t of s.turns ?? []) {
              if (t.role === "user" && Array.isArray(t.selections) && t.selections.length > 0) {
                return JSON.stringify({ key: k, label: t.selections[0].label, text: t.selections[0].text, length: t.selections[0].length });
              }
            }
          }
        } catch {}
      }
      return null;
    })()`,
  );
  check(
    !!storedSel && JSON.parse(storedSel).text.includes("Promise.all 方法签名里的参数名是 iterable") && JSON.parse(storedSel).label.includes("测试笔记.md"),
    "会话历史落盘保留 selections（刷新后标注仍在）",
    String(storedSel),
  );

  // ---- ② 流式输出时上滑不被拉回底部 ----
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await cdp(ws, "Input.insertText", { text: "长回复测试" });
  await sleep(150);
  await enterKey();
  const running = await waitFor(ws, `!!document.querySelector('.ai-send.is-stop')`, 5000);
  check(!!running, "第二轮长回复开始流式输出");
  // 等对话区确实撑出滚动条且已经流出若干行
  await waitFor(
    ws,
    `(() => {
      const list = document.querySelector('.ai-log');
      return !!list && list.scrollHeight > list.clientHeight + 200;
    })()`,
    8000,
    100,
  );
  const beforeScroll = await logMetrics();
  check(beforeScroll.ok && beforeScroll.sh > beforeScroll.ch, "长回复撑出滚动区域", JSON.stringify(beforeScroll));

  // 模拟用户上滑到顶部（真实滚动事件）
  await evaluate(
    ws,
    `(() => {
      const list = document.querySelector('.ai-log');
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(600);
  const afterUp = await logMetrics();
  check(afterUp.sh > beforeScroll.sh + 80, "上滑期间输出仍在继续增长（流式未停）", JSON.stringify({ before: beforeScroll.sh, after: afterUp.sh }));
  check(afterUp.top <= 12 && afterUp.dist > 200, "用户上滑后不再被流式输出拉回底部", JSON.stringify(afterUp));

  // 用户滚回底部：恢复自动跟随（流式下一帧可能刚提交完 DOM，轮询几帧确认贴底）
  await evaluate(
    ws,
    `(() => {
      const list = document.querySelector('.ai-log');
      list.scrollTop = list.scrollHeight;
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`,
  );
  let afterDown = null;
  for (let i = 0; i < 16; i += 1) {
    await sleep(150);
    const m = await logMetrics();
    afterDown = m;
    if (m.ok && m.dist <= 80 && m.top > 100) break;
  }
  check(!!afterDown && afterDown.dist <= 80 && afterDown.top > 100, "滚回底部后恢复跟随流式输出", JSON.stringify(afterDown));
  await sleep(350);
  const stillFollow = await logMetrics();
  check(
    stillFollow.ok && stillFollow.dist <= 80 && stillFollow.top > 100 && stillFollow.sh >= afterDown.sh,
    "跟随状态持续（后续流式块仍贴在底部）",
    JSON.stringify({ afterDown, stillFollow }),
  );

  // 等流式结束
  const done = await waitFor(ws, `!document.querySelector('.ai-send.is-stop')`, 12000, 200);
  check(!!done && state.longDone >= 1, "长回复流式输出完成", `longDone=${state.longDone}`);
  const finalText = await evaluate(
    ws,
    `(() => {
      const msgs = [...document.querySelectorAll('.ai-msg.is-assistant .ai-md')];
      return msgs.map((m) => m.textContent).join("\\n");
    })()`,
  );
  check(String(finalText).includes(`第 ${LONG_LINES} 行流式输出内容`), "完整收到 120 行流式回复", String(finalText).slice(-120));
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
    mock.close();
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

console.log(failures === 0 ? "\nAI 选中文本标注 + 流式滚动锁定验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
