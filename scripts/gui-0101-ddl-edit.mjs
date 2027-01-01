// GUI 回归（0.40.29，01-01 需求「ddl 这个结构表添加编辑功能」）：
//   DDL 悬浮弹窗的「结构」视图可编辑：
//   - 双击单元格就地编辑列名/类型/默认值/注释（单击不触发修改；Enter/失焦提交、Esc 取消、重复列名/空类型拦截）
//   - 双击可空切换 YES/NO（单击不切换；主键列锁定 NO）；单击钥匙切换主键（幽灵钥匙可点）
//   - 工具条「＋ 添加列」（新列半截自动进入改名）、行尾 ✕ 删除列
//   - 改动写回 DDL 文本（列定义 / 表级 PRIMARY KEY / COMMENT ON COLUMN），点「保存」落盘，
//     重新打开结构视图仍保持修改后的内容
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-0101-ddl-edit.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9571");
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
  '   "EMPLOYEE_ID" NUMBER,',
  '   "DESCRIPTION" VARCHAR2(2000),',
  '   "CREATION_DATE" DATE DEFAULT sysdate NOT NULL ENABLE,',
  '   CONSTRAINT "EXP_DOCUMENT_HISTORIES_PK" PRIMARY KEY ("HISTORY_ID")',
  ' USING INDEX ENABLE',
  ' ) NOCOMPRESS;',
  'CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1" ON "EXP_DOCUMENT_HISTORIES" ("DOCUMENT_ID");',
  'COMMENT ON TABLE "EXP_DOCUMENT_HISTORIES" IS \'单据历史跟踪表\';',
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."HISTORY_ID" IS \'主键，供其他表外使用\';',
  'COMMENT ON COLUMN "EXP_DOCUMENT_HISTORIES"."DOCUMENT_TYPE" IS \'单据类型\';',
  "```",
  "",
  "```sql",
  "-- @tags: 粤海",
  "CREATE TABLE `t_order` (",
  "  `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',",
  "  `status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '状态',",
  "  PRIMARY KEY (`id`)",
  ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单表';",
  "```",
  "",
].join("\n");

const TABLE_NOTE = [
  "# 测试表格",
  "",
  "| 域 | 表 | 说明 |",
  "| --- | --- | --- |",
  "| 单据历史 | `exp_document_histories` | 说明 |",
  "| 订单 | `t_order` | 说明 |",
  "",
].join("\n");

const work = join(tmpdir(), `qn-0101-ddledge-${Date.now()}`);
const vault = join(work, "vault-0101").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, ".quicknote"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, DDL_REL), LIBRARY_NOTE, "utf8");
writeFileSync(join(vault, "测试表格.md"), TABLE_NOTE, "utf8");
const ddlFile = join(vault, DDL_REL);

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
const waitFor = async (expr, timeoutMs, pollMs = 150) => {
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

const waitForFile = async (predicate, timeoutMs = 4000) => {
  for (let waited = 0; waited < timeoutMs; waited += 150) {
    try {
      if (predicate(readFileSync(ddlFile, "utf8"))) return true;
    } catch {}
    await sleep(150);
  }
  return false;
};

/** 悬停表格里指定行的指定表名 chip（合成 mouseover，document 捕获监听）。 */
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
const dismissTip = async () => {
  await evaluate(`document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`);
  await sleep(200);
};
const openTip = async (chip, row) => {
  await dismissTip();
  const hov = await hoverChip(chip, row);
  const ok = await waitFor(`!!document.getElementById("qn-ddl-cell-tip")`, 3000);
  return { hov, ok };
};

/** 结构视图读取：表头/行/计数/按钮/消息。 */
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
        const nullBtn = tr.querySelector(".qn-ddl-col-nullbtn");
        return {
          name: tr.dataset.colName ?? "",
          cells: tds,
          pk: !!tr.querySelector(".qn-ddl-pk-icon"),
          ghost: !!tr.querySelector(".qn-ddl-pk-ghost"),
          isPk: tr.classList.contains("is-pk"),
          nullDisabled: nullBtn ? nullBtn.disabled : null,
          empty: tr.querySelector(".qn-ddl-col-emptyrow") !== null,
        };
      });
      const add = tip.querySelector(".qn-ddl-col-add");
      const msg = tip.querySelector(".qn-ddl-tip-message");
      const editInp = tip.querySelector(".qn-ddl-col-edit");
      return {
        modes: [...tip.querySelectorAll(".qn-ddl-tip-mode")].map((b) => ({ mode: b.dataset.mode, text: b.textContent, on: b.classList.contains("is-on") })),
        colsVisible: visible(cols),
        inputVisible: visible(input),
        heads,
        rows,
        colsCount: tip.querySelector(".qn-ddl-tip-colcount")?.textContent ?? "",
        addBtn: add ? add.textContent : null,
        message: msg?.textContent ?? "",
        messageError: msg ? msg.classList.contains("is-error") : false,
        editing: editInp ? { value: editInp.value, placeholder: editInp.placeholder } : null,
        ddlValue: input ? input.value : "",
      };
    })()`,
  );

const rowOf = (state, name) => state.rows.find((r) => r.name === name);

const clickInRow = async (name, selector) =>
  evaluate(
    `(() => {
      const tip = document.getElementById("qn-ddl-cell-tip");
      if (!tip) return "no-tip";
      const tr = [...tip.querySelectorAll(".qn-ddl-tip-coltable tbody tr")].find((r) => r.dataset.colName === ${JSON.stringify(name)});
      if (!tr) return "no-row";
      const el = tr.querySelector(${JSON.stringify(selector)});
      if (!el) return "no-el";
      el.click();
      return "ok";
    })()`,
  );

const dblclickInRow = async (name, selector) =>
  evaluate(
    `(() => {
      const tip = document.getElementById("qn-ddl-cell-tip");
      if (!tip) return "no-tip";
      const tr = [...tip.querySelectorAll(".qn-ddl-tip-coltable tbody tr")].find((r) => r.dataset.colName === ${JSON.stringify(name)});
      if (!tr) return "no-row";
      const el = tr.querySelector(${JSON.stringify(selector)});
      if (!el) return "no-el";
      el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      return "ok";
    })()`,
  );

const finishEdit = async (key, text) =>
  evaluate(
    `(() => {
      const inp = document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit");
      if (!inp) return "no-input";
      ${text === undefined ? "" : `const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(inp, ${JSON.stringify(text)});`}
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
      return "ok";
    })()`,
  );

const editCell = async (name, selector, text, key = "Enter") => {
  await dblclickInRow(name, selector);
  const hasInput = await waitFor(`!!document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit")`, 1500);
  if (!hasInput) return "no-input";
  return finishEdit(key, text);
};

const switchMode = async (mode) => {
  await evaluate(`document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-mode[data-mode="${mode}"]')?.click(); true`);
  await sleep(180);
};

const clickPk = (name) => clickInRow(name, ".qn-ddl-pk-btn");
const clickNull = (name) => dblclickInRow(name, ".qn-ddl-col-nullbtn");
const clickDel = (name) => clickInRow(name, ".qn-ddl-col-del");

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

  // ============================================== A 打开 Oracle 表的「结构」视图（可编辑入口）
  let opened = await openTip("exp_document_histories", 0);
  check(!!opened.hov && !opened.hov.error && opened.ok, "悬停 exp_document_histories chip 弹出 DDL 卡片");
  await switchMode("cols");
  let st = await colState();
  check(
    !!st && st.colsVisible && JSON.stringify(st.heads) === JSON.stringify(["#", "列名", "类型", "可空", "默认值", "注释", "操作"]),
    "结构视图表头含「操作」列（可编辑形态）",
    JSON.stringify(st?.heads),
  );
  check(!!st && st.addBtn === "＋ 添加列", "工具条有「＋ 添加列」按钮", String(st?.addBtn));
  check(!!st && st.rows.length === 6, "解析出 6 列", String(st?.rows.length));
  check(!!rowOf(st, "HISTORY_ID")?.pk && !!rowOf(st, "HISTORY_ID")?.isPk, "主键列 HISTORY_ID 带钥匙图标");
  check(!!rowOf(st, "EMPLOYEE_ID")?.ghost && !rowOf(st, "EMPLOYEE_ID")?.pk, "非主键列显示幽灵钥匙（可点击设为主键）");
  check(rowOf(st, "HISTORY_ID")?.nullDisabled === true && rowOf(st, "EMPLOYEE_ID")?.nullDisabled === false, "主键列可空按钮锁定、普通列可点击");

  // 单击不触发修改：文本单元格不进入编辑、可空按钮不切换
  await clickInRow("DESCRIPTION", "td.qn-ddl-col-type");
  await sleep(150);
  st = await colState();
  check(!st?.editing, "单击类型单元格不进入编辑（单击不触发修改）", JSON.stringify(st?.editing));
  await clickInRow("DESCRIPTION", ".qn-ddl-col-name-text");
  await sleep(120);
  st = await colState();
  check(!st?.editing, "单击列名不进入编辑");
  await clickInRow("EMPLOYEE_ID", ".qn-ddl-col-nullbtn");
  await sleep(150);
  st = await colState();
  check(rowOf(st, "EMPLOYEE_ID")?.cells[3] === "YES", "单击可空按钮不切换 YES/NO", JSON.stringify(rowOf(st, "EMPLOYEE_ID")?.cells));

  // ============================================== B 编辑类型 / 列名 / 校验 / Esc
  let res = await editCell("DESCRIPTION", "td.qn-ddl-col-type", "VARCHAR2(4000)");
  await sleep(160);
  st = await colState();
  check(res === "ok" && rowOf(st, "DESCRIPTION")?.cells[2] === "VARCHAR2(4000)", "编辑类型：DESCRIPTION → VARCHAR2(4000)", JSON.stringify(rowOf(st, "DESCRIPTION")?.cells));
  check(!!st && st.message.includes("已修改类型") && st.message.includes("保存"), "编辑后顶部提示「已修改类型…保存」", st?.message);
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('"DESCRIPTION" VARCHAR2(4000),'), "DDL 文本同步写入类型");
  await switchMode("cols");

  res = await editCell("EMPLOYEE_ID", ".qn-ddl-col-name-text", "EMP_NO");
  await sleep(160);
  st = await colState();
  check(res === "ok" && !!rowOf(st, "EMP_NO") && !rowOf(st, "EMPLOYEE_ID"), "编辑列名：EMPLOYEE_ID → EMP_NO", JSON.stringify(st?.rows.map((r) => r.name)));
  check(!!st && st.message.includes("已改名为 EMP_NO"), "改名提示包含新列名", st?.message);
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('"EMP_NO" NUMBER,'), "DDL 文本同步写入改名");
  await switchMode("cols");

  // Esc 取消
  await dblclickInRow("DESCRIPTION", ".qn-ddl-col-name-text");
  await waitFor(`!!document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit")`, 1500);
  await finishEdit("Escape", "SHOULD_NOT_SAVE");
  await sleep(140);
  st = await colState();
  check(!!rowOf(st, "DESCRIPTION") && !rowOf(st, "SHOULD_NOT_SAVE") && !st?.editing, "Esc 取消编辑不改列名");

  // 重复列名 / 空类型
  await dblclickInRow("DESCRIPTION", ".qn-ddl-col-name-text");
  await waitFor(`!!document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit")`, 1500);
  await finishEdit("Enter", "EMP_NO");
  await sleep(140);
  st = await colState();
  check(!!rowOf(st, "DESCRIPTION") && st?.message.includes("已存在") && st?.messageError, "重复列名被拦截并报错", `${st?.message} / ${st?.messageError}`);
  await editCell("DESCRIPTION", "td.qn-ddl-col-type", "");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "DESCRIPTION")?.cells[2] === "VARCHAR2(4000)" && st?.message.includes("类型不能为空"), "空类型被拦截并报错", st?.message);

  // ============================================== C 默认值编辑
  await dblclickInRow("CREATION_DATE", "td.qn-ddl-col-default");
  await waitFor(`!!document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit")`, 1500);
  st = await colState();
  check(st?.editing?.value === "sysdate", "默认值编辑框带出原值 sysdate", JSON.stringify(st?.editing));
  await finishEdit("Enter", "SYSDATE");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "CREATION_DATE")?.cells[4] === "SYSDATE", "默认值改为 SYSDATE", JSON.stringify(rowOf(st, "CREATION_DATE")?.cells));
  st = (await switchMode("ddl"), await colState());
  check(!!st && st.ddlValue.includes('"CREATION_DATE" DATE DEFAULT SYSDATE NOT NULL ENABLE,'), "DDL 文本同步写入 DEFAULT SYSDATE");
  await switchMode("cols");
  await editCell("CREATION_DATE", "td.qn-ddl-col-default", "");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "CREATION_DATE")?.cells[4] === "–", "清空默认值显示 –", JSON.stringify(rowOf(st, "CREATION_DATE")?.cells));
  st = (await switchMode("ddl"), await colState());
  check(!!st && st.ddlValue.includes('"CREATION_DATE" DATE NOT NULL ENABLE,') && !st.ddlValue.includes("DATE DEFAULT"), "DDL 文本移除 DEFAULT 子句");
  await switchMode("cols");

  // ============================================== D 注释编辑（Oracle COMMENT ON COLUMN）
  res = await editCell("HISTORY_ID", "td.qn-ddl-col-comment", "主键ID");
  await sleep(140);
  st = await colState();
  check(res === "ok" && rowOf(st, "HISTORY_ID")?.cells[5] === "主键ID", "编辑注释：HISTORY_ID → 主键ID");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"HISTORY_ID\" IS '主键ID';"), "DDL 文本更新 COMMENT ON COLUMN 字符串");
  await switchMode("cols");

  await editCell("EMP_NO", "td.qn-ddl-col-comment", "员工编号");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "EMP_NO")?.cells[5] === "员工编号", "给无注释列新增注释");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"EMP_NO\" IS '员工编号';"), "无注释列追加 COMMENT ON COLUMN 语句");
  await switchMode("cols");

  await editCell("DOCUMENT_TYPE", "td.qn-ddl-col-comment", "");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "DOCUMENT_TYPE")?.cells[5] === "", "清空注释");
  await switchMode("ddl");
  st = await colState();
  check(!!st && !st.ddlValue.includes("\"DOCUMENT_TYPE\" IS '单据类型'"), "DDL 文本移除该列 COMMENT ON COLUMN 语句");
  await switchMode("cols");

  await dblclickInRow("EMP_NO", "td.qn-ddl-col-comment");
  await waitFor(`!!document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-edit")`, 1500);
  await finishEdit("Escape", "不该保存");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "EMP_NO")?.cells[5] === "员工编号", "注释编辑 Esc 取消保持原值");

  // ============================================== E 可空切换
  await clickNull("EMP_NO");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "EMP_NO")?.cells[3] === "NO" && st?.message.includes("NOT NULL"), "双击可空：YES → NO（提示 NOT NULL）", `${rowOf(st, "EMP_NO")?.cells[3]} / ${st?.message}`);
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('"EMP_NO" NUMBER NOT NULL ENABLE,'), "DDL 文本写入 NOT NULL ENABLE（沿用 Oracle 风格）");
  await switchMode("cols");
  await clickNull("EMP_NO");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "EMP_NO")?.cells[3] === "YES", "再双击可空：NO → YES");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('"EMP_NO" NUMBER,'), "DDL 文本移除 NOT NULL");
  await switchMode("cols");

  // ============================================== F 主键切换
  await clickPk("EMP_NO");
  await sleep(140);
  st = await colState();
  check(!!rowOf(st, "EMP_NO")?.pk && rowOf(st, "EMP_NO")?.cells[3] === "NO", "点击幽灵钥匙：EMP_NO 设为主键（可空显示 NO）", JSON.stringify(rowOf(st, "EMP_NO")));
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('PRIMARY KEY ("HISTORY_ID", "EMP_NO")'), "DDL 文本追加主键到表级 PRIMARY KEY 清单", st?.ddlValue.split("\n").find((l) => l.includes("PRIMARY KEY")));
  await switchMode("cols");
  await clickPk("HISTORY_ID");
  await sleep(140);
  st = await colState();
  check(!rowOf(st, "HISTORY_ID")?.pk && !!rowOf(st, "HISTORY_ID")?.ghost && rowOf(st, "HISTORY_ID")?.cells[3] === "NO", "取消 HISTORY_ID 主键（移位钥匙，NOT NULL 仍保留 NO）", JSON.stringify(rowOf(st, "HISTORY_ID")));
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('PRIMARY KEY ("EMP_NO")') && !st.ddlValue.includes('"HISTORY_ID", "EMP_NO"'), "DDL 文本主键清单只剩 EMP_NO");
  await switchMode("cols");

  // ============================================== G 添加列 + 自动进入改名
  await evaluate(`document.querySelector("#qn-ddl-cell-tip .qn-ddl-col-add")?.click(); true`);
  await sleep(180);
  st = await colState();
  check(st?.rows.length === 7 && !!rowOf(st, "NEW_COLUMN"), "点击「＋ 添加列」新增 NEW_COLUMN 行", JSON.stringify(st?.rows.map((r) => r.name)));
  check(st?.editing?.value === "NEW_COLUMN" && st?.editing?.placeholder === "列名", "新列自动进入列名编辑（带出 NEW_COLUMN）", JSON.stringify(st?.editing));
  await finishEdit("Enter", "REMARK");
  await sleep(160);
  st = await colState();
  check(!!rowOf(st, "REMARK") && !rowOf(st, "NEW_COLUMN"), "新列改名为 REMARK");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes('"REMARK" VARCHAR2(200),') && st.ddlValue.includes('"CREATION_DATE" DATE NOT NULL ENABLE,\n   "REMARK" VARCHAR2(200),\n   CONSTRAINT'), "DDL 文本在 CREATION_DATE 后插入 REMARK（表末、CONSTRAINT 前）", st?.ddlValue.slice(st?.ddlValue.indexOf("CREATION_DATE"), st?.ddlValue.indexOf("CREATION_DATE") + 130));
  await switchMode("cols");
  await editCell("REMARK", "td.qn-ddl-col-comment", "备注");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "REMARK")?.cells[5] === "备注", "给新列加注释");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"REMARK\" IS '备注';"), "新列注释追加 COMMENT ON COLUMN");
  await switchMode("cols");

  // ============================================== H 删除列
  await clickDel("DOCUMENT_ID");
  await sleep(160);
  st = await colState();
  check(st?.rows.length === 6 && !rowOf(st, "DOCUMENT_ID") && st?.message.includes("已删除列 DOCUMENT_ID"), "点击 ✕ 删除列 DOCUMENT_ID", `${st?.rows.length} / ${st?.message}`);
  await switchMode("ddl");
  st = await colState();
  check(!!st && !st.ddlValue.includes('"DOCUMENT_ID" NUMBER NOT NULL ENABLE,') && st.ddlValue.includes('"EMP_NO" NUMBER,'), "DDL 文本移除已删列且保留其它改动", st?.ddlValue.slice(0, 260));
  await switchMode("cols");

  // ============================================== I 保存落盘
  await evaluate(`document.querySelector("#qn-ddl-cell-tip .qn-ddl-tip-save")?.click(); true`);
  const savedOk = await waitForFile((txt) => txt.includes('"REMARK" VARCHAR2(200),') && txt.includes('"EMP_NO" NUMBER,'));
  check(savedOk, "点击「保存」写入库文件（磁盘内容更新）");
  const disk = readFileSync(ddlFile, "utf8");
  check(disk.includes('"EMP_NO" NUMBER,') && !disk.includes('"EMPLOYEE_ID"'), "落盘：列名 EMP_NO 生效、旧名 EMPLOYEE_ID 消失");
  check(disk.includes('"DESCRIPTION" VARCHAR2(4000),'), "落盘：类型 VARCHAR2(4000)");
  check(disk.includes('"CREATION_DATE" DATE NOT NULL ENABLE,') && !disk.includes("DATE DEFAULT sysdate"), "落盘：默认值已清空");
  check(disk.includes('"REMARK" VARCHAR2(200),'), "落盘：新增列 REMARK");
  check(!disk.includes('"DOCUMENT_ID" NUMBER NOT NULL ENABLE,'), "落盘：DOCUMENT_ID 已删除");
  check(disk.includes('PRIMARY KEY ("EMP_NO")') && !disk.includes('"HISTORY_ID", "EMP_NO"'), "落盘：主键约束只剩 EMP_NO");
  check(disk.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"HISTORY_ID\" IS '主键ID';"), "落盘：HISTORY_ID 注释更新");
  check(disk.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"EMP_NO\" IS '员工编号';"), "落盘：新列注释 COMMENT ON COLUMN 追加");
  check(disk.includes("COMMENT ON COLUMN \"EXP_DOCUMENT_HISTORIES\".\"REMARK\" IS '备注';"), "落盘：REMARK 注释追加");
  check(!disk.includes('"DOCUMENT_TYPE" IS \'单据类型\''), "落盘：DOCUMENT_TYPE 注释已移除");
  check(disk.includes('COMMENT ON TABLE "EXP_DOCUMENT_HISTORIES" IS \'单据历史跟踪表\';') && disk.includes('CREATE INDEX "EXP_DOCUMENT_HISTORIES_INDEX1"'), "落盘：表注释与索引语句保持原样");
  check(disk.includes("CREATE TABLE `t_order`") && disk.includes("COMMENT '状态'"), "落盘：另一张表的 DDL 引用未受影响");
  await sleep(350);
  st = await colState();
  check(st?.rows.length === 6 && !!rowOf(st, "EMP_NO")?.pk && !!rowOf(st, "REMARK"), "保存后结构视图刷新为落盘内容", JSON.stringify(st?.rows.map((r) => r.name)));

  // ============================================== J 关闭重开核对持久化
  await dismissTip();
  opened = await openTip("exp_document_histories", 0);
  check(!!opened.ok, "重新悬停打开卡片");
  await switchMode("cols");
  st = await colState();
  check(
    !!rowOf(st, "EMP_NO") && !!rowOf(st, "EMP_NO")?.pk && !!rowOf(st, "REMARK") && !rowOf(st, "DOCUMENT_ID") && rowOf(st, "HISTORY_ID")?.cells[5] === "主键ID",
    "重开结构视图看到保存后的列（EMP_NO 主键 / REMARK / 无 DOCUMENT_ID / 注释保留）",
    JSON.stringify(st?.rows.map((r) => [r.name, r.pk, r.cells[5]])),
  );

  // ============================================== K MySQL 表：内联 COMMENT / 可空 / 保存
  opened = await openTip("t_order", 1);
  check(!!opened.ok, "悬停 t_order chip 弹出 DDL 卡片");
  await switchMode("cols");
  st = await colState();
  check(!!st && st.rows.length === 2 && rowOf(st, "status")?.cells[5] === "状态", "MySQL 表结构 2 列（内联 COMMENT 显示）", JSON.stringify(st?.rows.map((r) => r.cells)));
  await editCell("status", "td.qn-ddl-col-comment", "状态2");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "status")?.cells[5] === "状态2", "MySQL 内联注释改为 状态2");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes("`status` tinyint(4) NOT NULL DEFAULT '0' COMMENT '状态2',"), "MySQL DDL 文本更新内联 COMMENT");
  await switchMode("cols");
  await clickNull("status");
  await sleep(140);
  st = await colState();
  check(rowOf(st, "status")?.cells[3] === "YES", "MySQL：可空切换 YES");
  await switchMode("ddl");
  st = await colState();
  check(!!st && st.ddlValue.includes("`status` tinyint(4) DEFAULT '0' COMMENT '状态2',"), "MySQL DDL 文本移除 NOT NULL");
  await evaluate(`document.querySelector("#qn-ddl-cell-tip .qn-ddl-tip-save")?.click(); true`);
  const mySaved = await waitForFile((txt) => txt.includes("`status` tinyint(4) DEFAULT '0' COMMENT '状态2',"));
  check(mySaved, "MySQL 表保存落盘");
  const disk2 = readFileSync(ddlFile, "utf8");
  check(disk2.includes("PRIMARY KEY (`id`)") && disk2.includes("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单表';"), "MySQL 落盘后主键与表选项完好");
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常：${e instanceof Error ? e.message : String(e)}`);
} finally {
  cleanup();
}

console.log(failures === 0 ? "\n表结构编辑 GUI 回归全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
