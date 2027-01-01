// GUI 回归（0.40.23，12-30 反馈批）：
//   1) DDL 悬浮弹窗新增「DDL / 结构」切换：结构视图参考 dbx 显示表结构
//      （# / 列名 / 类型 / 可空 / 默认值 / 注释，主键带钥匙图标），支持搜索字段/注释
//      与表头排序；编辑态取 textarea 当前值实时解析。
//   2) 选中单元格内容后 DDL 悬停仍能触发（拖选松手后鼠标停在被选中文字上，
//      350ms 后按指针下的词出卡）；编辑态单元格内 Alt+左键快捷复制生效。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1230-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9568");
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
  'CREATE TABLE "EXP_DOCUMENT_HISTORIES"',
  ' ( "HISTORY_ID" NUMBER NOT NULL ENABLE,',
  '   "DOCUMENT_TYPE" VARCHAR2(30) NOT NULL ENABLE,',
  '   "DOCUMENT_ID" NUMBER NOT NULL ENABLE,',
  '   "OPERATION_CODE" VARCHAR2(30) NOT NULL ENABLE,',
  '   "USER_ID" NUMBER NOT NULL ENABLE,',
  '   "EMPLOYEE_ID" NUMBER,',
  '   "OPERATION_TIME" DATE NOT NULL ENABLE,',
  '   "OPERATION_TIME_TZ" TIMESTAMP (6) WITH TIME ZONE NOT NULL ENABLE,',
  '   "OPERATION_TIME_LTZ" TIMESTAMP (6) WITH LOCAL TIME ZONE,',
  '   "DESCRIPTION" VARCHAR2(2000),',
  '   "CREATION_DATE" DATE DEFAULT sysdate NOT NULL ENABLE,',
  '   "CREATED_BY" NUMBER DEFAULT -1 NOT NULL ENABLE,',
  '   CONSTRAINT "EXP_DOCUMENT_HISTORIES_PK" PRIMARY KEY ("HISTORY_ID")',
  ' USING INDEX ENABLE',
  ' ) NOCOMPRESS;',
  'CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1" ON "EXP_DOCUMENT_HISTORIES" ("DOCUMENT_ID");',
  'COMMENT ON TABLE "EXP_DOCUMENT_HISTORIES" IS \'单据历史跟踪表\';',
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'主键，供其他表外使用\';',
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."DOCUMENT_TYPE" IS \'单据类型（EXP_REPORT费用报销）\';',
  "```",
  "",
  "```sql",
  "-- @tags: 粤海",
  'CREATE TABLE "GL_ACCOUNT_ENTRY" (',
  '  "ACCOUNT_ENTRY_ID" NUMBER NOT NULL ENABLE,',
  '  "TRANSACTION_TYPE" VARCHAR2(30),',
  '  CONSTRAINT "GL_ACCOUNT_ENTRY_PK" PRIMARY KEY ("ACCOUNT_ENTRY_ID") USING INDEX ENABLE',
  ") NOCOMPRESS;",
  'COMMENT ON TABLE "GL_ACCOUNT_ENTRY" IS \'总账分录表\';',
  "```",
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

const TABLE_NOTE = [
  "# 测试表格",
  "",
  "| 域 | 表 | 说明 |",
  "| --- | --- | --- |",
  "| 单据历史 | `exp_document_histories`、`gld_trx_headers` | 说明 |",
  "| 凭证/总账 | `gl_account_entry`、`gld_trx_headers` | 说明 |",
  "",
].join("\n");

const work = join(tmpdir(), `qn-1230-feedback-${Date.now()}`);
const vault = join(work, "vault-1230").replace(/\\/g, "/");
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

const mouse = (type, x, y, extra = {}) =>
  cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });

/** 悬停指定行的指定表名 chip（合成 mouseover，document 捕获监听）。 */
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

const tipTitle = async () =>
  evaluate(`(() => { const t = document.getElementById("qn-ddl-cell-tip"); return t ? (t.querySelector(".qn-ddl-tip-title")?.textContent ?? "") : null; })()`);

const dismissTip = async () => {
  await evaluate(`document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`);
  await sleep(150);
};

/** 结构视图读取：表头/行/计数/可见性。 */
const colState = async () =>
  evaluate(
    `(() => {
      const tip = document.getElementById("qn-ddl-cell-tip");
      if (!tip) return null;
      const cols = tip.querySelector(".qn-ddl-tip-cols");
      const input = tip.querySelector(".qn-ddl-tip-input");
      const visible = (el) => !!el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0;
      const heads = [...tip.querySelectorAll(".qn-ddl-tip-coltable thead th")].map((th) => th.textContent.replace(/[↑↓]/g, "").trim());
      const rows = [...tip.querySelectorAll(".qn-ddl-tip-coltable tbody tr")].map((tr) => {
        const tds = [...tr.querySelectorAll("td")].map((td) => td.textContent.trim());
        return {
          cells: tds,
          pk: !!tr.querySelector(".qn-ddl-pk-icon"),
          isPk: tr.classList.contains("is-pk"),
          empty: tr.querySelector(".qn-ddl-col-emptyrow") !== null,
        };
      });
      return {
        modes: [...tip.querySelectorAll(".qn-ddl-tip-mode")].map((b) => ({ text: b.textContent, on: b.classList.contains("is-on") })),
        colsVisible: visible(cols),
        inputVisible: visible(input),
        colsCount: tip.querySelector(".qn-ddl-tip-colcount")?.textContent ?? "",
        emptyShown: !!cols && getComputedStyle(tip.querySelector(".qn-ddl-tip-colempty")).display !== "none",
        colSearch: tip.querySelector(".qn-ddl-tip-colsearch")?.value ?? "",
        heads,
        rows,
        arrows: [...tip.querySelectorAll(".qn-ddl-tip-coltable thead .qn-ddl-col-arrow")].map((s) => s.textContent),
        ddlValue: input ? input.value : "",
      };
    })()`,
  );

const setColSearch = async (value) =>
  evaluate(
    `(() => {
      const s = document.querySelector("#qn-ddl-cell-tip .qn-ddl-tip-colsearch");
      if (!s) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(s, ${JSON.stringify(value)});
      s.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );

const rowByCol = (state, colName) => state.rows.find((r) => r.cells[1] === colName);

/** 表格第 row 行第 col 列（1 基）单元格内某文本词的矩形。 */
const wordRectInCell = async (row, col, text) =>
  evaluate(
    `(() => {
      const tr = document.querySelectorAll(".cm-lp-table tbody tr")[${row}];
      if (!tr) return null;
      const td = tr.querySelectorAll("td")[${col - 1}];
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
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }
      return null;
    })()`,
  );

const chipRect = async (text, row = 0) =>
  evaluate(
    `(() => {
      const tr = document.querySelectorAll(".cm-lp-table tbody tr")[${row}];
      if (!tr) return null;
      const code = [...tr.querySelectorAll("code.cm-lp-code")].find((el) => (el.textContent ?? "").trim() === ${JSON.stringify(text)});
      if (!code) return null;
      const r = code.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    })()`,
  );

const cellStateOf = async (row = 0, col = 2) =>
  evaluate(
    `(() => {
      const td = document.querySelectorAll(".cm-lp-table tbody tr")[${row}]?.querySelectorAll("td")[${col - 1}];
      if (!td) return null;
      return {
        rawMode: td.dataset.rawMode ?? null,
        focused: document.activeElement === td,
        hasChip: !!td.querySelector(".cm-lp-code"),
        text: td.innerText,
      };
    })()`,
  );

const statusHas = async (text) =>
  evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);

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
    `(() => { const t = [...document.querySelectorAll(".tree-item")].find((el) => (el.textContent ?? "").includes("测试表格")); t?.click(); return !!t; })()`,
  );
  const tableUp = await waitFor(`!!document.querySelector(".cm-lp-table tbody tr")`, 10000);
  check(!!tableUp, "打开测试表格.md（渲染表格出现）");
  await sleep(450);

  // ============================================== ① DDL 弹窗「结构」视图（需求1）
  const hov = await hoverChip("exp_document_histories", 0);
  check(!!hov && !hov.error, "悬停 exp_document_histories 表名 chip", JSON.stringify(hov));
  const tipUp = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  check(!!tipUp && (await tipTitle()) === "Table: exp_document_histories", "弹出 DDL 卡片", String(await tipTitle()));

  let st = await colState();
  check(!!st && st.modes.length === 2 && st.modes[0].text === "DDL" && st.modes[0].on, "标题行有 DDL / 结构切换且默认 DDL 激活", JSON.stringify(st?.modes));
  check(st.modes[1].text === "结构" && !st.modes[1].on, "结构按钮未激活");
  check(st.inputVisible && !st.colsVisible, "默认显示原始 DDL 编辑区、结构视图隐藏");

  await evaluate(`document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-mode[data-mode="cols"]')?.click(); true`);
  await sleep(250);
  st = await colState();
  check(st.modes[1].on && !st.modes[0].on, "点击「结构」切换激活态");
  check(st.colsVisible && !st.inputVisible, "结构视图显示、DDL 编辑区隐藏");
  check(JSON.stringify(st.heads) === JSON.stringify(["#", "列名", "类型", "可空", "默认值", "注释", "操作"]), "表头列： # / 列名 / 类型 / 可空 / 默认值 / 注释 / 操作（0.40.29 起可编辑）", JSON.stringify(st.heads));
  check(st.rows.length === 12, "解析出 12 列", String(st.rows.length));
  check(st.colsCount === "12 个字段", "计数显示 12 个字段", st.colsCount);
  const history = st.rows[0];
  check(
    history && history.cells[0] === "1" && history.cells[1] === "HISTORY_ID" && history.cells[2] === "NUMBER" && history.cells[3] === "NO" && history.cells[4] === "–" && history.cells[5] === "主键，供其他表外使用",
    "首行：HISTORY_ID / NUMBER / NO / – / 主键注释",
    JSON.stringify(history),
  );
  check(history.pk && history.isPk, "主键列带钥匙图标且行标记 is-pk");
  const docType = rowByCol(st, "DOCUMENT_TYPE");
  check(
    docType && docType.cells[2] === "VARCHAR2(30)" && docType.cells[3] === "NO" && docType.cells[5] === "单据类型（EXP_REPORT费用报销）",
    "DOCUMENT_TYPE：VARCHAR2(30) / NO / 单据类型注释",
    JSON.stringify(docType),
  );
  const tz = rowByCol(st, "OPERATION_TIME_TZ");
  check(tz && tz.cells[2] === "TIMESTAMP(6) WITH TIME ZONE" && tz.cells[3] === "NO", "多词类型 TIMESTAMP(6) WITH TIME ZONE", JSON.stringify(tz));
  const ltz = rowByCol(st, "OPERATION_TIME_LTZ");
  check(ltz && ltz.cells[2] === "TIMESTAMP(6) WITH LOCAL TIME ZONE" && ltz.cells[3] === "YES", "WITH LOCAL TIME ZONE 可空 YES", JSON.stringify(ltz));
  const emp = rowByCol(st, "EMPLOYEE_ID");
  check(emp && emp.cells[3] === "YES" && !emp.pk, "普通列可空 YES 且无钥匙图标", JSON.stringify(emp));
  const creation = rowByCol(st, "CREATION_DATE");
  check(creation && creation.cells[4] === "sysdate" && creation.cells[3] === "NO", "DEFAULT sysdate 显示在默认值列", JSON.stringify(creation));
  const createdBy = rowByCol(st, "CREATED_BY");
  check(createdBy && createdBy.cells[4] === "-1", "DEFAULT -1 显示在默认值列", JSON.stringify(createdBy));
  check(st.rows.filter((r) => r.pk).length === 1, "只有 HISTORY_ID 带主键钥匙");

  // 搜索字段/注释
  await setColSearch("document");
  await sleep(120);
  st = await colState();
  check(st.rows.length === 2 && st.rows.some((r) => r.cells[1] === "DOCUMENT_TYPE") && st.rows.some((r) => r.cells[1] === "DOCUMENT_ID"), "搜索 document 过滤到 2 行", JSON.stringify(st.rows.map((r) => r.cells[1])));
  check(st.colsCount === "2 / 12 个字段", "过滤计数 2 / 12 个字段", st.colsCount);
  await setColSearch("主键");
  await sleep(120);
  st = await colState();
  check(st.rows.length === 1 && st.rows[0].cells[1] === "HISTORY_ID", "搜索「主键」命中注释列", JSON.stringify(st.rows.map((r) => r.cells[1])));
  await setColSearch("zzz");
  await sleep(120);
  st = await colState();
  check(st.rows.length === 1 && st.rows[0].empty && st.rows[0].cells[0] === "没有匹配的字段", "搜索无匹配显示空提示行", JSON.stringify(st.rows));
  await setColSearch("");
  await sleep(120);
  st = await colState();
  check(st.rows.length === 12, "清空搜索恢复 12 行", String(st.rows.length));

  // 排序：点「列名」表头 asc → desc → 还原
  const clickColHead = async (label) =>
    evaluate(
      `(() => {
        const th = [...document.querySelectorAll("#qn-ddl-cell-tip .qn-ddl-tip-coltable thead th")].find((h) => h.textContent.includes(${JSON.stringify(label)}));
        if (!th) return false;
        th.click();
        return true;
      })()`,
    );
  await clickColHead("列名");
  await sleep(120);
  st = await colState();
  check(st.rows[0].cells[1] === "CREATED_BY" && st.arrows[0] === "↑", "点列名表头升序（首行 CREATED_BY）", JSON.stringify({ first: st.rows[0].cells[1], arrows: st.arrows }));
  await clickColHead("列名");
  await sleep(120);
  st = await colState();
  check(st.rows[0].cells[1] === "USER_ID" && st.arrows[0] === "↓", "再点转降序（首行 USER_ID）", JSON.stringify({ first: st.rows[0].cells[1], arrows: st.arrows }));
  await clickColHead("列名");
  await sleep(120);
  st = await colState();
  check(st.rows[0].cells[1] === "HISTORY_ID" && st.arrows[0] === "", "第三下还原原始顺序", JSON.stringify({ first: st.rows[0].cells[1], arrows: st.arrows }));

  // 切回 DDL 编辑区：值完整
  await evaluate(`document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-mode[data-mode="ddl"]')?.click(); true`);
  await sleep(200);
  st = await colState();
  check(st.inputVisible && !st.colsVisible, "切回 DDL 视图编辑区恢复显示");
  check(st.ddlValue.includes('CREATE TABLE "EXP_DOCUMENT_HISTORIES"') && st.ddlValue.includes("COMMENT ON COLUMN"), "DDL 编辑区仍是完整语句");

  // 编辑态取 textarea 当前值实时解析（追加一列 → 结构视图 11 列）
  const addedCol = '   "EXTRA_COL" NUMBER DEFAULT 0,\n';
  await evaluate(
    `(() => {
      const ta = document.querySelector("#qn-ddl-cell-tip .qn-ddl-tip-input");
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ta.value.replace('   "DESCRIPTION" VARCHAR2(2000),', ${JSON.stringify(addedCol)} + '   "DESCRIPTION" VARCHAR2(2000),'));
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(150);
  await evaluate(`document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-mode[data-mode="cols"]')?.click(); true`);
  await sleep(200);
  st = await colState();
  check(st.rows.length === 13 && st.rows.some((r) => r.cells[1] === "EXTRA_COL" && r.cells[4] === "0"), "结构视图实时解析编辑中的 DDL（13 列含 EXTRA_COL）", JSON.stringify(st.rows.map((r) => r.cells[1])));
  // 恢复原值并关闭卡片
  await evaluate(`document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-mode[data-mode="ddl"]')?.click(); true`);
  await sleep(120);
  await evaluate(
    `(() => {
      const ta = document.querySelector("#qn-ddl-cell-tip .qn-ddl-tip-input");
      if (!ta) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ${JSON.stringify(LIBRARY_NOTE.split("```sql\n-- @tags: 粤海\n")[1].split("\n```")[0])});
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
  await dismissTip();

  // ============================================== ② 选中单元格后悬停 + Alt+左键（需求2）
  // 先确认 cell 未聚焦时渲染态 chip
  let cell = await cellStateOf(1, 2);
  check(!!cell && cell.rawMode === null && cell.hasChip, "凭证/总账行单元格初始为渲染态 chip", JSON.stringify(cell));

  // 点击 gl_account_entry chip → 单元格聚焦进入原文编辑态
  const chip0 = await chipRect("gl_account_entry", 1);
  check(!!chip0, "找到 gl_account_entry chip 坐标", JSON.stringify(chip0));
  await mouse("mouseMoved", chip0.cx, chip0.cy);
  await mouse("mousePressed", chip0.cx, chip0.cy);
  await mouse("mouseReleased", chip0.cx, chip0.cy);
  await sleep(300);
  cell = await cellStateOf(1, 2);
  check(!!cell && cell.rawMode === "1" && cell.focused && !cell.hasChip, "点击单元格后进入原文编辑态（rawMode=1，chip 移除）", JSON.stringify(cell));

  // 拖选第一个词 gl_account_entry
  const w0 = await wordRectInCell(1, 2, "gl_account_entry");
  check(!!w0, "编辑态下取到 gl_account_entry 词矩形", JSON.stringify(w0));
  await mouse("mouseMoved", w0.left + 1, w0.cy);
  await mouse("mousePressed", w0.left + 1, w0.cy);
  for (let i = 1; i <= 6; i += 1) {
    await mouse("mouseMoved", w0.left + 1 + ((w0.right - w0.left) * i) / 6, w0.cy, { buttons: 1 });
    await sleep(25);
  }
  await mouse("mouseReleased", w0.right - 1, w0.cy);
  await sleep(120);
  const selText = await evaluate(`window.getSelection()?.toString() ?? ""`);
  check(selText === "gl_account_entry", "拖选选中了 gl_account_entry 文本", selText);
  // 鼠标停在选区上不动：350ms 后应出 DDL 卡片（修复前一直不弹）
  const tipAfterSelect = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 2000);
  check(!!tipAfterSelect && (await tipTitle()) === "Table: gl_account_entry", "选中单元格内容后悬停弹出 DDL 卡片", String(await tipTitle()));
  check(await statusHas("总账分录表") || (await tipTitle()) === "Table: gl_account_entry", "卡片对应 gl_account_entry（表注释 总账分录表 在标题旁）");
  await sleep(150);

  // 编辑态下 Alt+左键点击选中的词：快捷复制
  await mouse("mouseMoved", w0.cx, w0.cy, { modifiers: 1 });
  await mouse("mousePressed", w0.cx, w0.cy, { modifiers: 1 });
  await mouse("mouseReleased", w0.cx, w0.cy, { modifiers: 1 });
  await sleep(350);
  check(await statusHas("已复制：gl_account_entry"), "编辑态单元格 Alt+左键快捷复制生效（已复制：gl_account_entry）");

  // 失焦回渲染态：Alt+左键复制另一个词 gld_trx_headers（证明渲染态通道仍正常）
  await evaluate(`document.activeElement?.blur(); true`);
  await sleep(450);
  cell = await cellStateOf(1, 2);
  check(!!cell && cell.rawMode === null && cell.hasChip, "失焦后单元格恢复渲染态 chip", JSON.stringify(cell));
  const chip1 = await chipRect("gld_trx_headers", 1);
  check(!!chip1, "找到渲染态 gld_trx_headers chip", JSON.stringify(chip1));
  await mouse("mouseMoved", chip1.cx, chip1.cy, { modifiers: 1 });
  await mouse("mousePressed", chip1.cx, chip1.cy, { modifiers: 1 });
  await mouse("mouseReleased", chip1.cx, chip1.cy, { modifiers: 1 });
  await sleep(350);
  check(await statusHas("已复制：gld_trx_headers"), "渲染态单元格 Alt+左键快捷复制仍正常（已复制：gld_trx_headers）");

  // 悬停渲染态 chip 仍正常弹卡（不回归 0.40.21 的空格/未收录判定）
  await dismissTip();
  const hov2 = await hoverChip("gl_account_entry", 1);
  const tip2 = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 2500);
  check(!!hov2 && !!tip2 && (await tipTitle()) === "Table: gl_account_entry", "渲染态悬停表名 chip 仍弹卡");
  await dismissTip();
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常: ${e?.stack ?? e}`);
} finally {
  cleanup();
}
console.log(failures === 0 ? "\n12-30 反馈批 GUI 断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
