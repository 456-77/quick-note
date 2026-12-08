// 0.39.47 大功能冒烟（隔离实例 + 双 mock 网关）：
// ①未配置模型时发消息 → 对话式配置向导（厂商列表/密码输入/取消，不写会话历史）
// ②多供应商卡片（两张卡 + 模型行 + 视觉/上下文编辑）
// ③对话面板模型按供应商分组，切换后请求发往对应 baseUrl
// ④token 用量（mock SSE usage）与上下文显示
// ⑤agent 记忆注入（system 消息包含记忆文件内容）
// ⑥右侧栏终端面板（pwd / cd 子目录 / ls / 错误命令 / ↑ 历史）
// 前置：npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9497";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先 npm run tauri build -- --debug --no-bundle --config ...）");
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
const waitFor = async (ws, expression, timeoutMs, pollMs = 200) => {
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
const nativeSet = `(el, value) => {
  const proto = Object.getPrototypeOf(el);
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  desc.set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}`;
const setValue = (ws, selector, value) =>
  evaluate(
    ws,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; (${nativeSet})(el, ${JSON.stringify(value)}); return true; })()`,
  );
const pressKey = async (ws, key, code, vk, selector) => {
  if (selector) await evaluate(ws, `document.querySelector(${JSON.stringify(selector)})?.focus(); true`);
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
};
/** 聚焦后走真实输入（原生 setter 在 AI 的受控 textarea 上不触发 React onChange）。 */
const typeInto = async (ws, selector, text) => {
  await evaluate(ws, `document.querySelector(${JSON.stringify(selector)})?.focus(); true`);
  await cdp(ws, "Input.insertText", { text });
  await sleep(200);
};
const clickEl = (ws, selector, text) =>
  evaluate(
    ws,
    `(() => {
      const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = ${text === undefined ? "list[0]" : `list.find((n) => n.textContent.includes(${JSON.stringify(text)}))`};
      if (!el) return false;
      el.click();
      return true;
    })()`,
  );
/** IDEA 语义：点已激活图标会收起面板——只在未激活时点（ghost DOM 坑）。 */
const ensureAiPanel = async (ws) => {
  const active = await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
  if (!active) await clickEl(ws, `.side-strip-right .sidebar-tab[title="AI"]`);
  return waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 6000);
};

// ---------------------------------------------------------------- 双 mock 网关
function makeMock(tag, model, reply) {
  const state = { tag, model, reply, modelsRequests: 0, chatRequests: [] };
  const server = http.createServer((req, res) => {
    const url = String(req.url);
    if (req.method === "GET" && url.endsWith("/models")) {
      state.modelsRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model }] }));
      return;
    }
    if (req.method === "POST" && url.endsWith("/chat/completions")) {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(raw);
        } catch {}
        state.chatRequests.push(body);
        if (body.stream !== true) {
          // 测试连接（非流式）返回标准 JSON
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: `mock-${tag}`,
              object: "chat.completion",
              created: Date.now(),
              model,
              choices: [{ index: 0, message: { role: "assistant", content: "连接成功" }, finish_reason: "stop" }],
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
        const base = { id: `mock-${tag}`, object: "chat.completion.chunk", created: Date.now(), model };
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        // 流式 usage（OpenAI 兼容：最后一个 chunk choices 为空）
        send({ ...base, choices: [], usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 } });
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return { state, server };
}
const mockA = makeMock("A", "model-a", "来自供应商 A 的回复。");
const mockB = makeMock("B", "model-b", "来自供应商 B 的回复。");
await new Promise((resolve) => mockA.server.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => mockB.server.listen(0, "127.0.0.1", resolve));
const portA = mockA.server.address().port;
const portB = mockB.server.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03947-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const subdir = join(vault, "子目录");
mkdirSync(subdir, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n正文。\n", "utf8");
writeFileSync(join(subdir, "内部.txt"), "inner\n", "utf8");
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });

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
    mockA.server.close();
    mockB.server.close();
  } catch {}
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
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
  const ready = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    25000,
  );
  check(!!ready, "应用启动并列出测试笔记");

  // ---------------------------------------------------------- ⓪ 旧单供应商配置迁移
  await evaluate(
    ws,
    `(() => {
      localStorage.setItem("quicknote.settings", JSON.stringify({
        aiBaseUrl: "https://legacy.test/v1",
        aiApiKey: "lk",
        aiModel: "legacy-model",
        aiModelList: ["legacy-model", "legacy-model-2"],
        aiExtraHeaders: "x-legacy: 1"
      }));
      localStorage.removeItem("quicknote.settings.aiProvidersMigrated.v1");
      return true;
    })()`,
  );
  await sleep(500);
  await evaluate(ws, "location.reload(); true");
  await sleep(1500);
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    25000,
  );
  const migrated = await evaluate(
    ws,
    `(() => {
      const s = JSON.parse(localStorage.getItem("quicknote.settings") || "{}");
      const p = s.aiProviders?.[0];
      return {
        count: (s.aiProviders ?? []).length,
        name: p?.name ?? "",
        baseUrl: p?.baseUrl ?? "",
        models: (p?.models ?? []).map((m) => m.id),
        headers: p?.extraHeaders ?? "",
        active: s.aiActive ?? null
      };
    })()`,
  );
  check(
    migrated.count === 1 &&
      migrated.name === "legacy.test" &&
      migrated.baseUrl === "https://legacy.test/v1" &&
      migrated.models.join(",") === "legacy-model,legacy-model-2" &&
      migrated.headers === "x-legacy: 1" &&
      migrated.active?.modelId === "legacy-model",
    "旧单供应商配置自动迁移成一张卡片",
    JSON.stringify(migrated),
  );
  // 回到未配置状态测向导（迁移标记已在，不会再从旧字段复活）
  await evaluate(ws, `localStorage.setItem("quicknote.settings", "{}"); true`);
  await sleep(400);
  await evaluate(ws, "location.reload(); true");
  await sleep(1500);
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    25000,
  );

  // ---------------------------------------------------------- ① 对话式配置向导
  check(!!(await ensureAiPanel(ws)), "AI 面板已展开");
  await waitFor(ws, `!!document.querySelector('.ai-input')`, 5000);
  check(
    (await evaluate(ws, `document.querySelector('.ai-model-chip')?.textContent ?? ''`)).includes("未配置模型"),
    "未配置时模型 chip 显示「未配置模型」",
  );
  await typeInto(ws, ".ai-input", "帮我配置模型");
  await clickEl(ws, ".ai-send");
  const wizardOpen = await waitFor(ws, `!!document.querySelector('.ai-setup-wizard')`, 5000);
  check(!!wizardOpen, "未配置时发消息出现配置向导（不报错）");
  const providerNames = await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-wizard-provider-name')].map((n) => n.textContent)`,
  );
  check(
    Array.isArray(providerNames) && providerNames.includes("DeepSeek"),
    "向导列出厂商（含 DeepSeek）",
    JSON.stringify(providerNames),
  );
  await clickEl(ws, ".ai-wizard-provider", "DeepSeek");
  check(
    !!(await waitFor(ws, `!!document.querySelector('.ai-wizard-input[type="password"]')`, 3000)),
    "选厂商后出现 API Key 密码输入框",
  );
  const wizardButtons = await evaluate(
    ws,
    `[...document.querySelectorAll('.ai-wizard-actions button')].map((b) => b.textContent.trim())`,
  );
  check(
    Array.isArray(wizardButtons) && wizardButtons.includes("返回") && wizardButtons.includes("取消"),
    "向导有返回/取消",
    JSON.stringify(wizardButtons),
  );
  await clickEl(ws, ".ai-wizard-actions button", "取消");
  await waitFor(ws, `!document.querySelector('.ai-setup-wizard')`, 3000);
  check(
    !(await evaluate(ws, `!!document.querySelector('.ai-setup-wizard')`)),
    "取消后向导关闭",
  );
  check(
    (await evaluate(ws, `document.querySelectorAll('.ai-msg.is-user').length`)) === 0,
    "向导过程不写进会话历史",
  );

  // 向导成功链路（自定义 Base URL → 指向 mock 网关 A，验证 /models + 对话）
  await ensureAiPanel(ws);
  await clickEl(ws, ".ai-send");
  await waitFor(ws, `!!document.querySelector('.ai-setup-wizard')`, 5000);
  await clickEl(ws, ".ai-wizard-provider", "自定义");
  const customInput = await waitFor(ws, `!!document.querySelector('.ai-wizard-input[type="text"]')`, 3000);
  check(!!customInput, "自定义厂商要求填 Base URL");
  await typeInto(ws, '.ai-wizard-input[type="text"]', `http://127.0.0.1:${portA}/v1`);
  await typeInto(ws, '.ai-wizard-input[type="password"]', "mock-key");
  await clickEl(ws, ".ai-wizard-actions button", "连接");
  const wizardDone = await waitFor(
    ws,
    `[...document.querySelectorAll('.ai-wizard-title')].some((n) => n.textContent.includes('配置成功'))`,
    15000,
  );
  check(!!wizardDone, "输入 Key 后测试连接成功并提示配置成功");
  const wizardSaved = await evaluate(
    ws,
    `(() => {
      const s = JSON.parse(localStorage.getItem("quicknote.settings") || "{}");
      return { providers: (s.aiProviders ?? []).length, baseUrl: s.aiProviders?.[0]?.baseUrl ?? "", active: s.aiActive ?? null };
    })()`,
  );
  check(
    wizardSaved.providers === 1 &&
      String(wizardSaved.baseUrl).includes(`127.0.0.1:${portA}`) &&
      wizardSaved.active?.modelId === "model-a",
    "向导成功后写入供应商卡片与当前模型",
    JSON.stringify(wizardSaved),
  );
  await clickEl(ws, ".ai-wizard-actions button", "开始对话");
  await waitFor(ws, `!document.querySelector('.ai-setup-wizard')`, 3000);
  await setValue(ws, ".ai-input", "");
  await typeInto(ws, ".ai-input", "配置好之后的第一条消息");
  await clickEl(ws, ".ai-send");
  const replyA = await waitFor(
    ws,
    `[...document.querySelectorAll('.ai-msg.is-assistant')].some((n) => n.textContent.includes('来自供应商 A 的回复'))`,
    20000,
  );
  check(!!replyA, "向导配置成功后可以正常对话");
  check(
    mockA.state.chatRequests.filter((body) => body.stream === true).length === 1,
    "配置成功后的对话请求发往向导配置的地址",
  );
  mockA.state.chatRequests.length = 0;

  // ---------------------------------------------------------- 注入双供应商配置 + 记忆
  writeFileSync(
    join(vault, ".quicknote", "AI 记忆.md"),
    "# AI 记忆\n\n## 用户偏好\n- 回答用中文，代码注释用英文\n",
    "utf8",
  );
  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiProviders: [
          {
            id: "pa", name: "供应商A",
            baseUrl: "http://127.0.0.1:${portA}/v1", apiKey: "ka", extraHeaders: "",
            models: [
              { id: "model-a", vision: true, contextWindow: 100000 },
              { id: "model-a2", vision: true, contextWindow: 0 }
            ]
          },
          {
            id: "pb", name: "供应商B",
            baseUrl: "http://127.0.0.1:${portB}/v1", apiKey: "kb", extraHeaders: "",
            models: [{ id: "model-b", vision: true, contextWindow: 200000 }]
          }
        ],
        aiActive: { providerId: "pa", modelId: "model-a" },
        aiMemoryEnabled: true,
        aiMemoryPath: ".quicknote/AI 记忆.md"
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await sleep(600);
  await evaluate(ws, "location.reload(); true");
  await sleep(1500);
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    25000,
  );

  // ---------------------------------------------------------- ② 多供应商卡片
  check(!!(await ensureAiPanel(ws)), "重载后 AI 面板展开");
  await waitFor(ws, `!!document.querySelector('.ai-input')`, 5000);
  const gearOk = await clickEl(ws, `.ai-head-btn[title="AI 设置"]`);
  const settingsOpen = gearOk && (await waitFor(ws, `!!document.querySelector('.settings-panel')`, 5000));
  check(!!settingsOpen, "AI 面板齿轮打开设置");
  if (settingsOpen) {
    const cards = await evaluate(
      ws,
      `[...document.querySelectorAll('.ai-provider-card')].map((card) => ({
        name: card.querySelector('.ai-provider-name')?.textContent ?? '',
        active: card.classList.contains('is-active'),
        models: [...card.querySelectorAll('.ai-model-card')].map((m) => ({
          id: m.querySelector('.ai-model-card-name')?.textContent ?? '',
          checked: m.querySelector('input[type="checkbox"]')?.checked ?? null,
          ctx: m.querySelector('.ai-model-context input')?.value ?? ''
        }))
      }))`,
    );
    check(Array.isArray(cards) && cards.length === 2, "设置里有两张供应商卡片", JSON.stringify(cards));
    check(cards.some((card) => card.active && card.name.includes("供应商A")), "当前使用卡片高亮");
    const modelA = cards.find((card) => card.name.includes("供应商A"))?.models?.[0];
    check(modelA?.id === "model-a" && modelA.checked === true && String(modelA.ctx) === "100000", "模型行显示视觉/上下文", JSON.stringify(modelA));
    const rows = await evaluate(
      ws,
      `[...document.querySelectorAll('[data-sec="ai"] .settings-row')].map((row) => row.querySelector('span')?.textContent ?? '')`,
    );
    check(rows.includes("启用记忆") && rows.includes("记忆文件"), "设置 AI 有记忆开关/文件行", JSON.stringify(rows));
    // 改 contextWindow
    await setValue(ws, '.ai-provider-card[data-provider-id="pa"] .ai-model-card[data-model-id="model-a"] .ai-model-context input', "64000");
    await sleep(300);
    const ctxSaved = await evaluate(
      ws,
      `(() => {
        const raw = localStorage.getItem("quicknote.settings");
        const s = raw ? JSON.parse(raw) : {};
        const p = (s.aiProviders ?? []).find((x) => x.id === "pa");
        return p?.models?.find((m) => m.id === "model-a")?.contextWindow;
      })()`,
    );
    check(Number(ctxSaved) === 64000, "修改上下文大小写回设置", String(ctxSaved));
    await clickEl(ws, ".settings-close");
    await waitFor(ws, `!document.querySelector('.settings-panel')`, 4000);
  }

  // ---------------------------------------------------------- ③ 模型分组切换 + ④ 用量 + ⑤ 记忆
  await clickEl(ws, ".ai-model-chip");
  const groups = await waitFor(
    ws,
    `(() => {
      const names = [...document.querySelectorAll(".ai-model-group-name")].map((n) => n.textContent);
      return names.length >= 2 ? names : false;
    })()`,
    4000,
  );
  check(Array.isArray(groups) && groups.includes("供应商A") && groups.includes("供应商B"), "模型下拉按供应商分组", JSON.stringify(groups));
  await clickEl(ws, ".ai-model-row", "model-b");
  await sleep(300);
  check(
    (await evaluate(ws, `document.querySelector('.ai-model-chip')?.textContent ?? ''`)).includes("model-b"),
    "切换模型后 chip 更新为 model-b",
  );
  await typeInto(ws, ".ai-input", "你好");
  await clickEl(ws, ".ai-send");
  const replyB = await waitFor(
    ws,
    `[...document.querySelectorAll('.ai-msg.is-assistant')].some((n) => n.textContent.includes('来自供应商 B 的回复'))`,
    20000,
  );
  check(!!replyB, "切换供应商后回复来自 B");
  check(mockB.state.chatRequests.length === 1 && mockA.state.chatRequests.length === 0, "请求发往对应 baseUrl（B 1 次 / A 0 次）");
  const systemText = mockB.state.chatRequests[0]?.messages?.[0]?.content ?? "";
  check(String(systemText).includes("回答用中文，代码注释用英文"), "system 提示词注入了 agent 记忆");
  const usageText = await waitFor(ws, `document.querySelector('.ai-usage')?.textContent ?? ''`, 6000);
  check(
    String(usageText).includes("120 in") && String(usageText).includes("8 out"),
    "token 用量显示（真实 usage）",
    String(usageText),
  );
  check(String(usageText).includes("200k"), "上下文显示带上下文窗口", String(usageText));

  // ---------------------------------------------------------- ⑥ 终端面板
  await clickEl(ws, `.side-strip-right .sidebar-tab[title="终端"]`);
  const termOpen = await waitFor(
    ws,
    `(() => { const el = document.querySelector(".terminal-panel"); return !!el && el.offsetWidth > 0; })()`,
    4000,
  );
  check(!!termOpen, "终端面板打开");
  if (termOpen) {
    check(
      (await evaluate(ws, `document.querySelector('.terminal-cwd')?.textContent ?? ''`)) === ".",
      "终端初始目录=仓库根（显示 .）",
    );
    await setValue(ws, ".terminal-input", "pwd");
    await pressKey(ws, "Enter", "Enter", 13, ".terminal-input");
    const pwdOut = await waitFor(
      ws,
      `(() => { const lines = [...document.querySelectorAll(".terminal-line.is-output")]; return lines.length > 0 ? lines.map((l) => l.textContent).join("\\n") : false; })()`,
      15000,
    );
    check(String(pwdOut).includes("仓库"), "pwd 输出仓库路径", String(pwdOut));
    await setValue(ws, ".terminal-input", "cd 子目录");
    await pressKey(ws, "Enter", "Enter", 13, ".terminal-input");
    const cwdChanged = await waitFor(
      ws,
      `(() => { const el = document.querySelector(".terminal-cwd"); return el && el.textContent.includes("子目录") ? el.textContent : false; })()`,
      15000,
    );
    check(!!cwdChanged, "cd 子目录 后目录变化", String(cwdChanged));
    await setValue(ws, ".terminal-input", "ls");
    await pressKey(ws, "Enter", "Enter", 13, ".terminal-input");
    const lsOut = await waitFor(
      ws,
      `(() => { const lines = [...document.querySelectorAll(".terminal-line.is-output")]; const text = lines.map((l) => l.textContent).join("\\n"); return text.includes("内部.txt") ? text : false; })()`,
      15000,
    );
    check(!!lsOut, "ls 输出子目录文件", String(lsOut));
    await setValue(ws, ".terminal-input", "definitely_not_a_command_03947");
    await pressKey(ws, "Enter", "Enter", 13, ".terminal-input");
    const errOut = await waitFor(
      ws,
      `(() => { const lines = [...document.querySelectorAll(".terminal-line.is-error")]; return lines.length > 0 ? lines.map((l) => l.textContent).join("\\n") : false; })()`,
      15000,
    );
    check(!!errOut, "不存在的命令显示错误", String(errOut));
    await pressKey(ws, "ArrowUp", "ArrowUp", 38, ".terminal-input");
    await sleep(200);
    check(
      (await evaluate(ws, `document.querySelector('.terminal-input')?.value ?? ''`)) === "definitely_not_a_command_03947",
      "↑ 调出上一条命令",
    );
  }
} finally {
  await sleep(200);
  cleanup();
}

if (failures > 0) {
  console.error(`\nGUI 冒烟失败：${failures} 条`);
  process.exit(1);
}
console.log("\n0.39.47 大功能 GUI 冒烟全部通过 ✓");
