// 12-17 反馈批冒烟（隔离实例 + 无 argv 启动，用 localStorage.quicknote.vault 开仓库）：
// ① 阅读态向上滚动稳定性：多表格长文档初始高度图不再把表格估成一行
//    （TableWidget/MermaidWidget/HtmlWidget estimatedHeight）——向上滚逐格 -80px，
//    不出现高度重测量引发的 scrollTop 反向跳（旧实现 +790/+1205px、用户看到跳到开头附近）
// ② CSV 文件预览：fileKindOf(csv)=spreadsheet → FilePreview 走 SpreadsheetPreview
//    （引号内逗号/换行、双引号转义、UTF-8 BOM、GBK 兜底、列筛选、只读不可编辑）
//
// 前置：gui-test 标识 debug 构建（内嵌 dist 快照）；改动后先 tauri build --debug --no-bundle。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9547";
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

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1217-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(join(vault, ".quicknote"), { recursive: true });

// ① 多表格长文档（≈用户反馈的 kkfileview 测试报告结构：表格 + 代码块 + 段落混排）
const docLines = ["# 表格滚动测试", "", "> 多张表格 + 代码块混排的长文档。", ""];
for (let s = 1; s <= 6; s += 1) {
  docLines.push(`## 第 ${s} 节 · 排障对照`, "");
  docLines.push("| 现象 | 含义 | 处理 |");
  docLines.push("| --- | --- | --- |");
  for (let r = 0; r < 7; r += 1) {
    docLines.push(
      `| 第 ${s} 节现象 ${r}：请求超时或返回 401 | 授权码无效、已使用或已过期（第 ${r} 条） | 检查两边配置并重新从业务系统点预览 ${r} |`,
    );
  }
  docLines.push("", `第 ${s} 节正文段落，穿插在表格和代码块之间，模拟真实运维笔记的混排结构。`, "");
  docLines.push("```bash");
  for (let r = 0; r < 10; r += 1) {
    docLines.push(`docker logs --tail 100 service_${s} | grep -E 'error|warn'  # 第 ${r} 行检查`);
  }
  docLines.push("```", "");
  docLines.push("| 序号 | 限制 | 建议 |");
  docLines.push("| --- | --- | --- |");
  for (let r = 0; r < 5; r += 1) {
    docLines.push(`| ${r + 1} | 第 ${s} 节限制说明 ${r} | 对应改进建议 ${r}（加长文本） |`);
  }
  docLines.push("");
}
writeFileSync(join(vault, "表格滚动.md"), docLines.join("\n"), "utf8");

// ② CSV：UTF-8 BOM + 引号内逗号/换行 + 转义双引号
writeFileSync(
  join(vault, "数据.csv"),
  '\uFEFF名称,数量,备注\n苹果,3,"甜,脆"\n"香蕉\n（大）",5,"含 ""引号"""\n',
  "utf8",
);
// GBK 编码：名称,值 / 中文,1（Excel 中文版默认 ANSI 导出，UTF-8 解码失败走 GB18030）
writeFileSync(
  join(vault, "gbk.csv"),
  Buffer.from([0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xd6, 0xb5, 0x0a, 0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x0a]),
);

const udf = join(work, "udf");
mkdirSync(udf, { recursive: true });
const child = spawn(exe, [], {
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
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  } catch {}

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
      return items.length > 0 && items.some((e) => e.textContent.includes('表格滚动'));
    })()`,
    25000,
  );
  check(booted, "应用就绪（临时仓库已打开，文件树可见夹具）");

  // ============================================== ① 阅读态向上滚动稳定性
  {
    check(await openFromTree("表格滚动.md"), "点开多表格长文档");
    check(
      await waitFor(ws, `window.__qnView && window.__qnView.state.doc.lines > 180`, 15000),
      "长文档装载（>180 行）",
    );
    await sleep(1200);
    const h0 = await evaluate(ws, `(() => window.__qnView?.scrollDOM.scrollHeight ?? 0)()`);
    // 直接定位到文档中下部（模拟恢复阅读位置/拖滚动条），再逐格向上滚
    await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        const block = view.lineBlockAt(view.state.doc.line(160).from);
        view.scrollDOM.scrollTop = block.top;
        return true;
      })()`,
    );
    await sleep(900);
    const center = await evaluate(
      ws,
      `(() => {
        const r = window.__qnView.scrollDOM.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
    );
    let prevTop = await evaluate(ws, `window.__qnView.scrollDOM.scrollTop`);
    const tops = [prevTop];
    let maxRise = 0;
    for (let i = 0; i < 90; i += 1) {
      await cdp(ws, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: center.x,
        y: center.y,
        deltaX: 0,
        deltaY: -80,
        button: "none",
      });
      await sleep(70);
      const top = await evaluate(ws, `window.__qnView.scrollDOM.scrollTop`);
      const rise = top - prevTop;
      if (rise > maxRise) maxRise = rise;
      tops.push(top);
      prevTop = top;
      if (top <= 0) break;
    }
    const h1 = await evaluate(ws, `window.__qnView.scrollDOM.scrollHeight`);
    console.log(`  高度图：初始 ${h0} → 滚动后 ${h1}（${((h0 / h1) * 100).toFixed(1)}%）；向上滚 ${tops.length - 1} 步，最大反向抬升 ${maxRise}px`);
    check(h0 >= h1 * 0.85, "初始高度图接近实测高度（块级 widget estimatedHeight 估算生效）", `h0=${h0} h1=${h1}`);
    check(maxRise <= 30, "向上滚动逐格平滑（无高度重测量引发的 scrollTop 反向跳）", `maxRise=${maxRise}px`);
    check(prevTop <= 0.5, "持续向上滚顺利到达文档顶部", `top=${prevTop}`);
  }

  // ============================================== ② CSV 文件预览
  {
    check(await openFromTree("数据.csv"), "点开 CSV 文件（预览标签）");
    const tableUp = await waitFor(ws, `!!document.querySelector('.file-preview-xlsx .xlsx-table')`, 10000);
    check(tableUp, "CSV 渲染成表格预览（SpreadsheetPreview）");
    await waitFor(ws, `(document.querySelector('.xlsx-toolbar-count')?.textContent ?? '').includes('共 2 行')`, 5000);
    const snap = await evaluate(
      ws,
      `(() => ({
        count: document.querySelector('.xlsx-toolbar-count')?.textContent ?? '',
        heads: [...document.querySelectorAll('.xlsx-table thead .xlsx-th-label')].map((el) => el.textContent),
        rows: [...document.querySelectorAll('.xlsx-table tbody tr')].map((tr) =>
          [...tr.querySelectorAll('td')].map((td) => td.textContent)),
      }))()`,
    );
    console.log("  CSV 表格:", JSON.stringify(snap));
    check(snap.count.includes("共 2 行"), "CSV 行数正确（表头之外的 2 个数据行）", snap.count);
    check(snap.heads.join("|") === "名称|数量|备注", "CSV 表头（去 BOM / 中文列名）", snap.heads.join("|"));
    check(
      snap.rows.length === 2 &&
        snap.rows[0][0] === "苹果" &&
        snap.rows[0][1] === "3" &&
        snap.rows[0][2] === "甜,脆",
      "引号内逗号不被切列（甜,脆）",
      JSON.stringify(snap.rows[0]),
    );
    check(
      snap.rows[1][0].includes("香蕉") && snap.rows[1][0].includes("（大）"),
      "引号内换行保留在单元格（香蕉 / （大））",
      JSON.stringify(snap.rows[1][0]),
    );
    check(snap.rows[1][2] === '含 "引号"', "双引号转义还原（含 \"引号\"）", JSON.stringify(snap.rows[1][2]));

    // 列筛选可复用：点「备注」列筛选按钮 → 面板值列出来
    const filterOpened = await evaluate(
      ws,
      `(() => {
        const th = [...document.querySelectorAll('.xlsx-table thead th')].find((el) => el.textContent.includes('备注'));
        const btn = th?.querySelector('.xlsx-filter-btn');
        btn?.click();
        return !!btn;
      })()`,
    );
    await sleep(300);
    const filterValues = await evaluate(
      ws,
      `[...document.querySelectorAll('.xlsx-filter-pop .xlsx-filter-value-text')].map((el) => el.textContent)`,
    );
    check(
      filterOpened && filterValues.includes("甜,脆") && filterValues.includes('含 "引号"'),
      "CSV 复用列筛选面板（备注列值含引号/逗号原样）",
      JSON.stringify(filterValues),
    );
    await cdp(ws, "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(300);

    // CSV 只读：双击单元格不出编辑输入框
    await evaluate(
      ws,
      `(() => {
        const td = document.querySelector('.xlsx-table tbody td');
        td?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
    await sleep(300);
    const editInput = await evaluate(ws, `!!document.querySelector('.xlsx-cell-input')`);
    check(!editInput, "CSV 只读预览（双击不出单元格编辑框）");

    // GBK 编码 CSV：UTF-8 解码失败走 GB18030 兜底
    check(await openFromTree("gbk.csv"), "点开 GBK 编码 CSV");
    const gbkUp = await waitFor(ws, `(document.querySelector('.xlsx-toolbar-count')?.textContent ?? '').includes('共 1 行')`, 8000);
    const gbk = await evaluate(
      ws,
      `({
        heads: [...document.querySelectorAll('.xlsx-table thead .xlsx-th-label')].map((el) => el.textContent),
        first: [...document.querySelectorAll('.xlsx-table tbody tr')][0]?.textContent ?? '',
      })`,
    );
    check(
      gbkUp && gbk.heads.join("|") === "名称|值" && gbk.first.includes("中文") && gbk.first.includes("1"),
      "GBK 编码 CSV 正常解码预览（名称|值 / 中文 / 1）",
      JSON.stringify(gbk),
    );
  }

  console.log(failures === 0 ? "\n12-17 反馈批验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
