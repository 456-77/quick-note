// GUI 回归（0.40.12，12-23 反馈批）：
//
//  1) 设置迁移标记：全新 profile 首次启动也要落 openNoteModeMigrated 标记，
//     用户改「打开笔记时=替换当前标签」后重载不会被 migrateOpenNoteMode 翻回
//     newTab（12-23 「这个设置没有生效」）；
//  2) 替换模式同文件多标签：关闭标签后在顺序表里留旧路径 + replace 复用它 →
//     mergePaneItems 重复渲染同一标签（12-23 「同一个文件能够同时打开多个标签」）；
//  3) 欢迎页三个按钮背景统一透明（新建笔记/今日日记/全局搜索）+ 窄窗响应式
//     （按钮不再逐字竖排、键位提示不乱断行）；
//  4) 设置页输入框软件风格：AI 供应商卡片（名称/Base URL/API Key/附加请求头）
//     与数字输入框（轮换间隔/标签扫描行数/自动归档天数）统一 32px 圆角描边；
//  5) 目录（大纲）搜索：关键词过滤 + 命中高亮 + 计数 + 空态 + 清除/Esc + 点击跳转。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1223-feedback.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9560");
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

const OUTLINE_NOTE = "目录测试.md";
const OUTLINE_CONTENT = [
  "# 总览",
  "",
  "开场段落。",
  "",
  "## 配置管理",
  "",
  "配置管理说明。",
  "",
  "## 配置说明",
  "",
  "配置说明正文。",
  "",
  "### 安全配置",
  "",
  "安全配置正文。",
  "",
  "## 常见问题",
  "",
  "常见问题正文。",
  "",
].join("\n");

const work = join(tmpdir(), `qn-1223-${Date.now()}`);
const vault = join(work, "vault-1223").replaceAll("\\", "/");
const udf = join(work, "udf");
mkdirSync(join(vault, "工作文件", "国寿"), { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(join(vault, OUTLINE_NOTE), OUTLINE_CONTENT, "utf8");
writeFileSync(join(vault, "其他笔记.md"), "# 其他笔记\n\n内容。\n", "utf8");
for (const n of ["国寿移动端接口白名单实例文档", "国寿移动端接口白名单实践", "国寿移动端接口白名单说明"]) {
  writeFileSync(join(vault, "工作文件", "国寿", n + ".md"), `# ${n}\n\n内容 ${n}\n`, "utf8");
}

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
  for (const name of backupNames) {
    try {
      copyFileSync(join(backupDir, name), join(appConfigDir, name));
    } catch {}
  }
};
process.on("exit", cleanup);

const connect = async () => {
  for (let i = 0; i < 100; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      const target = pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
      if (target) {
        if (ws) {
          try {
            ws.close();
          } catch {}
          ws = null;
        }
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener("open", resolve, { once: true });
          ws.addEventListener("error", reject, { once: true });
        });
        await cdp(ws, "Runtime.enable");
        return ws;
      }
    } catch {}
    await sleep(400);
  }
  throw new Error("CDP 页面未出现");
};

const setValue = (selector, value) =>
  `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`;

const clickTreeFile = async (titlePrefix) => {
  const ok = await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-file')].find(e => e.title.startsWith(${JSON.stringify(titlePrefix)}));
      if (!row) return false;
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: r.left + 10, clientY: r.top + 5 }));
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 10, clientY: r.top + 5 }));
      return true;
    })()`,
  );
  await sleep(450);
  return ok;
};

const tabTitles = () =>
  evaluate(
    ws,
    `[...document.querySelectorAll('.editor-pane-col .tab')].map(e => (e.getAttribute('title') || e.textContent || '').trim())`,
  );

const closeActiveTab = async () => {
  const done = await evaluate(
    ws,
    `(() => {
      const b = document.querySelector('.editor-pane-col .tab.is-active .tab-close')
        || document.querySelector('.editor-pane-col .tab .tab-close');
      if (!b) return false;
      b.click();
      return true;
    })()`,
  );
  await sleep(450);
  return done;
};

try {
  await connect();
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const ready = await waitFor(ws, `document.querySelectorAll('.tree-file').length >= 5`, 30000);
  check(!!ready, "应用启动并打开测试仓库");
  if (!ready) throw new Error("fixture 树未就绪");

  // ---------------------------------------------------------------- 1) 迁移标记
  const initFlag = await evaluate(
    ws,
    `localStorage.getItem('quicknote.settings.openNoteModeMigrated.v1')`,
  );
  check(initFlag === "1", "全新 profile 首次启动就落 openNoteModeMigrated 标记", String(initFlag));

  await evaluate(
    ws,
    `(() => {
      const k = 'quicknote.settings';
      const s = JSON.parse(localStorage.getItem(k) ?? '{}');
      s.openNoteMode = 'replace';
      localStorage.setItem(k, JSON.stringify(s));
      return true;
    })()`,
  );
  await evaluate(ws, `(() => { setTimeout(() => location.reload(), 50); return true; })()`);
  await sleep(1500);
  ws = await connect();
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const ready2 = await waitFor(ws, `document.querySelectorAll('.tree-file').length >= 5`, 30000);
  check(!!ready2, "重载后应用就绪");
  const modeAfter = await evaluate(
    ws,
    `JSON.parse(localStorage.getItem('quicknote.settings') ?? '{}').openNoteMode`,
  );
  check(modeAfter === "replace", "重载后「替换当前标签（Obsidian 式）」设置仍保留", String(modeAfter));

  // ---------------------------------------------------------------- 2) 多标签去重
  const A = "其他笔记.md";
  const B = "工作文件/国寿/国寿移动端接口白名单实例文档.md";
  const C = "工作文件/国寿/国寿移动端接口白名单实践.md";
  await clickTreeFile(A);
  check((await tabTitles()).length === 1, "replace：打开 A 后 1 个标签", JSON.stringify(await tabTitles()));
  await closeActiveTab();
  check((await tabTitles()).length === 0, "replace：关闭 A 后 0 个标签");
  await clickTreeFile(B);
  check((await tabTitles()).length === 1, "replace：打开 B 顶替 A（1 个标签）", JSON.stringify(await tabTitles()));
  await clickTreeFile(A);
  let tabs = await tabTitles();
  check(
    tabs.length === 1 && tabs[0] === A,
    "replace：再次打开刚关过的 A 仍只有 1 个标签（不再重复渲染）",
    JSON.stringify(tabs),
  );
  await closeActiveTab();
  await clickTreeFile(C);
  await clickTreeFile(A);
  tabs = await tabTitles();
  check(tabs.length === 1, "replace：第二轮 关闭→C→A 只有 1 个标签", JSON.stringify(tabs));
  await closeActiveTab();
  await clickTreeFile(C);
  await clickTreeFile(A);
  tabs = await tabTitles();
  check(tabs.length === 1 && tabs[0] === A, "replace：第三轮 循环仍只有 1 个标签", JSON.stringify(tabs));
  await closeActiveTab();

  // ---------------------------------------------------------------- 3) 欢迎页
  const welcome = await waitFor(ws, `!!document.querySelector('.editor-empty')`, 5000);
  check(!!welcome, "关空标签后显示欢迎页");
  const btnInfo = await evaluate(
    ws,
    `[...document.querySelectorAll('.editor-empty .editor-empty-actions .btn')].map(b => ({
      text: b.textContent.trim(),
      bg: getComputedStyle(b).backgroundColor,
      border: getComputedStyle(b).borderTopColor,
      whiteSpace: getComputedStyle(b).whiteSpace,
    }))`,
  );
  check(
    btnInfo.length === 3 &&
      btnInfo.map((b) => b.text).join(",") === "新建笔记,今日日记,全局搜索",
    "欢迎页三个快捷按钮齐全",
    JSON.stringify(btnInfo.map((b) => b.text)),
  );
  check(
    btnInfo.every((b) => b.bg === "rgba(0, 0, 0, 0)"),
    "三个按钮背景统一为透明（背景色一致）",
    JSON.stringify(btnInfo.map((b) => b.bg)),
  );
  check(
    btnInfo.every((b) => b.whiteSpace === "nowrap"),
    "按钮文字不折行（white-space: nowrap）",
    JSON.stringify(btnInfo.map((b) => b.whiteSpace)),
  );
  // 窄窗响应式
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 420,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(350);
  const narrow = await evaluate(
    ws,
    `(() => {
      const actions = document.querySelector('.editor-empty-actions');
      const btns = [...document.querySelectorAll('.editor-empty .editor-empty-actions .btn')];
      const keys = [...document.querySelectorAll('.editor-empty-keys span')];
      return {
        dir: getComputedStyle(actions).flexDirection,
        btnHeights: btns.map(b => Math.round(b.getBoundingClientRect().height)),
        btnClipped: btns.map(b => b.scrollWidth > b.clientWidth + 1),
        keyHeights: keys.map(k => Math.round(k.getBoundingClientRect().height)),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        actionsWidth: Math.round(actions.getBoundingClientRect().width),
      };
    })()`,
  );
  check(narrow.dir === "column", "窄窗（420px）按钮纵向铺开", narrow.dir);
  check(
    narrow.btnHeights.every((h) => h <= 44) && narrow.btnClipped.every((c) => !c),
    "窄窗按钮单行显示、不被压成逐字竖排",
    JSON.stringify(narrow),
  );
  check(
    narrow.keyHeights.every((h) => h <= 24),
    "窄窗键位提示折行后仍单行显示（不被竖着拆字）",
    JSON.stringify(narrow.keyHeights),
  );
  check(!narrow.overflowX, "窄窗欢迎页无横向溢出");
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(250);

  // ---------------------------------------------------------------- 4) 设置输入框
  const opened = await evaluate(
    ws,
    `(() => {
      const b = [...document.querySelectorAll('.icon-btn')].find(el => (el.getAttribute('title') || '').startsWith('设置'));
      if (!b) return false;
      b.click();
      return true;
    })()`,
  );
  check(opened, "点顶栏设置打开设置面板");
  await waitFor(ws, `!!document.querySelector('.settings-panel')`, 5000);
  await evaluate(
    ws,
    `(() => { [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('AI'))?.click(); return true; })()`,
  );
  await sleep(300);
  const hadProvider = await evaluate(ws, `document.querySelectorAll('.ai-provider-field input').length > 0`);
  if (!hadProvider) {
    await evaluate(
      ws,
      `(() => { [...document.querySelectorAll('.settings-panel button')].find(b => b.textContent.includes('新增供应商'))?.click(); return true; })()`,
    );
    await sleep(300);
  }
  const aiFields = await evaluate(
    ws,
    `(() => {
      const els = [...document.querySelectorAll('.ai-provider-field input, .ai-provider-field textarea')];
      return els.map(el => {
        const cs = getComputedStyle(el);
        return {
          tag: el.tagName,
          type: el.getAttribute('type') || '',
          h: Math.round(el.getBoundingClientRect().height),
          radius: cs.borderTopLeftRadius,
          border: cs.borderTopStyle,
          bg: cs.backgroundColor,
          padTop: cs.paddingTop,
        };
      });
    })()`,
  );
  check(aiFields.length >= 4, "AI 供应商卡片字段齐全（名称/Base URL/API Key/附加请求头）", String(aiFields.length));
  const inputsOnly = aiFields.filter((f) => f.tag === "INPUT");
  const ta = aiFields.find((f) => f.tag === "TEXTAREA");
  check(
    inputsOnly.length >= 3 &&
      inputsOnly.every((f) => f.h === 32 && f.radius === "8px" && f.border === "solid" && f.bg !== "rgba(0, 0, 0, 0)"),
    "AI 供应商输入框统一软件风格（32px/圆角 8px/描边/表面底色）",
    JSON.stringify(inputsOnly),
  );
  check(
    !!ta && ta.radius === "8px" && ta.border === "solid" && ta.padTop === "7px",
    "AI 附加请求头 textarea 同款软件风格",
    JSON.stringify(ta),
  );
  // 0.40.13（14:00 需求）：API Key 明文/隐藏切换眼睛图标
  const keyBefore = await evaluate(
    ws,
    `(() => {
      const field = [...document.querySelectorAll('.ai-provider-field')].find(f => (f.querySelector('span')?.textContent || '').trim() === 'API Key');
      const input = field?.querySelector('input');
      const btn = field?.querySelector('.ai-key-eye');
      if (!input || !btn) return null;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'sk-test-123456');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { type: input.type, title: btn.title, aria: btn.getAttribute('aria-label') };
    })()`,
  );
  check(
    !!keyBefore && keyBefore.type === "password" && (keyBefore.title || "").includes("显示明文"),
    "API Key 默认密文显示并带明文切换图标",
    JSON.stringify(keyBefore),
  );
  await evaluate(ws, `document.querySelector('.ai-key-eye')?.click(); true`);
  await sleep(180);
  const keyShown = await evaluate(
    ws,
    `(() => {
      const field = [...document.querySelectorAll('.ai-provider-field')].find(f => (f.querySelector('span')?.textContent || '').trim() === 'API Key');
      const input = field?.querySelector('input');
      const btn = field?.querySelector('.ai-key-eye');
      return { type: input?.type, value: input?.value, title: btn?.title, pressed: btn?.getAttribute('aria-pressed') };
    })()`,
  );
  check(
    keyShown?.type === "text" && keyShown?.value === "sk-test-123456" && keyShown?.pressed === "true",
    "点眼睛图标切换为明文（可选中复制 API Key）",
    JSON.stringify(keyShown),
  );
  check(
    (keyShown?.title || "").includes("隐藏"),
    "明文态图标提示切换为「隐藏 API Key」",
    JSON.stringify(keyShown),
  );
  await evaluate(ws, `document.querySelector('.ai-key-eye')?.click(); true`);
  await sleep(180);
  const keyHidden = await evaluate(
    ws,
    `(() => {
      const field = [...document.querySelectorAll('.ai-provider-field')].find(f => (f.querySelector('span')?.textContent || '').trim() === 'API Key');
      const input = field?.querySelector('input');
      const btn = field?.querySelector('.ai-key-eye');
      return { type: input?.type, value: input?.value, pressed: btn?.getAttribute('aria-pressed') };
    })()`,
  );
  check(
    keyHidden?.type === "password" && keyHidden?.value === "sk-test-123456" && keyHidden?.pressed === "false",
    "再点一次隐藏回密文（API Key 值不丢）",
    JSON.stringify(keyHidden),
  );
  // 0.40.13（16:02 需求）：AI 设置「单轮工具调用上限」可自定义（0 = 不限制）
  const stepsInfo = await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.settings-row')].find(r => (r.querySelector('span')?.textContent || '').trim() === '单轮工具调用上限');
      const el = row?.querySelector('input[type="number"]');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { value: el.value, h: Math.round(el.getBoundingClientRect().height), radius: cs.borderTopLeftRadius, border: cs.borderTopStyle };
    })()`,
  );
  check(
    !!stepsInfo && stepsInfo.value === "0" && stepsInfo.h === 32 && stepsInfo.radius === "8px" && stepsInfo.border === "solid",
    "AI 设置新增「单轮工具调用上限」（默认 0 = 不限制，数字框软件风格）",
    JSON.stringify(stepsInfo),
  );
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.settings-row')].find(r => (r.querySelector('span')?.textContent || '').trim() === '单轮工具调用上限');
      const el = row?.querySelector('input[type="number"]');
      if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '50');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(200);
  const stepsSaved = await evaluate(
    ws,
    `JSON.parse(localStorage.getItem('quicknote.settings') ?? '{}').aiAgentMaxSteps`,
  );
  check(stepsSaved === 50, "自定义上限 50 写入设置 aiAgentMaxSteps", String(stepsSaved));
  await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.settings-row')].find(r => (r.querySelector('span')?.textContent || '').trim() === '单轮工具调用上限');
      const el = row?.querySelector('input[type="number"]');
      if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '0');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(150);
  const stepsReset = await evaluate(
    ws,
    `JSON.parse(localStorage.getItem('quicknote.settings') ?? '{}').aiAgentMaxSteps`,
  );
  check(stepsReset === 0, "上限改回 0（不限制）生效", String(stepsReset));
  // 数字输入框：外观 → 轮换间隔；通用 → 标签扫描行数 / 自动归档天数
  await evaluate(
    ws,
    `(() => { [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('外观'))?.click(); return true; })()`,
  );
  await sleep(250);
  const numInfo = await evaluate(
    ws,
    `(() => {
      const out = {};
      const rows = [...document.querySelectorAll('.settings-row')];
      for (const label of ['轮换间隔', '标签扫描行数', '自动归档天数']) {
        if (!rows.some(r => (r.querySelector('span')?.textContent || '').includes(label))) continue;
      }
      const grab = (label) => {
        const row = rows.find(r => (r.querySelector('span')?.textContent || '').trim() === label);
        const el = row?.querySelector('input[type="number"]');
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { h: Math.round(el.getBoundingClientRect().height), radius: cs.borderTopLeftRadius, border: cs.borderTopStyle, bg: cs.backgroundColor, appearance: cs.appearance };
      };
      out.rotate = grab('轮换间隔');
      return out;
    })()`,
  );
  check(
    !!numInfo.rotate &&
      numInfo.rotate.h === 32 &&
      numInfo.rotate.radius === "8px" &&
      numInfo.rotate.border === "solid",
    "外观页「轮换间隔」数字框换成软件风格（32px/圆角 8px/描边）",
    JSON.stringify(numInfo.rotate),
  );
  await evaluate(
    ws,
    `(() => { [...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('通用'))?.click(); return true; })()`,
  );
  await sleep(250);
  const numGeneral = await evaluate(
    ws,
    `(() => {
      const rows = [...document.querySelectorAll('.settings-row')];
      const grab = (label) => {
        const row = rows.find(r => (r.querySelector('span')?.textContent || '').trim() === label);
        const el = row?.querySelector('input[type="number"]');
        if (!el) return null;
        const cs = getComputedStyle(el);
        const spin = getComputedStyle(el, '::-webkit-inner-spin-button');
        return { h: Math.round(el.getBoundingClientRect().height), radius: cs.borderTopLeftRadius, border: cs.borderTopStyle, appearance: cs.appearance };
      };
      return { scan: grab('标签扫描行数'), archive: grab('自动归档天数') };
    })()`,
  );
  for (const [key, label] of [
    ["scan", "标签扫描行数"],
    ["archive", "自动归档天数"],
  ]) {
    const info = numGeneral[key];
    check(
      !!info && info.h === 32 && info.radius === "8px" && info.border === "solid",
      `通用页「${label}」数字框换成软件风格`,
      JSON.stringify(info),
    );
  }
  await evaluate(ws, `document.querySelector('.settings-close')?.click(); true`);
  await sleep(300);

  // ---------------------------------------------------------------- 5) 目录搜索
  await clickTreeFile(OUTLINE_NOTE);
  await waitFor(ws, `!!document.querySelector('.cm-content') && window.__qnView`, 8000);
  await evaluate(
    ws,
    `(() => {
      const strip = [...document.querySelectorAll('.side-strip-right .sidebar-tab')].find(b => (b.getAttribute('title') || '').includes('目录'));
      strip?.click();
      return true;
    })()`,
  );
  await waitFor(ws, `!!document.querySelector('.outline-search input')`, 5000);
  const outlineInitial = await evaluate(
    ws,
    `(() => ({
      items: [...document.querySelectorAll('.outline-item')].map(e => e.querySelector('.outline-text')?.textContent || ''),
      hasSearch: !!document.querySelector('.outline-search input'),
    }))()`,
  );
  check(outlineInitial.hasSearch, "目录面板顶部出现搜索框");
  check(
    outlineInitial.items.length === 5 && outlineInitial.items.includes("配置管理") && outlineInitial.items.includes("常见问题"),
    "未搜索时显示全部 5 个标题",
    JSON.stringify(outlineInitial.items),
  );
  await evaluate(ws, setValue(".outline-search input", "配置"));
  await sleep(250);
  const filtered = await evaluate(
    ws,
    `(() => ({
      items: [...document.querySelectorAll('.outline-item')].map(e => ({
        text: e.querySelector('.outline-text')?.textContent || '',
        cls: e.className,
      })),
      marks: [...document.querySelectorAll('.outline-hit')].map(m => m.textContent),
      count: document.querySelector('.outline-search-count')?.textContent || '',
    }))()`,
  );
  check(
    filtered.items.length === 3 &&
      filtered.items.some((i) => i.text.includes("配置管理")) &&
      filtered.items.some((i) => i.text.includes("配置说明")) &&
      filtered.items.some((i) => i.text.includes("安全配置")),
    "输入关键词过滤出 3 个匹配标题",
    JSON.stringify(filtered.items.map((i) => i.text)),
  );
  check(
    filtered.marks.length === 3 && filtered.marks.every((m) => m === "配置"),
    "命中关键词以 <mark> 高亮",
    JSON.stringify(filtered.marks),
  );
  check(filtered.count === "3", "搜索框显示匹配计数 3", filtered.count);
  check(
    filtered.items.find((i) => i.text.includes("安全配置"))?.cls.includes("outline-h3") === true,
    "过滤后保留标题层级样式（安全配置是 h3）",
    JSON.stringify(filtered.items.find((i) => i.text.includes("安全配置"))?.cls),
  );
  // 点击过滤结果跳转到对应行
  await evaluate(
    ws,
    `(() => {
      const item = [...document.querySelectorAll('.outline-item')].find(e => (e.querySelector('.outline-text')?.textContent || '').includes('配置说明'));
      item?.click();
      return true;
    })()`,
  );
  await sleep(350);
  const jumpedLine = await evaluate(
    ws,
    `(() => {
      const v = window.__qnView;
      if (!v) return null;
      const line = v.state.doc.lineAt(v.state.selection.main.head);
      return line.text.trim();
    })()`,
  );
  check(jumpedLine === "## 配置说明", "点击过滤后的目录项跳转到对应标题行", String(jumpedLine));

  await evaluate(ws, setValue(".outline-search input", "不存在的标题xyz"));
  await sleep(250);
  const noMatch = await evaluate(
    ws,
    `(() => ({
      items: document.querySelectorAll('.outline-item').length,
      empty: document.querySelector('.outline-empty')?.textContent || '',
      clear: !!document.querySelector('.outline-search-clear'),
    }))()`,
  );
  check(
    noMatch.items === 0 && noMatch.empty.includes("没有匹配的标题"),
    "无匹配时显示空态文案",
    JSON.stringify(noMatch),
  );
  check(noMatch.clear, "有查询词时出现清除按钮");
  await evaluate(ws, `document.querySelector('.outline-search-clear')?.click(); true`);
  await sleep(250);
  const cleared = await evaluate(
    ws,
    `(() => ({
      value: document.querySelector('.outline-search input')?.value ?? null,
      items: document.querySelectorAll('.outline-item').length,
    }))()`,
  );
  check(cleared.value === "" && cleared.items === 5, "点清除按钮恢复全部标题", JSON.stringify(cleared));
  // Esc 清空查询词
  await evaluate(ws, setValue(".outline-search input", "配置"));
  await sleep(200);
  await evaluate(
    ws,
    `(() => {
      const el = document.querySelector('.outline-search input');
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return true;
    })()`,
  );
  await sleep(250);
  const escCleared = await evaluate(
    ws,
    `(() => ({ value: document.querySelector('.outline-search input')?.value ?? null, items: document.querySelectorAll('.outline-item').length }))()`,
  );
  check(escCleared.value === "" && escCleared.items === 5, "Esc 清空目录搜索词", JSON.stringify(escCleared));
  // 切笔记复位搜索词
  await evaluate(ws, setValue(".outline-search input", "配置"));
  await sleep(200);
  await clickTreeFile("其他笔记.md");
  await sleep(300);
  await clickTreeFile(OUTLINE_NOTE);
  await sleep(350);
  const resetAfterSwitch = await evaluate(
    ws,
    `(() => ({
      value: document.querySelector('.outline-search input')?.value ?? null,
      items: document.querySelectorAll('.outline-item').length,
    }))()`,
  );
  check(
    resetAfterSwitch.value === "" && resetAfterSwitch.items === 5,
    "切换笔记后搜索词复位（恢复全部标题）",
    JSON.stringify(resetAfterSwitch),
  );
} catch (err) {
  console.error("脚本异常：", err);
  failures += 1;
} finally {
  cleanup();
}

if (failures > 0) {
  console.log(`\n失败 ${failures} 项`);
  process.exit(1);
}
console.log("\n全部通过 ✓");
