// GUI 回归（0.40.22，12-29 追加反馈）：
//   Ctrl+左键点击表格中的链接没有反应。
//   1) 表格单元格内渲染的链接（span.cm-lp-link[data-md-link]）：
//      - Ctrl+点击内部链接打开目标笔记；普通点击同样打开（回归）；Shift+点击不打开。
//      - 外部链接（http/https）普通点击与 Ctrl+点击都走系统浏览器（与正文链接
//        Ctrl+点击同口径）。测试用大写协议 `HTTP://...`：被 Tauri opener scope
//        大小写敏感地拒绝（不会真的启动浏览器），断言错误横幅出现「Not allowed
//        to open url」即证明走了 openExternal 分支。
//   2) 正文内部链接 Ctrl+点击同样跟随（放宽修饰键守卫后保持可用）。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1229-link.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9567");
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

const NOTE = [
  "# 链接测试",
  "",
  "正文里的 [正文内链](其他.md) 也支持 Ctrl+点击。",
  "",
  "| 环境 | 地址 | 说明 |",
  "| --- | --- | --- |",
  "| TEST | [其他笔记](其他.md) | 内部链接 |",
  "| PROD | [HTTP://example.test/prod.login](HTTP://example.test/prod.login) | 外链（大写协议被 opener scope 拒绝，不会真开浏览器） |",
  "",
].join("\n");
const OTHER = "# 其他\n\n其他笔记内容。\n";

const work = join(tmpdir(), `qn-1229-link-${Date.now()}`);
const vault = join(work, "vault-1229-link").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, "链接测试.md"), NOTE, "utf8");
writeFileSync(join(vault, "其他.md"), OTHER, "utf8");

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

const waitVaultReady = () => waitFor(`document.querySelectorAll(".tree-item").length > 0`, 30000);

const openNote = async (name) => {
  await evaluate(
    `(() => { const t = [...document.querySelectorAll(".tree-item")].find((el) => (el.textContent ?? "").includes(${JSON.stringify(name)})); t?.click(); return !!t; })()`,
  );
  await sleep(700);
};

const docText = () => evaluate(`window.__qnView?.state?.doc?.toString?.() ?? ""`);

/** 找到渲染表格里指定文字的链接元素，派发合成 mousedown + 全局 mouseup（Ctrl/Shift 由修饰键控制）。 */
const clickTableLink = async (text, mods = {}) =>
  evaluate(
    `(() => {
      const link = [...document.querySelectorAll(".cm-lp-tablewrap .cm-lp-link")].find((el) => (el.textContent ?? "").includes(${JSON.stringify(text)}));
      if (!link) return { error: "link not found" };
      const r = link.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ctrlKey: ${!!mods.ctrl}, shiftKey: ${!!mods.shift} };
      link.dispatchEvent(new MouseEvent("mousedown", opts));
      window.dispatchEvent(new MouseEvent("mouseup", opts));
      return { href: link.getAttribute("data-md-link"), title: link.title };
    })()`,
  );

/** 找到正文里的链接（非表格 widget 内），派发 Ctrl+点击。 */
const clickBodyLink = async (text) =>
  evaluate(
    `(() => {
      const link = [...document.querySelectorAll(".cm-content .cm-lp-link")].find((el) => !el.closest(".cm-lp-tablewrap") && (el.textContent ?? "").includes(${JSON.stringify(text)}));
      if (!link) return { error: "body link not found" };
      const r = link.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ctrlKey: true };
      link.dispatchEvent(new MouseEvent("mousedown", opts));
      window.dispatchEvent(new MouseEvent("mouseup", opts));
      return { href: link.getAttribute("data-md-link") };
    })()`,
  );

const errorBanner = () =>
  evaluate(
    `(() => { const el = document.querySelector(".banner-error"); return el ? el.textContent ?? "" : ""; })()`,
  );
const closeErrorBanner = async () => {
  await evaluate(`(() => { const b = document.querySelector(".banner-error button"); b?.click(); return true; })()`);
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
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  check(await waitVaultReady(), "应用启动并打开测试仓库（文件树就绪）");

  await openNote("链接测试");
  const linksUp = await waitFor(`document.querySelectorAll(".cm-lp-tablewrap .cm-lp-link").length >= 2`, 8000);
  check(!!linksUp, "表格内链接渲染为可点目标（.cm-lp-link[data-md-link]）");
  const linkInfo = JSON.parse(
    await evaluate(
      `JSON.stringify([...document.querySelectorAll(".cm-lp-tablewrap .cm-lp-link")].map((el) => ({ text: el.textContent ?? "", href: el.getAttribute("data-md-link"), title: el.title })))`,
    ),
  );
  check(linkInfo.some((l) => l.text === "其他笔记" && l.href === "其他.md"), "内部链接带解析后的 data-md-link", JSON.stringify(linkInfo));
  check(
    linkInfo.some((l) => l.text.includes("HTTP://example.test/prod.login") && l.href === "HTTP://example.test/prod.login"),
    "外部链接保留原始 http(s) 地址",
    JSON.stringify(linkInfo),
  );

  // 1) Ctrl+点击表格内部链接 → 打开目标笔记
  const c1 = await clickTableLink("其他笔记", { ctrl: true });
  check(!!c1 && !c1.error, "向表格内部链接派发 Ctrl+点击", JSON.stringify(c1));
  const openedByCtrl = await waitFor(`(window.__qnView?.state?.doc?.toString?.() ?? "").includes("其他笔记内容")`, 5000);
  check(!!openedByCtrl, "Ctrl+点击表格内部链接打开目标笔记");

  // 回到链接测试
  await openNote("链接测试");
  await waitFor(`document.querySelectorAll(".cm-lp-tablewrap .cm-lp-link").length >= 2`, 8000);

  // 2) 普通点击表格内部链接 → 仍可打开（回归）
  const c2 = await clickTableLink("其他笔记", {});
  check(!!c2 && !c2.error, "向表格内部链接派发普通点击", JSON.stringify(c2));
  const openedByPlain = await waitFor(`(window.__qnView?.state?.doc?.toString?.() ?? "").includes("其他笔记内容")`, 5000);
  check(!!openedByPlain, "普通点击表格内部链接仍能打开目标笔记");

  // 回到链接测试
  await openNote("链接测试");
  await waitFor(`document.querySelectorAll(".cm-lp-tablewrap .cm-lp-link").length >= 2`, 8000);
  const before = await docText();

  // 3) Shift+点击内部链接 → 不打开（选字修饰保留）
  await clickTableLink("其他笔记", { shift: true });
  await sleep(500);
  check((await docText()) === before, "Shift+点击表格链接不跟随（留给选字）");

  // 4) 普通点击表格外部链接 → 走 openExternal（大写协议被 opener scope 拒绝 → 错误横幅）
  const c3 = await clickTableLink("HTTP://example.test/prod.login", {});
  check(!!c3 && !c3.error, "向表格外部链接派发普通点击", JSON.stringify(c3));
  const err1 = await waitFor(`(document.querySelector(".banner-error")?.textContent ?? "").includes("Not allowed to open url")`, 4000);
  const errText1 = await errorBanner();
  check(!!err1 && errText1.includes("HTTP://example.test/prod.login"), "普通点击表格外部链接调用系统打开（错误横幅来自 opener scope 拒绝）", errText1);
  await closeErrorBanner();
  check(!(await errorBanner()), "关闭错误横幅");

  // 5) Ctrl+点击表格外部链接 → 同样走 openExternal（不再「没有反应」）
  const c4 = await clickTableLink("HTTP://example.test/prod.login", { ctrl: true });
  check(!!c4 && !c4.error, "向表格外部链接派发 Ctrl+点击", JSON.stringify(c4));
  const err2 = await waitFor(`(document.querySelector(".banner-error")?.textContent ?? "").includes("Not allowed to open url")`, 4000);
  check(!!err2, "Ctrl+点击表格外部链接触发外部打开（opener 调用）");
  await closeErrorBanner();

  // 6) 正文内部链接 Ctrl+点击仍可打开
  const cb = await clickBodyLink("正文内链");
  check(!!cb && !cb.error, "找到正文内部链接并派发 Ctrl+点击", JSON.stringify(cb));
  const openedBodyCtrl = await waitFor(`(window.__qnView?.state?.doc?.toString?.() ?? "").includes("其他笔记内容")`, 5000);
  check(!!openedBodyCtrl, "Ctrl+点击正文内部链接打开目标笔记");
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常: ${e?.stack ?? e}`);
} finally {
  cleanup();
}
console.log(failures === 0 ? "\n12-29 表格链接点击 GUI 断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
