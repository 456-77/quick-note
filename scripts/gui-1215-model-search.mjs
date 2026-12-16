// 12-15 需求「切换模型添加搜索选项」：
// AI 面板模型下拉菜单增加搜索框——按模型 id 过滤、隐藏空分组、无命中空态、
// 清空按钮、Esc 先清搜索再关菜单、选中模型仍正常生效、重开菜单搜索词已重置。
//
// 前置：gui-test 标识的 debug 构建 + npm run dev（debug exe 走 devUrl）。
// 模型列表来自设置里的两个供应商卡片（不请求 /models，无需 mock 网关）。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9522";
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

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-model-search-${Date.now()}`);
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
    no_proxy: "127.0.0.1,127.0.0.1,localhost",
  },
  stdio: "ignore",
});
let ws = null;
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child.kill(); } catch {}
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);

/** 受控 input 写入（原型 setter + input 事件，React 18/19 才认）。 */
const setInput = (selector, text) =>
  `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

const readMenu = `(() => {
  const menu = document.querySelector('.ai-model-menu');
  if (!menu) return { open: false };
  return {
    open: true,
    rows: [...menu.querySelectorAll('.ai-model-row .ai-model-name')].map((el) => el.textContent ?? ''),
    groups: [...menu.querySelectorAll('.ai-model-group-name')].map((el) => el.textContent ?? ''),
    hints: [...menu.querySelectorAll('.ai-model-hint')].map((el) => el.textContent ?? ''),
    query: menu.querySelector('.ai-model-search-input')?.value ?? null,
  };
})()`;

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
  check(!!await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000), "仓库键写盘");

  // 写入 AI 设置（两个供应商共 6 个模型）后 reload
  await evaluate(ws, `(() => {
    const raw = localStorage.getItem("quicknote.settings");
    const settings = raw ? JSON.parse(raw) : {};
    Object.assign(settings, {
      aiProviders: [
        {
          id: "p-open", name: "opencode.ai", baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "smoke-key", extraHeaders: "",
          models: [
            { id: "deepseek-v4.1-flash", vision: false, contextWindow: 0 },
            { id: "deepseek-v4-pro", vision: false, contextWindow: 0 },
            { id: "glm-5.3", vision: false, contextWindow: 0 },
            { id: "grok-4.7", vision: false, contextWindow: 0 },
          ],
        },
        {
          id: "p-other", name: "其他供应商", baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "smoke-key", extraHeaders: "",
          models: [
            { id: "muse-spark-1.2-contributor", vision: false, contextWindow: 0 },
            { id: "gpt-5.6-luna", vision: false, contextWindow: 0 },
          ],
        },
      ],
      aiActive: { providerId: "p-open", modelId: "deepseek-v4.1-flash" },
      aiModel: "deepseek-v4.1-flash",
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

  // 打开 AI 面板（全局快捷键 Ctrl+Alt+I）
  await evaluate(ws, `(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", code: "KeyI", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`);
  check(!!await waitFor(ws, `!!document.querySelector('.ai-panel.is-active .ai-input')`, 10000), "打开 AI 面板");
  check(
    (await evaluate(ws, `document.querySelector('.ai-model-chip .ai-model-label')?.textContent ?? ''`)) === "deepseek-v4.1-flash",
    "模型 chip 显示当前会话模型",
  );

  // 打开模型下拉
  await evaluate(ws, `document.querySelector('.ai-model-chip')?.click(); true`);
  check(!!await waitFor(ws, `!!document.querySelector('.ai-model-menu')`, 4000), "打开模型下拉菜单");

  const initial = await evaluate(ws, readMenu);
  console.log("  初始菜单:", JSON.stringify(initial));
  check(initial.open && initial.rows.length === 6, "未搜索时列出全部 6 个模型", JSON.stringify(initial.rows));
  check(initial.groups.length === 2, "未搜索时保留 2 个供应商分组", JSON.stringify(initial.groups));
  check(
    await evaluate(ws, `!!document.querySelector('.ai-model-search-input') && document.querySelector('.ai-model-search-input').placeholder.includes('搜索模型')`),
    "搜索框存在且 placeholder 提示搜索模型",
  );
  check(
    await evaluate(ws, `document.activeElement === document.querySelector('.ai-model-search-input')`),
    "打开菜单自动聚焦搜索框",
  );

  // 搜索 "glm" → 只剩 glm-5.3，另一个空组隐藏
  await evaluate(ws, setInput(".ai-model-search-input", "glm"));
  await sleep(200);
  const glm = await evaluate(ws, readMenu);
  console.log("  搜索 glm:", JSON.stringify(glm));
  check(glm.rows.length === 1 && glm.rows[0] === "glm-5.3", "搜索 glm 只命中 glm-5.3", JSON.stringify(glm.rows));
  check(glm.groups.length === 1 && glm.groups[0] === "opencode.ai", "无命中的分组被隐藏", JSON.stringify(glm.groups));
  check(
    await evaluate(ws, `!!document.querySelector('.ai-model-search-clear')`),
    "有搜索词时显示清空按钮",
  );

  // 大小写不敏感
  await evaluate(ws, setInput(".ai-model-search-input", "DEEPSEEK"));
  await sleep(200);
  const deepseek = await evaluate(ws, readMenu);
  check(
    deepseek.rows.length === 2 &&
      deepseek.rows.includes("deepseek-v4.1-flash") &&
      deepseek.rows.includes("deepseek-v4-pro"),
    "搜索忽略大小写（DEEPSEEK 命中 2 个）",
    JSON.stringify(deepseek.rows),
  );

  // 无命中空态
  await evaluate(ws, setInput(".ai-model-search-input", "zzz-not-exist"));
  await sleep(200);
  const none = await evaluate(ws, readMenu);
  console.log("  搜索无命中:", JSON.stringify(none));
  check(none.rows.length === 0 && none.groups.length === 0, "无命中时没有模型行与分组");
  check(none.hints.some((hint) => hint.includes("没有匹配的模型")), "无命中时显示空态提示", JSON.stringify(none.hints));

  // 清空按钮
  await evaluate(ws, `document.querySelector('.ai-model-search-clear')?.click(); true`);
  await sleep(200);
  const cleared = await evaluate(ws, readMenu);
  check(cleared.rows.length === 6 && cleared.groups.length === 2 && cleared.query === "", "点清空恢复全部模型", JSON.stringify(cleared));
  check(
    !(await evaluate(ws, `!!document.querySelector('.ai-model-search-clear')`)),
    "清空后隐藏清空按钮",
  );

  // 搜索后选中模型：菜单关闭、chip 标签更新、会话模型落盘
  await evaluate(ws, setInput(".ai-model-search-input", "gpt"));
  await sleep(200);
  const gpt = await evaluate(ws, readMenu);
  check(gpt.rows.length === 1 && gpt.rows[0] === "gpt-5.6-luna", "搜索 gpt 只命中 gpt-5.6-luna", JSON.stringify(gpt.rows));
  await evaluate(ws, `document.querySelector('.ai-model-row')?.click(); true`);
  await sleep(300);
  check(
    !(await evaluate(ws, `!!document.querySelector('.ai-model-menu')`)),
    "点击搜索结果后菜单关闭",
  );
  check(
    (await evaluate(ws, `document.querySelector('.ai-model-chip .ai-model-label')?.textContent ?? ''`)) === "gpt-5.6-luna",
    "chip 标签切到新模型",
  );
  await sleep(1000); // 会话 store 落盘 600ms 防抖
  const savedModel = await evaluate(ws, `(() => {
    try {
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("quicknote.aiChatSessions.v1"));
      for (const k of keys) {
        const raw = JSON.parse(localStorage.getItem(k) || "{}");
        if (!Array.isArray(raw.sessions)) continue;
        const active = raw.sessions.find((s) => s.id === raw.activeId) || raw.sessions[0];
        if (active?.model) return active.model;
      }
      return null;
    } catch { return null; }
  })()`);
  console.log("  落盘会话模型:", JSON.stringify(savedModel));
  check(
    savedModel?.providerId === "p-other" && savedModel?.modelId === "gpt-5.6-luna",
    "会话模型选择落盘（providerId + modelId）",
    JSON.stringify(savedModel),
  );

  // 重新打开菜单：搜索词已重置
  await evaluate(ws, `document.querySelector('.ai-model-chip')?.click(); true`);
  check(!!await waitFor(ws, `!!document.querySelector('.ai-model-menu')`, 4000), "重新打开模型菜单");
  const reopened = await evaluate(ws, readMenu);
  check(reopened.query === "" && reopened.rows.length === 6, "重开菜单搜索词已重置", JSON.stringify(reopened));

  // Esc：有搜索词先清空（菜单保持），再按一次关闭菜单
  await evaluate(ws, setInput(".ai-model-search-input", "grok"));
  await sleep(200);
  const grok = await evaluate(ws, readMenu);
  check(grok.rows.length === 1 && grok.rows[0] === "grok-4.7", "搜索 grok 只命中 grok-4.7", JSON.stringify(grok.rows));
  await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-model-search-input');
    input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(300);
  const esc1 = await evaluate(ws, readMenu);
  console.log("  Esc 第一次:", JSON.stringify(esc1));
  check(esc1.open && esc1.query === "" && esc1.rows.length === 6, "Esc 先清空搜索词（菜单保持打开）", JSON.stringify(esc1));
  await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-model-search-input');
    input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(300);
  check(
    !(await evaluate(ws, `!!document.querySelector('.ai-model-menu')`)),
    "搜索为空时再按 Esc 关闭菜单",
  );

  console.log(failures === 0 ? "\n模型切换搜索验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
