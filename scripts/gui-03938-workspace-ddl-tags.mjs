// 0.39.38 批测（隔离实例 + 临时仓库，自起 gui-test 形态）：
// 需求①「右键工作区页面…比如清空工作区」：编辑器空白右键 → 应用菜单（粘贴/全选/
//   关闭当前标签/清空工作区），工作文件面板空白右键 → 清空工作文件；
// 需求②「右键标签头添加复制文件名/绝对/相对/在资源管理器中打开」；
// 需求③「DDL 弹窗要支持编辑标签」：标签 chip/✎ → 输入 → 保存写回 @tags 行；
// 需求④「ddl 默认显示当前文件标签对应下的 ddl」+ 多份同步修复：保存按 occurrence
//   精确落盘（切到海亮版编辑不会改到中粮版）。
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9498";
const root = process.cwd();
const exe = join(root, "src-tauri", "target", "release", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先 npm run tauri build -- --no-bundle）");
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
  const r = await cdp(ws, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ws, expression, timeoutMs, pollMs = 250) => {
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

const work = join(tmpdir(), `qn-03938-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });

const NOTE = "测试笔记.md";
writeFileSync(
  join(vault, NOTE),
  [
    "# 测试笔记",
    "🌤️ 晴",
    "#中粮",
    "",
    "正文：ids_check_point 是检查点表，ids_check_plan 是计划表。",
    "",
    "留一行空白右键用。",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, ".quicknote", "数据库表DDL.md"),
  [
    "# 数据库表 DDL",
    "",
    "```sql",
    "-- @tags: 海亮",
    "-- @time: 2026-11-20 10:00",
    "CREATE TABLE ids_check_point (",
    "  point_id bigint NOT NULL,",
    "  point_code varchar(50) NULL,",
    "  CONSTRAINT ids_check_point_pkey PRIMARY KEY (point_id)",
    ");",
    "",
    "-- @tags: 中粮",
    "-- @time: 2026-11-21 10:00",
    "CREATE TABLE ids_check_point (",
    "  point_id bigint NOT NULL,",
    "  point_code varchar(50) NULL,",
    "  tenant_id int8 NOT NULL,",
    "  CONSTRAINT ids_check_point_pkey PRIMARY KEY (point_id)",
    ");",
    "",
    "-- @tags: 中粮",
    "CREATE TABLE ids_check_plan (",
    "  plan_id bigint NOT NULL",
    ");",
    "```",
    "",
  ].join("\n"),
  "utf8",
);

const child = spawn(exe, [vault], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  },
  stdio: "ignore",
  detached: false,
});

let ws = null;
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    await sleep(400);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const list = await res.json();
      // WebView2 的 `--remote-debugging-port` 也会暴露权限提示等 edge:// 页
      // （0.39.38 冒烟实测：第一个 page 是 edge://permission-request-dialog/，
      // 连错目标后 evaluate 全在对话框上下文里跑、脚本挂死）。只认应用页面。
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target =
        pages.find((t) => String(t.url).includes("tauri.localhost")) ??
        pages.find((t) => /quick\s*note/i.test(String(t.title))) ??
        pages[0] ??
        null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现（WebView2 端口未开）");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp(ws, "Runtime.enable");

  const treeReady = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some(r => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!treeReady, "应用启动并列出测试笔记");
  if (!treeReady) throw new Error("文件树未就绪");

  // 打开笔记
  await evaluate(
    ws,
    `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记')); row?.click(); return !!row; })()`,
  );
  const opened = await waitFor(
    ws,
    `!!(document.querySelectorAll('.cm-line').length > 3 && document.querySelector('.tabbar .tab'))`,
    20000,
  );
  check(!!opened, "点击树条目打开笔记（标签出现）");
  await sleep(800); // 等 DDL 库加载/装饰稳定

  // ---------- 需求④：悬停表名，默认选中当前文档标签对应的条目 ----------
  const rect = await evaluate(
    ws,
    `(() => {
      const content = document.querySelector('.cm-content');
      if (!content) return null;
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const idx = node.textContent.indexOf('ids_check_point');
        if (idx < 0) continue;
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + 'ids_check_point'.length);
        const r = range.getBoundingClientRect();
        if (r.width < 10) continue;
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      return null;
    })()`,
  );
  check(!!rect, "定位到正文里的表名坐标");
  if (!rect) throw new Error("找不到表名文本");

  // 真实鼠标先移开再移入（同坐标不触发 mousemove 的路径）
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
  await sleep(120);
  await cdp(ws, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: rect.x,
    y: rect.y,
    buttons: 0,
  });
  const tipShown = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip')`, 6000);
  check(!!tipShown, "悬停弹出 DDL 弹窗");
  const defaultLabel = await evaluate(
    ws,
    `document.querySelector('.qn-ddl-tip-project-label')?.textContent ?? document.querySelector('.qn-ddl-tip-tagchip')?.textContent ?? ''`,
  );
  check(defaultLabel.includes("中粮"), `默认条目按当前文件标签（#中粮）选中`, `实际="${defaultLabel}"`);

  // ---------- 需求③：编辑标签并保存 ----------
  const editBtn = await evaluate(
    ws,
    `(() => { const el = document.querySelector('.qn-ddl-tip-tagedit'); el?.click(); return !!el; })()`,
  );
  check(!!editBtn, "多条目弹窗有 ✎ 编辑标签钮");
  const editorShown = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip-tagedit-input')`, 3000);
  check(!!editorShown, "点击后出现标签输入框");
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.qn-ddl-tip-tagedit-input');
      if (!input) return false;
      input.value = '中粮 新标签';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(300);
  const labelAfter = await evaluate(
    ws,
    `document.querySelector('.qn-ddl-tip-project-label')?.textContent ?? ''`,
  );
  check(labelAfter.includes("中粮") && labelAfter.includes("新标签"), "标签草稿生效（下拉文案更新）", `实际="${labelAfter}"`);

  // 保存（真实点击保存钮）
  const saved = await evaluate(
    ws,
    `(() => { const btn = document.querySelector('.qn-ddl-tip-save'); btn?.click(); return !!btn; })()`,
  );
  check(!!saved, "点击保存");
  const saveMsg = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.qn-ddl-tip-message'); return m && m.textContent ? m.textContent : false; })()`,
    15000,
  );
  check(!!saveMsg && String(saveMsg).includes("已保存"), "保存成功提示", `实际="${saveMsg}"`);

  const ddlPath = join(vault, ".quicknote", "数据库表DDL.md");
  let ddlText = readFileSync(ddlPath, "utf8");
  check(ddlText.includes("-- @tags: 中粮, 新标签"), "@tags 写入库笔记（中粮 → 中粮, 新标签）", "");
  check(ddlText.includes("-- @tags: 海亮"), "海亮条目标签未被误改", "");

  // ---------- 需求④进阶：切到海亮版编辑，保存不能改到中粮版 ----------
  await evaluate(ws, `document.querySelector('.qn-ddl-tip-project-btn')?.click()`);
  await sleep(200);
  const picked = await evaluate(
    ws,
    `(() => { const item = [...document.querySelectorAll('.qn-ddl-tip-project-item')].find(b => b.textContent.includes('海亮')); item?.click(); return !!item; })()`,
  );
  check(!!picked, "下拉切到海亮版");
  await sleep(300);
  const taHasTenant = await evaluate(
    ws,
    `(() => { const ta = document.querySelector('.qn-ddl-tip-input'); return ta ? ta.value.includes('tenant_id') : null; })()`,
  );
  check(taHasTenant === false, "海亮版正文不含 tenant_id（切换显示正确）", `实际=${taHasTenant}`);

  await evaluate(
    ws,
    `(() => {
      const ta = document.querySelector('.qn-ddl-tip-input');
      if (!ta) return false;
      // 改**语句体内**的列定义（submit 只保留 parse 出的语句体——写在 CREATE
      // 之前的注释会被丢弃，0.34.2 起的既有语义）
      ta.value = ta.value.replace('point_code varchar(50) NULL,', 'point_code varchar(60) NULL, /* 海亮版编辑 */');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.qn-ddl-tip-save')?.click();
      return true;
    })()`,
  );
  const saved2 = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.qn-ddl-tip-message'); return m && /已保存|没有变化/.test(m.textContent) ? m.textContent : false; })()`,
    15000,
  );
  check(!!saved2 && String(saved2).includes("已保存"), "海亮版保存成功", `实际="${saved2}"`);
  await sleep(400);
  ddlText = readFileSync(ddlPath, "utf8");
  check(ddlText.includes("海亮版编辑"), "海亮条目被编辑（occurrence 精确落盘）", "");
  // 中粮版不应带上「-- 海亮版编辑」；且中粮版仍保留 tenant_id
  const sections = ddlText.split("-- @tags:");
  const zhongliang = sections.find((s) => s.trimStart().startsWith("中粮"));
  check(!!zhongliang && !zhongliang.includes("海亮版编辑"), "中粮条目未被误改（多份同名不再永远改最后一份）", "");
  check(!!zhongliang && zhongliang.includes("tenant_id"), "中粮条目内容完整（tenant_id 保留）", "");

  // 收起弹窗（点编辑器空白处）
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 400, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 400, button: "left", clickCount: 1 });
  await sleep(300);

  // ---------- 需求③（单条目）：chip 直接点开编辑 + 保存 ----------
  const planRect = await evaluate(
    ws,
    `(() => {
      const content = document.querySelector('.cm-content');
      if (!content) return null;
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const idx = node.textContent.indexOf('ids_check_plan');
        if (idx < 0) continue;
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + 'ids_check_plan'.length);
        const r = range.getBoundingClientRect();
        if (r.width < 10) continue;
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      return null;
    })()`,
  );
  check(!!planRect, "定位到单条目表名坐标");
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 });
  await sleep(150);
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: planRect.x, y: planRect.y, buttons: 0 });
  const planTip = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip')`, 6000);
  check(!!planTip, "悬停单条目表弹出弹窗");
  const chipBefore = await evaluate(
    ws,
    `(() => { const chip = document.querySelector('.qn-ddl-tip-tagchip.is-editable'); const label = chip?.textContent ?? ''; chip?.click(); return label; })()`,
  );
  check(String(chipBefore).includes("中粮"), "单条目 chip 显示标签且可点击编辑", `实际="${chipBefore}"`);
  const planEditor = await waitFor(ws, `!!document.querySelector('.qn-ddl-tip-tagedit-input')`, 3000);
  check(!!planEditor, "chip 点击后出现标签输入框");
  await evaluate(
    ws,
    `(() => {
      const input = document.querySelector('.qn-ddl-tip-tagedit-input');
      if (!input) return false;
      input.value = '中粮 计划';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(250);
  const chipAfter = await evaluate(ws, `document.querySelector('.qn-ddl-tip-tagchip')?.textContent ?? ''`);
  check(String(chipAfter).includes("计划"), "单条目标签草稿生效（chip 文案更新）", `实际="${chipAfter}"`);
  await evaluate(ws, `document.querySelector('.qn-ddl-tip-save')?.click()`);
  const planMsg = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.qn-ddl-tip-message'); return m && /已保存|没有变化/.test(m.textContent) ? m.textContent : false; })()`,
    15000,
  );
  check(!!planMsg && String(planMsg).includes("已保存"), "单条目保存成功", `实际="${planMsg}"`);
  await sleep(400);
  const ddlText2 = readFileSync(ddlPath, "utf8");
  check(ddlText2.includes("-- @tags: 中粮, 计划"), "单条目 @tags 写回（中粮 → 中粮, 计划）", "");
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 420 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 420, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 420, button: "left", clickCount: 1 });
  await sleep(300);

  // ---------- 需求②：标签头右键菜单四项 ----------
  await sleep(400);
  await evaluate(
    ws,
    `(() => {
      const tab = [...document.querySelectorAll('.tabbar .tab')].find(t => t.textContent.includes('测试笔记'));
      if (!tab) return false;
      const r = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) }));
      return true;
    })()`,
  );
  const tabMenuText = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.context-menu'); return m && m.textContent ? m.textContent : false; })()`,
    3000,
  );
  check(!!tabMenuText, "标签头右键出菜单");
  check(
    !!tabMenuText &&
      // 0.39.54 起菜单文案统一为「复制仓库相对路径」（原「复制相对路径」）
      ["复制文件名", "复制绝对路径", "复制仓库相对路径", "在资源管理器中显示"].every((t) => String(tabMenuText).includes(t)),
    "菜单含复制文件名/绝对/相对/资源管理器四项",
    `实际="${tabMenuText}"`,
  );
  const copied = await evaluate(
    ws,
    `(async () => {
      const btn = [...document.querySelectorAll('.context-menu button')].find(b => b.textContent.trim() === '复制文件名');
      btn?.click();
      await new Promise(r => setTimeout(r, 300));
      // clipboard.readText 在 WebView2 会弹权限提示（并挂住脚本）——改断言状态栏
      // 回执（writeText 失败会走 setError，状态栏文案可区分）
      return document.querySelector('.statusbar')?.textContent ?? '';
    })()`,
  );
  check(String(copied).includes(`已复制文件名：${NOTE}`), "复制文件名动作回执", `实际="${copied}"`);

  // ---------- 需求①：编辑器空白右键 → 清空工作区 ----------
  await sleep(300);
  await evaluate(
    ws,
    `(() => {
      const line = [...document.querySelectorAll('.cm-line')].find(l => l.textContent.trim() === '' && l.getBoundingClientRect().height > 0);
      const target = line ?? document.querySelector('.cm-line');
      const r = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 40), clientY: Math.round(r.top + r.height / 2) }));
      return true;
    })()`,
  );
  const wsMenu = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.context-menu'); return m && m.textContent ? m.textContent : false; })()`,
    3000,
  );
  check(!!wsMenu, "编辑器空白右键出应用菜单");
  check(
    !!wsMenu && ["粘贴", "全选", "关闭当前标签", "清空工作区"].every((t) => String(wsMenu).includes(t)),
    "菜单含 粘贴/全选/关闭当前标签/清空工作区",
    `实际="${wsMenu}"`,
  );
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.context-menu button')].find(b => b.textContent.trim() === '清空工作区');
      btn?.click();
      return !!btn;
    })()`,
  );
  const cleared = await waitFor(ws, `document.querySelectorAll('.tabbar .tab').length === 0`, 6000);
  check(!!cleared, "清空工作区后标签栏清空");
  const emptyShown = await waitFor(ws, `!!document.querySelector('.editor-empty, .editor-empty-inner')`, 4000);
  check(!!emptyShown, "回到欢迎层（工作区已空）");

  // ---------- 需求①（工作文件面板）：右键空白 → 清空工作文件 ----------
  await evaluate(
    ws,
    `(() => { const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记')); row?.click(); return !!row; })()`,
  );
  await waitFor(ws, `document.querySelector('.tabbar .tab')`, 8000);
  // 先加入工作文件（树条目右键）
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-item.tree-file')].find(r => r.textContent.includes('测试笔记'));
      if (!row) return false;
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + r.height / 2) }));
      return true;
    })()`,
  );
  await waitFor(ws, `document.querySelector('.context-menu')`, 3000);
  const addedToWorking = await evaluate(
    ws,
    `(() => {
      // 0.39.44 起菜单项带省略号（「添加到工作文件…」——点击可能打开分类选择器），
      // 精确等值匹配已失效；按前缀匹配。
      const btn = [...document.querySelectorAll('.context-menu button')].find(b => (b.textContent ?? '').trim().startsWith('添加到工作文件'));
      btn?.click();
      return !!btn;
    })()`,
  );
  check(!!addedToWorking, "树条目菜单「添加到工作文件」");
  await sleep(200);
  // 切到工作文件视图（IDEA 图标条：点未激活图标展开）
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.side-strip-left .left-view-tab')].find(b => b.textContent.includes('工作文件'));
      if (!btn) return false;
      if (btn.getAttribute('aria-selected') !== 'true' || document.querySelector('.body.left-collapsed')) btn.click();
      return true;
    })()`,
  );
  const workingListed = await waitFor(
    ws,
    `!!document.querySelector('.tree.is-filtered .tree-item.tree-file')`,
    4000,
  );
  check(!!workingListed, "工作文件视图列出已加入的文件");
  // 面板空白右键
  await evaluate(
    ws,
    `(() => {
      const panel = document.querySelector('.tree.is-filtered');
      if (!panel) return false;
      const r = panel.getBoundingClientRect();
      panel.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 30), clientY: Math.round(r.top + r.height - 10) }));
      return true;
    })()`,
  );
  const blankMenu = await waitFor(
    ws,
    `(() => { const m = document.querySelector('.context-menu'); return m && m.textContent ? m.textContent : false; })()`,
    3000,
  );
  check(!!blankMenu && String(blankMenu).includes("清空工作文件"), "工作文件面板空白右键出「清空工作文件」", `实际="${blankMenu}"`);
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.context-menu button')].find(b => b.textContent.includes('清空工作文件'));
      btn?.click();
      return !!btn;
    })()`,
  );
  const workingCleared = await waitFor(
    ws,
    `!!document.querySelector('.tree.is-filtered .tree-empty')`,
    4000,
  );
  check(!!workingCleared, "清空工作文件后列表回到空态");

  console.log(failures === 0 ? "\n全部通过 ✓" : `\n失败 ${failures} 条 ✗`);
} catch (e) {
  console.error("批测中断：", e);
  failures = Math.max(failures, 1);
} finally {
  cleanup();
}
process.exit(failures === 0 ? 0 : 1);
