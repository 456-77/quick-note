// GUI 回归（0.40.15，12-24 需求「agent添加模式：简单提问题，agent」）：
//   1) 输入区底部新增对话模式 chip（Agent / 简单提问），默认 Agent；点开菜单可选
//      两项，当前项带选中标记；
//   2) 简单提问模式：权限（写操作需确认 / 完全访问）chip 隐藏、placeholder 提示
//      纯问答；请求不带 tools、没有 system 消息（不注入系统提示 / 记忆 / 笔记
//      上下文），多轮只带 user/assistant 历史；
//   3) Agent 模式：请求带 system 系统提示与全部工具定义（read_note 等）；
//   4) 模式跟着会话走并持久化：重载后保留；新建对话默认 Agent；切回历史会话
//      恢复它自己的模式。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1224-simple-chat.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9561");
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
const state = { requests: [] };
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
      const reply = text.includes("简单模式")
        ? "简单模式回答：等于 2。"
        : text.includes("agent模式")
          ? "Agent 模式回答：已收到。"
          : "默认回答：好的。";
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
      setTimeout(() => {
        send({ content: reply });
        send({}, "stop");
        res.write("data: [DONE]\n\n");
        res.end();
      }, 120);
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-simplechat-${Date.now()}`);
const vault = join(work, "vault-simplechat").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n这是简单提问模式的测试笔记。\n", "utf8");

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

const waitRequests = async (n, timeoutMs = 8000) => {
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    if (state.requests.length >= n) return true;
    await sleep(100);
  }
  return false;
};

const waitReply = async (needle, timeoutMs = 10000) =>
  waitFor(
    ws,
    `(() => {
      const msgs = [...document.querySelectorAll('.ai-msg.is-assistant .ai-md')];
      return msgs.some((m) => m.textContent.includes(${JSON.stringify(needle)})) && !document.querySelector('.ai-send.is-stop');
    })()`,
    timeoutMs,
    150,
  );

const sendText = async (text) => {
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await sleep(80);
  await cdp(ws, "Input.insertText", { text });
  await sleep(150);
  await enterKey();
};

/** 当前模式 chip / 权限 chip / placeholder 的状态快照。 */
const modeUi = async () =>
  JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const chip = document.querySelector('.ai-agent-mode-chip');
        const perm = document.querySelector('.ai-input-footer .ai-mode-chip:not(.ai-agent-mode-chip)');
        const input = document.querySelector('.ai-input');
        return JSON.stringify({
          hasChip: !!chip,
          text: (chip?.textContent ?? '').replace(/\\s+/g, ''),
          isChat: chip?.classList.contains('is-chat') ?? false,
          permVisible: !!perm,
          permText: (perm?.textContent ?? '').replace(/\\s+/g, ''),
          placeholder: input?.getAttribute('placeholder') ?? '',
        });
      })()`,
    ),
  );

const ensureAiPanel = async () => {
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
};

const waitReady = async () => {
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  return !!ready;
};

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
  check(await waitReady(), "应用启动并打开测试仓库");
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
  await waitReady();

  // 打开测试笔记（agent 上下文里有当前笔记，更贴近真实使用）
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes('测试笔记.md'));
      row?.click();
      return !!row;
    })()`,
  );
  await sleep(800);
  await ensureAiPanel();
  check(
    await evaluate(ws, `!!document.querySelector('.ai-panel.is-active') && !!document.querySelector('.ai-input')`),
    "AI 面板已展开",
  );

  // ---- ① 默认 Agent 模式 ----
  const initial = await modeUi();
  check(initial.hasChip, "输入区底部出现对话模式 chip", JSON.stringify(initial));
  check(initial.text === "Agent", "默认模式为 Agent", JSON.stringify(initial));
  check(!initial.isChat, "默认模式 chip 不带简单提问高亮");
  check(initial.permVisible && initial.permText.includes("写操作需确认"), "Agent 模式下权限 chip 可见", JSON.stringify(initial));
  check(initial.placeholder.includes("提出后续修改要求"), "Agent 模式 placeholder 为修改要求", JSON.stringify(initial));

  // ---- ② 点开模式菜单：两项、当前项选中 ----
  await evaluate(ws, `document.querySelector('.ai-agent-mode-chip')?.click(); true`);
  await sleep(250);
  const menu = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const menu = document.querySelector('.ai-agent-mode-menu');
        const items = [...document.querySelectorAll('.ai-agent-mode-item')];
        return JSON.stringify({
          open: !!menu,
          count: items.length,
          labels: items.map((b) => (b.querySelector('.ai-agent-mode-item-label')?.textContent ?? '').replace(/\\s+/g, '')),
          descs: items.map((b) => b.querySelector('.ai-agent-mode-item-desc')?.textContent ?? ''),
          checked: items.map((b) => b.getAttribute('aria-checked')),
          roles: items.map((b) => b.getAttribute('role')),
        });
      })()`,
    ),
  );
  check(menu.open && menu.count === 2, "模式菜单展开且有两项", JSON.stringify(menu));
  check(menu.labels[0] === "Agent" && menu.labels[1] === "简单提问", "菜单两项为 Agent / 简单提问", JSON.stringify(menu));
  check(menu.descs.every((d) => d.length > 4), "每项带说明文案", JSON.stringify(menu));
  check(menu.checked[0] === "true" && menu.checked[1] === "false", "当前 Agent 项带选中标记", JSON.stringify(menu));
  check(menu.roles.every((r) => r === "menuitemradio"), "菜单项 role=menuitemradio", JSON.stringify(menu));

  // ---- ③ 切到简单提问模式 ----
  await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-agent-mode-item')].find((b) => b.textContent.includes('简单提问'))?.click(); true`,
  );
  await sleep(300);
  const chatUi = await modeUi();
  check(chatUi.text === "简单提问", "切换后 chip 显示「简单提问」", JSON.stringify(chatUi));
  check(chatUi.isChat, "简单提问模式 chip 带高亮样式");
  check(!chatUi.permVisible, "简单提问模式隐藏权限（写操作确认）chip", JSON.stringify(chatUi));
  check(chatUi.placeholder.includes("简单提问") && chatUi.placeholder.includes("不调用工具"), "placeholder 提示纯问答", JSON.stringify(chatUi));
  check(
    !(await evaluate(ws, `!!document.querySelector('.ai-agent-mode-menu')`)),
    "选择后模式菜单关闭",
  );

  // ---- ④ 简单提问：请求无 tools / 无 system，流式回复上屏 ----
  await sendText("简单模式：1+1等于几");
  check(await waitRequests(1), "mock 网关收到第 1 轮请求", `count=${state.requests.length}`);
  check(await waitReply("简单模式回答：等于 2。"), "简单模式回复流式上屏");
  const req1 = state.requests[0] ?? {};
  const msgs1 = Array.isArray(req1.messages) ? req1.messages : [];
  check(!("tools" in req1) || req1.tools == null, "简单提问请求不带 tools", JSON.stringify(Object.keys(req1)));
  check(msgs1.length > 0 && msgs1.every((m) => m.role !== "system"), "简单提问请求没有 system 消息（不注入系统提示/记忆）", JSON.stringify(msgs1.map((m) => m.role)));
  check(msgs1.length === 1 && msgs1[0].role === "user", "首轮简单提问只发 user 消息");
  const content1 = typeof msgs1.at(-1)?.content === "string" ? msgs1.at(-1).content : JSON.stringify(msgs1.at(-1)?.content ?? "");
  check(content1.includes("简单模式：1+1等于几"), "问题正文进入请求", content1.slice(0, 160));

  // ---- ⑤ 简单提问多轮：只带 user/assistant 历史 ----
  await sendText("简单模式：再问一次");
  check(await waitRequests(2), "mock 网关收到第 2 轮请求", `count=${state.requests.length}`);
  check(
    await waitFor(
      ws,
      `(() => {
        const msgs = [...document.querySelectorAll('.ai-msg.is-assistant .ai-md')];
        return msgs.filter((m) => m.textContent.includes('简单模式回答')).length >= 2 && !document.querySelector('.ai-send.is-stop');
      })()`,
      10000,
      150,
    ),
    "第二轮简单提问回复上屏",
  );
  const req2 = state.requests[1] ?? {};
  const msgs2 = Array.isArray(req2.messages) ? req2.messages : [];
  check(
    msgs2.length === 3 && msgs2[0].role === "user" && msgs2[1].role === "assistant" && msgs2[2].role === "user",
    "简单提问多轮只带 user/assistant/user 历史",
    JSON.stringify(msgs2.map((m) => m.role)),
  );
  check(msgs2.every((m) => m.role !== "system") && req2.tools == null, "简单提问第二轮仍无 system/tools");
  const assistantHist = msgs2[1]?.content;
  const assistantHistText = typeof assistantHist === "string" ? assistantHist : JSON.stringify(assistantHist ?? "");
  check(assistantHistText.includes("简单模式回答"), "历史里带上前一轮 assistant 回复", assistantHistText.slice(0, 120));

  // ---- ⑥ 切回 Agent 模式：请求带 system + tools ----
  await evaluate(ws, `document.querySelector('.ai-agent-mode-chip')?.click(); true`);
  await sleep(250);
  await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-agent-mode-item')].find((b) => b.textContent.includes('Agent'))?.click(); true`,
  );
  await sleep(300);
  const agentUi = await modeUi();
  check(agentUi.text === "Agent" && !agentUi.isChat, "切回 Agent 模式 chip 文案恢复", JSON.stringify(agentUi));
  check(agentUi.permVisible, "切回 Agent 模式后权限 chip 恢复可见", JSON.stringify(agentUi));
  check(agentUi.placeholder.includes("提出后续修改要求"), "placeholder 恢复为修改要求", JSON.stringify(agentUi));

  await sendText("agent模式：帮我看下笔记");
  check(await waitRequests(3), "mock 网关收到第 3 轮请求", `count=${state.requests.length}`);
  check(await waitReply("Agent 模式回答：已收到。"), "Agent 模式回复上屏");
  const req3 = state.requests[2] ?? {};
  const msgs3 = Array.isArray(req3.messages) ? req3.messages : [];
  check(Array.isArray(req3.tools) && req3.tools.length >= 30, "Agent 模式请求带全部工具定义", `tools=${req3.tools?.length}`);
  const toolNames = (req3.tools ?? []).map((t) => t?.function?.name ?? t?.name ?? "");
  check(toolNames.includes("read_note"), "Agent 模式工具清单含 read_note", toolNames.slice(0, 5).join(","));
  check(msgs3[0]?.role === "system", "Agent 模式请求首条为 system 消息");
  const sys3 = typeof msgs3[0]?.content === "string" ? msgs3[0].content : JSON.stringify(msgs3[0]?.content ?? "");
  check(sys3.includes("quick-note") && sys3.includes("工作规则"), "system 消息为 quick-note agent 系统提示", sys3.slice(0, 120));
  const last3 = msgs3.at(-1);
  const last3Text = typeof last3?.content === "string" ? last3.content : JSON.stringify(last3?.content ?? "");
  check(last3?.role === "user" && last3Text.includes("agent模式：帮我看下笔记"), "Agent 模式最后一轮 user 消息带问题");

  // ---- ⑦ 模式持久化：切到简单提问 → 落盘 → reload 保留 ----
  await evaluate(ws, `document.querySelector('.ai-agent-mode-chip')?.click(); true`);
  await sleep(250);
  await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-agent-mode-item')].find((b) => b.textContent.includes('简单提问'))?.click(); true`,
  );
  await sleep(1200); // 会话落盘防抖 600ms
  const stored = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const keys = Object.keys(localStorage).filter((k) => k.startsWith("quicknote.aiChatSessions.v1"));
        for (const k of keys) {
          try {
            const raw = JSON.parse(localStorage.getItem(k) || 'null');
            const sessions = raw?.sessions ?? [];
            const active = sessions.find((s) => s.id === raw?.activeId) ?? sessions[0];
            if (active) return JSON.stringify({ key: k, id: active.id, mode: active.mode, turns: active.turns?.length ?? 0 });
          } catch {}
        }
        return null;
      })()`,
    ),
  );
  check(stored?.mode === "chat", "会话模式 mode=chat 已落盘", JSON.stringify(stored));
  check(stored?.turns >= 6, "会话历史（6 条 turn）已落盘", JSON.stringify(stored));

  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(900);
  await waitReady();
  await ensureAiPanel();
  await sleep(400);
  const reloadedUi = await modeUi();
  check(reloadedUi.text === "简单提问" && reloadedUi.isChat, "重载后保留简单提问模式", JSON.stringify(reloadedUi));
  check(!reloadedUi.permVisible, "重载后简单提问模式仍隐藏权限 chip", JSON.stringify(reloadedUi));
  const userCount = await evaluate(ws, `document.querySelectorAll('.ai-msg.is-user').length`);
  check(userCount >= 3, "重载后历史对话仍在", `userCount=${userCount}`);

  // ---- ⑧ 新建对话默认 Agent；切回旧会话恢复简单提问 ----
  await evaluate(ws, `document.querySelector('.ai-head-btn[title*="新建对话"]')?.click(); true`);
  await sleep(400);
  const freshUi = await modeUi();
  check(freshUi.text === "Agent" && !freshUi.isChat, "新建对话默认 Agent 模式", JSON.stringify(freshUi));
  check(freshUi.permVisible, "新对话权限 chip 可见", JSON.stringify(freshUi));
  check((await evaluate(ws, `document.querySelectorAll('.ai-msg').length`)) === 0, "新对话为空");

  await evaluate(ws, `document.querySelector('.ai-head-btn[title="历史对话"]')?.click(); true`);
  await sleep(350);
  const history = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const rows = [...document.querySelectorAll('.ai-history-row .ai-history-title')].map((n) => n.textContent ?? '');
        return JSON.stringify({ open: !!document.querySelector('.ai-history'), rows });
      })()`,
    ),
  );
  check(history.open && history.rows.length >= 2, "历史列表展开且含新旧两个对话", JSON.stringify(history));
  const oldIdx = history.rows.findIndex((t) => t.includes("简单模式"));
  check(oldIdx >= 0, "历史列表里有旧对话（标题取首条消息）", JSON.stringify(history.rows));
  await evaluate(
    ws,
    `(() => {
      const rows = [...document.querySelectorAll('.ai-history-row')];
      rows[${oldIdx}]?.click();
      return true;
    })()`,
  );
  await sleep(400);
  const backUi = await modeUi();
  check(backUi.text === "简单提问" && backUi.isChat, "切回旧会话恢复它自己的简单提问模式", JSON.stringify(backUi));
  check(!backUi.permVisible, "切回旧会话后权限 chip 仍隐藏", JSON.stringify(backUi));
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

console.log(failures === 0 ? "\n简单提问 / Agent 模式切换验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
