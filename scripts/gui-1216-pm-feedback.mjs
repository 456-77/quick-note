// 12-16 下午反馈批冒烟（隔离实例 + 无 argv 启动，用 localStorage.quicknote.vault 开仓库）：
// ① 尖括号泛型成对彩色（代码块 Map<String, Map<String, Object>> 的 < > 也挂 qn-bracket-N）
// ② Java 实体悬浮弹窗保存不再报「没有识别到这个类的定义」（小写词命中回退时用库里真实类名）
// ③ 语句库搜索搜整段语句内容（搜「映射类型」/「mapping_type」命中字段名，不再只搜标题）
// ④ 表格右键菜单「导出为 CSV」：写 导出/笔记名-表格-1.csv（BOM/表头/<br>换行/引号转义）
//
// 前置：gui-test 标识 debug 构建（会内嵌 dist 快照）；改动后先 tauri build --debug --no-bundle。
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9536";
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
const work = join(tmpdir(), `qn-1216pm-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(join(vault, ".quicknote"), { recursive: true });
writeFileSync(
  join(vault, ".quicknote", "Java实体.md"),
  [
    "```java",
    "// @tags: 海亮",
    "// @time: 2026-12-04 13:43",
    "",
    '@ApiModel("映射元数据")',
    "public class DtMappingMetaDataDto {",
    '    @ApiModelProperty("映射类型")',
    "    private DtMappingTypeEnum mappingTypeEnum;",
    "    private String modelCode;",
    "}",
    "```",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, ".quicknote", "数据库表DDL.md"),
  [
    "```sql",
    "-- @tags: 海亮",
    "-- @time: 2026-12-04 13:43",
    "",
    "CREATE TABLE t_demo (",
    "  id bigint,",
    "  mapping_type varchar(20)",
    ");",
    "```",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, "悬浮测试.md"),
  ["# 悬浮测试", "", "| 类名 | 说明 |", "| --- | --- |", "| dtmappingmetadatadto | 小写词触发回退命中 |", ""].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, "表格导出.md"),
  [
    "# 表格导出",
    "",
    "| 名称 | 备注 |",
    "| --- | --- |",
    '| A<br>B | 含"引用" |',
    "| 普通 | 第二行 |",
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(
  join(vault, "代码彩虹.md"),
  ["# 代码彩虹", "", "```java", "Map<String, Map<String, Object>> data = new HashMap<>();", "```", ""].join("\n"),
  "utf8",
);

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
  await sleep(500);
  return ok;
};
const setInputValue = (selector, text) =>
  evaluate(
    ws,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
/** 页面内合成全局快捷键（App 监听 window 捕获；派到 body 冒泡上去）。 */
const pressHotkey = (key, code, mods = {}) =>
  evaluate(
    ws,
    `(() => {
      const ev = new KeyboardEvent('keydown', {
        key: ${JSON.stringify(key)},
        code: ${JSON.stringify(code)},
        ctrlKey: ${mods.ctrl === true},
        altKey: ${mods.alt === true},
        metaKey: false,
        shiftKey: false,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`,
  );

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

  await evaluate(
    ws,
    `(() => {
      localStorage.clear();
      localStorage.setItem('quicknote.vault', ${JSON.stringify(vault)});
      localStorage.setItem('quicknote.settings', JSON.stringify({}));
      return true;
    })()`,
  );
  await cdp(ws, "Page.reload").catch(() => {});
  await sleep(1500);
  const booted = await waitFor(
    ws,
    `(() => {
      const items = [...document.querySelectorAll('.tree-item')];
      return items.length > 0 && items.some((e) => e.textContent.includes('悬浮测试'));
    })()`,
    25000,
  );
  check(booted, "应用就绪（临时仓库已打开）");

  // ============================================== ① 语句库搜索整段内容
  {
    await pressHotkey("k", "KeyK", { ctrl: true, alt: true });
    const pageUp = await waitFor(ws, `!!document.querySelector('.cm-search')`, 6000);
    check(pageUp, "Ctrl+Alt+K 打开语句库面板");
    if (pageUp) {
      await waitFor(ws, `document.querySelectorAll('.cm-row').length > 0`, 5000);
      const before = await evaluate(ws, `({ rows: document.querySelectorAll('.cm-row').length, empty: !!document.querySelector('.cm-empty-title') })`);
      check(before.rows >= 1, "语句库初始有列表行", JSON.stringify(before));
      // 搜字段级内容：Java 注解 @ApiModelProperty("映射类型") / 字段 mappingTypeEnum 在类体里
      await setInputValue(".cm-search", "映射类型");
      await sleep(400);
      const made = await evaluate(
        ws,
        `({
          names: [...document.querySelectorAll('.cm-row .lib-row-name')].map((el) => el.textContent ?? ''),
          empty: document.querySelector('.cm-empty-title')?.textContent ?? '',
          count: document.querySelector('.cm-scan-meta')?.textContent?.trim() ?? '',
        })`,
      );
      check(made.names.includes("DtMappingMetaDataDto"), "搜「映射类型」命中 Java 实体类内容（此前 0 命中）", JSON.stringify(made));
      check(!made.empty.includes("没有匹配的语句"), "不再显示空态「没有匹配的语句」", JSON.stringify(made));
      check(/\d+ \/ 2 条/.test(made.count), "计数显示命中 / 2（跨库搜索基数）", made.count);

      // 搜 DDL 字段名 mapping_type
      await setInputValue(".cm-search", "mapping_type");
      await sleep(400);
      const ddlHit = await evaluate(ws, `[...document.querySelectorAll('.cm-row .lib-row-name')].map((el) => el.textContent ?? '')`);
      check(ddlHit.includes("t_demo"), "搜「mapping_type」命中建表语句字段内容", JSON.stringify(ddlHit));

      // 搜不存在的词仍空态
      await setInputValue(".cm-search", "不存在zzz");
      await sleep(400);
      const noneHit = await evaluate(ws, `document.querySelector('.cm-empty-title')?.textContent ?? ''`);
      check(noneHit === "没有匹配的语句", "无命中仍显示空态", noneHit);
      // 关闭语句库（再按一次快捷键）
      await evaluate(ws, `(() => { const el = document.querySelector('.cm-search'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(200);
      await pressHotkey("k", "KeyK", { ctrl: true, alt: true });
      await sleep(400);
      check(!(await evaluate(ws, `!!document.querySelector('.cm-search')`)), "再按 Ctrl+Alt+K 关闭语句库面板");
    }
  }

  // ============================================== ② Java 实体悬浮弹窗保存
  {
    check(await openFromTree("悬浮测试"), "打开 悬浮测试.md");
    const tableUp = await waitFor(ws, `!!document.querySelector('.cm-lp-table')`, 8000);
    check(tableUp, "表格渲染态出现");
    if (tableUp) {
      // 触发单元格悬浮（合成 mouseover：document 捕获监听）
      // 0.40.21 起悬浮只在指针真正压到表名/类名文本上才出卡：坐标取词文本的中心
      const hovered = await evaluate(
        ws,
        `(() => {
          const cell = [...document.querySelectorAll('.cm-lp-table td')].find((td) => td.textContent.includes('dtmappingmetadatadto'));
          if (!cell) return false;
          let r = cell.getBoundingClientRect();
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const text = n.nodeValue ?? '';
            const at = text.indexOf('dtmappingmetadatadto');
            if (at < 0) continue;
            const range = document.createRange();
            range.setStart(n, at);
            range.setEnd(n, at + 'dtmappingmetadatadto'.length);
            r = range.getBoundingClientRect();
            break;
          }
          cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
          return true;
        })()`,
      );
      check(hovered, "向含小写类名词的单元格派发 mouseover");
      const tipUp = hovered && (await waitFor(ws, `!!document.getElementById('qn-ddl-cell-tip')`, 3000));
      check(!!tipUp, "单元格悬浮弹出实体卡片");
      if (tipUp) {
        const info = await evaluate(
          ws,
          `(() => {
            const tip = document.getElementById('qn-ddl-cell-tip');
            return {
              title: tip?.querySelector('.qn-ddl-tip-title')?.textContent ?? '',
              saveBtn: !!tip?.querySelector('.qn-ddl-tip-save'),
            };
          })()`,
        );
        check(info.title === "Class: DtMappingMetaDataDto", "弹窗标题用库里真实类名（不是小写回退词）", JSON.stringify(info));
        // 点保存：此前校验用原始词查不到类名报「没有识别到这个类的定义」
        await evaluate(ws, `document.querySelector('#qn-ddl-cell-tip .qn-ddl-tip-save')?.click(); true`);
        await sleep(1500);
        const saved = await evaluate(
          ws,
          `(() => {
            const tip = document.getElementById('qn-ddl-cell-tip');
            const msg = tip?.querySelector('.qn-ddl-tip-message');
            return { text: msg?.textContent ?? '', isError: msg?.className.includes('is-error') ?? false };
          })()`,
        );
        check(
          !saved.isError && /已保存|没有变化/.test(saved.text) && !saved.text.includes("没有识别到"),
          "点保存成功（不再报「没有识别到这个类的定义」）",
          JSON.stringify(saved),
        );
        const libText = readFileSync(join(vault, ".quicknote", "Java实体.md"), "utf8");
        check(libText.includes("public class DtMappingMetaDataDto"), "实体库文件保持完好");
        // 关掉卡片
        await evaluate(ws, `document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); true`);
        await sleep(200);
      }
    }
  }

  // ============================================== ③ 表格右键导出 CSV
  {
    check(await openFromTree("表格导出"), "打开 表格导出.md");
    const tableUp = await waitFor(ws, `!!document.querySelector('.cm-lp-table')`, 8000);
    check(tableUp, "导出用表格渲染态出现");
    if (tableUp) {
      await evaluate(
        ws,
        `(() => {
          const cell = document.querySelector('.cm-lp-table td[data-row="1"][data-col="0"]');
          const r = cell.getBoundingClientRect();
          cell.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true,
            clientX: r.left + 10, clientY: r.top + 10,
          }));
          return true;
        })()`,
      );
      const menuUp = await waitFor(ws, `!!document.querySelector('.context-menu')`, 3000);
      check(menuUp, "表格单元格右键弹出自绘菜单");
      if (menuUp) {
        const labels = await evaluate(ws, `[...document.querySelectorAll('.context-menu button')].map((b) => b.textContent)`);
        check(labels.includes("导出为 CSV"), "右键菜单新增「导出为 CSV」项", JSON.stringify(labels));
        check(labels.includes("在上方插入行") && labels.includes("删除列"), "原有行列菜单项保留", JSON.stringify(labels));
        await evaluate(
          ws,
          `(() => {
            const btn = [...document.querySelectorAll('.context-menu button')].find((b) => b.textContent === '导出为 CSV');
            btn.click();
            return true;
          })()`,
        );
        const csvPath = join(vault, "导出", "表格导出-表格-1.csv");
        let exists = false;
        for (let i = 0; i < 30 && !exists; i += 1) {
          exists = existsSync(csvPath);
          if (!exists) await sleep(200);
        }
        check(exists, "导出文件落到 导出/表格导出-表格-1.csv（导出目录自动创建）", csvPath);
        if (exists) {
          const raw = readFileSync(csvPath, "utf8");
          check(raw.charCodeAt(0) === 0xfeff, "CSV 带 UTF-8 BOM（Excel 中文不乱码）");
          const body = raw.replace(/^\uFEFF/, "");
          const rows = body.split("\r\n");
          check(rows[0] === '"名称","备注"', "表头行导出正确", rows[0]);
          check(rows[1] === '"A\nB","含""引用"""', "数据行：<br> 还原换行、双引号双写转义", JSON.stringify(rows[1]));
          check(rows[2] === '"普通","第二行"', "其余数据行导出正确", rows[2]);
          check(rows.length === 3, "CSV 共 3 行（表头 + 2 数据行，不含分隔行）", String(rows.length));
        }
      }
    }
  }

  // ============================================== ④ 尖括号泛型彩虹
  {
    check(await openFromTree("代码彩虹"), "打开 代码彩虹.md");
    const codeUp = await waitFor(ws, `!!document.querySelector('.cm-lp-codeblock')`, 8000);
    check(codeUp, "代码块渲染态出现");
    if (codeUp) {
      const brackets = await waitFor(
        ws,
        `document.querySelectorAll('.cm-content span[class*="qn-bracket-"]').length > 0`,
        4000,
      );
      await sleep(300);
      const info = await evaluate(
        ws,
        `(() => {
          const all = [...document.querySelectorAll('.cm-content span[class*="qn-bracket-"]')];
          const byLevel = {};
          for (const el of all) {
            const m = [...el.classList].find((c) => c.startsWith('qn-bracket-'));
            byLevel[m] = (byLevel[m] ?? 0) + 1;
          }
          return { total: all.length, byLevel, texts: all.map((el) => el.textContent) };
        })()`,
      );
      check(info.total === 8, "四层泛型 + 菱形 + 括号全部着色（共 8 个括号字符）", JSON.stringify(info));
      check(
        (info.byLevel["qn-bracket-2"] ?? 0) === 2,
        "嵌套内层尖括号挂到第 2 档（成对同色）",
        JSON.stringify(info.byLevel),
      );
      check(
        info.texts.filter((t) => t === "<" || t === ">").length === 6,
        "尖括号 < > 均被着色（6 个：Map<> 一对 + 嵌套一对 + HashMap<> 菱形）",
        JSON.stringify(info.texts),
      );
    }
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

console.log(failures === 0 ? "\n12-16 下午反馈批冒烟全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
