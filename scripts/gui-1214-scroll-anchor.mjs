// 12-14 需求：切换标签再切回，阅读位置不能移动。
// 用户截图（11:13）里切走前停在第 517 行附近，切回后视口跑到第 575 行附近。
//
// 复现/回归链路：
//   - 长文档滚到中部（含表格/代码块/标题，行数 700+）；
//   - 切到另一个标签再切回；
//   - 比较前后「视口顶部可见行号」与 scrollTop，偏差必须为 0（允许 ±1 行亚像素）。
// 前置：npm run dev（debug exe 走 devUrl）+ gui-test 标识 debug 构建。
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9502";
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
let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

const work = join(tmpdir(), `qn-scroll-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });

// 长文档：700+ 行，表格/代码块/标题混排，尽量贴近用户那篇运维笔记的结构。
const lines = [];
for (let i = 1; i <= 140; i += 1) {
  if (i % 20 === 0) {
    lines.push(`## 第 ${i} 节 · 表格`);
    lines.push("");
    lines.push("| 路径 | 数量 | 说明 |");
    lines.push("| --- | --- | --- |");
    for (let r = 0; r < 5; r += 1) lines.push(`| /api/v1/item/${i}/${r} | ${i * 10 + r} | 说明文字 ${r} |`);
    lines.push("");
  } else if (i % 20 === 10) {
    lines.push(`### 第 ${i} 节 · 代码`);
    lines.push("");
    lines.push("```bash");
    for (let r = 0; r < 6; r += 1) lines.push(`echo "第 ${i} 段第 ${r} 行输出" && some_command_${r} --flag value_${r}`);
    lines.push("```");
    lines.push("");
  } else {
    lines.push(`## 第 ${i} 节 · 正文`);
    lines.push("");
    for (let r = 0; r < 3; r += 1) {
      lines.push(`这是第 ${i} 节的第 ${r + 1} 段正文，用于把文档撑到足够长并制造真实的滚动高度。`);
    }
    lines.push("");
  }
}
writeFileSync(join(vault, "长文档阅读位置.md"), lines.join("\n") + "\n", "utf8");
writeFileSync(join(vault, "另一篇.md"), "# 另一篇\n\n用来切走标签。\n", "utf8");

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

/** 打开文件树里的文件（真实点击）。 */
const clickTreeFile = async (name) => {
  const spot = await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.tree-item.tree-file .tree-label')].find((n) => n.textContent.includes(${JSON.stringify(name)}));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!spot) return false;
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: spot.x, y: spot.y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: spot.x, y: spot.y, button: "left", clickCount: 1 });
  return true;
};
/** 点标签头（真实点击）。 */
const clickTab = async (name) => {
  const spot = await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.tabbar:not(.is-split) [role="tab"]')].find((n) => n.textContent.includes(${JSON.stringify(name)}));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!spot) return false;
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: spot.x, y: spot.y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: spot.x, y: spot.y, button: "left", clickCount: 1 });
  return true;
};
/** 当前视图状态快照：scrollTop、视口顶部行号（0-based）、该行文本。 */
const snapshot = () =>
  evaluate(ws, `(() => {
    const view = window.__qnView;
    if (!view) return null;
    const top = view.scrollDOM.scrollTop;
    const block = view.lineBlockAtHeight(top);
    const line = view.state.doc.lineAt(block.from);
    return {
      file: document.querySelector('.tabbar:not(.is-split) .tab.is-active .tab-title')?.textContent ?? '',
      top,
      line: line.number - 1,
      text: line.text.slice(0, 40),
      /** 顶部行块顶到视口顶的距离：锚定是否贴顶的直接度量 */
      gap: top - block.top,
      scrollHeight: view.scrollDOM.scrollHeight,
      clientHeight: view.scrollDOM.clientHeight,
    };
  })()`);
/** 滚到指定行首（0-based），返回实际 scrollTop。 */
const scrollToLine = async (line) => {
  await evaluate(ws, `(() => {
    const view = window.__qnView;
    const block = view.lineBlockAt(view.state.doc.line(${line + 1}).from);
    view.scrollDOM.scrollTop = block.top;
    return view.scrollDOM.scrollTop;
  })()`);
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
      target = pages.find((t) => String(t.url).includes("localhost:1420")) ?? pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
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

  // 启动较慢（全量/后台环境 + Vite 冷启动）时文件树可能还没渲染——点击前
  // 等树项出现，否则 spot=null 直接失败、后续 scrollToLine 在空文档上抛错。
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file .tree-label')].some((n) => n.textContent.includes('长文档阅读位置'))`,
    20000,
  );
  check(await clickTreeFile("长文档阅读位置"), "点开长文档");
  check(await waitFor(ws, `window.__qnView && window.__qnView.state.doc.lines > 600`, 10000), "长文档装载（>600 行）");
  // 阅读态（实时预览）渲染：与用户场景一致
  await sleep(600);

  await scrollToLine(350);
  await sleep(1200); // 让 scroll 事件防抖 800ms 落一次阅读进度
  const before = await snapshot();
  console.log("  切换前:", JSON.stringify(before));
  check(before && before.line > 100, "已滚到文档中部", JSON.stringify(before));

  // 先把第二个标签打开（打开时会自动激活它，长文档的位置在这一刻被保存）
  check(await clickTreeFile("另一篇"), "点开另一篇（新建标签并激活）");
  await sleep(600);
  const other = await snapshot();
  check(other && other.file.includes("另一篇"), "另一个标签已激活", JSON.stringify(other));

  check(await clickTab("长文档阅读位置"), "切回长文档");
  await sleep(1500);
  const after = await snapshot();
  console.log("  切换后:", JSON.stringify(after));

  check(after && after.file.includes("长文档"), "长文档重新激活", JSON.stringify(after));
  if (before && after) {
    check(after.line === before.line, "视口顶部行号不变", `before=${before.line} after=${after.line}`);
    check(after.text === before.text, "视口顶部行文本不变");
    // scrollTop 是像素坐标，上方内容渲染后总高度会变（20425→21232），像素值本就会变；
    // 「阅读位置」的本质是同一行仍贴在视口顶部（gap 不变）。
    check(
      Math.abs(after.gap - before.gap) <= 2,
      "锚定行仍贴住视口顶部（gap 不变）",
      `before=${before.gap} after=${after.gap}`,
    );
  }

  // 再切一轮验证可重复性
  check(await clickTab("另一篇"), "第二轮：切走");
  await sleep(400);
  check(await clickTab("长文档阅读位置"), "第二轮：切回");
  await sleep(1500);
  const again = await snapshot();
  console.log("  第二轮后:", JSON.stringify(again));
  if (before && again) {
    check(again.line === before.line, "第二轮视口顶部行号仍不变", `before=${before.line} again=${again.line}`);
    check(Math.abs(again.gap - before.gap) <= 2, "第二轮锚定行仍贴顶", `before=${before.gap} again=${again.gap}`);
  }

  console.log(failures === 0 ? "\n阅读位置切换验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
