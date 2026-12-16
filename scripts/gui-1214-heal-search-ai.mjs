// 0.39.60（12-14 反馈批）三条 GUI 回归：
//  A. 17:52「语句库/实体库数据全被丢了」——设置指向 `.quicknote/…` 而文件还在
//     仓库根（0.39.53 的启动迁移没生效）。打开语句库时应回退旧位置、自动搬迁，
//     74 张表这类数据不能读空。
//  B. 14:13「代码块内搜索点击上一个选项没有反应」——命中跳转后选区是
//     {anchor: from, head: to}，上一个应回到前一处而不是停在原地。
//  C. 14:17「agent 页面显示会话名字，点击可以修改」——面板标题显示当前会话名，
//     点击变输入框，Enter 保存（titleLocked）。
//
// 模拟方式：启动时仓库里**没有**功能文件（迁移无从下手），reload 并注入
// `ddlFilePath` 的 `.quicknote/…` 路径后再把文件写进仓库根——完全复刻用户
// 「设置已迁移、文件没搬」的中间态，不依赖真实升级流程。
//
// 前置：npm run dev（debug exe 走 devUrl）+ gui-test 标识 debug 构建。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9512";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先构建 gui-test 标识的 debug 版本）");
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
const clickAt = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
/** 页面内合成快捷键（window 级监听用；不经 CM 键位）。 */
const hotkey = async (ws, spec) =>
  evaluate(ws, `(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify(spec)}));
    return true;
  })()`);

const work = join(tmpdir(), `qn-1215-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
// 刻意不建 .quicknote：模拟「设置已指向 .quicknote、文件仍在根」的用户现场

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

/** 打开文件树里的文件（真实点击）。先等树项出现（后台全量/Vite 冷启动较慢）。 */
const clickTreeFile = async (name) => {
  await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file .tree-label')].some((n) => n.textContent.includes(${JSON.stringify(name)}))`,
    20000,
  );
  const spot = await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.tree-item.tree-file .tree-label')].find((n) => n.textContent.includes(${JSON.stringify(name)}));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!spot) return false;
  await clickAt(ws, spot.x, spot.y);
  return true;
};
/** 点击选择器命中的元素（真实鼠标）。 */
const clickSel = async (selector) => {
  const spot = await evaluate(ws, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!spot) return false;
  await clickAt(ws, spot.x, spot.y);
  return true;
};
/** 把光标放到文档里第 n 个 needle 处（1 基），返回锚点。 */
const caretAtNeedle = (needle, nth) =>
  evaluate(ws, `(() => {
    const view = window.__qnView;
    if (!view) return -1;
    const text = view.state.doc.toString();
    let idx = -1;
    for (let n = 0; n < ${nth}; n += 1) {
      idx = text.indexOf(${JSON.stringify(needle)}, idx + 1);
      if (idx < 0) return -1;
    }
    view.focus();
    view.dispatch({ selection: { anchor: idx }, scrollIntoView: true });
    return idx;
  })()`);
const selectionRange = () =>
  evaluate(ws, `(() => {
    const view = window.__qnView;
    if (!view) return null;
    const sel = view.state.selection.main;
    return { from: sel.from, to: sel.to };
  })()`);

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
  check(await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000), "应用启动");
  check(!!(await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000)), "仓库键写盘");

  // ---------------------------------------------------------------- 注入设置
  // 模拟 0.39.53 的设置迁移结果（路径指向 .quicknote），但**不建目录/不写文件**
  await evaluate(ws, `(() => {
    const raw = localStorage.getItem("quicknote.settings");
    const cur = raw ? JSON.parse(raw) : {};
    cur.ddlFilePath = ".quicknote/数据库表DDL.md";
    cur.javaEntityFilePath = ".quicknote/Java实体.md";
    localStorage.setItem("quicknote.settings", JSON.stringify(cur));
    return true;
  })()`);
  await evaluate(ws, `location.reload()`);
  check(await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000), "reload 后应用就绪");
  check(!!(await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000)), "reload 后仓库键写盘");

  // 文件在 reload 之后才写进仓库根：启动迁移已经跑过（无文件可搬），
  // 于是「设置指向 .quicknote、文件在根」的坏状态被保留下来。
  writeFileSync(
    join(vault, "数据库表DDL.md"),
    [
      "# 数据库表 DDL",
      "",
      "```sql",
      "-- @tags: 测试",
      "CREATE TABLE `alpha_t` (",
      "  `id` bigint NOT NULL COMMENT '主键',",
      "  PRIMARY KEY (`id`)",
      ") ENGINE=InnoDB COMMENT='甲表';",
      "```",
      "",
      "```sql",
      "-- @tags: 测试",
      "CREATE TABLE `beta_t` (",
      "  `id` bigint NOT NULL,",
      "  PRIMARY KEY (`id`)",
      ") ENGINE=InnoDB COMMENT='乙表';",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(vault, "Java实体.md"),
    [
      "# Java 实体",
      "",
      "```java",
      "-- @tags: 测试",
      "public class AlphaVO {",
      "  private Long id;",
      "}",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
  const remoteAddrLines = [
    "listen $remote_addr;",
    "proxy_set_header X-Real-IP $remote_addr;",
    "set $proxy $remote_addr;",
    "log $remote_addr;",
    "allow $remote_addr;",
    "deny $remote_addr;",
    "trail $remote_addr;",
  ];
  writeFileSync(
    join(vault, "搜索测试.md"),
    ["# 搜索测试", "", "正文第一段。", "", "```ini", ...remoteAddrLines, "```", "", "正文第二段。", ""].join("\n"),
    "utf8",
  );
  await sleep(1500);

  // ------------------------------------------------- A. 语句库兜底 + 自愈迁移
  await hotkey(ws, { key: "k", code: "KeyK", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
  const libOpen = await waitFor(ws, `!!document.querySelector('.lib-page')`, 8000);
  check(libOpen, "Ctrl+Alt+K 打开语句库");
  if (libOpen) {
    await sleep(800);
    const rows = await evaluate(ws, `(() => {
      const names = [...document.querySelectorAll('.lib-page .cm-row')].map((n) => n.textContent || "");
      return {
        count: names.length,
        hasAlpha: names.some((t) => t.includes("alpha_t")),
        hasBeta: names.some((t) => t.includes("beta_t")),
        seg: [...document.querySelectorAll('.lib-page .cm-seg button')].map((b) => b.textContent),
        title: document.querySelector('.lib-page .cm-head-title')?.textContent ?? "",
      };
    })()`);
    console.log("  语句库面板:", JSON.stringify(rows));
    check(rows.count === 2, "库读出了根目录的 2 张表（兜底生效）", JSON.stringify(rows));
    check(rows.hasAlpha && rows.hasBeta, "DDL 条目名正确（alpha_t / beta_t）", JSON.stringify(rows));
    check(
      existsSync(join(vault, ".quicknote", "数据库表DDL.md")),
      "自愈：DDL 文件已搬进 .quicknote/",
    );
    check(!existsSync(join(vault, "数据库表DDL.md")), "自愈：根目录旧文件已移走");
    check(
      existsSync(join(vault, ".quicknote", "Java实体.md")),
      "自愈：Java 实体文件已搬进 .quicknote/",
    );
  }
  // 关面板（Esc）
  await evaluate(ws, `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }))`);
  await sleep(400);

  // --------------------------------------------- B. 代码块内搜索「上一个」
  check(await clickTreeFile("搜索测试"), "打开搜索测试笔记");
  check(
    await waitFor(ws, `!!(window.__qnView && window.__qnView.state.doc.toString().includes("$remote_addr"))`, 10000),
    "笔记装载",
  );
  await sleep(600);
  const anchor3 = await caretAtNeedle("$remote_addr", 3);
  check(anchor3 > 0, "光标放到代码块第 3 个命中处", String(anchor3));
  await hotkey(ws, { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
  check(await waitFor(ws, `!!document.querySelector('.qn-search-input')`, 6000), "Ctrl+F 打开自绘搜索面板");
  await evaluate(ws, `(() => {
    const input = document.querySelector('.qn-search-input');
    input.focus();
    input.value = "$remote_addr";
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
  // 打开「仅当前代码块」
  check(await clickSel('[data-toggle="codeOnly"]'), "点开「仅代码块」开关");
  await sleep(300);
  const countText = await evaluate(ws, `document.querySelector('.qn-search-count')?.textContent ?? ''`);
  console.log("  计数:", countText);
  check(/3\s*\/\s*7/.test(countText), "块内计数 3 / 7", countText);

  const prevFrom = async (nth) => {
    const text = await evaluate(ws, `window.__qnView.state.doc.toString()`);
    let idx = -1;
    for (let n = 0; n < nth; n += 1) idx = text.indexOf("$remote_addr", idx + 1);
    return idx;
  };
  const second = await prevFrom(2);
  const first = await prevFrom(1);
  const seventh = await prevFrom(7);
  const fourth = await prevFrom(4);
  const fifth = await prevFrom(5);
  const sixth = await prevFrom(6);

  check(await clickSel('[data-act="prev"]'), "点「上一个」");
  await sleep(300);
  let sel = await selectionRange();
  check(sel?.from === second, "3/7 → 2/7（不再原地不动）", JSON.stringify(sel));
  check(
    /2\s*\/\s*7/.test(await evaluate(ws, `document.querySelector('.qn-search-count')?.textContent ?? ''`)),
    "计数同步为 2 / 7",
  );
  check(await clickSel('[data-act="prev"]'), "再点「上一个」");
  await sleep(250);
  sel = await selectionRange();
  check(sel?.from === first, "2/7 → 1/7", JSON.stringify(sel));
  check(await clickSel('[data-act="prev"]'), "第 1 个再点「上一个」");
  await sleep(250);
  sel = await selectionRange();
  check(sel?.from === seventh, "1/7 → 环绕到 7/7", JSON.stringify(sel));
  check(
    /7\s*\/\s*7/.test(await evaluate(ws, `document.querySelector('.qn-search-count')?.textContent ?? ''`)),
    "环绕后计数 7 / 7",
  );
  check(await clickSel('[data-act="next"]'), "点「下一个」");
  await sleep(250);
  sel = await selectionRange();
  check(sel?.from === first, "7/7 → 环绕回 1/7", JSON.stringify(sel));
  // 中间段抽查：4 → 5
  check(await clickSel('[data-act="next"]'), "1/7 点「下一个」");
  await sleep(200);
  check(await clickSel('[data-act="next"]'), "2/7 点「下一个」");
  await sleep(200);
  check(await clickSel('[data-act="next"]'), "3/7 点「下一个」");
  await sleep(200);
  sel = await selectionRange();
  check(sel?.from === fourth, "3/7 → 4/7", JSON.stringify(sel));
  // 收尾：关搜索面板
  await evaluate(ws, `document.querySelector('[data-act="close"]')?.click(); true`);
  await sleep(300);

  // --------------------------------------------- C. AI 面板标题显示/修改
  await hotkey(ws, { key: "i", code: "KeyI", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
  check(
    await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 6000),
    "Ctrl+Alt+I 打开 AI 面板",
  );
  const headTitle = await evaluate(
    ws,
    `document.querySelector('.ai-panel-title-btn .ai-head-title-text')?.textContent ?? ''`,
  );
  console.log("  标题:", headTitle);
  check(headTitle.length > 0, "面板标题显示当前会话名", headTitle);
  check(await clickSel(".ai-panel-title-btn"), "点击标题");
  check(await waitFor(ws, `!!document.querySelector('.ai-head-title-input')`, 3000), "标题变输入框");
  // 受控 input 用原型 setter + input 事件注入（CDP Input.insertText 会先失焦，
  // 触发 onBlur 提前提交）；commitHeadRename 读 inputRef 的 DOM 值，所以
  // 「输入 + Enter」同帧连续执行也能拿到新标题。
  const typed = await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-head-title-input');
    if (!input) return false;
    input.focus();
    input.select();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, "运维排查");
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    return true;
  })()`);
  check(typed === true, "输入新名称并回车");
  await sleep(1100); // 会话落盘有 600ms 防抖（流式期间不逐次整份 JSON）
  const renamed = await evaluate(
    ws,
    `document.querySelector('.ai-panel-title-btn .ai-head-title-text')?.textContent ?? ''`,
  );
  check(renamed === "运维排查", "Enter 后标题改为「运维排查」", renamed);
  const persisted = await evaluate(ws, `(() => {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("quicknote.aiChatSessions.v1"));
    for (const k of keys) {
      try {
        const store = JSON.parse(localStorage.getItem(k) || "{}");
        if (!Array.isArray(store.sessions) || store.sessions.length === 0) continue;
        const active = store.sessions.find((s) => s.id === store.activeId) ?? store.sessions[0];
        return active ? { title: active.title, locked: active.titleLocked === true } : null;
      } catch {}
    }
    return null;
  })()`);
  console.log("  持久化:", JSON.stringify(persisted));
  check(persisted?.title === "运维排查", "标题已落盘", JSON.stringify(persisted));
  check(persisted?.locked === true, "titleLocked 置位（不会被首条消息改回）", JSON.stringify(persisted));
  // Esc 取消路径：点标题 → 改文字 → Esc → 标题不变
  check(await clickSel(".ai-panel-title-btn"), "再次点击标题");
  check(await waitFor(ws, `!!document.querySelector('.ai-head-title-input')`, 2000), "再次进入编辑");
  await evaluate(ws, `(() => {
    const input = document.querySelector('.ai-head-title-input');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, "不该保存");
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    return true;
  })()`);
  await sleep(400);
  const afterEsc = await evaluate(
    ws,
    `document.querySelector('.ai-panel-title-btn .ai-head-title-text')?.textContent ?? ''`,
  );
  check(afterEsc === "运维排查", "Esc 取消不保存", afterEsc);

  console.log(failures === 0 ? "\n0.39.60 反馈批验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
