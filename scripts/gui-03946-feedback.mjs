// 0.39.46 反馈批冒烟（隔离实例）：
// ①全局搜索支持预览文件（.pdf 等文件名的结果条目）
// ②文件内搜索「只搜索当前代码块」（0.39.46）
// ③不折行代码块选中整行：高亮不再铺到行外（占位绝对定位），块内仍可横滑
// ④AI 面板右上角设置按钮 → 设置直接落到 AI 分类
// ⑤AI 历史对话搜索 + 归档/恢复
// ⑥语句库行「⋯」菜单复制名称（toast 回执）
// ⑦命令面板含「粘贴并规范标题」；设置 → 日记与附件含「周记目录」
// 前置：npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9499";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先 npm run tauri build -- --debug --no-bundle --config ...）");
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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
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
const clickReal = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};
const spotOf = (ws, selector, text) =>
  evaluate(
    ws,
    `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => n.textContent.includes(${JSON.stringify(text)}));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
const nativeSet = `(el, value) => {
  const proto = Object.getPrototypeOf(el);
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  desc.set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}`;
const setInput = (ws, selector, value) =>
  evaluate(
    ws,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; (${nativeSet})(el, ${JSON.stringify(value)}); return true; })()`,
  );

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-03946-${Date.now()}`);
mkdirSync(work, { recursive: true });
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });

writeFileSync(
  join(vault, "测试笔记.md"),
  [
    "# 测试笔记",
    "",
    "```ts",
    "alpha inside one",
    "alpha inside two",
    "```",
    "",
    "alpha outside one",
    "",
    "alpha outside two",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(join(vault, "测试文档.pdf"), "%PDF-1.4\n% fake pdf for palette smoke\n", "utf8");
writeFileSync(
  join(vault, ".quicknote", "数据库表DDL.md"),
  [
    "# 数据库表DDL",
    "",
    "```sql",
    "-- @tags: 测试",
    "CREATE TABLE `demo_table` (",
    "  `id` bigint NOT NULL,",
    "  `name` varchar(64) DEFAULT NULL,",
    "  PRIMARY KEY (`id`)",
    ") ENGINE=InnoDB;",
    "```",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, ".quicknote", "Java实体.md"),
  [
    "# Java实体",
    "",
    "```java",
    "public class DataCompareResultVO<T> {",
    "    private String compareResult;",
    "}",
    "",
    "public class Task extends AuditDomain {",
    "    private String taskResult;",
    "}",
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
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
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
  const ready = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
    20000,
  );
  check(!!ready, "应用启动并列出测试笔记");

  // 设置：DDL/实体库路径（reload 后生效）。会话注入不可行——AI 面板的
  // beforeunload 会用内存里的 store 覆盖 localStorage（0.39.46 实测），
  // 归档/搜索直接在当前唯一会话上验证。
  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        ddlFilePath: ".quicknote/数据库表DDL.md",
        javaEntityFilePath: ".quicknote/Java实体.md"
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  // localStorage 写入需要一点时间落盘，立刻 reload 会丢（实测 0.39.46）
  await sleep(500);
  await evaluate(ws, "location.reload(); true");
  await sleep(1200);
  check(
    !!(await waitFor(
      ws,
      `[...document.querySelectorAll('.tree-item.tree-file')].some((r) => r.textContent.includes('测试笔记'))`,
      20000,
    )),
    "重载后文件树恢复",
  );

  // ---------------------------------------------------------- ① 全局搜索预览文件
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true }))`,
  );
  await waitFor(ws, `!!document.querySelector('.palette-input')`, 5000);
  await setInput(ws, ".palette-input", "测试文档");
  const pdfHit = await waitFor(
    ws,
    `[...document.querySelectorAll('.palette-item')].some((el) => el.textContent.includes('测试文档.pdf'))`,
    6000,
  );
  check(!!pdfHit, "全局搜索按文件名命中 .pdf 预览文件");
  await evaluate(
    ws,
    `document.querySelector('.palette-overlay')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`,
  );
  await sleep(200);

  // ---------------------------------------------------------- ② 代码块内搜索
  const noteSpot = await spotOf(ws, ".tree-item.tree-file", "测试笔记");
  if (noteSpot) await clickReal(ws, noteSpot.x, noteSpot.y);
  await sleep(800);
  const codeReady = await waitFor(ws, `!!document.querySelector('.cm-lp-codehead')`, 8000);
  check(!!codeReady, "测试笔记的代码块渲染出头部");
  if (codeReady) {
    const cursorInBlock = await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        const text = view.state.doc.toString();
        const pos = text.indexOf("alpha inside one");
        if (pos < 0) return false;
        view.dispatch({ selection: { anchor: pos + 2 }, scrollIntoView: true });
        view.focus();
        return true;
      })()`,
    );
    check(cursorInBlock, "光标放入代码块内");
    await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    const searchOpen = await waitFor(ws, `!!document.querySelector('.qn-search')`, 4000);
    check(!!searchOpen, "Ctrl+F 打开文件内搜索面板");
    if (searchOpen) {
      await setInput(ws, ".qn-search-input", "alpha");
      await sleep(300);
      await evaluate(ws, `document.querySelector('.qn-search [data-toggle="codeOnly"]')?.click(); true`);
      await sleep(300);
      const countText = await evaluate(ws, `document.querySelector('.qn-search-count')?.textContent ?? ''`);
      check(countText.includes("/ 2"), "仅代码块模式：计数只统计块内 2 处", countText);
      const blockRange = await evaluate(
        ws,
        `(() => {
          const view = window.__qnView;
          const text = view.state.doc.toString();
          return { blockFrom: text.indexOf("\`\`\`ts"), blockTo: text.indexOf("alpha outside one") };
        })()`,
      );
      await evaluate(ws, `document.querySelector('.qn-search [data-act="next"]')?.click(); true`);
      await sleep(250);
      const head = await evaluate(ws, `window.__qnView.state.selection.main.head`);
      check(
        head >= blockRange.blockFrom && head <= blockRange.blockTo,
        "下一处落在代码块范围内",
        `${head} / ${blockRange.blockFrom}-${blockRange.blockTo}`,
      );
      await evaluate(ws, `document.querySelector('.qn-search [data-act="close"]')?.click(); true`);
      await sleep(200);
    }
  }

  // ---------------------------------------------------------- ③ 不折行选中高亮
  if (codeReady) {
    // 关掉折行（代码块头部的「自动换行」开关）
    await evaluate(
      ws,
      `(() => {
        const btn = document.querySelector('.cm-lp-codehead .cm-lp-codewrap');
        if (!btn) return false;
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return true;
      })()`,
    );
    const wrapOff = await waitFor(ws, `!!document.querySelector('.cm-line.cm-lp-codewrap-off')`, 5000);
    check(!!wrapOff, "关闭折行后出现 codewrap-off 行");
    if (wrapOff) {
      const metrics = await evaluate(
        ws,
        `(() => {
          const view = window.__qnView;
          const text = view.state.doc.toString();
          const pos = text.indexOf("alpha inside one");
          const line = view.state.doc.lineAt(pos);
          view.dispatch({ selection: { anchor: line.from, head: line.to } });
          return true;
        })()`,
      );
      check(!!metrics, "选中整行");
      await sleep(300);
      const highlight = await evaluate(
        ws,
        `(() => {
          const bg = [...document.querySelectorAll('.cm-selectionLayer .cm-selectionBackground')]
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.height > 0);
          // 只看代码行（首行是开围栏行，没有占位）
          const line = [...document.querySelectorAll('.cm-line.cm-lp-codewrap-off')]
            .find((el) => el.textContent.includes('alpha inside one'));
          if (!line) return null;
          return {
            widths: bg.map((r) => Math.round(r.width)),
            lineScrollWidth: line.scrollWidth,
            lineClientWidth: line.clientWidth,
            padCount: line.querySelectorAll('.cm-lp-codepad').length,
          };
        })()`,
      );
      check(
        !!highlight &&
          highlight.padCount === 1 &&
          highlight.widths.every((w) => w < 500) &&
          highlight.lineScrollWidth > highlight.lineClientWidth + 500,
        "选中高亮只到文本尾（不铺满面板），代码行占位仍撑出横向滚动范围",
        JSON.stringify(highlight),
      );
      // 恢复折行
      await evaluate(
        ws,
        `(() => {
          const btn = document.querySelector('.cm-lp-codehead .cm-lp-codewrap');
          if (!btn) return false;
          btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          return true;
        })()`,
      );
    }
  }

  // ---------------------------------------------------------- ④ AI 面板设置按钮
  await evaluate(
    ws,
    `(() => {
      const tab = [...document.querySelectorAll('.side-strip-right .sidebar-tab')].find((b) => b.textContent.includes('AI'));
      if (tab) tab.click();
      return !!tab;
    })()`,
  );
  const aiActive = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 5000);
  check(!!aiActive, "右侧 AI 面板打开");
  const gearSpot = await spotOf(ws, ".ai-head-btn", "AI 设置") 
    ?? (await evaluate(
      ws,
      `(() => {
        const btn = [...document.querySelectorAll('.ai-head-btn')].find((b) => (b.getAttribute('title') || '') === 'AI 设置');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
    ));
  if (gearSpot) {
    await clickReal(ws, gearSpot.x, gearSpot.y);
    const settingsOpen = await waitFor(ws, `!!document.querySelector('.settings-panel')`, 4000);
    check(!!settingsOpen, "点 AI 面板齿轮打开设置");
    if (settingsOpen) {
      const nav = await evaluate(
        ws,
        `document.querySelector('.settings-nav-item.is-on')?.textContent ?? ''`,
      );
      check(String(nav).includes("AI"), "设置直接落到 AI 分类", nav);
      // 顶栏设置按钮是 toggle，点一下关闭
      await evaluate(
        ws,
        `(() => {
          const btn = [...document.querySelectorAll('.icon-btn')].find((b) => (b.getAttribute('title') || '').startsWith('设置'));
          if (btn) btn.click();
          return true;
        })()`,
      );
      await sleep(300);
      check(!(await evaluate(ws, `!!document.querySelector('.settings-panel')`)), "关闭设置");
    }
  } else {
    check(false, "点 AI 面板齿轮打开设置", "未找到 AI 设置按钮");
  }

  // ---------------------------------------------------------- ⑤ AI 历史搜索 + 归档
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.ai-head-btn')].find((b) => (b.getAttribute('title') || '') === '历史对话');
      if (btn) btn.click();
      return !!btn;
    })()`,
  );
  const historyOpen = await waitFor(ws, `!!document.querySelector('.ai-history')`, 4000);
  check(!!historyOpen, "历史对话面板打开");
  if (historyOpen) {
    check(
      !!(await evaluate(ws, `!!document.querySelector('.ai-history-search-input')`)),
      "历史对话有搜索框",
    );
    const rowsBefore = await evaluate(ws, `document.querySelectorAll('.ai-history-row-wrap').length`);
    check(rowsBefore >= 1, "历史列表有当前会话", String(rowsBefore));
    // 搜索命中与空态
    const titleText = await evaluate(ws, `document.querySelector('.ai-history-title')?.textContent ?? ''`);
    await setInput(ws, ".ai-history-search-input", titleText.slice(0, 1));
    await sleep(250);
    check(
      (await evaluate(ws, `document.querySelectorAll('.ai-history-row-wrap').length`)) >= 1,
      "历史搜索命中标题",
    );
    await setInput(ws, ".ai-history-search-input", "不存在的关键词");
    await sleep(250);
    check(
      !!(await evaluate(ws, `document.querySelector('.ai-history-empty')?.textContent.includes('没有匹配')`)),
      "历史搜索无命中显示空态",
    );
    await setInput(ws, ".ai-history-search-input", "");
    await sleep(250);
    // 归档当前会话 → 主列表空、已归档 1；展开恢复 → 回到主列表
    const archived = await evaluate(
      ws,
      `(() => {
        const btn = [...document.querySelectorAll('.ai-history-arch')].find((b) => b.textContent.trim() === '归档');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
    );
    check(!!archived, "点「归档」收起当前会话");
    await sleep(300);
    check(
      !!(await evaluate(ws, `[...document.querySelectorAll('.ai-history-arch-toggle')].some((b) => b.textContent.includes('已归档（1）'))`)),
      "已归档分组显示数量",
    );
    await evaluate(
      ws,
      `[...document.querySelectorAll('.ai-history-arch-toggle')].find((b) => b.textContent.includes('已归档'))?.click()`,
    );
    await sleep(200);
    const restore = await evaluate(
      ws,
      `(() => {
        const btn = [...document.querySelectorAll('.ai-history-arch')].find((b) => b.textContent.trim() === '恢复');
        if (!btn) return false;
        btn.click();
        return true;
      })()`,
    );
    check(!!restore, "展开已归档并点恢复");
    await sleep(300);
    const rowsAfter = await evaluate(ws, `document.querySelectorAll('.ai-history-row-wrap').length`);
    check(rowsAfter >= 1, "恢复后回到历史列表", String(rowsAfter));
    await evaluate(
      ws,
      `document.querySelector('.ai-history-backdrop')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`,
    );
    await sleep(200);
  }

  // ---------------------------------------------------------- ⑥ 语句库复制名称
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true, bubbles: true }))`,
  );
  const libOpen = await waitFor(ws, `!!document.querySelector('.lib-page')`, 6000);
  check(!!libOpen, "Ctrl+Alt+K 打开语句库");
  if (libOpen) {
    const rowReady = await waitFor(
      ws,
      `[...document.querySelectorAll('.cm-row')].some((r) => r.textContent.includes('demo_table'))`,
      6000,
    );
    check(!!rowReady, "语句库列出 demo_table");
    if (rowReady) {
      await evaluate(
        ws,
        `(() => {
          const row = [...document.querySelectorAll('.cm-row')].find((r) => r.textContent.includes('demo_table'));
          row?.querySelector('.cm-row-more')?.click();
          return true;
        })()`,
      );
      await sleep(250);
      const copyName = await spotOf(ws, ".cm-pop .cm-pop-item", "复制名称");
      check(!!copyName, "行菜单有「复制名称」");
      if (copyName) {
        await clickReal(ws, copyName.x, copyName.y);
        const toast = await waitFor(
          ws,
          `document.querySelector('.cm-toast')?.textContent.includes('已复制名称') ? document.querySelector('.cm-toast').textContent : ''`,
          4000,
        );
        check(!!toast, "复制名称有 toast 回执", String(toast));
      }
    }
    await evaluate(
      ws,
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))`,
    );
    await sleep(300);
  }

  // ---------------------------------------------------------- ⑦ 命令面板 + 周记目录设置行
  await evaluate(
    ws,
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true }))`,
  );
  await waitFor(ws, `!!document.querySelector('.palette-input')`, 5000);
  await setInput(ws, ".palette-input", "粘贴并规范标题");
  const pasteAction = await waitFor(
    ws,
    `[...document.querySelectorAll('.palette-item')].some((el) => el.textContent.includes('粘贴并规范标题'))`,
    5000,
  );
  check(!!pasteAction, "命令面板可搜到「粘贴并规范标题」");
  await evaluate(
    ws,
    `document.querySelector('.palette-overlay')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`,
  );
  await sleep(200);
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.icon-btn')].find((b) => (b.getAttribute('title') || '').startsWith('设置'));
      if (btn) btn.click();
      return true;
    })()`,
  );
  await waitFor(ws, `!!document.querySelector('.settings-panel')`, 4000);
  const dailyNav = await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.settings-nav-item')].find((b) => b.textContent.includes('日记与附件'));
      if (btn) btn.click();
      return !!btn;
    })()`,
  );
  check(!!dailyNav, "切到日记与附件分类");
  await sleep(300);
  check(
    !!(await evaluate(
      ws,
      `[...document.querySelectorAll('.settings-row')].some((r) => r.textContent.includes('周记目录'))`,
    )),
    "设置里有「周记目录」行",
  );
  await evaluate(
    ws,
    `(() => {
      const btn = [...document.querySelectorAll('.icon-btn')].find((b) => (b.getAttribute('title') || '').startsWith('设置'));
      if (btn) btn.click();
      return true;
    })()`,
  );
  await sleep(250);
} catch (e) {
  console.error("\n冒烟异常:", e?.message || e);
  failures += 1;
}

cleanup();
console.log(failures === 0 ? "\ngui-03946 全部通过 ✓" : `\ngui-03946 失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
