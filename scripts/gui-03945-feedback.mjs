// 0.39.45 快修批冒烟（隔离实例）：
// ①标签视图下编辑当前笔记标签 → 标签栏即时更新（增量刷新，不用手动重进视图）
// ②表格渲染态选中内容 → 全局搜索预填选中内容（DOM 选区兜底）
// ③设置面板打开时分界线隐藏且不可交互；关闭后恢复
// ④run_shell_command 通过探测缓存仍正常输出（CREATE_NO_WINDOW 不影响管道）
// 前置：npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9496";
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
const keydown = (ws, key, code, extra = {}) =>
  evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(code)}, bubbles: true, ${Object.entries(
      extra,
    )
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ")} }))`,
  );

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03945-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
writeFileSync(
  join(vault, "测试笔记.md"),
  "# 测试笔记\n\n#甲 #乙\n\n| 列A | 列B |\n| --- | --- |\n| 10.25.79.92 | 备注 |\n\n正文。\n",
  "utf8",
);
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

  // ---------------------------------------------------------- ② 搜索预填（先做：表格在渲染态）
  const noteSpot = await spotOf(ws, ".tree-item.tree-file", "测试笔记");
  if (noteSpot) await clickReal(ws, noteSpot.x, noteSpot.y);
  await sleep(700);
  const tableReady = await waitFor(
    ws,
    `[...document.querySelectorAll('.cm-lp-tablewrap td')].some((td) => td.textContent.includes('10.25.79.92'))`,
    8000,
  );
  check(!!tableReady, "测试笔记的表格渲染为 widget（td 可见）");
  if (tableReady) {
    const selected = await evaluate(
      ws,
      `(() => {
        const td = [...document.querySelectorAll('.cm-lp-tablewrap td')].find((el) => el.textContent.includes('10.25.79.92'));
        if (!td) return null;
        const range = document.createRange();
        range.selectNodeContents(td);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return sel.toString();
      })()`,
    );
    check(!!selected && selected.includes("10.25.79.92"), "表格单元格内建立 DOM 选区", String(selected));
    await keydown(ws, "k", "KeyK", { ctrlKey: true });
    const paletteOpen = await waitFor(ws, `!!document.querySelector('.palette-input-row input')`, 4000);
    check(!!paletteOpen, "Ctrl+K 打开全局搜索");
    if (paletteOpen) {
      const value = await evaluate(ws, `document.querySelector('.palette-input-row input')?.value ?? ''`);
      check(
        String(value).includes("10.25.79.92"),
        "搜索框预填表格选区内容（DOM 选区兜底）",
        JSON.stringify(value),
      );
      // 面板的 Esc 处理挂在输入框自身（真实用户焦点在输入框）；脚本里点遮罩关闭
      await evaluate(
        ws,
        `document.querySelector('.palette-overlay')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`,
      );
      await sleep(250);
      check(
        !(await evaluate(ws, `!!document.querySelector('.palette-overlay')`)),
        "点击遮罩关闭全局搜索",
      );
    }
  }

  // ---------------------------------------------------------- ① 标签视图增量刷新
  const tagsTab = await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.textContent.includes('标签'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  check(tagsTab, "切到标签视图");
  const tagListReady = await waitFor(
    ws,
    `[...document.querySelectorAll('.tag-dash-row')].some((r) => r.textContent.includes('乙'))`,
    10000,
  );
  check(!!tagListReady, "标签索引列出「乙」");
  // 等全库扫描（600ms 防抖 + 读盘）彻底结束，避免与增量刷新竞争
  await sleep(1200);
  // 在编辑器里把第 3 行标签改成 #丙 #丁（真实 CM 事务 → revision 递增）
  const edited = await evaluate(
    ws,
    `(() => {
      const view = window.__qnView;
      if (!view) return "no-view";
      const line = view.state.doc.line(3);
      view.dispatch({ changes: { from: line.from, to: line.to, insert: "#丙 #丁" } });
      return view.state.doc.line(3).text;
    })()`,
  );
  check(String(edited).includes("#丙"), "编辑器第 3 行标签改为 #丙 #丁", JSON.stringify(edited));
  const updated = await waitFor(
    ws,
    `[...document.querySelectorAll('.tag-dash-row')].some((r) => r.textContent.includes('丙'))`,
    5000,
    150,
  );
  check(!!updated, "标签栏即时出现新标签「丙」");
  const oldGone = await waitFor(
    ws,
    `![...document.querySelectorAll('.tag-dash-row')].some((r) => r.textContent.includes('乙'))`,
    5000,
    150,
  );
  check(!!oldGone, "旧标签「乙」从标签栏消失（不再等重进视图）");
  // 二级列表：点「丙」进去，文件行应列出测试笔记
  const chipSpot = await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tag-dash-row')].find((r) => r.textContent.includes('丙'));
      if (!row) return null;
      row.scrollIntoView({ block: 'nearest' });
      const r = row.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  if (chipSpot) {
    await clickReal(ws, chipSpot.x, chipSpot.y);
    const drill = await waitFor(
      ws,
      `[...document.querySelectorAll('.tag-dash')].some((d) => d.textContent.includes('测试笔记'))`,
      5000,
    );
    check(!!drill, "二级列表列出测试笔记", await evaluate(ws, `document.querySelector('.tag-dash')?.textContent ?? ''`));
  } else {
    check(false, "二级列表列出测试笔记", "未找到「丙」标签行");
  }

  // ---------------------------------------------------------- ③ 分界线：设置打开时隐藏
  // 先回知识库视图（文件树），打开第二篇
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find((b) => b.textContent.includes('知识库'));
      if (btn) btn.click();
      return true;
    })()`,
  );
  await sleep(300);
  const secondSpot = await spotOf(ws, ".tree-item.tree-file", "第二篇");
  if (secondSpot) await clickReal(ws, secondSpot.x, secondSpot.y);
  await sleep(600);
  // 右键「第二篇」标签 → 分屏到右侧
  const tabRect = await evaluate(
    ws,
    `(() => {
      const tab = [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('第二篇'));
      if (!tab) return null;
      const r = tab.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  if (tabRect) {
    await evaluate(
      ws,
      `(() => {
        const tab = [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('第二篇'));
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: ${tabRect.x}, clientY: ${tabRect.y} }));
        return true;
      })()`,
    );
    await sleep(300);
    const menuSpot = await spotOf(ws, ".context-menu button", "分屏到右侧");
    if (menuSpot) await clickReal(ws, menuSpot.x, menuSpot.y);
  }
  check(!!(await waitFor(ws, `!!document.querySelector('.pane-divider')`, 5000)), "分屏打开出现分界线");
  // 打开设置
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.icon-btn')].find((b) => (b.getAttribute('title') || '').includes('设置'));
      if (btn) btn.click();
      return !!btn;
    })()`,
  );
  const settingsOpen = await waitFor(ws, `!!document.querySelector('.settings-panel')`, 4000);
  check(!!settingsOpen, "设置面板打开");
  if (settingsOpen) {
    const dividerState = await evaluate(
      ws,
      `(() => {
        const d = document.querySelector('.pane-divider');
        if (!d) return null;
        const cs = getComputedStyle(d);
        return { cls: d.className, visibility: cs.visibility, pointerEvents: cs.pointerEvents };
      })()`,
    );
    check(
      !!dividerState &&
        String(dividerState.cls).includes("is-under-overlay") &&
        dividerState.visibility === "hidden" &&
        dividerState.pointerEvents === "none",
      "设置打开时分界线隐藏且不可交互",
      JSON.stringify(dividerState),
    );
    // 设置按钮是 toggle：再点一次关闭（桌面 Esc 链不处理设置面板）
    await evaluate(
      ws,
      `(() => {
        const btn = [...document.querySelectorAll('.icon-btn')].find((b) => (b.getAttribute('title') || '').includes('设置'));
        if (btn) btn.click();
        return true;
      })()`,
    );
    await sleep(400);
    const restored = await evaluate(
      ws,
      `(() => {
        if (document.querySelector('.settings-panel')) return null;
        const d = document.querySelector('.pane-divider');
        if (!d) return null;
        const cs = getComputedStyle(d);
        return { cls: d.className, visibility: cs.visibility, pointerEvents: cs.pointerEvents };
      })()`,
    );
    check(
      !!restored && !String(restored.cls).includes("is-under-overlay") && restored.visibility === "visible",
      "关闭设置后分界线恢复",
      JSON.stringify(restored),
    );
  }

  // ---------------------------------------------------------- ④ shell 链路
  const shellResult = await evaluate(
    ws,
    `window.__TAURI_INTERNALS__.invoke("run_shell_command", { command: "echo qn-03945", cwd: null, timeoutMs: 10000 })`,
  );
  check(
    !!shellResult && shellResult.exitCode === 0 && String(shellResult.stdout).includes("qn-03945"),
    "run_shell_command 输出正常（探测缓存不影响执行）",
    JSON.stringify(shellResult),
  );
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
}

cleanup();
console.log(failures === 0 ? "\ngui-03945 全部通过 ✓" : `\ngui-03945 失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
