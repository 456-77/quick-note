// 12-14 需求：Ctrl+N「粘贴并规范标题」不再读设置里的固定等级，改为和「规范化
// 选中文本的标题等级」（选区标题归一）一样的弹窗，让用户现场选最大标题级别。
// 断言链路：
//   - 设置 → 编辑 里「Ctrl+N 粘贴标题等级」行已移除；
//   - 注入 mock 剪贴板 → Ctrl+N 弹窗（粘贴变体文案 + 原样粘贴出口）；
//   - 点 H2：内容最高级标题规范到 2 级、其余保持相对层级；
//   - 「原样粘贴」：原文插入、不调标题；
//   - Esc：关弹窗且不插入；
//   - 选区标题归一弹窗照旧（clamp 变体、无「原样粘贴」、点 H3 生效）。
// 剪贴板走页面内 mock：WebView2 对新 UDF 的 navigator.clipboard.readText 会弹
// edge://permission-request-dialog 原生提示，批测脚本会挂死在 Promise 上；真实
// 系统剪贴板通道自 0.39.46 起由用户手测覆盖。
// 前置：npm run dev（debug exe 走 devUrl）+ gui-test 标识 debug 构建。
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9501";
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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}\n${r.result?.description ?? ""}`);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ws, expr, timeoutMs, pollMs = 200) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const clickReal = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
/** Ctrl+<key> 真实按键（CDP 直接送进渲染进程，不依赖 OS 前台窗口）。 */
const pressCtrl = async (ws, key, code, vk) => {
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    modifiers: 2,
  });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers: 2 });
};
const pressEsc = async (ws) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
};
let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
/** 系统剪贴板写入：避免 PowerShell 命令行代码页吃掉中文/换行，用 -EncodedCommand。 */
const mockClipboard = async (ws, text) => {
  const script = `(() => {
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: () => Promise.resolve(${JSON.stringify(text)}),
          writeText: () => Promise.resolve(),
        },
      });
    } catch (error) {
      return "ERR:" + error;
    }
    return typeof navigator.clipboard.readText === "function" ? "ok" : "no-readText";
  })()`;
  return evaluate(ws, script);
};
const dialogOpen = (ws) => evaluate(ws, `!!document.querySelector('.modal-card.clamp-heading-card')`);
const dialogTitle = (ws) =>
  evaluate(ws, `document.querySelector('.clamp-heading-card .modal-head span')?.textContent ?? null`);
const docTail = (ws, n = 80) =>
  evaluate(ws, `window.__qnView ? window.__qnView.state.doc.toString().slice(-${n}) : null`);
const statusText = (ws) => evaluate(ws, `document.querySelector('.statusbar')?.textContent ?? ""`);
const clickDialogButton = (ws, text) =>
  evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.clamp-heading-card button')].find((b) =>
        (b.textContent || "").replace(/\\s+/g, "").includes(${JSON.stringify(text.replace(/\s+/g, ""))}),
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );

const work = join(tmpdir(), `qn-1214-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
writeFileSync(join(vault, "粘贴测试.md"), "# 已有标题\n\n正文占位。\n", "utf8");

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
});
let ws = null;
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child.kill(); } catch {}
};
process.on("exit", cleanup);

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
    await cdp(ws, "Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  } catch {}
  // navigator.clipboard.readText() 要求文档聚焦；无头批测下用 focus emulation + 前置页兜底。
  try { await cdp(ws, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch {}
  await cdp(ws, "Page.bringToFront").catch(() => {});
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);
  check(true, "应用启动");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");

  // 打开夹具笔记（后台全量/Vite 冷启动时树渲染较慢——先等树项出现再取坐标）
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file .tree-label')].some((n) => n.textContent.includes('粘贴测试'))`,
    20000,
  );
  const noteSpot = await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.tree-item.tree-file .tree-label')].find((n) => n.textContent.includes('粘贴测试'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (noteSpot) {
    await clickReal(ws, noteSpot.x, noteSpot.y);
    await sleep(600);
  }
  check(await waitFor(ws, `window.__qnView && window.__qnView.state.doc.toString().includes('已有标题')`, 8000), "打开夹具笔记");

  // ① 设置里不再有固定等级项（0.39.58 需求核心之一）
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "rawKeyDown", key: ",", code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2,
  });
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "keyUp", key: ",", code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2,
  });
  check(await waitFor(ws, `!!document.querySelector('.settings-nav')`, 4000), "Ctrl+, 打开设置");
  // 0.39.46 的「Ctrl+N 粘贴标题等级」在 通用 分类（编辑组）里；0.39.58 起整行移除。
  const settingsHasRow = await evaluate(ws, `(() => {
    const nav = [...document.querySelectorAll('.settings-nav button')].find((b) => (b.textContent || '').includes('通用'));
    if (!nav) return 'no-nav';
    nav.click();
    return new Promise((resolve) => setTimeout(() => {
      const text = document.querySelector('.settings-panel')?.innerText ?? document.body.innerText;
      resolve(text.includes('Ctrl+N 粘贴标题等级'));
    }, 400));
  })()`);
  check(settingsHasRow === false, "设置 → 通用 不再有「Ctrl+N 粘贴标题等级」行", String(settingsHasRow));
  check(
    await evaluate(ws, `(document.querySelector('.settings-panel')?.innerText ?? '').includes('正文字号')`),
    "通用分类渲染正常（正文字号行仍在）",
  );
  await pressEsc(ws);
  await sleep(300);

  // ② 注入 mock 剪贴板（见文件头：权限提示会挂死批测）
  const clipText = "# 一级标题\n## 二级标题\n正文段落\n";
  const mockState = await mockClipboard(ws, clipText);
  check(mockState === "ok", "注入 mock 剪贴板", String(mockState));
  const clipRead = await evaluate(ws, `navigator.clipboard.readText().then((t) => t, (e) => 'ERR:' + e)`);
  check(String(clipRead).replace(/\r\n/g, "\n") === clipText, "mock 读到的内容一致", JSON.stringify(clipRead));

  // 光标放到文末
  await evaluate(ws, `(() => {
    const view = window.__qnView;
    view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
    view.focus();
    return true;
  })()`);
  await sleep(200);

  // ③ Ctrl+N → 粘贴变体弹窗
  await pressCtrl(ws, "n", "KeyN", 78);
  check(await waitFor(ws, `!!document.querySelector('.modal-card.clamp-heading-card')`, 5000), "Ctrl+N 弹出级别选择弹窗");
  const title = await dialogTitle(ws);
  check(String(title).includes("粘贴内容：最大标题级别"), "弹窗是「粘贴内容」变体", String(title));
  const pasteDialogBits = await evaluate(ws, `(() => {
    const card = document.querySelector('.clamp-heading-card');
    if (!card) return null;
    return {
      skip: !![...card.querySelectorAll('button')].find((b) => (b.textContent || '').includes('原样粘贴')),
      levels: card.querySelectorAll('.clamp-heading-btn').length,
      badge: !!card.querySelector('.clamp-heading-badge'),
    };
  })()`);
  check(
    pasteDialogBits && pasteDialogBits.skip && pasteDialogBits.levels === 6 && pasteDialogBits.badge,
    "弹窗含 6 个级别 +「原样粘贴」出口",
    JSON.stringify(pasteDialogBits),
  );

  // ④ 选 H2：最高级标题规范到 2 级，其余相对平移
  const beforeLen = await evaluate(ws, `window.__qnView.state.doc.length`);
  check(await clickDialogButton(ws, "##H2"), "点击 H2");
  await sleep(400);
  check(!(await dialogOpen(ws)), "选完自动关弹窗");
  const insertedH2 = await docTail(ws, 40);
  check(
    String(insertedH2).endsWith("## 一级标题\n### 二级标题\n正文段落\n"),
    "H2：最高级→##、二级→###、正文不动",
    JSON.stringify(insertedH2),
  );
  check(
    (await statusText(ws)).includes("已粘贴（标题规范到 2 级）"),
    "状态栏回执「标题规范到 2 级」",
    String(await statusText(ws)),
  );
  const afterLen = await evaluate(ws, `window.__qnView.state.doc.length`);
  check(afterLen > beforeLen, "内容已插入文档", `${beforeLen} → ${afterLen}`);

  // ⑤ 再 Ctrl+N → 「原样粘贴」：不调整标题
  await evaluate(ws, `window.__qnView.focus(); true`);
  await pressCtrl(ws, "n", "KeyN", 78);
  check(await waitFor(ws, `!!document.querySelector('.modal-card.clamp-heading-card')`, 5000), "第二次 Ctrl+N 弹窗");
  check(await clickDialogButton(ws, "原样粘贴"), "点击「原样粘贴」");
  await sleep(400);
  const rawTail = await docTail(ws, 40);
  check(
    String(rawTail).endsWith("# 一级标题\n## 二级标题\n正文段落\n"),
    "原样粘贴：原文插入、标题未调整",
    JSON.stringify(rawTail),
  );

  // ⑥ Esc 取消：不插入
  const lenBeforeEsc = await evaluate(ws, `window.__qnView.state.doc.length`);
  await evaluate(ws, `window.__qnView.focus(); true`);
  await pressCtrl(ws, "n", "KeyN", 78);
  check(await waitFor(ws, `!!document.querySelector('.modal-card.clamp-heading-card')`, 5000), "第三次 Ctrl+N 弹窗");
  await pressEsc(ws);
  await sleep(350);
  const lenAfterEsc = await evaluate(ws, `window.__qnView.state.doc.length`);
  check(!(await dialogOpen(ws)) && lenAfterEsc === lenBeforeEsc, "Esc 关闭弹窗且不插入", `${lenBeforeEsc} → ${lenAfterEsc}`);

  // ⑦ 选区标题归一弹窗不受影响（clamp 变体：无「原样粘贴」、点 H3 生效）
  await evaluate(ws, `(() => {
    const view = window.__qnView;
    view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
    view.focus();
    return true;
  })()`);
  await evaluate(ws, `window.dispatchEvent(new Event("qn-clamp-heading")); true`);
  check(await waitFor(ws, `!!document.querySelector('.modal-card.clamp-heading-card')`, 4000), "选区标题归一弹窗仍可打开");
  const clampTitle = await dialogTitle(ws);
  check(String(clampTitle).includes("选区标题归一"), "clamp 变体文案不变", String(clampTitle));
  const clampSkip = await evaluate(
    ws,
    `!![...document.querySelectorAll('.clamp-heading-card button')].find((b) => (b.textContent || '').includes('原样粘贴'))`,
  );
  check(clampSkip === false, "clamp 变体不出现「原样粘贴」出口");
  check(await clickDialogButton(ws, "###H3"), "clamp 选 H3");
  await sleep(400);
  const headLine = await evaluate(ws, `window.__qnView.state.doc.line(1).text`);
  check(headLine === "### 已有标题", "clamp 仍在工作：全文标题归一为 3 级", String(headLine));

  console.log(failures === 0 ? "\n12-14 Ctrl+N 弹窗选级冒烟全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
} catch (error) {
  console.error("冒烟失败：", error);
  failures += 1;
} finally {
  cleanup();
  await sleep(300);
  process.exit(failures === 0 ? 0 : 1);
}
