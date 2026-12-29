// GUI 回归（0.40.21，12-29 反馈批）：
//   1) 收录 Oracle 风格 DDL（CREATE TABLE 后紧跟 CREATE INDEX / COMMENT ON TABLE /
//      COMMENT ON COLUMN / ALTER TABLE）不再在第一个分号处截断——库笔记与悬浮卡
//      都包含完整附属语句；表注释（COMMENT ON TABLE）显示在弹窗标题旁。
//   2) 表格单元格 DDL 悬浮只在指针真正压在表名/类名上时才弹卡：悬停格内空白、
//      顿号分隔符、未收录的表名都不弹；悬停另一个已收录表名会换卡（不残留首个）；
//      纯文本表名仍可弹。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1229-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9566");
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
const LIBRARY_NOTE = [
  "# 数据库表 DDL",
  "",
  "```sql",
  "-- @tags: 粤海",
  'CREATE TABLE "GLD_TRX_HEADERS" (',
  '  "TRANSACTION_HEADER_ID" NUMBER NOT NULL ENABLE,',
  '  "TRANSACTION_TYPE" VARCHAR2(30)',
  ") NOCOMPRESS;",
  "```",
  "",
].join("\n");

const ORACLE_DDL = [
  'CREATE TABLE "GL_ACCOUNT_ENTRY" (',
  '  "ACCOUNT_ENTRY_ID" NUMBER NOT NULL ENABLE,',
  '  "TRANSACTION_TYPE" VARCHAR2(30),',
  '  CONSTRAINT "GL_ACCOUNT_ENTRY_PK" PRIMARY KEY ("ACCOUNT_ENTRY_ID") USING INDEX ENABLE',
  ") NOCOMPRESS;",
  'CREATE INDEX "GL_ACCOUNT_ENTRY_N1" ON "GL_ACCOUNT_ENTRY" ("TRANSACTION_TYPE", "ACCOUNT_ENTRY_ID");',
  'CREATE UNIQUE INDEX "UK_GE" ON "GL_ACCOUNT_ENTRY" ("ACCOUNT_ENTRY_ID");',
  "COMMENT ON TABLE \"GL_ACCOUNT_ENTRY\" IS '总账分录表';",
  "COMMENT ON COLUMN \"GL_ACCOUNT_ENTRY\".\"TRANSACTION_TYPE\" IS '事务类型';",
  'ALTER TABLE "GL_ACCOUNT_ENTRY" ADD CONSTRAINT "CK_GE" CHECK (1=1);',
].join("\n");

const TABLE_NOTE = [
  "# 测试表格",
  "",
  "| 域 | 表 | 说明 |",
  "| --- | --- | --- |",
  "| 凭证/总账 | `gl_account_entry`、`gld_trx_headers`、`unknown_tbl` | 说明 |",
  "| 付款/核销 | `gl_account_entry`、`gld_trx_headers`、`unknown_tbl`、`gl_account_entry`、`gld_trx_headers`、`unknown_tbl`、`gl_account_entry`、`gld_trx_headers` | 长行把列撑宽 |",
  "| 纯文本 | gl_account_entry | 说明 |",
  "",
].join("\n");

const work = join(tmpdir(), `qn-1229-feedback-${Date.now()}`);
const vault = join(work, "vault-1229").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, ".quicknote"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, DDL_REL), LIBRARY_NOTE, "utf8");
writeFileSync(join(vault, "测试表格.md"), TABLE_NOTE, "utf8");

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

const setViewport = async (width, height) => {
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(650);
};

const pressHotkey = async (key, code, mods = {}) => {
  await evaluate(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, code: ${JSON.stringify(code)}, ...${JSON.stringify(mods)}, bubbles: true, cancelable: true })); true`,
  );
};

/** 在页面内取一个 chip 的中心坐标并派发 mouseover（document 捕获监听）。 */
const hoverChip = async (text, row = 0) =>
  evaluate(
    `(() => {
      const rows = [...document.querySelectorAll(".cm-lp-table tbody tr")];
      const tr = rows[${row}] ?? rows[0];
      if (!tr) return null;
      const code = [...tr.querySelectorAll("code.cm-lp-code")].find((el) => (el.textContent ?? "").trim() === ${JSON.stringify(text)});
      if (!code) return { error: "chip not found" };
      const r = code.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      code.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return { x, y };
    })()`,
  );

/** 在指定行的表单元格空白处派发 mouseover（单元格右侧留白）。 */
const hoverCellBlank = async (row, fraction = 0.86) =>
  evaluate(
    `(() => {
      const rows = [...document.querySelectorAll(".cm-lp-table tbody tr")];
      const tr = rows[${row}];
      if (!tr) return null;
      const td = tr.querySelectorAll("td")[1];
      if (!td) return null;
      const r = td.getBoundingClientRect();
      const x = r.left + r.width * ${fraction}, y = r.top + r.height / 2;
      td.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return { x, y };
    })()`,
  );

/** 悬停指定行表单元格里的顿号分隔符（纯文本节点里的「、」）。 */
const hoverSeparator = async (row = 0) =>
  evaluate(
    `(() => {
      const rows = [...document.querySelectorAll(".cm-lp-table tbody tr")];
      const tr = rows[${row}];
      if (!tr) return null;
      const td = tr.querySelectorAll("td")[1];
      if (!td) return null;
      const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.nodeValue ?? "";
        const at = text.indexOf("、");
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + 1);
        const r = range.getBoundingClientRect();
        if (r.width === 0) continue;
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        td.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
        return { x, y };
      }
      return { error: "separator not found" };
    })()`,
  );

/** 悬停指定行表单元格的纯文本表名（例如纯文本行 gl_account_entry）。 */
const hoverPlainText = async (row, text) =>
  evaluate(
    `(() => {
      const rows = [...document.querySelectorAll(".cm-lp-table tbody tr")];
      const tr = rows[${row}];
      if (!tr) return null;
      const td = tr.querySelectorAll("td")[1];
      if (!td) return null;
      const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const value = n.nodeValue ?? "";
        const at = value.indexOf(${JSON.stringify(text)});
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + ${JSON.stringify(text)}.length);
        const r = range.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        td.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
        return { x, y };
      }
      return { error: "plain text not found" };
    })()`,
  );

/** 读取当前 DDL 弹窗状态。 */
const tipState = async () =>
  evaluate(
    `(() => {
      const tip = document.getElementById("qn-ddl-cell-tip");
      if (!tip) return { open: false };
      const input = tip.querySelector(".qn-ddl-tip-input");
      return {
        open: true,
        title: tip.querySelector(".qn-ddl-tip-title")?.textContent ?? "",
        comment: tip.querySelector(".qn-ddl-tip-comment")?.textContent ?? "",
        body: input ? input.value : tip.querySelector(".qn-ddl-tip-pre")?.textContent ?? "",
      };
    })()`,
  );

/** 关掉当前悬浮卡（点页面空白处）。 */
const dismissTip = async () => {
  await evaluate(`document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`);
  await sleep(150);
};

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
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
  await cdp("Runtime.enable");
  await setViewport(1400, 900);
  const treeOk = await waitFor(`document.querySelectorAll(".tree-item").length > 0`, 30000);
  check(!!treeOk, "应用启动并打开测试仓库（文件树就绪）");

  // ============================================== ① Oracle 风格 DDL 收录不截断
  await pressHotkey("j", "KeyJ", { ctrlKey: true, altKey: true });
  const dialogUp = await waitFor(`!!document.querySelector(".ddl-textarea")`, 4000);
  check(dialogUp, "Ctrl+Alt+J 打开 DDL 收录弹窗");
  if (dialogUp) {
    await evaluate(
      `(() => {
        const area = document.querySelector(".ddl-textarea");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(area, ${JSON.stringify(ORACLE_DDL)});
        area.dispatchEvent(new Event("input", { bubbles: true }));
        return area.value.length;
      })()`,
    );
    await sleep(250);
    const help = await evaluate(`document.querySelector(".quick-capture-help")?.textContent ?? ""`);
    check(help.includes("识别到 1 张表"), "收录弹窗识别到 1 张表", help);
    await evaluate(`document.querySelector(".quick-capture-save")?.click(); true`);
    const saved = await waitFor(
      `(document.querySelector(".add-word-message")?.textContent ?? "").includes("已保存")`,
      6000,
    );
    check(!!saved, "Oracle DDL 收录成功", await evaluate(`document.querySelector(".add-word-message")?.textContent ?? ""`));
    await evaluate(
      `(() => { const el = document.querySelector(".ddl-textarea"); if (el) el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); return true; })()`,
    );
    await sleep(400);
  }
  const libText = readFileSync(join(vault, DDL_REL), "utf8");
  check(libText.includes('CREATE INDEX "GL_ACCOUNT_ENTRY_N1"'), "收录保留 CREATE INDEX 语句", libText.slice(-300));
  check(libText.includes('CREATE UNIQUE INDEX "UK_GE"'), "收录保留 CREATE UNIQUE INDEX 语句");
  check(libText.includes("COMMENT ON TABLE \"GL_ACCOUNT_ENTRY\" IS '总账分录表'"), "收录保留 COMMENT ON TABLE 语句");
  check(libText.includes("COMMENT ON COLUMN \"GL_ACCOUNT_ENTRY\".\"TRANSACTION_TYPE\" IS '事务类型'"), "收录保留 COMMENT ON COLUMN 语句");
  check(libText.includes('ALTER TABLE "GL_ACCOUNT_ENTRY" ADD CONSTRAINT "CK_GE"'), "收录保留 ALTER TABLE 语句");
  check((libText.match(/CREATE TABLE "GL_ACCOUNT_ENTRY"/g) ?? []).length === 1, "库笔记只落一条 GL_ACCOUNT_ENTRY");

  // ============================================== ② 表格单元格悬浮只在表名上触发
  await evaluate(
    `(() => { const t = [...document.querySelectorAll(".tree-item")].find((el) => (el.textContent ?? "").includes("测试表格")); t?.click(); return !!t; })()`,
  );
  const tableUp = await waitFor(`!!document.querySelector(".cm-lp-table tbody tr")`, 10000);
  check(!!tableUp, "打开测试表格.md（渲染表格出现）");
  await sleep(400);

  // 1) 悬停 gl_account_entry chip → 卡片出现，内容含附属索引/注释，标题带表注释
  const hovered1 = await hoverChip("gl_account_entry", 0);
  check(!!hovered1 && !hovered1.error, "找到并悬停 gl_account_entry 表名 chip", JSON.stringify(hovered1));
  const tip1Up = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  const tip1 = await tipState();
  check(!!tip1Up && tip1.open, "悬停表名 chip 弹出 DDL 卡片");
  check(tip1.title === "Table: gl_account_entry", "弹窗标题为 gl_account_entry", tip1.title);
  check(tip1.comment === "总账分录表", "Oracle COMMENT ON TABLE 显示为弹窗表注释", JSON.stringify(tip1.comment));
  check(
    tip1.body.includes('CREATE INDEX "GL_ACCOUNT_ENTRY_N1"') && tip1.body.includes("COMMENT ON TABLE"),
    "弹窗正文包含完整附属语句（索引+注释）",
    tip1.body.slice(-160),
  );
  check(tip1.body.includes('ALTER TABLE "GL_ACCOUNT_ENTRY"'), "弹窗正文包含 ALTER TABLE 附属语句");

  // 2) 同一格内悬停空白区 → 旧卡收起、不再弹出
  const blankPoint = await hoverCellBlank(0, 0.88);
  check(!!blankPoint, "向同一单元格右侧空白处派发 mouseover", JSON.stringify(blankPoint));
  await sleep(650);
  check((await tipState()).open === false, "悬停单元格空白处不弹卡（旧卡收起）");

  // 3) 悬停未收录表名 unknown_tbl（同格）→ 不弹卡（此前会误弹格内第一个已收录表）
  const hoveredUnknown = await hoverChip("unknown_tbl", 0);
  check(!!hoveredUnknown && !hoveredUnknown.error, "悬停未收录表名 chip unknown_tbl", JSON.stringify(hoveredUnknown));
  await sleep(650);
  check((await tipState()).open === false, "悬停未收录表名不弹卡（不回退整格扫描）");

  // 4) 悬停顿号分隔符 → 不弹卡
  const hoveredSep = await hoverSeparator(0);
  check(!!hoveredSep && !hoveredSep.error, "悬停单元格里的顿号分隔符", JSON.stringify(hoveredSep));
  await sleep(650);
  check((await tipState()).open === false, "悬停顿号分隔符不弹卡");

  // 5) 悬停同格另一个已收录表 gld_trx_headers → 换成该表的卡
  const hovered2 = await hoverChip("gld_trx_headers", 0);
  check(!!hovered2 && !hovered2.error, "悬停同格另一个已收录表 gld_trx_headers", JSON.stringify(hovered2));
  const tip2Up = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  const tip2 = await tipState();
  check(!!tip2Up && tip2.open && tip2.title === "Table: gld_trx_headers", "换卡为 gld_trx_headers", JSON.stringify({ title: tip2.title }));
  check(tip2.body.includes("GLD_TRX_HEADERS") && !tip2.body.includes("GL_ACCOUNT_ENTRY"), "卡片正文对应 gld_trx_headers");
  await dismissTip();

  // 6) 纯文本表名行（第 3 行）悬停名字上 → 弹卡；悬停其右侧空白 → 不弹
  const hoveredPlain = await hoverPlainText(2, "gl_account_entry");
  check(!!hoveredPlain && !hoveredPlain.error, "悬停纯文本单元格里的表名", JSON.stringify(hoveredPlain));
  const tip3Up = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  check(!!tip3Up && (await tipState()).title === "Table: gl_account_entry", "纯文本表名仍能弹出 DDL 卡");
  await dismissTip();
  const blankPlain = await hoverCellBlank(2, 0.9);
  check(!!blankPlain, "向纯文本单元格右侧空白处派发 mouseover", JSON.stringify(blankPlain));
  await sleep(650);
  check((await tipState()).open === false, "纯文本单元格空白处不弹卡（caret 吸附不算命中）");

  // 7) 长行（第 2 行）某 chip 也能正确命中
  const hoveredLong = await hoverChip("gl_account_entry", 1);
  check(!!hoveredLong && !hoveredLong.error, "长行单元格悬停表名 chip", JSON.stringify(hoveredLong));
  const tip4Up = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  check(!!tip4Up && (await tipState()).title === "Table: gl_account_entry", "长行单元格内命中对应表名");
  await dismissTip();
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常: ${e?.stack ?? e}`);
} finally {
  cleanup();
}
console.log(failures === 0 ? "\n12-29 反馈批 GUI 断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
