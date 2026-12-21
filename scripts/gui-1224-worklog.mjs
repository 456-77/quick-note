// GUI 回归（0.40.8）：工时记录页面（12-21 13:58 需求「类似语句库管理和速记管理
// 页面，添加工时记录页面」）。
//
// 隔离实例 + 仓库内 `工作文件/工作记录/工时记录.md`（与用户真实笔记同构）：
//   · Ctrl+Alt+W 打开整页（自动找到 工时记录.md）；页头统计 4 天 / 22 小时；
//   · 按日期分组展示（最新在前）：星期、当天工时胶囊、条目工时 + <br> 多行内容；
//   · 搜索过滤 / 排序切换；
//   · 新增一天（12.22，两条条目、多行内容）→ 写回笔记（N： 前缀 + <br>，
//     表外标题/标签/尾段原样保留）；
//   · 编辑 12.9（工时/条目）→ 写回；详情抽屉；两步确认删除 12.8 → 写回；
//   · 「定位」关闭整页并在编辑器打开工时记录笔记指定行。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1224-worklog.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9556");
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

const WORKLOG_REL = "工作文件/工作记录/工时记录.md";
const INITIAL_NOTE = [
  "# 工时记录",
  "",
  "#待整理",
  "",
  "| 时间 | 工时 | 内容 |",
  "| --- | --- | --- |",
  "| 12.8 | | |",
  "| 12.9 | 6 | 编写方案 |",
  "| 12.10 | 8 | 4：国寿：<br>1. 熟悉开发环境<br>2. nginx配置 |",
  "| | | 2：学习：<br>了解map用法 |",
  "| | | 2：jzjf-130368 |",
  "| 12.21 | 8 | 4：jzjf-131467 解决QR识别问题 |",
  "| | | 4： |",
  "",
  "表格之后的说明段落。",
  "",
].join("\n");

const work = join(tmpdir(), `qn-worklog-${Date.now()}`);
const vault = join(work, "vault-worklog").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, "工作文件", "工作记录"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, WORKLOG_REL), INITIAL_NOTE, "utf8");
writeFileSync(join(vault, "其他笔记.md"), "# 其他笔记\n\n内容。\n", "utf8");

const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
for (const name of existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : []) {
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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const waitFor = async (ws, expr, timeoutMs, pollMs = 200) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
};
process.on("exit", cleanup);

const setField = async (selector, value) =>
  evaluate(
    ws,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );

const setItemField = async (index, field, value) =>
  evaluate(
    ws,
    `(() => {
      const item = document.querySelectorAll('.wl-editor-item')[${index}];
      if (!item) return false;
      const el = item.querySelector(${JSON.stringify(field)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );

const dayLabels = () =>
  evaluate(ws, `[...document.querySelectorAll('.wl-day .wl-day-label')].map((n) => n.textContent)`);

const readWorklog = () => readFileSync(join(vault, WORKLOG_REL), "utf8");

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
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch {}
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "应用启动并打开测试仓库");

  // 派发真实快捷键事件（与全局 keydown 监听同一通道；headless 下 CDP 按键常丢焦点）
  await evaluate(
    ws,
    `(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'w', code: 'KeyW', ctrlKey: true, altKey: true, bubbles: true, cancelable: true,
      }));
      return true;
    })()`,
  );
  const opened = await waitFor(ws, `!!document.querySelector('.wl-page')`, 6000);
  if (!opened) {
    console.log(
      "  [debug] after hotkey:",
      await evaluate(
        ws,
        `JSON.stringify({
          wl: !!document.querySelector('.wl-page'),
          cls: document.querySelector('.app')?.className,
          body: document.body.innerText.slice(0, 200),
        })`,
      ),
    );
  }
  check(!!opened, "Ctrl+Alt+W 打开工时记录整页");
  const loaded = await waitFor(ws, `document.querySelectorAll('.wl-day').length === 4`, 6000);
  check(!!loaded, "工时记录笔记加载完成（4 天）");
  check(
    await evaluate(
      ws,
      `(() => {
        const sub = document.querySelector('.wl-page .cm-subtitle')?.textContent ?? '';
        const stats = [...document.querySelectorAll('.wl-page .cm-head-stats b')].map((n) => n.textContent);
        return document.querySelector('.wl-page .cm-title')?.textContent === '工时记录'
          && sub.includes(${JSON.stringify(WORKLOG_REL)})
          && stats[0] === '4' && stats[1] === '22';
      })()`,
    ),
    "页头标题/自动发现的笔记路径/统计（4 天 · 22 小时）正确",
    await evaluate(ws, `JSON.stringify({sub: document.querySelector('.wl-page .cm-subtitle')?.textContent, stats: [...document.querySelectorAll('.wl-page .cm-head-stats b')].map(n=>n.textContent)})`),
  );

  // ---- 列表：最新在前 + 分组 + 内容 ----
  check(JSON.stringify(await dayLabels()) === JSON.stringify(["12.21", "12.10", "12.9", "12.8"]), "默认最新在前，4 天按日期倒序", JSON.stringify(await dayLabels()));
  const firstCard = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.21');
        return JSON.stringify({
          week: card?.querySelector('.wl-day-week')?.textContent ?? '',
          hours: card?.querySelector('.wl-day-hours')?.textContent ?? '',
          items: card?.querySelectorAll('.wl-item').length ?? 0,
          itemHours: [...(card?.querySelectorAll('.wl-item-hours') ?? [])].map((n) => n.textContent),
          text: card?.querySelector('.wl-day-items')?.textContent ?? '',
        });
      })()`,
    ),
  );
  check(firstCard.week.includes("周一") && firstCard.hours === "8h" && firstCard.items === 2, "12.21 卡片：周一 / 8h / 2 条", JSON.stringify(firstCard));
  check(firstCard.text.includes("jzjf-131467 解决QR识别问题"), "12.21 条目内容展示", JSON.stringify(firstCard));
  check(JSON.stringify(firstCard.itemHours) === JSON.stringify(["4h", "4h"]), "12.21 条目工时胶囊 4h/4h", JSON.stringify(firstCard.itemHours));
  const card1010 = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.10');
        const firstText = card?.querySelector('.wl-item-text');
        return JSON.stringify({
          items: card?.querySelectorAll('.wl-item').length ?? 0,
          hours: [...(card?.querySelectorAll('.wl-item-hours') ?? [])].map((n) => n.textContent),
          text: firstText?.textContent ?? '',
          breaks: firstText?.querySelectorAll('br').length ?? 0,
        });
      })()`,
    ),
  );
  check(
    card1010.items === 3 &&
      JSON.stringify(card1010.hours) === JSON.stringify(["4h", "2h", "2h"]) &&
      card1010.text.includes("国寿：") &&
      card1010.text.includes("熟悉开发环境") &&
      card1010.breaks >= 2,
    "12.10 三条条目工时 4h/2h/2h，多行内容按 <br> 断行显示",
    JSON.stringify(card1010),
  );
  check(
    await evaluate(
      ws,
      `(() => {
        const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.8');
        return !!card && card.querySelector('.wl-day-hours')?.textContent === '—'
          && (card.querySelector('.wl-day-noitems')?.textContent ?? '').includes('无内容');
      })()`,
    ),
    "12.8 空白天：工时「—」+ 无内容占位",
  );

  // ---- 搜索 ----
  await setField(".wl-page .cm-search", "map");
  await sleep(350);
  check(JSON.stringify(await dayLabels()) === JSON.stringify(["12.10"]), "搜索 map 只保留 12.10", JSON.stringify(await dayLabels()));
  check(
    await evaluate(ws, `(document.querySelector('.wl-page .cm-scan-meta')?.textContent ?? '').includes('1 / 4 天')`),
    "搜索后计数 1 / 4 天",
  );
  await setField(".wl-page .cm-search", "");
  await sleep(300);
  check((await dayLabels()).length === 4, "清空搜索恢复 4 天");

  // ---- 排序 ----
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-tool-btn')].find((b) => b.textContent.includes('排序')))?.click(); true`,
  );
  await sleep(250);
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-pop-item')].find((b) => b.textContent.includes('最早在前')))?.click(); true`,
  );
  await sleep(350);
  check(JSON.stringify(await dayLabels()) === JSON.stringify(["12.8", "12.9", "12.10", "12.21"]), "切换「最早在前」按日期正序", JSON.stringify(await dayLabels()));
  // 切回最新在前
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-tool-btn')].find((b) => b.textContent.includes('排序')))?.click(); true`,
  );
  await sleep(250);
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-pop-item')].find((b) => b.textContent.includes('最新在前')))?.click(); true`,
  );
  await sleep(350);

  // ---- 新增 12.22 ----
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-btn')].find((b) => b.textContent.includes('新增工时')))?.click(); true`,
  );
  await sleep(350);
  check(await evaluate(ws, `!!document.querySelector('.wl-editor-dialog')`), "点「新增工时」打开编辑弹窗");
  const prefillDate = await evaluate(ws, `document.querySelector('#wl-date')?.value ?? ''`);
  check(/^\d{1,2}\.\d{1,2}$/.test(prefillDate), "新增弹窗日期默认今天（M.D）", prefillDate);
  await setField("#wl-date", "12.22");
  await setField("#wl-hours", "8");
  await setItemField(0, ".wl-item-hours-input", "4");
  await setItemField(0, ".wl-item-textarea", "新任务A\n第二行");
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-editor-dialog .cm-btn')].find((b) => b.textContent.includes('添加条目')))?.click(); true`,
  );
  await sleep(250);
  check(await evaluate(ws, `document.querySelectorAll('.wl-editor-item').length === 2`), "添加条目后出现 2 行条目输入");
  await setItemField(1, ".wl-item-hours-input", "4");
  await setItemField(1, ".wl-item-textarea", "新任务B");
  await evaluate(ws, `document.querySelector('.wl-editor-dialog .btn-primary')?.click(); true`);
  const savedNew = await waitFor(
    ws,
    `!document.querySelector('.wl-editor-dialog') && [...document.querySelectorAll('.wl-day .wl-day-label')].some((n) => n.textContent === '12.22')`,
    6000,
  );
  check(!!savedNew, "保存后弹窗关闭且列表出现 12.22");
  const newCard = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.22');
        const texts = [...(card?.querySelectorAll('.wl-item-text') ?? [])];
        return JSON.stringify({
          hours: card?.querySelector('.wl-day-hours')?.textContent ?? '',
          itemHours: [...(card?.querySelectorAll('.wl-item-hours') ?? [])].map((n) => n.textContent),
          firstText: texts[0]?.textContent ?? '',
          firstBreaks: texts[0]?.querySelectorAll('br').length ?? 0,
          secondText: texts[1]?.textContent ?? '',
        });
      })()`,
    ),
  );
  check(
    newCard.hours === "8h" &&
      JSON.stringify(newCard.itemHours) === JSON.stringify(["4h", "4h"]) &&
      newCard.firstText.includes("新任务A") &&
      newCard.firstText.includes("第二行") &&
      newCard.firstBreaks === 1 &&
      newCard.secondText.includes("新任务B"),
    "新增 12.22 在列表中正确显示（两条条目 + 多行内容）",
    JSON.stringify(newCard),
  );
  const afterAdd = readWorklog();
  check(/\|\s*12\.22\s*\|\s*8\s*\|\s*4：新任务A<br>第二行\s*\|/.test(afterAdd), "写回笔记：12.22 首行 4：新任务A<br>第二行", afterAdd.slice(-600));
  check(/\|\s*\|\s*\|\s*4：新任务B\s*\|/.test(afterAdd), "写回笔记：12.22 次行 4：新任务B", afterAdd.slice(-400));
  check(afterAdd.startsWith("# 工时记录\n\n#待整理\n"), "表外标题与标签原样保留");
  check(afterAdd.includes("表格之后的说明段落。"), "表后说明段落原样保留");

  // ---- 编辑 12.9 ----
  await evaluate(
    ws,
    `(() => {
      const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.9');
      [...(card?.querySelectorAll('.cm-row-quick') ?? [])].find((b) => b.textContent.trim() === '编辑')?.click();
      return true;
    })()`,
  );
  await sleep(350);
  const editPrefill = JSON.parse(
    await evaluate(
      ws,
      `JSON.stringify({
        open: !!document.querySelector('.wl-editor-dialog'),
        date: document.querySelector('#wl-date')?.value ?? '',
        hours: document.querySelector('#wl-hours')?.value ?? '',
        content: document.querySelector('.wl-item-textarea')?.value ?? '',
      })`,
    ),
  );
  check(
    editPrefill.open && editPrefill.date === "12.9" && editPrefill.hours === "6" && editPrefill.content === "编写方案",
    "编辑 12.9：弹窗预填日期/工时/内容",
    JSON.stringify(editPrefill),
  );
  await setField("#wl-hours", "7");
  await setItemField(0, ".wl-item-hours-input", "7");
  await setItemField(0, ".wl-item-textarea", "编写方案（改）");
  await evaluate(ws, `document.querySelector('.wl-editor-dialog .btn-primary')?.click(); true`);
  const savedEdit = await waitFor(
    ws,
    `!document.querySelector('.wl-editor-dialog') && (() => {
      const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.9');
      return card?.querySelector('.wl-day-hours')?.textContent === '7h' && (card?.textContent ?? '').includes('编写方案（改）');
    })()`,
    6000,
  );
  check(!!savedEdit, "编辑 12.9 后界面更新（7h + 新内容）");
  const afterEdit = readWorklog();
  check(/\|\s*12\.9\s*\|\s*7\s*\|\s*7：编写方案（改）\s*\|/.test(afterEdit), "编辑结果写回笔记（7：编写方案（改））", afterEdit.slice(0, 500));

  // ---- 详情抽屉 ----
  await evaluate(
    ws,
    `(() => {
      const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.10');
      card?.querySelector('.wl-day-main')?.click();
      return true;
    })()`,
  );
  const drawerOpen = await waitFor(ws, `!!document.querySelector('.wl-drawer')`, 3000);
  check(!!drawerOpen, "点击日期卡片打开详情抽屉");
  const drawerInfo = JSON.parse(
    await evaluate(
      ws,
      `JSON.stringify({
        title: document.querySelector('.wl-drawer .cm-drawer-title')?.textContent ?? '',
        items: document.querySelectorAll('.wl-drawer .wl-drawer-item').length,
        text: document.querySelector('.wl-drawer .cm-drawer-body')?.textContent ?? '',
      })`,
    ),
  );
  check(
    drawerInfo.title.includes("12.10") && drawerInfo.items === 3 && drawerInfo.text.includes("熟悉开发环境") && drawerInfo.text.includes("jzjf-130368"),
    "抽屉显示 12.10 全部 3 条完整内容",
    JSON.stringify(drawerInfo),
  );
  await evaluate(ws, `document.querySelector('.wl-drawer .cm-drawer-head .cm-icon-btn')?.click(); true`);
  await sleep(300);
  check(await evaluate(ws, `!document.querySelector('.wl-drawer')`), "关闭抽屉");

  // ---- 两步确认删除 12.8 ----
  await evaluate(
    ws,
    `(() => {
      const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.8');
      card?.querySelector('.cm-row-more')?.click();
      return true;
    })()`,
  );
  await sleep(250);
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-pop-item')].find((b) => b.textContent.trim() === '删除'))?.click(); true`,
  );
  await sleep(250);
  const confirmText = await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-pop-item')].find((b) => b.textContent.includes('确认删除')))?.textContent ?? ''`,
  );
  check(confirmText.includes("确认删除"), "删除需二次确认（按钮变「确认删除？」）", confirmText);
  await evaluate(
    ws,
    `([...document.querySelectorAll('.wl-page .cm-pop-item')].find((b) => b.textContent.includes('确认删除')))?.click(); true`,
  );
  const deleted = await waitFor(
    ws,
    `![...document.querySelectorAll('.wl-day .wl-day-label')].some((n) => n.textContent === '12.8')`,
    5000,
  );
  check(!!deleted, "确认后列表移除 12.8");
  const afterDelete = readWorklog();
  check(!/\|\s*12\.8\s*\|/.test(afterDelete), "12.8 从笔记表格中删除");
  check(afterDelete.includes("表格之后的说明段落。"), "删除后表后段落仍保留");

  // ---- 定位：关闭整页并在编辑器打开笔记对应行 ----
  await evaluate(
    ws,
    `(() => {
      const card = [...document.querySelectorAll('.wl-day')].find((n) => n.querySelector('.wl-day-label')?.textContent === '12.10');
      [...(card?.querySelectorAll('.cm-row-quick') ?? [])].find((b) => b.textContent.trim() === '定位')?.click();
      return true;
    })()`,
  );
  const jumped = await waitFor(
    ws,
    `!document.querySelector('.wl-page') && !!window.__qnView && window.__qnView.state.doc.toString().includes("4：国寿")`,
    8000,
  );
  check(!!jumped, "点「定位」关闭整页并在编辑器打开工时记录笔记");
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    for (const name of readdirSync(appConfigDir)) {
      if (name.startsWith("sync-state") && !readdirSync(backupDir).includes(name)) {
        rmSync(join(appConfigDir, name), { force: true });
      }
    }
    for (const name of readdirSync(backupDir)) {
      copyFileSync(join(backupDir, name), join(appConfigDir, name));
    }
  } catch {}
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
}

console.log(failures === 0 ? "\n工时记录页面验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
