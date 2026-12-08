// 12-04 反馈批冒烟（隔离实例，dev/构建版均可）：
// ①设置面板打开时不被右栏拖宽手柄（z-index 30）盖过/透出（设置 z=40）
// ②工作文件视图：分类内只列文件本身（不建目录树），根目录文件平铺无「根分类」标题，分类头可折叠
// ③不折行代码块：行内滚动后三击选中整行 → 偏移归零 + qn-code-select（原生选区）
// ④分隔线：inline-block 25px（不再撑出 68px 空行）
// ⑤DDL 悬浮卡下拉文案：无「未分组」，同名多份带 #2
// 前置：npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
//       （或 QN_TEST_EXE 指向 dev 版 exe，需先 npm run dev）
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9492";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先构建 gui-test debug 版，或 QN_TEST_EXE 指向 dev 版）");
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

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1204-${Date.now()}`);
const vault = join(work, "仓库");
mkdirSync(join(vault, "资料", "子目录"), { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const longLine = (n) => `private static final String LINE_${n} = "` + `第${n}行超长内容`.repeat(14) + `"; // 行尾注释 ${n}`;
writeFileSync(
  join(vault, "长代码.md"),
  ["# 长代码", "", "正文第一行。", "", "```java", ...Array.from({ length: 6 }, (_, i) => longLine(i + 1)), "```", "", "---", "", "尾部正文。", ""].join("\n"),
  "utf8",
);
writeFileSync(join(vault, "资料", "子目录", "层级文件.md"), "# 层级\n\n内容。\n", "utf8");
writeFileSync(join(vault, "根文件.md"), "# 根\n\n内容。\n", "utf8");
const ddl = [
  "```sql",
  "-- @tags: 汉得",
  "CREATE TABLE `dt_mapping_meta_data_dto` (",
  "  `tenant_id` bigint",
  ");",
  "```",
  "",
  "```sql",
  "-- @tags: 汉得",
  "CREATE TABLE `dt_mapping_meta_data_dto` (",
  "  `extra_col` varchar(64)",
  ");",
  "```",
  "",
].join("\n");
writeFileSync(join(vault, ".quicknote", "数据库表DDL.md"), ddl, "utf8");
writeFileSync(join(vault, "测试引用.md"), "# 引用\n\n引用 `dt_mapping_meta_data_dto` 表。\n", "utf8");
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
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);

/** 命令面板打开仓库文件。 */
const openFile = async (query, match) => {
  await evaluate(ws, `(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    return !!document.querySelector(".palette input");
  })()`);
  const ok = await evaluate(ws, `(async () => {
    const input = document.querySelector(".palette input");
    if (!input) return "no palette";
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    desc.set.call(input, ${JSON.stringify(query)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 700));
    const item = [...document.querySelectorAll(".palette-item")].find((n) => n.textContent.includes(${JSON.stringify(match)}));
    if (!item) return "no item";
    item.click();
    await new Promise((r) => setTimeout(r, 1200));
    return true;
  })()`);
  return ok;
};

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const list = await res.json();
      const pages = list.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"));
      target = pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 15000);

  // ============ ① 设置面板层级 ============
  await evaluate(ws, `(() => { document.querySelector('.icon-btn[title*="设置"]')?.click(); return true; })()`);
  await sleep(600);
  const layer = await evaluate(ws, `(() => {
    const panel = document.querySelector(".settings-panel");
    const resizer = document.querySelector(".sidebar-resizer-right") ?? document.querySelector(".sidebar-resizer");
    return {
      panel: panel ? Number(getComputedStyle(panel).zIndex) : null,
      resizer: resizer ? Number(getComputedStyle(resizer).zIndex) : null,
    };
  })()`);
  check(
    layer.panel !== null && layer.resizer !== null && layer.panel > layer.resizer,
    "设置面板层级高于左右栏拖宽手柄（不被透出的分界线盖住）",
    JSON.stringify(layer),
  );
  await evaluate(ws, `(() => { document.querySelector(".settings-close")?.click(); return true; })()`);
  await sleep(400);

  // ============ ② 工作文件层级 + 折叠 ============
  await evaluate(ws, `(() => {
    const vaultKey = localStorage.getItem("quicknote.vault") || "";
    const files = {}; files[vaultKey] = ["资料/子目录/层级文件.md", "根文件.md"];
    localStorage.setItem("quicknote.workingFiles.v1", JSON.stringify(files));
    const groups = {}; groups[vaultKey] = { groups: ["测试分类"], paths: { "资料/子目录/层级文件.md": "测试分类" } };
    localStorage.setItem("quicknote.workingFileGroups.v1", JSON.stringify(groups));
    return true;
  })()`);
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(2000);
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 15000);
  await evaluate(ws, `(() => {
    for (const b of document.querySelectorAll(".side-strip-left .left-view-tab")) {
      if ((b.title || "").includes("工作文件")) { b.click(); break; }
    }
    return true;
  })()`);
  await sleep(600);
  const tree = await evaluate(ws, `(() => {
    const heads = [...document.querySelectorAll('.tree-group-head')].map(
      (h) => h.querySelector('.tree-label')?.textContent ?? '',
    );
    const rowOf = (name) =>
      [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes(name));
    const rootFile = rowOf('根文件');
    const groupedFile = rowOf('层级文件');
    const firstItem = document.querySelector('.tree')?.firstElementChild ?? null;
    return {
      heads,
      hasCaret: !!document.querySelector('.tree-group-head .tree-caret'),
      dirNodes: document.querySelectorAll('.tree-dir').length,
      rootFileVisible: !!rootFile,
      rootInGroup: !!rootFile?.closest('.tree-group'),
      firstIsRootFile: !!firstItem
        && firstItem.classList.contains('tree-file')
        && firstItem.textContent.includes('根文件'),
      groupedFileVisible: !!groupedFile,
      groupedInGroup: !!groupedFile?.closest('.tree-group'),
    };
  })()`);
  check(
    tree.heads.length === 1 && tree.heads[0] === "测试分类" && tree.hasCaret,
    "只有命名分类显示标题（不再生成「根分类」），标题可折叠",
    JSON.stringify(tree),
  );
  check(
    tree.dirNodes === 0 && tree.groupedFileVisible && tree.groupedInGroup,
    "分类内只列文件本身，不把所在目录建成节点",
    JSON.stringify(tree),
  );
  check(
    tree.rootFileVisible && !tree.rootInGroup && tree.firstIsRootFile,
    "根目录文件直接平铺在列表顶部（无根分类标题）",
    JSON.stringify(tree),
  );
  // 折叠分类 → 分类内文件消失、根目录文件不受影响
  await evaluate(ws, `(() => { document.querySelector('.tree-group-head')?.click(); return true; })()`);
  await sleep(400);
  const collapsed = await evaluate(
    ws,
    `(() => {
      const head = document.querySelector('.tree-group-head');
      const groupedFile = [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes('层级文件'));
      const rootFile = [...document.querySelectorAll('.tree-item.tree-file')].find((n) => n.textContent.includes('根文件'));
      return { expanded: head?.getAttribute('aria-expanded'), groupedVisible: !!groupedFile, rootVisible: !!rootFile };
    })()`,
  );
  check(
    collapsed.expanded === "false" && !collapsed.groupedVisible && collapsed.rootVisible,
    "点击分类头折叠（分类内文件隐藏、根目录文件保留）",
    JSON.stringify(collapsed),
  );

  // ============ ③ 不折行代码块：三击整行 ============
  await evaluate(ws, `(() => {
    const key = "quicknote.settings";
    let s = {};
    try { s = JSON.parse(localStorage.getItem(key) || "{}"); } catch {}
    s.codeBlockWrap = false;
    localStorage.setItem(key, JSON.stringify(s));
    localStorage.setItem("quicknote.mode", "live");
    return true;
  })()`);
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(1800);
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 15000);
  console.log("  打开长代码:", await openFile("长代码", "长代码"));
  await sleep(800);
  const nowrap = await waitFor(ws, `!!document.querySelector('.cm-line.cm-lp-codewrap-off[data-codewrap]')`, 6000);
  check(!!nowrap, "关闭折行后出现 codewrap-off 行");
  // 先把第二行横向滚动，再三击
  const row = await evaluate(ws, `(() => {
    const lines = [...window.__qnView.dom.querySelectorAll(".cm-line.cm-lp-codewrap-off")];
    const line = lines[1];
    line.scrollLeft = 260;
    const r = line.getBoundingClientRect();
    return { x: Math.round(r.x + 120), y: Math.round(r.y + r.height / 2), sl: line.scrollLeft };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp(ws, "Input.dispatchMouseEvent", { type, x: row.x, y: row.y, button: "left", clickCount: 3 });
  }
  await sleep(500);
  const selState = await evaluate(ws, `(() => {
    const view = window.__qnView;
    const sel = view.state.selection.main;
    const line = [...view.dom.querySelectorAll(".cm-line.cm-lp-codewrap-off")].find((l) => {
      const r = l.getBoundingClientRect();
      return r.y > 0 && r.y < innerHeight;
    });
    return {
      empty: sel.empty,
      selectedText: view.state.sliceDoc(sel.from, sel.to).slice(0, 20),
      codeSelect: view.dom.classList.contains("qn-code-select"),
      scrollLeft: line?.scrollLeft ?? null,
    };
  })()`);
  check(!selState.empty, "三击选中整行", JSON.stringify(selState));
  check(selState.codeSelect === true, "选区在不折行代码块内 → 挂 qn-code-select（原生选区精确高亮）", JSON.stringify(selState));
  check(selState.scrollLeft === 0, "选中后行内偏移归零（行首可见、高亮与文本对齐）", JSON.stringify(selState));

  // ============ ④ 分隔线行高 ============
  const rule = await evaluate(ws, `(() => {
    const hr = window.__qnView.dom.querySelector(".cm-lp-rule");
    if (!hr) return null;
    const line = hr.closest(".cm-line");
    return {
      display: getComputedStyle(hr).display,
      height: Math.round(hr.getBoundingClientRect().height),
      lineHeight: Math.round(line.getBoundingClientRect().height),
    };
  })()`);
  check(!!rule && rule.display === "inline-block" && rule.height === 25 && rule.lineHeight <= 32, "分隔线 25px inline-block（不再撑出 68px 空行）", JSON.stringify(rule));

  // ============ ⑤ DDL 悬浮卡文案 ============
  console.log("  打开测试引用:", await openFile("测试引用", "测试引用"));
  await sleep(800);
  /** 悬停坐标每次重算（打开笔记后的滚动/布局有入场动画，算早了会落空）。 */
  const tokenCoords = () => evaluate(ws, `(() => {
    const view = window.__qnView;
    const line = [...view.dom.querySelectorAll(".cm-line")].find((l) => l.textContent.includes("dt_mapping_meta_data_dto"));
    if (!line) return null;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const idx = n.textContent.indexOf("dt_mapping_meta_data_dto");
      if (idx < 0) continue;
      const range = document.createRange();
      range.setStart(n, idx);
      range.setEnd(n, idx + 10);
      const r = range.getBoundingClientRect();
      return { x: Math.round(r.x + 4), y: Math.round(r.y + r.height / 2) };
    }
    return null;
  })()`);
  let coords = null;
  let appeared = false;
  for (let attempt = 0; attempt < 3 && !appeared; attempt += 1) {
    coords = await tokenCoords();
    if (!coords) {
      await sleep(600);
      continue;
    }
    for (let i = 0; i < 2; i += 1) {
      await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: coords.x + i, y: coords.y });
      await sleep(400);
    }
    appeared = await waitFor(ws, `!!document.querySelector(".qn-ddl-tip")`, 3000);
  }
  if (coords && appeared) {
    await evaluate(ws, `(() => { document.querySelector(".qn-ddl-tip-project-btn")?.click(); return true; })()`);
    await sleep(400);
    const items = await evaluate(ws, `[...document.querySelectorAll(".qn-ddl-tip-project-item")].map((b) => b.textContent.trim())`);
    check(
      items.length === 2 && items.every((t) => !t.includes("未分组")) && items.some((t) => /#2$/.test(t)),
      "悬浮卡下拉：无「未分组」，同名带 #2",
      JSON.stringify(items),
    );
  } else {
    check(false, "悬浮卡：找不到表名或悬停未弹出（测试笔记未生成）", JSON.stringify({ coords, appeared }));
  }
} catch (error) {
  console.error("冒烟失败:", error.message);
  failures += 1;
} finally {
  cleanup();
}

console.log(failures === 0 ? "\n12-04 反馈批冒烟全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
