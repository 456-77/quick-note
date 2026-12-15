// 12-13 补测（12-11 17:10 反馈）：「明明代码块中有匹配关键字为什么还显示未在代码块中」。
// 复现要点：大文档 + 代码块在初始视口之外（语法树惰性解析未覆盖），光标跳进块内后
// 搜索面板的 codeBlockRangeAt 必须仍能认出 FencedCode。
//   - 块内：计数是「N / M」、命中高亮 > 0；
//   - 「下一处」把选区落到块内命中、序号前进；
//   - 块外：显示「不在代码块」、命中清零；
//   - 再回块内：恢复数字。
// 前置：npm run dev（debug exe 走 devUrl）+ gui-test 标识构建。
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9499";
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
let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const counterText = (ws) => evaluate(ws, `document.querySelector('.qn-search-count')?.textContent ?? null`);
const hoverCount = (ws) => evaluate(ws, `document.querySelectorAll('.cm-editor .cm-searchMatch').length`);

const body = Array.from({ length: 90 }, (_, i) => `正文第 ${i + 1} 行，用于把代码块推出初始视口。`).join("\n");
const php = [
  "```php",
  "map $uri $mobile_api_allowed {",
  "    'b'            default 0;",
  "    'b'            ~^/hps[a-z]+/.*$;",
  "    'b'            ~^/hfins/v1/[/^]+/app/.*$;",
  "    'b'            ~^/oauth/.*$;",
  "    'b'            ~^/iam/v1/users/self/?$;",
  "}",
  "```",
].join("\n");

const work = join(tmpdir(), `qn-1213-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
writeFileSync(join(vault, "大文档搜索.md"), `# 搜索复现\n\n${body}\n\n${php}\n\n${body}\n`, "utf8");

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
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);
  check(true, "应用启动");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");

  // 后台全量/Vite 冷启动时树渲染较慢——先等树项出现再取坐标
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file .tree-label')].some((n) => n.textContent.includes('大文档搜索'))`,
    20000,
  );
  const noteSpot = await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.tree-item.tree-file .tree-label')].find((n) => n.textContent.includes('大文档搜索'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (noteSpot) {
    await clickReal(ws, noteSpot.x, noteSpot.y);
    await sleep(600);
  }
  check(await waitFor(ws, `window.__qnView && window.__qnView.state.doc.length > 1000`, 8000), "打开大文档");

  // 光标放进视口外的代码块（用户场景：跳过去/搜到那里再操作）
  const placed = await evaluate(ws, `(() => {
    const view = window.__qnView;
    const text = view.state.doc.toString();
    const idx = text.indexOf("'b'            default 0;");
    if (idx < 0) return null;
    view.dispatch({ selection: { anchor: idx + 6 }, scrollIntoView: true });
    view.focus();
    return idx;
  })()`);
  check(typeof placed === "number", "光标放入代码块（初始视口之外）");
  await sleep(400);

  // Ctrl+F 打开自绘搜索面板
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "f", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: 2 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "f", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: 2 });
  check(await waitFor(ws, `!!document.querySelector('.qn-search')`, 4000), "Ctrl+F 打开搜索面板");

  await cdp(ws, "Input.insertText", { text: "b'" });
  await sleep(400);
  const allHits = await counterText(ws);
  check(String(allHits).includes("/ 5"), "块外计数：全文档 5 处命中", String(allHits));

  // 打开「仅代码块」
  await evaluate(ws, `document.querySelector('.qn-search [data-toggle="codeOnly"]')?.click(); true`);
  await sleep(500);
  const inBlock = await counterText(ws);
  check(String(inBlock).includes("/ 5") && !String(inBlock).includes("不在代码块"), "仅代码块：块内显示 N / 5（不是「不在代码块」）", String(inBlock));
  check((await hoverCount(ws)) > 0, "仅代码块：命中高亮仍在");

  // 下一处：落在块内且序号前进
  await evaluate(ws, `document.querySelector('.qn-search [data-act="next"]')?.click(); true`);
  await sleep(350);
  const nextCount = await counterText(ws);
  const sel = await evaluate(ws, `(() => {
    const view = window.__qnView;
    const s = view.state.selection.main;
    return { text: s.empty ? '' : view.state.sliceDoc(s.from, s.to), head: s.head };
  })()`);
  check(
    /^[1-5] \/ 5$/.test(String(nextCount)) && sel.text === "b'",
    "下一处：选中块内命中且序号在 1..5",
    JSON.stringify({ nextCount, sel }),
  );

  // 光标移到块外正文：显示「不在代码块」+ 高亮清零
  await evaluate(ws, `(() => {
    const view = window.__qnView;
    const idx = view.state.doc.toString().indexOf("正文第 1 行");
    view.dispatch({ selection: { anchor: idx + 2 }, scrollIntoView: true });
    return true;
  })()`);
  await sleep(350);
  await evaluate(ws, `document.querySelector('.qn-search [data-act="next"]')?.click(); true`);
  await sleep(300);
  check((await counterText(ws)) === "不在代码块", "块外：显示「不在代码块」", String(await counterText(ws)));
  check((await hoverCount(ws)) === 0, "块外：命中高亮清零");

  // 回块内：恢复数字
  await evaluate(ws, `(() => {
    const view = window.__qnView;
    const idx = view.state.doc.toString().indexOf("'b'            default 0;");
    view.dispatch({ selection: { anchor: idx + 6 }, scrollIntoView: true });
    return true;
  })()`);
  await sleep(350);
  await evaluate(ws, `document.querySelector('.qn-search [data-act="next"]')?.click(); true`);
  await sleep(300);
  const back = await counterText(ws);
  check(String(back).includes("/ 5") && !String(back).includes("不在代码块"), "回到代码块：计数恢复", String(back));

  console.log(failures === 0 ? "\n12-11 补测（仅代码块搜索）全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
} catch (error) {
  console.error("冒烟失败：", error);
  failures += 1;
} finally {
  cleanup();
  await sleep(300);
  process.exit(failures === 0 ? 0 : 1);
}
