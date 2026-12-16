// 12-16 反馈批冒烟（隔离实例 + 无 argv 启动，用 localStorage.quicknote.vault 切仓库）：
// ① AI 会话历史按仓库隔离（A 仓库会话不出现在 B 仓库；切回 A 恢复；旧全局键一次性迁移）
// ② 重命名文件功能失效：知识库根目录「日期 + 标题」笔记可自由改名（纯日期主日记仍保留前缀保护）
// ③ 表格单元格 Shift+Enter 内容换行：编辑态插 \n、提交源码 `<br>`、渲染态断行；Enter 仍跳下一行同列
// ④ 图片预览缩放清晰度：缩放改实际宽高（img.style.width），不再 transform:scale / will-change
//
// 前置：gui-test 标识 debug 构建 + npm run dev（debug exe 走 devUrl）。
import { existsSync, mkdirSync, rmSync, writeFileSync, copyFileSync, readFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9533";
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

// ---------------------------------------------------------------- 临时仓库 + 启动
const work = join(tmpdir(), `qn-1216-${Date.now()}`);
const vaultA = join(work, "仓库A").replace(/\\/g, "/");
const vaultB = join(work, "仓库B").replace(/\\/g, "/");
mkdirSync(vaultA, { recursive: true });
mkdirSync(vaultB, { recursive: true });
mkdirSync(join(vaultA, ".quicknote"), { recursive: true });
writeFileSync(join(vaultA, "2026-09-24 智能审核全流程.md"), "# 智能审核全流程\n\n正文。\n", "utf8");
writeFileSync(join(vaultA, "2026-09-18.md"), "# 2026-09-18\n\n日记正文。\n", "utf8");
writeFileSync(
  join(vaultA, "表格.md"),
  "# 表格\n\n| 列A | 列B |\n| --- | --- |\n| 甲 | 乙 |\n| 丙 | 丁 |\n",
  "utf8",
);
copyFileSync(join(root, "test-vault", "attachments", "pic.png"), join(vaultA, "大图.png"));
// 运维仓库的真实形态：日记 folder=""（仓库根）→ 根目录日期+标题笔记曾被当日记强制补前缀
writeFileSync(
  join(vaultA, ".quicknote", "quick-daily-note.json"),
  JSON.stringify({ folder: "", dateFormat: "YYYY-MM-DD" }),
  "utf8",
);
writeFileSync(join(vaultB, "笔记B.md"), "# 笔记B\n\nB 仓库内容。\n", "utf8");

const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
const child = spawn(exe, [], {
  env: {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: udf,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,127.0.0.1,localhost",
  },
  stdio: "ignore",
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

const pressEnter = async (modifiers = 0) => {
  // keyDown（不是 rawKeyDown）：让 Shift+Enter 触发 contenteditable 的默认换行行为
  for (const type of ["keyDown", "keyUp"]) {
    await cdp(ws, "Input.dispatchKeyEvent", {
      type,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers,
    });
  }
  await sleep(300);
};
const pressTab = async () => {
  for (const type of ["rawKeyDown", "keyUp"]) {
    await cdp(ws, "Input.dispatchKeyEvent", {
      type,
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });
  }
  await sleep(400);
};
/** 在文件树里找节点（title 裸路径或文本匹配），派发右键 contextmenu。 */
const openTreeMenu = async (path) => {
  const ok = await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.tree-file')].find((e) => e.title.split('（')[0] === ${JSON.stringify(path)});
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 5 }));
      return true;
    })()`,
  );
  await sleep(250);
  return ok;
};
const clickMenuItem = async (text) => {
  const ok = await evaluate(
    ws,
    `(() => {
      const button = [...document.querySelectorAll('.context-menu button')].find((b) => b.textContent.includes(${JSON.stringify(text)}));
      if (!button) return false;
      button.click();
      return true;
    })()`,
  );
  await sleep(250);
  return ok;
};
/** 右键重命名一个树文件：输入新名称并回车。 */
const renameTreeFile = async (oldPath, newName) => {
  const opened = await openTreeMenu(oldPath);
  if (!opened) return false;
  const clicked = await clickMenuItem("重命名");
  if (!clicked) return false;
  const inputReady = await waitFor(ws, `!!document.querySelector('.create-row input')`, 3000);
  if (!inputReady) return false;
  await evaluate(
    ws,
    `(() => { const i = document.querySelector('.create-row input'); i.focus(); i.select(); return true; })()`,
  );
  await cdp(ws, "Input.insertText", { text: newName });
  await sleep(150);
  await pressEnter();
  await sleep(900);
  return true;
};
const openFromTree = async (name) => {
  const ok = await evaluate(
    ws,
    `(() => {
      const el = [...document.querySelectorAll('.tree-item')].find((e) => e.textContent.includes(${JSON.stringify(name)}));
      if (!el) return false;
      el.click();
      return true;
    })()`,
  );
  await sleep(400);
  return ok;
};
const ensureAiPanel = async () => {
  const active = await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
  if (active) return true;
  await evaluate(
    ws,
    `(() => { const b = document.querySelector('.side-strip-right button[title="AI"]'); if (b) b.click(); return !!b; })()`,
  );
  await sleep(500);
  return evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
};
const aiTitle = () => evaluate(ws, `document.querySelector('.ai-head-title-text')?.textContent ?? ''`);
/** 等应用 reload 后仓库就绪（指定仓库里应出现某个文件名）。 */
const waitBooted = async (expectName) => {
  await sleep(1500);
  return waitFor(
    ws,
    `(() => {
      const items = [...document.querySelectorAll('.tree-item')];
      return items.length > 0 && items.some((e) => e.textContent.includes(${JSON.stringify(expectName)}));
    })()`,
    25000,
  );
};

try {
  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target =
        pages.find((t) => String(t.url).includes("localhost:1420")) ??
        pages.find((t) => String(t.url).includes("tauri.localhost")) ??
        pages[0] ??
        null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现（WebView2 端口未开）");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket 连接失败")), { once: true });
  });
  await cdp(ws, "Page.bringToFront").catch(() => {});
  await sleep(600);

  // 种子：仓库 A + 清空设置（无同步）
  await evaluate(
    ws,
    `(() => {
      localStorage.clear();
      localStorage.setItem('quicknote.vault', ${JSON.stringify(vaultA)});
      localStorage.setItem('quicknote.settings', JSON.stringify({}));
      return true;
    })()`,
  );
  await cdp(ws, "Page.reload").catch(() => {});
  check(await waitBooted("智能审核全流程"), "应用就绪（仓库 A 已打开）");

  // ============================================== ① 重命名文件失效修复
  {
    // 运维仓库同款：根目录的「日期 + 标题」笔记（日记 folder="" → 曾被当日记强补日期前缀）
    check(await renameTreeFile("2026-09-24 智能审核全流程.md", "智能审核全流程"), "对日期+标题笔记发起重命名");
    check(
      existsSync(join(vaultA, "智能审核全流程.md")),
      "改名生效：磁盘上出现「智能审核全流程.md」",
      existsSync(join(vaultA, "2026-09-24 智能审核全流程.md")) ? "旧文件仍在（被强制补回日期前缀）" : "",
    );
    check(!existsSync(join(vaultA, "2026-09-24 智能审核全流程.md")), "旧文件已不存在");
    const titles = await evaluate(ws, `[...document.querySelectorAll('.tree-file')].map((b) => b.title.split('（')[0])`);
    check(titles.includes("智能审核全流程.md"), "文件树显示新名称", JSON.stringify(titles));

    // 纯日期主日记仍保留日期前缀保护（回归）
    check(await renameTreeFile("2026-09-18.md", "复盘"), "对纯日期主日记发起重命名");
    check(
      existsSync(join(vaultA, "2026-09-18 复盘.md")),
      "纯日期主日记仍补回日期前缀（2026-09-18 复盘.md）",
      JSON.stringify(readdirSafe(vaultA)),
    );
  }

  // ============================================== ② 表格 Shift+Enter 单元格换行
  {
    check(await openFromTree("表格"), "从树打开 表格.md");
    const tableUp = await waitFor(ws, `!!document.querySelector('.cm-lp-table')`, 8000);
    check(tableUp, "表格渲染态出现");
    if (tableUp) {
      // 点进数据首行首列单元格（真实鼠标点击中心 → 浏览器放光标并聚焦）
      const rect = await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          if (!cell) return null;
          cell.scrollIntoView({ block: 'center' });
          const r = cell.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`,
      );
      if (!rect) throw new Error("未找到表格数据单元格");
      await sleep(200);
      await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await sleep(350);
      let focused = await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          return document.activeElement === cell && cell.dataset.orig !== undefined;
        })()`,
      );
      if (!focused) {
        // 兜底：直接聚焦并把光标放到「甲」末尾
        await evaluate(
          ws,
          `(() => {
            const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
            cell.focus();
            const r = document.createRange();
            r.selectNodeContents(cell);
            r.collapse(false);
            const s = getSelection();
            s.removeAllRanges();
            s.addRange(r);
            return true;
          })()`,
        );
        await sleep(200);
        focused = await evaluate(ws, `document.activeElement?.dataset?.row === '1'`);
      }
      check(focused, "点进单元格进入编辑态");
      // 光标置于末尾
      await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          const r = document.createRange();
          r.selectNodeContents(cell);
          r.collapse(false);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
          return true;
        })()`,
      );
      // Shift+Enter → 插换行；再输入「第二行」
      await pressEnter(8);
      for (const ch of "第二行") {
        await cdp(ws, "Input.dispatchKeyEvent", { type: "char", text: ch });
      }
      await sleep(300);
      const inCell = await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          return { text: cell?.innerText ?? '', hasNl: (cell?.innerText ?? '').includes('\\n') };
        })()`,
      );
      check(inCell.hasNl && inCell.text.includes("第二行"), "Shift+Enter 在单元格内插入换行", JSON.stringify(inCell));

      // Tab 提交到下一格（触发写回源码）
      await pressTab();
      await sleep(900);
      const src = readFileSync(join(vaultA, "表格.md"), "utf8");
      check(src.includes("甲<br>第二行"), "提交后源码写入 <br>（GFM 单元格换行）", JSON.stringify(src));
      // 渲染态重建：单元格内有 <br> 元素
      const rendered = await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          return { hasBr: !!cell?.querySelector('br'), text: cell?.innerText ?? '', rows: (cell?.innerText ?? '').split('\\n').length };
        })()`,
      );
      check(rendered.hasBr && rendered.rows >= 2, "渲染态单元格断行显示（<br> 元素）", JSON.stringify(rendered));

      // Shift+Enter 后不输入内容直接提交：不应在源码留下尾部 `<br>`
      // （contenteditable 行尾换行会多插一个占位 br）
      await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="1"]');
          cell.focus();
          const r = document.createRange();
          r.selectNodeContents(cell);
          r.collapse(false);
          const s = getSelection();
          s.removeAllRanges();
          s.addRange(r);
          return true;
        })()`,
      );
      await sleep(200);
      await pressEnter(8);
      await pressTab();
      await sleep(800);
      const srcEmpty = readFileSync(join(vaultA, "表格.md"), "utf8");
      check(!srcEmpty.includes("乙<br>"), "Shift+Enter 空行不留下尾部 <br> 占位", JSON.stringify(srcEmpty));

      // 普通 Enter 仍进入下一行同列：聚焦 td[1][1] 乙 → 应落到 td[2][1] 丁
      await evaluate(ws, `document.querySelector('.cm-lp-table td[data-row="1"][data-col="1"]')?.focus()`);
      await sleep(250);
      const before = await evaluate(ws, `({ r: document.activeElement?.dataset?.row, c: document.activeElement?.dataset?.col })`);
      await pressEnter(0);
      await sleep(700);
      const after = await evaluate(ws, `({ r: document.activeElement?.dataset?.row, c: document.activeElement?.dataset?.col })`);
      check(
        before.r === "1" && before.c === "1" && after.r === "2" && after.c === "1",
        "普通 Enter 仍进入下一行同列",
        JSON.stringify({ before, after }),
      );
      const src2 = readFileSync(join(vaultA, "表格.md"), "utf8");
      check((src2.match(/<br>/g) ?? []).length === 1, "Enter 不会额外插入换行标记", src2);
    }
  }

  // ============================================== ③ 图片预览缩放清晰度
  {
    check(await openFromTree("大图.png"), "从树打开 大图.png");
    const imgUp = await waitFor(
      ws,
      `(() => { const img = document.querySelector('.file-preview-image img'); return !!img && img.complete && img.naturalWidth > 0; })()`,
      8000,
    );
    check(imgUp, "图片预览出现");
    if (imgUp) {
      const styleInfo = await evaluate(
        ws,
        `(() => {
          const img = document.querySelector('.file-preview-image img');
          const cs = getComputedStyle(img);
          const r = img.getBoundingClientRect();
          return { willChange: cs.willChange, width: r.width, height: r.height, inlineWidth: img.style.width };
        })()`,
      );
      check(!String(styleInfo.willChange).includes("transform"), "预览 img 不再提升合成层（will-change 无 transform）", JSON.stringify(styleInfo));
      const baseW = styleInfo.width;
      const zoomed = await evaluate(
        ws,
        `(() => {
          const img = document.querySelector('.file-preview-image img');
          const r = img.getBoundingClientRect();
          img.dispatchEvent(new WheelEvent('wheel', {
            deltaY: -100, bubbles: true, cancelable: true,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
          }));
          const r2 = img.getBoundingClientRect();
          return { inlineWidth: img.style.width, inlineHeight: img.style.height, transform: img.style.transform, width: r2.width };
        })()`,
      );
      check(
        zoomed.inlineWidth !== "" && parseFloat(zoomed.inlineWidth) > baseW + 1,
        "滚轮放大改为写 width 布局尺寸（非 transform:scale）",
        JSON.stringify({ baseW, zoomed }),
      );
      check(!String(zoomed.transform).includes("scale"), "放大后 transform 只做平移（不含 scale）", JSON.stringify(zoomed));
      const reset = await evaluate(
        ws,
        `(() => {
          const img = document.querySelector('.file-preview-image img');
          img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          return { inlineWidth: img.style.width, transform: img.style.transform };
        })()`,
      );
      check(reset.inlineWidth === "" && reset.transform === "", "双击复位回自适应尺寸", JSON.stringify(reset));
    }
  }

  // ============================================== ④ AI 会话按仓库隔离
  {
    // 注入 A 仓库会话（per-vault 键），拦截 beforeunload 覆盖后 reload
    await evaluate(
      ws,
      `(() => {
        const now = Date.now();
        localStorage.setItem("quicknote.aiChatSessions.v1:" + ${JSON.stringify(vaultA)}, JSON.stringify({
          sessions: [{ id: "a-sess", title: "A 仓库会话", createdAt: now, updatedAt: now, turns: [] }],
          activeId: "a-sess",
        }));
        const rawSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("quicknote.aiChatSessions.v1")) return;
          return rawSet.call(this, key, value);
        };
        location.reload();
        return true;
      })()`,
    );
    check(await waitBooted("表格.md"), "reload 后回到仓库 A");
    check(await ensureAiPanel(), "打开 AI 面板（仓库 A）");
    check((await aiTitle()) === "A 仓库会话", "仓库 A 显示自己的会话历史", await aiTitle());

    // 切到仓库 B（无 argv 启动：localStorage.quicknote.vault 决定 bootVault）。
    // beforeunload 的 persistVaultKey 会把当前仓库（A）写回 VAULT_KEY——reload 前
    // 吞掉该键的写入，才能让重启后读到 B。
    await evaluate(
      ws,
      `(() => {
        localStorage.setItem('quicknote.vault', ${JSON.stringify(vaultB)});
        const rawSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === 'quicknote.vault') return;
          return rawSet.call(this, key, value);
        };
        location.reload();
        return true;
      })()`,
    );
    check(await waitBooted("笔记B"), "切到仓库 B");
    check(await ensureAiPanel(), "打开 AI 面板（仓库 B）");
    const titleB = await aiTitle();
    check(titleB !== "A 仓库会话" && titleB === "新对话", "仓库 B 不显示仓库 A 的会话（独立历史）", titleB);
    const aStill = await evaluate(
      ws,
      `Object.keys(localStorage).some((k) => k === "quicknote.aiChatSessions.v1:" + ${JSON.stringify(vaultA)})`,
    );
    check(aStill, "仓库 A 的会话存储仍保留在自己的键下");

    // 切回 A：会话恢复
    await evaluate(
      ws,
      `(() => {
        localStorage.setItem('quicknote.vault', ${JSON.stringify(vaultA)});
        const rawSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === 'quicknote.vault') return;
          return rawSet.call(this, key, value);
        };
        location.reload();
        return true;
      })()`,
    );
    check(await waitBooted("表格.md"), "切回仓库 A");
    check(await ensureAiPanel(), "打开 AI 面板（回 A）");
    check((await aiTitle()) === "A 仓库会话", "切回仓库 A 会话历史恢复", await aiTitle());

    // 旧版全局键一次性迁移给第一个打开的仓库（beforeunload 会重存 A 仓库键/写回 vault，
    // 两个键的写入都要吞掉，才能模拟「升级后首次打开」）
    await evaluate(
      ws,
      `(() => {
        const now = Date.now();
        localStorage.removeItem("quicknote.aiChatSessions.v1:" + ${JSON.stringify(vaultA)});
        localStorage.setItem("quicknote.aiChatSessions.v1", JSON.stringify({
          sessions: [{ id: "legacy-sess", title: "旧全局会话", createdAt: now, updatedAt: now, turns: [] }],
          activeId: "legacy-sess",
        }));
        localStorage.setItem('quicknote.vault', ${JSON.stringify(vaultA)});
        const rawSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("quicknote.aiChatSessions.v1") || key === "quicknote.vault") return;
          return rawSet.call(this, key, value);
        };
        location.reload();
        return true;
      })()`,
    );
    check(await waitBooted("表格.md"), "迁移场景 reload（仓库 A）");
    check(await ensureAiPanel(), "打开 AI 面板（迁移后）");
    check((await aiTitle()) === "旧全局会话", "旧全局键会话迁移给当前仓库", await aiTitle());
    const migrated = await evaluate(
      ws,
      `({
        legacyGone: localStorage.getItem("quicknote.aiChatSessions.v1") === null,
        ownExists: localStorage.getItem("quicknote.aiChatSessions.v1:" + ${JSON.stringify(vaultA)}) !== null,
      })`,
    );
    check(migrated.legacyGone && migrated.ownExists, "旧全局键已搬进当前仓库键并删除", JSON.stringify(migrated));
  }
} catch (error) {
  failures += 1;
  console.error(`批测异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  await sleep(600);
  cleanup();
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

console.log(failures === 0 ? "\n12-16 反馈批冒烟全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
