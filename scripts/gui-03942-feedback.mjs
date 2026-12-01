// 0.39.42 反馈批冒烟（隔离实例 + 临时仓库）：
// ①选中内容右键「复制该内容链接」（指向最近标题）
// ②分屏时 Esc 不再关闭右栏
// ③列表行 Tab 整行降级（有序/无序同口径）
// ④分屏右侧聚焦时全局搜索打开新文件，右栏标签头正确新建并激活
// 前置：npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9493";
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
const nativeSet = `(el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}`;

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
const key = async (ws, key, code, keyCode, modifiers = 0) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers });
};

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03942-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(
  join(vault, "测试笔记.md"),
  [
    "# 测试笔记",
    "",
    "## 小节",
    "",
    "正文第一行",
    "正文第二行",
    "",
    "1. 第一项",
    "2. 第二项",
    "",
    "- 无序项",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(join(vault, "另一个.md"), "# 另一个\n\n内容。\n", "utf8");

const child = spawn(exe, [vault], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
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

  const openTree = async (name) =>
    evaluate(
      ws,
      `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('${name}')); row?.click(); return !!row; })()`,
    );
  await openTree("测试笔记");
  const opened = await waitFor(ws, `document.querySelectorAll('.cm-line').length > 3`, 15000);
  check(!!opened, "打开测试笔记");

  // ---------------------------------------------------------- ③ 列表行 Tab 降级
  const listSpot = await evaluate(
    ws,
    `(() => {
      const line = [...document.querySelectorAll('.cm-line')].find((el) => el.textContent.includes('1. 第一项'));
      if (!line) return null;
      const r = line.getBoundingClientRect();
      return { x: r.left + 40, y: r.top + r.height / 2, text: line.textContent };
    })()`,
  );
  if (listSpot) {
    await clickReal(ws, listSpot.x, listSpot.y);
    await sleep(250);
    await key(ws, "Tab", "Tab", 9);
    await sleep(350);
    const afterTab = await evaluate(
      ws,
      `[...document.querySelectorAll('.cm-line')].find((el) => el.textContent.includes('1. 第一项'))?.textContent ?? ""`,
    );
    check(/^[ \t]+1\. 第一项/.test(String(afterTab)), "列表行 Tab = 整行缩进降级（有序列表）", JSON.stringify(afterTab));
    // Shift+Tab 还原
    await key(ws, "Tab", "Tab", 9, 8);
    await sleep(300);
    const afterShift = await evaluate(
      ws,
      `[...document.querySelectorAll('.cm-line')].find((el) => el.textContent.includes('1. 第一项'))?.textContent ?? ""`,
    );
    check(String(afterShift).startsWith("1. 第一项"), "Shift+Tab 反缩进恢复", JSON.stringify(afterShift));
    // 普通正文行 Tab 仍是光标处插入（不整行缩进）
    const bodySpot = await evaluate(
      ws,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')].find((el) => el.textContent.trim() === '正文第一行');
        if (!line) return null;
        const r = line.getBoundingClientRect();
        return { x: r.left + 40, y: r.top + r.height / 2 };
      })()`,
    );
    if (bodySpot) {
      await clickReal(ws, bodySpot.x, bodySpot.y);
      await sleep(200);
      await key(ws, "Tab", "Tab", 9);
      await sleep(300);
      const bodyAfter = await evaluate(
        ws,
        `[...document.querySelectorAll('.cm-line')].find((el) => el.textContent.includes('正文第一行'))?.textContent ?? ""`,
      );
      check(!/^[ \t]+正文第一行/.test(String(bodyAfter)), "普通正文行 Tab 不整行缩进（保持历史行为）", JSON.stringify(bodyAfter));
      // 撤销这次插入，避免污染后续
      await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
      await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
      await sleep(250);
    }
  } else {
    check(false, "未找到有序列表行");
  }

  // ---------------------------------------------------------- ① 选中内容右键复制链接
  const selReady = await evaluate(
    ws,
    `(() => {
      const view = window.__qnView;
      if (!view) return null;
      const text = view.state.sliceDoc();
      const at = text.indexOf("正文第一行");
      if (at < 0) return null;
      view.dispatch({ selection: { anchor: at, head: at + 5 } });
      view.focus();
      const coords = view.coordsAtPos(at + 2);
      return coords ? { x: coords.left + 2, y: coords.top + 6 } : null;
    })()`,
  );
  if (selReady) {
    await sleep(250);
    await rightClick(ws, selReady.x, selReady.y);
    const menuShown = await waitFor(
      ws,
      `[...document.querySelectorAll('.context-menu button')].some((b) => (b.textContent ?? '').includes('复制该内容链接'))`,
      4000,
    );
    check(!!menuShown, "选中内容右键菜单出现「复制该内容链接」");
    if (menuShown) {
      await evaluate(
        ws,
        `(() => { const b = [...document.querySelectorAll('.context-menu button')].find((el) => (el.textContent ?? '').includes('复制该内容链接')); b?.click(); return true; })()`,
      );
      const copied = await waitFor(
        ws,
        `(document.querySelector('.statusbar')?.textContent ?? '').includes('已复制内容链接：[[测试笔记#小节]]')`,
        4000,
      );
      const statusText = await evaluate(ws, `document.querySelector('.statusbar')?.textContent ?? ''`);
      check(!!copied, "复制到指向最近标题的 wiki 链接（含状态栏回执）", String(statusText).slice(-120));
    }
  } else {
    check(false, "无法建立选区（__qnView/文本缺失）");
  }

  // ---------------------------------------------------------- ② 分屏 + Esc 不关
  await openTree("另一个");
  await waitFor(ws, `[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('另一个'))`, 8000);
  const tabSpot = await evaluate(
    ws,
    `(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('另一个'));
      if (!tab) return null;
      const r = tab.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  let splitOpened = false;
  if (tabSpot) {
    await rightClick(ws, tabSpot.x, tabSpot.y);
    const splitItem = await waitFor(
      ws,
      `(() => { const b = [...document.querySelectorAll('.context-menu button')].find((el) => (el.textContent ?? '').includes('分屏到右侧')); return b ? { disabled: b.disabled } : null; })()`,
      4000,
    );
    if (splitItem && !splitItem.disabled) {
      await evaluate(
        ws,
        `(() => { const b = [...document.querySelectorAll('.context-menu button')].find((el) => (el.textContent ?? '').includes('分屏到右侧')); b?.click(); return true; })()`,
      );
      splitOpened = await waitFor(ws, `!!document.querySelector('.tabbar.is-split')`, 6000);
    }
  }
  check(!!splitOpened, "分屏打开（右栏标签栏出现）");
  if (splitOpened) {
    // 点一下右栏编辑区聚焦，再按 Esc：右栏不应被关掉
    const splitSpot = await evaluate(
      ws,
      `(() => {
        const col = document.querySelector('.editor-pane-col.is-split');
        const content = col?.querySelector('.cm-content');
        if (!content) return null;
        const r = content.getBoundingClientRect();
        return { x: r.left + 60, y: r.top + 40 };
      })()`,
    );
    if (splitSpot) {
      await clickReal(ws, splitSpot.x, splitSpot.y);
      await sleep(250);
    }
    await key(ws, "Escape", "Escape", 27);
    await sleep(500);
    const splitAfterEsc = await evaluate(ws, `!!document.querySelector('.tabbar.is-split')`);
    const rightTabs = await evaluate(
      ws,
      `[...document.querySelectorAll('.tabbar.is-split [role="tab"]')].map((t) => t.textContent)`,
    );
    check(!!splitAfterEsc, "分屏时按 Esc 不关闭右栏", JSON.stringify(rightTabs));

    // ---------------------------------------------------------- ④ 分屏右侧全局搜索 → 标签新建
    // 右栏聚焦状态下打开全局搜索（点击右栏后 focusedPane=split）
    await evaluate(ws, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true }))`);
    const paletteUp = await waitFor(ws, `!!document.querySelector('.palette-input')`, 4000);
    check(!!paletteUp, "全局搜索面板打开");
    if (paletteUp) {
      await evaluate(
        ws,
        `(() => { const input = document.querySelector('.palette-input'); const set = ${nativeSet}; set(input, "测试笔记"); return true; })()`,
      );
      const hit = await waitFor(
        ws,
        `[...document.querySelectorAll('.palette-item')].some((el) => el.textContent.includes('测试笔记.md'))`,
        6000,
      );
      check(!!hit, "搜索命中测试笔记.md");
      if (hit) {
        await evaluate(
          ws,
          `(() => { const el = [...document.querySelectorAll('.palette-item')].find((it) => it.textContent.includes('测试笔记.md')); el?.click(); return true; })()`,
        );
        const rightHas = await waitFor(
          ws,
          `(() => {
            const active = document.querySelector('.tabbar.is-split [role="tab"].is-active');
            return active ? active.textContent.includes('测试笔记') : false;
          })()`,
          8000,
        );
        const tabsNow = await evaluate(
          ws,
          `[...document.querySelectorAll('.tabbar.is-split [role="tab"]')].map((t) => ({ text: t.textContent, active: t.classList.contains('is-active') }))`,
        );
        check(!!rightHas, "分屏右侧打开搜索结果时新建标签并激活（标签头不再停留在源文件）", JSON.stringify(tabsNow));
      }
    }
  }
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
} finally {
  await new Promise((resolve) => setTimeout(resolve, 200));
  cleanup();
}

console.log(failures === 0 ? "\n0.39.42 冒烟全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
