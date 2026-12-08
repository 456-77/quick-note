// 0.39.53 冒烟：仓库功能/设置文件收进 `.quicknote/`（12-08 10:27 + 用户确认
// 「DDL/Java 实体/单词本连着一起转移」）。
//
// 覆盖：
// ①打开仓库时仓库根的配置/AI 记忆/DDL/Java 实体/单词本自动迁入 .quicknote/；
// ②文件树仍隐藏 .quicknote（list_entries 默认不含，includeQuicknote=true 才含）；
// ③settings 默认路径升级（未写过设置时用默认值）；
// ④sync_scan 能看见 .quicknote 里的 .md（会同步），配置文件仍排除；
// ⑤search_vault 能搜到 .quicknote 里的内容；
// ⑥read_note 可读写 .quicknote；DDL 悬浮库从迁移后的文件加载成功。
//
// 前置：npm run dev；npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9494";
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
const work = join(tmpdir(), `qn-03953-${Date.now()}`);
const vault = join(work, "仓库");
mkdirSync(vault, { recursive: true });
const ddl = [
  "```sql",
  "-- @tags: QN53",
  "CREATE TABLE ids_qn53_tab (",
  "  id bigint COMMENT '主键',",
  "  name varchar(32) COMMENT '名称'",
  ");",
  "```",
  "",
].join("\n");
const legacyFiles = {
  "quick-daily-note.json": JSON.stringify({ folder: "日记", pastedImageFolder: "attachments" }, null, 2),
  "AI 记忆.md": "# AI 记忆\n\n## 用户偏好\n- qn53memorymarker 回答用中文\n",
  "数据库表DDL.md": `# 数据库表DDL\n\n${ddl}`,
  "Java实体.md": "// @tags: QN53\npublic class Qn53Dto {\n    private String qn53javamarker;\n}\n",
  "单词本.md": "# 单词本\n\n## 待学习\n\n- qn53word\n\n## 已掌握\n",
};
for (const [name, content] of Object.entries(legacyFiles)) {
  writeFileSync(join(vault, name), content, "utf8");
}
writeFileSync(join(vault, "笔记.md"), "# 笔记\n\n查询 ids_qn53_tab 这张表。\n", "utf8");
const zipMarker = "qn53searchmarker";
writeFileSync(join(vault, "搜索.md"), `# 搜索\n\n${zipMarker}\n`, "utf8");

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

/** 命令面板打开仓库文件。 */
const openFile = async (query, match) => {
  await evaluate(ws, `(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 500));
    return !!document.querySelector(".palette input");
  })()`);
  return evaluate(ws, `(async () => {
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
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 20000);
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");
  // 迁移是异步的（打开仓库时 await 完成才继续），给启动留一点时间
  await waitFor(
    ws,
    `!!document.querySelector(".tree-item.tree-file")`,
    15000,
  );
  await sleep(1200);

  // ============ ① 文件迁移 ============
  const moved = Object.keys(legacyFiles).every((name) => existsSync(join(vault, ".quicknote", name)));
  const oldGone = Object.keys(legacyFiles).every((name) => !existsSync(join(vault, name)));
  check(moved && oldGone, "5 个功能/设置文件迁入 .quicknote/，仓库根不再有原件", JSON.stringify({ moved, oldGone }));

  // ============ ② 文件树隐藏 / list_entries ============
  const treeState = await evaluate(ws, `(() => {
    const labels = [...document.querySelectorAll(".tree-item .tree-label")].map((n) => n.textContent);
    return { hasQuicknote: labels.some((t) => t === ".quicknote" || t.startsWith(".quicknote/")) };
  })()`);
  check(treeState.hasQuicknote === false, "文件树不显示 .quicknote");
  const entries = await evaluate(ws, `(async () => {
    const plain = await window.__TAURI_INTERNALS__.invoke("list_entries", { vault: ${JSON.stringify(vault)}, includeQuicknote: false });
    const all = await window.__TAURI_INTERNALS__.invoke("list_entries", { vault: ${JSON.stringify(vault)}, includeQuicknote: true });
    return {
      plain: plain.filter((e) => e.path.startsWith(".quicknote")).length,
      all: all.filter((e) => e.path.startsWith(".quicknote") && !e.isDir).map((e) => e.path),
    };
  })()`);
  check(entries.plain === 0, "list_entries 默认隐藏 .quicknote", JSON.stringify(entries));
  check(
    entries.all.includes(".quicknote/数据库表DDL.md") && entries.all.includes(".quicknote/AI 记忆.md"),
    "list_entries(includeQuicknote) 能拿到功能文件",
    JSON.stringify(entries.all),
  );

  // ============ ③ 设置默认路径 ============
  const settingPaths = await evaluate(ws, `(() => {
    const raw = localStorage.getItem("quicknote.settings");
    const s = raw ? JSON.parse(raw) : {};
    return { ddl: s.ddlFilePath ?? "(默认)", java: s.javaEntityFilePath ?? "(默认)", memory: s.aiMemoryPath ?? "(默认)", raw: !!raw };
  })()`);
  const pathOk = (value, expected) => value === "(默认)" || value === expected;
  check(
    pathOk(settingPaths.ddl, ".quicknote/数据库表DDL.md") &&
      pathOk(settingPaths.java, ".quicknote/Java实体.md") &&
      pathOk(settingPaths.memory, ".quicknote/AI 记忆.md"),
    "设置里的功能文件路径是新默认（或未写设置）",
    JSON.stringify(settingPaths),
  );

  // ============ ④ 同步扫描 / 搜索 / 读写 ============
  const syncScan = await evaluate(ws, `(async () => {
    const res = await window.__TAURI_INTERNALS__.invoke("sync_scan", {
      vault: ${JSON.stringify(vault)}, scope: "vault", folder: "",
    });
    return res.files.map((f) => f.path);
  })()`);
  check(
    syncScan.includes(".quicknote/数据库表DDL.md") && syncScan.includes(".quicknote/AI 记忆.md"),
    "sync_scan 会同步 .quicknote 里的功能笔记",
    JSON.stringify(syncScan),
  );
  check(!syncScan.includes(".quicknote/quick-daily-note.json"), "同步扫描仍排除库内配置");
  const searchHit = await evaluate(ws, `(async () => {
    const hits = await window.__TAURI_INTERNALS__.invoke("search_vault", {
      vault: ${JSON.stringify(vault)}, query: "qn53memorymarker", fileLimit: 20,
    });
    return hits.map((hit) => hit.path);
  })()`);
  check(searchHit.includes(".quicknote/AI 记忆.md"), "全局搜索能搜到 .quicknote 内容", JSON.stringify(searchHit));
  const readBack = await evaluate(ws, `(async () => {
    const note = await window.__TAURI_INTERNALS__.invoke("read_note", {
      vault: ${JSON.stringify(vault)}, path: ".quicknote/AI 记忆.md",
    });
    return note.content.includes("qn53memorymarker");
  })()`);
  check(readBack === true, "read_note 可读取 .quicknote 文件");

  // ============ ⑤ DDL 悬浮库从新路径加载 ============
  console.log("  打开测试笔记:", await openFile("笔记", "笔记.md"));
  await sleep(900);
  let coords = null;
  let appeared = false;
  for (let attempt = 0; attempt < 3 && !appeared; attempt += 1) {
    coords = await evaluate(ws, `(() => {
      const view = window.__qnView;
      const line = [...view.dom.querySelectorAll(".cm-line")].find((l) => l.textContent.includes("ids_qn53_tab"));
      if (!line) return null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const idx = n.textContent.indexOf("ids_qn53_tab");
        if (idx < 0) continue;
        const range = document.createRange();
        range.setStart(n, idx);
        range.setEnd(n, idx + 12);
        const r = range.getBoundingClientRect();
        return { x: Math.round(r.x + 4), y: Math.round(r.y + r.height / 2) };
      }
      return null;
    })()`);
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
  check(appeared === true, "DDL 悬浮卡能从 .quicknote/数据库表DDL.md 加载", JSON.stringify(coords));
  if (appeared) {
    const tip = await evaluate(ws, `document.querySelector(".qn-ddl-tip")?.textContent ?? ""`);
    check(tip.includes("ids_qn53_tab"), "悬浮卡内容命中迁移后的表", tip.slice(0, 120));
  }
} catch (e) {
  console.error("冒烟失败：", e);
  failures += 1;
} finally {
  try { ws?.close(); } catch {}
  child.kill();
  await sleep(600);
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
