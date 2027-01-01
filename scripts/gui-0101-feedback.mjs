// GUI 回归（0.40.30，01-01 追加反馈四条）：
//   ① 结构表单元格「单击不触发修改，双击触发」（双击编辑列名/类型/默认值/注释、
//      双击切换可空；单击不进入编辑/不切换——详见 gui-0101-ddl-edit.mjs 更新部分）
//   ② 表格/无序列表里已收录的 DDL 表名与 Java 实体名要显示高亮（.qn-ddl-known），
//      且 DDL 库更新后不重新打开笔记就及时刷新（table widget 重建 + ddlMark 重扫）
//   ③ CREATE VIEW 收录进 DDL 库（左侧表格高亮/列表高亮 + 单元格悬停弹窗显示视图 SQL）
//   ④ 知识库文件树目录展开/收起状态 remembered（localStorage 持久化，重载后保持）
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-0101-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9572");
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体`);
  process.exit(2);
}

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 临时仓库
const DDL_REL = ".quicknote/数据库表DDL.md";
const JAVA_REL = ".quicknote/Java实体.md";
const LIBRARY_NOTE = [
  "# 数据库表 DDL",
  "",
  "```sql",
  "-- @tags: 粤海",
  'CREATE TABLE "KNOWN_TABLE" (',
  '  "ID" NUMBER NOT NULL,',
  '  CONSTRAINT "KNOWN_TABLE_PK" PRIMARY KEY ("ID")',
  ") NOCOMPRESS;",
  "COMMENT ON TABLE \"KNOWN_TABLE\" IS '已知表';",
  "```",
  "",
].join("\n");
const JAVA_NOTE = ["// @tags: 粤海", "public class KnownEntity {", "    private Long id;", "}", ""].join("\n");
const MAIN_NOTE = [
  "# 反馈测试",
  "",
  "| 域 | 表 |",
  "| --- | --- |",
  "| 单据 | `known_table`、`KnownEntity`、`fresh_view_vl`、`fresh_tbl` |",
  "",
  "- 列表行 `known_table` 与 KnownEntity 与 fresh_view_vl",
  "- 普通列表 fresh_tbl 与 `fresh_view_vl`",
  "",
  "正文 known_table、KnownEntity、fresh_view_vl。",
  "",
].join("\n");
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const work = join(tmpdir(), `qn-0101-feedback-${Date.now()}`);
const vault = join(work, "vault-0101fb").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, ".quicknote"), { recursive: true });
mkdirSync(join(vault, "目录甲", "子目录"), { recursive: true });
mkdirSync(join(vault, "附件目录"), { recursive: true });
mkdirSync(join(vault, "目录乙"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, ".quicknote", "数据库表DDL.md"), LIBRARY_NOTE, "utf8");
writeFileSync(join(vault, ".quicknote", "Java实体.md"), JAVA_NOTE, "utf8");
writeFileSync(join(vault, "反馈测试.md"), MAIN_NOTE, "utf8");
writeFileSync(join(vault, "目录甲", "子目录", "子笔记.md"), "# 子笔记\n\n内容。\n", "utf8");
writeFileSync(join(vault, "附件目录", "pic.png"), PNG_1PX);
writeFileSync(join(vault, "目录乙", "乙笔记.md"), "# 乙笔记\n\n内容。\n", "utf8");

// 隔离同步状态（测试实例不能连真实服务器；结束恢复）
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
const backupNames = existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : [];
for (const name of backupNames) {
  copyFileSync(join(appConfigDir, name), join(backupDir, name));
  rmSync(join(appConfigDir, name), { force: true });
}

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
let nextId = 1;
const cdp = (method, params = {}) =>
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
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
};
const waitFor = async (expr, timeoutMs, pollMs = 180) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child.kill(); } catch {}
  for (const name of backupNames) {
    try { copyFileSync(join(backupDir, name), join(appConfigDir, name)); } catch {}
  }
};
process.on("exit", cleanup);

const key = (combo, code, keyCode) =>
  cdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    modifiers: combo.mod,
    key: combo.key,
    code,
    windowsVirtualKeyCode: keyCode,
  }).then(() =>
    cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: combo.mod,
      key: combo.key,
      code,
      windowsVirtualKeyCode: keyCode,
    }),
  );
// Chromium CDP modifiers 位：Alt=1 Ctrl=2 Meta=4 Shift=8
const CTRL_ALT = 3;
const CTRL = 2;
const nativeSet = `(el, value) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}`;

/** 表格单元格里是否把 name 套进了 .qn-ddl-known（大小写不敏感）。 */
const tableKnown = (cellHasText, name) =>
  evaluate(
    `(() => {
      const cells = [...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")];
      const cell = cells.find((el) => (el.textContent ?? "").includes(${JSON.stringify(cellHasText)}));
      if (!cell) return "no-cell";
      return [...cell.querySelectorAll(".qn-ddl-known")].some(
        (el) => (el.textContent ?? "").toLowerCase() === ${JSON.stringify(name.toLowerCase())},
      );
    })()`,
  );

/** 正文/列表行里是否存在已知名称 mark。 */
const lineKnown = (name) =>
  evaluate(
    `[...document.querySelectorAll(".cm-line .qn-ddl-known")].some(
      (el) => (el.textContent ?? "").toLowerCase() === ${JSON.stringify(name.toLowerCase())},
    )`,
  );

/** 整个编辑器 DOM 里是否有该名称的高亮（表格或正文均可）。 */
const anyKnown = (name) =>
  evaluate(
    `[...document.querySelectorAll(".qn-ddl-known")].some(
      (el) => (el.textContent ?? "").toLowerCase() === ${JSON.stringify(name.toLowerCase())},
    )`,
  );

const dirButton = (name) =>
  evaluate(
    `(() => {
      const btn = [...document.querySelectorAll(".tree-item.tree-dir")].find(
        (el) => (el.querySelector(".tree-label")?.textContent ?? "") === ${JSON.stringify(name)},
      );
      if (!btn) return null;
      return { open: btn.classList.contains("is-open"), text: btn.textContent ?? "" };
    })()`,
  );
const clickDir = (name) =>
  evaluate(
    `(() => {
      const btn = [...document.querySelectorAll(".tree-item.tree-dir")].find(
        (el) => (el.querySelector(".tree-label")?.textContent ?? "") === ${JSON.stringify(name)},
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
const expandStateInStorage = () =>
  evaluate(
    `(() => {
      try {
        const raw = localStorage.getItem("quicknote.ui.treeExpanded.v1");
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    })()`,
  );
const bucketHas = (store, path, value) => {
  if (!store || typeof store !== "object") return false;
  return Object.values(store).some((bucket) => bucket && bucket[path] === value);
};

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"));
      target = pages.find((t) => String(t.url).includes("tauri.localhost") || String(t.url).includes("localhost:1420")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(650);
  const treeOk = await waitFor(`document.querySelectorAll(".tree-item").length > 0`, 30000);
  check(!!treeOk, "应用启动并打开测试仓库（文件树就绪）");

  await evaluate(
    `(() => { const t = [...document.querySelectorAll(".tree-item")].find((el) => (el.textContent ?? "").includes("反馈测试")); t?.click(); return !!t; })()`,
  );
  const tableUp = await waitFor(`!!document.querySelector(".cm-lp-table tbody tr")`, 10000);
  check(!!tableUp, "打开反馈测试.md（渲染表格出现）");
  await sleep(600);

  // ============================================== ② 表格/列表/实体的已知名称高亮
  const tableKnownOk = await waitFor(
    `!!document.querySelector(".cm-lp-tablewrap td, .cm-lp-tablewrap th") && [...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")].some((el) => (el.textContent ?? "").toLowerCase().includes("known_table"))`,
    8000,
  );
  check(!!tableKnownOk, "找到表格表名单元格");
  const tableKnown1 = await waitFor(`(() => { const cells=[...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")]; const cell=cells.find((el)=>(el.textContent??"").toLowerCase().includes("known_table")); return !!cell && [...cell.querySelectorAll(".qn-ddl-known")].some((el)=>(el.textContent??"").toLowerCase()==="known_table"); })()`, 8000);
  check(tableKnown1 === true, "表格单元格里的已收录 DDL 表名 known_table 高亮", String(await tableKnown("known_table", "known_table")));
  const tableKnown2 = await waitFor(`(() => { const cells=[...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")]; const cell=cells.find((el)=>(el.textContent??"").toLowerCase().includes("knownentity")); return !!cell && [...cell.querySelectorAll(".qn-ddl-known")].some((el)=>(el.textContent??"").toLowerCase()==="knownentity"); })()`, 8000);
  check(tableKnown2 === true, "表格单元格里的 Java 实体名 KnownEntity 也高亮", String(await tableKnown("KnownEntity", "knownentity")));
  const listKnown1 = await waitFor(`[...document.querySelectorAll(".cm-line .qn-ddl-known")].some((el) => (el.textContent ?? "").toLowerCase() === "known_table")`, 8000);
  check(listKnown1 === true, "无序列表里的已知名称 known_table 高亮（mark 装饰）");
  const listKnown2 = await waitFor(`[...document.querySelectorAll(".cm-line .qn-ddl-known")].some((el) => (el.textContent ?? "").toLowerCase() === "knownentity")`, 8000);
  check(listKnown2 === true, "无序列表里的实体名 KnownEntity 高亮");
  check((await anyKnown("fresh_view_vl")) === false, "收录前 fresh_view_vl 不高亮");
  check((await anyKnown("fresh_tbl")) === false, "收录前 fresh_tbl 不高亮");

  // ============================================== ③ 收录 CREATE VIEW + CREATE TABLE，验证及时刷新
  await key({ mod: CTRL_ALT, key: "j" }, "KeyJ", 74);
  let dialogUp = await waitFor(`!!document.querySelector(".ddl-textarea")`, 2500);
  for (let i = 0; i < 3 && !dialogUp; i += 1) {
    await key({ mod: CTRL_ALT, key: "j" }, "KeyJ", 74);
    dialogUp = await waitFor(`!!document.querySelector(".ddl-textarea")`, 2500);
  }
  check(!!dialogUp, "Ctrl+Alt+J 弹出收录弹窗");
  await evaluate(
    `(() => {
      const area = document.querySelector(".ddl-textarea");
      const set = ${nativeSet};
      set(area, 'CREATE TABLE \`fresh_tbl\` (\\n  \`id\` bigint NOT NULL,\\n  PRIMARY KEY (\`id\`)\\n);\\n\\nCREATE VIEW "FRESH_VIEW_VL" AS\\n  SELECT t.id FROM \\"KNOWN_TABLE\\" t;');
      return true;
    })()`,
  );
  const helpText = await evaluate(`document.querySelector(".quick-capture-help")?.textContent ?? ""`);
  check(helpText.includes("2 张表/视图"), "收录弹窗识别到表+视图 2 条（含 CREATE VIEW）", helpText);
  await key({ mod: CTRL, key: "Enter" }, "Enter", 13);
  const savedOk = await waitFor(`(document.querySelector(".add-word-message")?.textContent ?? "").includes("已保存")`, 8000);
  check(!!savedOk, "表 + 视图收录保存成功", await evaluate(`document.querySelector(".add-word-message")?.textContent ?? ""`));
  await key({ mod: 0, key: "Escape" }, "Escape", 27);
  await sleep(300);
  const libDisk = readFileSync(join(vault, DDL_REL), "utf8");
  check(libDisk.includes('CREATE VIEW "FRESH_VIEW_VL" AS') && libDisk.includes("CREATE TABLE `fresh_tbl`"), "库笔记落盘 CREATE VIEW 与 CREATE TABLE");

  // 不重新打开笔记：表格与列表的高亮应及时刷新（table widget 重建 + ddlMark 重扫）
  const viewTableKnown = await waitFor(`(() => { const cells=[...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")]; const cell=cells.find((el)=>(el.textContent??"").toLowerCase().includes("fresh_view_vl")); return !!cell && [...cell.querySelectorAll(".qn-ddl-known")].some((el)=>(el.textContent??"").toLowerCase()==="fresh_view_vl"); })()`, 8000);
  check(!!viewTableKnown, "收录视图后表格单元格 fresh_view_vl 立刻高亮（无需重开笔记）");
  const viewLineKnown = await waitFor(`[...document.querySelectorAll(".cm-line .qn-ddl-known")].some((el) => (el.textContent ?? "").toLowerCase() === "fresh_view_vl")`, 8000);
  check(!!viewLineKnown, "收录视图后无序列表 fresh_view_vl 立刻高亮（及时更新渲染）");
  const tblTableKnown = await waitFor(`(() => { const cells=[...document.querySelectorAll(".cm-lp-tablewrap td, .cm-lp-tablewrap th")]; const cell=cells.find((el)=>(el.textContent??"").toLowerCase().includes("fresh_tbl")); return !!cell && [...cell.querySelectorAll(".qn-ddl-known")].some((el)=>(el.textContent??"").toLowerCase()==="fresh_tbl"); })()`, 8000);
  check(!!tblTableKnown, "收录建表后表格单元格 fresh_tbl 立刻高亮");

  // 悬停视图名 → DDL 弹窗显示 CREATE VIEW 原文
  const pos = await evaluate(
    `(() => {
      const code = [...document.querySelectorAll(".cm-lp-tablewrap code.cm-lp-code, .cm-lp-tablewrap .qn-ddl-known")].find(
        (el) => (el.textContent ?? "").trim().toLowerCase() === "fresh_view_vl",
      );
      if (!code) return null;
      const r = code.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height, tag: code.tagName };
    })()`,
  );
  if (pos) {
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
    await sleep(60);
    await evaluate(
      `(() => {
        const code = [...document.querySelectorAll(".cm-lp-tablewrap code.cm-lp-code, .cm-lp-tablewrap .qn-ddl-known")].find(
          (el) => (el.textContent ?? "").trim().toLowerCase() === "fresh_view_vl",
        );
        if (code) code.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: ${pos.x}, clientY: ${pos.y} }));
        return true;
      })()`,
    );
  }
  const tipUp = pos ? await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3500) : false;
  check(!!tipUp, "悬停表格里的视图名弹出 DDL 卡片", JSON.stringify(pos));
  if (tipUp) {
    const tipTitle = await evaluate(`document.getElementById("qn-ddl-cell-tip")?.querySelector(".qn-ddl-tip-title")?.textContent ?? ""`);
    check(tipTitle === "Table: fresh_view_vl", "视图卡片标题显示 Table: fresh_view_vl", tipTitle);
    const tipVal = await evaluate(`document.getElementById("qn-ddl-cell-tip")?.querySelector(".qn-ddl-tip-input")?.value ?? ""`);
    check(tipVal.includes('CREATE VIEW "FRESH_VIEW_VL" AS') && tipVal.includes('FROM "KNOWN_TABLE" t'), "视图弹窗展示完整 CREATE VIEW 语句", tipVal.slice(0, 120));
    await evaluate(`document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`);
    await sleep(200);
  }

  // ============================================== ④ 文件树展开状态持久化
  let d = await dirButton("目录甲");
  check(!!d && d.open, "初始：有笔记的目录甲默认展开", JSON.stringify(d));
  let d2 = await dirButton("附件目录");
  check(!!d2 && !d2.open, "初始：无笔记的附件目录默认收起", JSON.stringify(d2));
  await clickDir("目录甲");
  await sleep(180);
  d = await dirButton("目录甲");
  check(!!d && !d.open, "单击目录甲收起");
  await clickDir("附件目录");
  await sleep(180);
  d2 = await dirButton("附件目录");
  check(!!d2 && d2.open, "单击附件目录展开");
  const store = await expandStateInStorage();
  check(bucketHas(store, "目录甲", false) && bucketHas(store, "附件目录", true), "展开状态写入 localStorage（按仓库）", JSON.stringify(store));

  // 重载页面（模拟重开），验证状态从 localStorage 恢复
  await evaluate(`location.reload(); true`).catch(() => undefined);
  await sleep(800);
  const reloaded = await waitFor(
    `!!document.querySelector(".tree-item.tree-dir") && document.querySelectorAll(".tree-item.tree-dir").length >= 3`,
    20000,
    250,
  );
  check(!!reloaded, "页面重载后文件树恢复");
  await sleep(500);
  d = await dirButton("目录甲");
  check(!!d && !d.open, "重载后目录甲保持收起", JSON.stringify(d));
  d2 = await dirButton("附件目录");
  check(!!d2 && d2.open, "重载后附件目录保持展开", JSON.stringify(d2));
  const d3 = await dirButton("目录乙");
  check(!!d3 && d3.open, "重载后未改过的目录乙仍按默认展开", JSON.stringify(d3));
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常：${e instanceof Error ? e.message : String(e)}`);
} finally {
  cleanup();
}

console.log(failures === 0 ? "\n01-01 追加反馈 GUI 回归全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
