// 0.39.44 反馈批冒烟（隔离实例 + mock 对话网关）：
// ①标签视图顶部搜索（按名称过滤）
// ②标签二级列表右键文件置顶（行图标 + localStorage）
// ③工作文件分类：添加到工作文件 / 移到分类 / 新建分类 / 分组展示 / 空白右键新建
// ④设置页正文字号 / 代码块字号两行 + CSS 变量
// ⑤AI 运行中「工作中 · N 秒」行；运行中最后一条不显示复制操作条
// ⑥AI 回复完成后操作条 + 生成耗时（00:0N）
// 前置：npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9494";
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
const clickReal = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
const rightClick = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", clickCount: 1 });
};
const enterSend = async (ws) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
};

/** 菜单里按文本点按钮（.context-menu 内）。 */
const clickMenu = async (ws, text) => {
  const spot = await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.context-menu button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  if (!spot) return false;
  await clickReal(ws, spot.x, spot.y);
  await sleep(250);
  return true;
};

/** 行内按文本找元素并返回中心坐标。 */
const spotOf = (ws, selector, text) =>
  evaluate(
    ws,
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => n.textContent.includes(${JSON.stringify(text)}));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );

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
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      // 1.2 秒先吐一段内容、再过 1.4 秒收尾：观察窗口里「已有文本 + 仍在运行」，
      // 正是用户反馈「运行过程中就有复制选项」的场景
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({
            id: "mock-1",
            object: "chat.completion.chunk",
            created: Date.now(),
            model: "mock-model",
            choices: [{ index: 0, delta: { content: "测试回复" }, finish_reason: null }],
          })}\n\n`,
        );
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              id: "mock-1",
              object: "chat.completion.chunk",
              created: Date.now(),
              model: "mock-model",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 1400);
      }, 1200);
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03944-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n#甲 #乙\n\n正文。\n", "utf8");
writeFileSync(join(vault, "第二篇.md"), "# 第二篇\n\n#甲\n\n正文。\n", "utf8");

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
  const ready = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!ready, "应用启动并列出测试笔记");

  // AI 设置走 localStorage 后 reload（引擎侧才生效）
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
        aiWebMode: "tool"
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await evaluate(ws, "location.reload(); true");
  await sleep(1000);
  check(
    !!(await waitFor(
      ws,
      `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
      20000,
    )),
    "重载后文件树恢复",
  );

  // ---------------------------------------------------------- ① 标签视图搜索
  const tagsTab = await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.textContent.includes('标签'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  check(!!tagsTab, "切到标签视图");
  const tagRows = await waitFor(ws, `document.querySelectorAll('.tag-dash-row').length >= 2`, 10000);
  check(!!tagRows, "标签索引列出 2 个标签");
  check(
    !!(await evaluate(ws, `!!document.querySelector('.tag-dash-search-input')`)),
    "标签视图顶部有搜索框",
  );
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.tag-dash-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '乙');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(300);
  const filtered = await evaluate(
    ws,
    `[...document.querySelectorAll('.tag-dash-row')].map((r) => r.textContent.trim())`,
  );
  check(
    filtered.length === 1 && filtered[0].includes("乙"),
    "搜索「乙」只剩匹配标签",
    JSON.stringify(filtered),
  );
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.tag-dash-search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(200);

  // ---------------------------------------------------------- ② 标签二级文件置顶
  const jiaRow = await spotOf(ws, ".tag-dash-row", "甲");
  check(!!jiaRow, "找到标签「甲」");
  await clickReal(ws, jiaRow.x, jiaRow.y);
  await sleep(400);
  check(
    !!(await waitFor(ws, `!!document.querySelector('.tag-dash-back')`, 3000)),
    "进入标签二级界面",
  );
  const fileRow = await spotOf(ws, ".tag-dash .tree-item.tree-file", "测试笔记");
  check(!!fileRow, "二级界面列出文件");
  await rightClick(ws, fileRow.x, fileRow.y);
  await sleep(300);
  check(
    !!(await evaluate(ws, `[...document.querySelectorAll('.context-menu button')].some((b) => b.textContent.trim() === '置顶')`)),
    "右键文件出现「置顶」菜单",
  );
  await clickMenu(ws, "置顶");
  await sleep(300);
  const pinState = await evaluate(
    ws,
    `(() => {
      const map = JSON.parse(localStorage.getItem("quicknote.tags.files.pin.v1") || "{}");
      const all = Object.values(map).flat();
      return { all, pinnedRows: document.querySelectorAll('.tag-dash .tree-item.tree-file.is-pinned').length };
    })()`,
  );
  check(
    pinState.all.some((p) => p.endsWith("测试笔记.md")) && pinState.pinnedRows === 1,
    "置顶写入存储且行有置顶标记",
    JSON.stringify(pinState),
  );
  await evaluate(ws, `document.querySelector('.tag-dash-back')?.click(); true`);
  await sleep(200);

  // ---------------------------------------------------------- ③ 工作文件分类
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.textContent.includes('知识库'));
      btn?.click();
      return true;
    })()`,
  );
  await sleep(400);
  const noteRow = await spotOf(ws, ".tree-item.tree-file", "测试笔记");
  check(!!noteRow, "知识库视图列出测试笔记");
  await rightClick(ws, noteRow.x, noteRow.y);
  await sleep(300);
  check(
    !!(await evaluate(ws, `[...document.querySelectorAll('.context-menu button')].some((b) => b.textContent.trim() === '添加到工作文件…')`)),
    "右键菜单有「添加到工作文件…」",
  );
  await clickMenu(ws, "添加到工作文件…");
  await sleep(300);
  const added = await evaluate(
    ws,
    `(() => {
      const map = JSON.parse(localStorage.getItem("quicknote.workingFiles.v1") || "{}");
      return Object.values(map).flat();
    })()`,
  );
  check(added.some((p) => p.endsWith("测试笔记.md")), "无分类时直接加入根分类", JSON.stringify(added));

  // 移到分类 → 新建分类「工作」
  const noteRow2 = await spotOf(ws, ".tree-item.tree-file", "测试笔记");
  await rightClick(ws, noteRow2.x, noteRow2.y);
  await sleep(300);
  check(
    !!(await evaluate(ws, `[...document.querySelectorAll('.context-menu button')].some((b) => b.textContent.trim() === '移到分类…')`)),
    "已在工作文件时出现「移到分类…」",
  );
  await clickMenu(ws, "移到分类…");
  await sleep(300);
  check(
    !!(await evaluate(ws, `!!document.querySelector('.context-menu .context-menu-caption')?.textContent.includes('添加到工作文件')`)),
    "分类选择器打开",
  );
  await clickMenu(ws, "＋ 新建分类…");
  await sleep(300);
  check(!!(await evaluate(ws, `!!document.querySelector('.working-group-input')`)), "新建分类输入浮层出现");
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.working-group-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '工作');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(150);
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.working-group-input');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(400);
  const groupState = await evaluate(
    ws,
    `(() => {
      const map = JSON.parse(localStorage.getItem("quicknote.workingFileGroups.v1") || "{}");
      return Object.values(map)[0] ?? null;
    })()`,
  );
  check(
    !!groupState && groupState.groups.includes("工作") && Object.values(groupState.paths).includes("工作"),
    "新建分类「工作」并把文件归入",
    JSON.stringify(groupState),
  );

  // 工作文件视图分组展示
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.textContent.includes('工作文件'));
      btn?.click();
      return true;
    })()`,
  );
  await sleep(500);
  const heads = await evaluate(
    ws,
    `[...document.querySelectorAll('.tree-group-head .tree-label')].map((el) => el.textContent)`,
  );
  check(heads.includes("工作") && heads.includes("根分类"), "工作文件视图按分类分组", JSON.stringify(heads));
  const groupRow = await spotOf(ws, ".tree-group .tree-item.tree-file", "测试笔记");
  check(!!groupRow, "文件显示在分组下");

  // 空白右键 → 新建分类
  const blank = await evaluate(
    ws,
    `(() => {
      const tree = document.querySelector('.tree.is-filtered');
      if (!tree) return null;
      const r = tree.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.bottom - 8 };
    })()`,
  );
  check(!!blank, "找到工作文件面板空白处");
  await rightClick(ws, blank.x, blank.y);
  await sleep(300);
  const wsMenu = await evaluate(
    ws,
    `[...document.querySelectorAll('.context-menu button')].map((b) => b.textContent.trim())`,
  );
  check(
    wsMenu.some((t) => t === "新建分类…") && wsMenu.some((t) => t.startsWith("清空工作文件")),
    "空白右键有「新建分类…」与清空",
    JSON.stringify(wsMenu),
  );
  await evaluate(ws, `document.querySelector('.menu-backdrop')?.click(); true`);
  await sleep(150);

  // ---------------------------------------------------------- ④ 字号设置
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true }))`,
  );
  await sleep(500);
  const fontRows = await evaluate(
    ws,
    `(() => {
      const text = document.querySelector('.settings-body')?.textContent ?? '';
      return {
        body: text.includes('正文字号'),
        code: text.includes('代码块字号'),
        liveVar: document.documentElement.style.getPropertyValue('--qn-live-font-size'),
        codeVar: document.documentElement.style.getPropertyValue('--qn-code-font-size'),
      };
    })()`,
  );
  check(fontRows.body && fontRows.code, "设置页有正文字号/代码块字号两行", JSON.stringify(fontRows));
  check(fontRows.liveVar === "16px" && fontRows.codeVar === "14px", "CSS 字号变量已写入默认值", JSON.stringify(fontRows));
  await evaluate(ws, `document.querySelector('.settings-close')?.click(); true`);
  await sleep(300);

  // ---------------------------------------------------------- ⑤⑥ AI 运行提示 / 完成态
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true, bubbles: true }))`,
  );
  await sleep(600);
  const aiPanel = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 5000);
  check(!!aiPanel, "AI 面板打开");
  const inputSpot = await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.ai-input');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 8) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  check(!!inputSpot, "AI 输入框可见");
  await clickReal(ws, inputSpot.x, inputSpot.y);
  await sleep(200);
  await cdp(ws, "Input.insertText", { text: "运行提示测试" });
  await sleep(150);
  await enterSend(ws);
  await sleep(1700);
  const during = await evaluate(
    ws,
    `(() => {
      const running = document.querySelector('.ai-running');
      const lastMsg = [...document.querySelectorAll('.ai-msg.is-assistant')].at(-1);
      return {
        running: running?.textContent ?? null,
        spinner: !!running?.querySelector('.ai-running-spinner'),
        text: lastMsg?.textContent ?? null,
        tools: lastMsg ? !!lastMsg.querySelector('.ai-msg-tools') : null,
        elapsed: lastMsg?.querySelector('.ai-msg-elapsed')?.textContent ?? null,
      };
    })()`,
  );
  check(
    !!during.running && during.running.includes("工作中") && /\d+ 秒/.test(during.running),
    "运行中显示「工作中 · N 秒」",
    JSON.stringify(during),
  );
  check(!!during.spinner, "运行提示左侧有动画元素");
  check(
    String(during.text).includes("测试回复") && during.tools === false,
    "已有流式文本但仍在运行：不显示复制操作条",
    JSON.stringify(during),
  );

  const done = await waitFor(
    ws,
    `(() => {
      const log = document.querySelector('.ai-log');
      if (!log || !log.textContent.includes('测试回复')) return false;
      return !document.querySelector('.ai-running');
    })()`,
    12000,
  );
  check(!!done, "回复完成且运行提示消失");
  await sleep(400);
  const after = await evaluate(
    ws,
    `(() => {
      const lastMsg = [...document.querySelectorAll('.ai-msg.is-assistant')].at(-1);
      return {
        tools: !!lastMsg?.querySelector('.ai-msg-tools'),
        elapsed: lastMsg?.querySelector('.ai-msg-elapsed')?.textContent ?? null,
        copy: !!lastMsg?.querySelector('.ai-msg-tools button[title="复制回复"]'),
      };
    })()`,
  );
  check(
    after.tools && after.copy && /^\d{2}:\d{2}$/.test(String(after.elapsed)),
    "完成后显示复制按钮与生成耗时",
    JSON.stringify(after),
  );
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  cleanup();
  console.log(`\n${failures === 0 ? "冒烟全部通过 ✓" : `${failures} 项失败 ✗`}`);
  process.exit(failures === 0 ? 0 : 1);
}
