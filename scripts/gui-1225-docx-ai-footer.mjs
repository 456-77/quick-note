// GUI 回归（0.40.18，12-24/12-25 反馈）：
//   1) docx 预览：表格宽出页面可用宽度（tblW 大于页面宽减左右页边距）时不再被
//      docx-preview 的固定页宽 + overflow 裁切——白纸按实际内容宽（scrollWidth）
//      扩宽并重新 fit，宽表格完整可见；
//      对照：正常页内表格的 docx 白纸宽度不被改动。
//   2) AI 对话输入框底部按钮响应式：宽面板单行；窄面板（右栏 220）自动折行，
//      所有按钮（+ / 选中文本 / Agent / 写操作需确认 / 模型 / 发送）都留在
//      输入框内不被裁切、无横向溢出。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1225-docx-ai-footer.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = Number(process.argv[2] ?? "9564");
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

// ---------------------------------------------------------------- mock 网关（只需配置在，不发请求）
const mock = createServer((req, res) => {
  if (req.method === "GET" && String(req.url).endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- docx 夹具
const writeDocx = (docxPath, { margin, gridCols, cell }) => {
  const grid = gridCols.map((w) => `<w:gridCol w:w="${w}"/>`).join("");
  const total = gridCols.reduce((a, b) => a + b, 0);
  const row1 = gridCols.map((_, i) => `<w:tc><w:tcPr><w:tcW w:w="${gridCols[i]}" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>列${i + 1}标题</w:t></w:r></w:p></w:tc>`).join("");
  const row2 = gridCols
    .map((_, i) => `<w:tc><w:tcPr><w:tcW w:w="${gridCols[i]}" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>${i === 1 || gridCols.length <= 3 ? cell : "内容" + (i + 1)}</w:t></w:r></w:p></w:tc>`)
    .join("");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:tbl><w:tblPr><w:tblW w:w="${total}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr>
<w:tblGrid>${grid}</w:tblGrid>
<w:tr>${row1}</w:tr>
<w:tr>${row2}</w:tr>
</w:tbl>
<w:p><w:r><w:t>文档结尾段落。</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="${margin}" w:bottom="1440" w:left="${margin}" w:header="851" w:footer="992" w:gutter="0"/><w:cols w:space="720" w:num="1"/></w:sectPr>
</w:body></w:document>`;
  const code = `
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED)
z.writestr('[Content_Types].xml', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>''')
z.writestr('_rels/.rels', '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>''')
z.writestr('word/document.xml', sys.argv[2])
z.close()
`;
  execFileSync("python", ["-I", "-c", code, docxPath, xml]);
};

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1225-docx-ai-${Date.now()}`);
const vault = join(work, "vault-1225").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
writeFileSync(
  join(vault, "测试笔记.md"),
  "# 测试笔记\n\n这是选中文本用的句子，包含关键字 mock-selection-phrase。\n",
  "utf8",
);
// 宽表：与真实简历同款参数（页边距 1800，表格 10753 twips 宽出页面 8306 可用宽）
writeDocx(join(vault, "宽表.docx"), {
  margin: 1800,
  gridCols: [2242, 148, 1134, 1843, 1131, 853, 281, 3121],
  cell: "拥有五年以上后端开发经验，熟悉微服务与数据库调优与性能优化相关工作。",
});
// 正常：页边距 1134，表格 9638 恰好等于页面可用宽（不应扩宽）
writeDocx(join(vault, "正常表.docx"), {
  margin: 1134,
  gridCols: [2240, 1300, 1620, 1350, 1050, 2078],
  cell: "普通内容",
});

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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}`);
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
  try { mock.close(); } catch {}
  for (const name of backupNames) {
    try { copyFileSync(join(backupDir, name), join(appConfigDir, name)); } catch {}
  }
};
process.on("exit", cleanup);

const waitReady = async () => {
  const ready = await waitFor(
    `!!document.querySelector(".vault-pill") && document.querySelectorAll(".tree-item").length > 0`,
    30000,
  );
  return !!ready;
};

const clickTreeFile = async (name) => {
  const ok = await evaluate(
    `(() => {
      const row = [...document.querySelectorAll(".tree-item.tree-file, .tree-file")].find(
        (n) => (n.querySelector(".tree-label")?.textContent ?? n.textContent ?? "").includes(${JSON.stringify(name)}),
      );
      if (!row) return false;
      row.click();
      return true;
    })()`,
  );
  await sleep(500);
  return ok;
};

const setViewport = async (width, height) => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(650);
};

const docxProbe = async () =>
  JSON.parse(
    await evaluate(
      `(() => {
        const host = document.querySelector(".file-preview-docx");
        const body = document.querySelector(".file-preview-body");
        const section = host?.querySelector("section.docx");
        const wrapper = host?.querySelector(".docx-wrapper");
        const table = host?.querySelector("table");
        if (!host || !body || !section) return JSON.stringify(null);
        const r = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; };
        return JSON.stringify({
          zoom: wrapper?.style.zoom ?? "",
          section: { ...r(section), cw: section.clientWidth, sw: section.scrollWidth, ow: section.offsetWidth, inlineW: section.style.width },
          table: table ? { ...r(table), ow: table.offsetWidth, sw: table.scrollWidth } : null,
          host: { ...r(host), cw: host.clientWidth, sw: host.scrollWidth },
          body: { ...r(body), cw: body.clientWidth, sw: body.scrollWidth },
        });
      })()`,
    ),
  );

const openDocx = async (name) => {
  await clickTreeFile(name);
  await sleep(350); // 等旧预览卸载，避免 waitFor 命中上一个 docx
  const ok = await waitFor(`!!document.querySelector(".file-preview-docx section.docx")`, 15000);
  await sleep(1400); // 等字体补测与二次 applyDocxLayout
  return ok;
};

const footerProbe = async () =>
  JSON.parse(
    await evaluate(
      `(() => {
        const footer = document.querySelector(".ai-input-footer");
        const wrap = document.querySelector(".ai-inputwrap");
        if (!footer || !wrap) return JSON.stringify(null);
        const fb = footer.getBoundingClientRect();
        const wb = wrap.getBoundingClientRect();
        const controls = [...footer.querySelectorAll("button")].map((el) => {
          const b = el.getBoundingClientRect();
          return {
            cls: String(el.className),
            text: (el.textContent || "").replace(/\\s+/g, "").slice(0, 24),
            l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom),
            w: Math.round(b.width), h: Math.round(b.height),
            cy: Math.round(b.top + b.height / 2),
          };
        });
        const rows = [];
        for (const c of controls) {
          const g = rows.find((g) => Math.abs(g.cy - c.cy) <= 9);
          if (g) g.items.push(c);
          else rows.push({ cy: c.cy, items: [c] });
        }
        return JSON.stringify({
          panelW: Math.round(document.querySelector(".ai-panel")?.getBoundingClientRect().width || 0),
          footer: { l: Math.round(fb.left), r: Math.round(fb.right), w: Math.round(fb.width), h: Math.round(fb.height), sw: footer.scrollWidth, cw: footer.clientWidth },
          wrap: { l: Math.round(wb.left), r: Math.round(wb.right), w: Math.round(wb.width), sw: wrap.scrollWidth, cw: wrap.clientWidth },
          controls,
          rowCount: rows.length,
        });
      })()`,
    ),
  );

const footerOk = (p) => ({
  noOverflow: p.controls.every((c) => c.l >= p.footer.l - 1 && c.r <= p.footer.r + 1),
  allVisible: p.controls.every((c) => c.w > 0 && c.h > 0),
  noScroll: p.footer.sw <= p.footer.cw + 1 && p.wrap.sw <= p.wrap.cw + 1,
});

const openNoteAndPanel = async () => {
  check(await clickTreeFile("测试笔记.md"), "打开测试笔记");
  await sleep(450);
  await waitFor(
    `window.__qnView && window.__qnView.state.doc.toString().includes("mock-selection-phrase")`,
    6000,
  );
  const selected = await evaluate(
    `(() => {
      const view = window.__qnView;
      if (!view) return false;
      const text = view.state.doc.toString();
      const phrase = "mock-selection-phrase";
      const idx = text.indexOf(phrase);
      if (idx < 0) return false;
      view.dispatch({ selection: { anchor: idx, head: idx + phrase.length } });
      view.focus();
      return true;
    })()`,
  );
  check(!!selected, "编辑器已选中一段文本（出现选中文本入口）");
  await waitFor(`!!document.querySelector(".ai-select-btn")`, 5000);
  await evaluate(
    `(() => {
      if (!document.querySelector(".ai-panel.is-active")) {
        const btn = [...document.querySelectorAll(".side-strip-right .sidebar-tab, .side-strip-left .sidebar-tab")].find(
          (b) => (b.textContent || "").includes("AI") || (b.getAttribute("title") || "").includes("AI"),
        );
        btn?.click();
      }
      return true;
    })()`,
  );
  await sleep(650);
  return waitFor(`!!document.querySelector(".ai-input-footer .ai-agent-mode-chip")`, 6000);
};

const reloadWithRightWidth = async (rightWidth) => {
  await evaluate(`localStorage.setItem("quicknote.ui.rightSidebarWidth", ${JSON.stringify(String(rightWidth))}); true`);
  await cdp("Page.reload", { ignoreCache: true });
  await sleep(950);
  await waitReady();
};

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
  await cdp("Runtime.enable");
  try {
    await setViewport(1400, 900);
  } catch {}
  check(await waitReady(), "应用启动并打开测试仓库");
  await waitFor(`localStorage.getItem("quicknote.vault") || false`, 15000);

  // 注入 AI 配置（仅需要模型列表；不发请求）
  await evaluate(
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "mock-model",
        aiModelList: ["mock-model"],
        aiExtraHeaders: "",
        aiWebMode: "tool",
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      return true;
    })()`,
  );
  await cdp("Page.reload", { ignoreCache: true });
  await sleep(950);
  await waitReady();

  // ============ ① 宽表格 docx 不被截断 ============
  check(await openDocx("宽表.docx"), "打开宽表.docx 预览");
  const w1400 = await docxProbe();
  check(!!w1400, "宽表 docx 渲染完成");
  check(
    w1400 && w1400.section.ow > 820 && w1400.section.ow > 794.5,
    "宽出页边距的表格把白纸扩到实际内容宽（>794px 原页面宽）",
    JSON.stringify(w1400?.section),
  );
  check(
    w1400 && w1400.table && w1400.table.r <= w1400.section.r + 1,
    "表格右缘完整落在白纸内（不再被 section 裁切）",
    JSON.stringify({ table: w1400?.table, section: w1400?.section }),
  );
  check(
    w1400 && w1400.section.sw <= w1400.section.cw + 1,
    "section 自身无被裁溢出内容（scrollWidth<=clientWidth）",
    JSON.stringify(w1400?.section),
  );

  // 窄视口：重新 fit 后表格仍完整（不因容器变窄被裁）
  for (const [vw, vh] of [[1000, 800], [820, 760]]) {
    await setViewport(vw, vh);
    const p = await docxProbe();
    check(
      p && p.table && p.table.r <= p.section.r + 1 && p.section.sw <= p.section.cw + 1,
      `视口 ${vw} 宽时表格仍在白纸内完整显示（fit 重算）`,
      JSON.stringify({ zoom: p?.zoom, table: p?.table, section: p?.section, body: p?.body }),
    );
    check(
      p && p.table && p.table.r <= p.body.l + Math.max(p.body.sw, p.body.cw) + 1,
      `视口 ${vw} 宽时内容可通过横向滚动到达（不超滚动范围）`,
      JSON.stringify({ table: p?.table, body: p?.body }),
    );
  }
  await setViewport(1400, 900);

  // 手动放大后仍不裁切（可横向滚动查看）
  const zoomed = await evaluate(
    `(async () => {
      const btn = [...document.querySelectorAll(".pdf-float-tools button")].find((b) => (b.getAttribute("aria-label") || "").includes("放大"));
      if (!btn) return "no-button";
      btn.click();
      await new Promise((r) => setTimeout(r, 350));
      return document.querySelector(".docx-wrapper")?.style.zoom ?? "none";
    })()`,
  );
  check(typeof zoomed === "string" && zoomed !== "no-button", "宽表预览有放大按钮并已点击", String(zoomed));
  const wZoom = await docxProbe();
  check(
    wZoom && wZoom.table && wZoom.table.r <= wZoom.section.r + 1 && wZoom.section.sw <= wZoom.section.cw + 1,
    "手动放大后表格仍完整在白纸内（无截断）",
    JSON.stringify({ zoom: wZoom?.zoom, table: wZoom?.table, section: wZoom?.section }),
  );
  await evaluate(
    `(() => {
      const btn = [...document.querySelectorAll(".pdf-float-tools button")].find((b) => (b.textContent || "").includes("适应"));
      btn?.click();
      return true;
    })()`,
  );
  await sleep(350);

  // 对照：正常页内表格不扩宽
  check(await openDocx("正常表.docx"), "打开正常表.docx 预览");
  const normal = await docxProbe();
  check(
    normal && normal.section.ow >= 780 && normal.section.ow <= 800 && normal.section.sw <= normal.section.cw + 1,
    "正常页内表格的 docx 白纸保持原页面宽（不被误扩宽）",
    JSON.stringify({ section: normal?.section, table: normal?.table }),
  );
  check(
    normal && normal.table && normal.table.r <= normal.section.r + 1,
    "正常表表格完整在白纸内",
    JSON.stringify({ table: normal?.table, section: normal?.section }),
  );

  // ============ ② AI 输入框底部按钮响应式 ============
  // 宽档：右栏偏好 520 → 输入框足以单行
  await reloadWithRightWidth(520);
  check(await openNoteAndPanel(), "宽右栏（520）下 AI 面板与底部按钮就绪");
  const wide = await footerProbe();
  check(!!wide, "宽档读取到底部按钮布局");
  const wideOk = wide ? footerOk(wide) : null;
  check(wide && wideOk.noOverflow, "宽档所有按钮都在底部工具条内（不溢出）", JSON.stringify(wide));
  check(wide && wideOk.allVisible, "宽档所有按钮可见", JSON.stringify(wide?.controls));
  check(wide && wideOk.noScroll, "宽档输入框无横向滚动溢出", JSON.stringify({ footer: wide?.footer, wrap: wide?.wrap }));
  check(
    wide && wide.controls.length >= 6 && wide.controls.some((c) => c.cls.includes("ai-select-btn")) && wide.controls.some((c) => c.cls.includes("ai-send")),
    "宽档按钮齐全（+ / 选中文本 / Agent / 写操作需确认 / 模型 / 发送）",
    JSON.stringify(wide?.controls.map((c) => c.cls)),
  );
  check(wide && wide.rowCount === 1, "宽档按钮单行排布", JSON.stringify({ rows: wide?.rowCount, h: wide?.footer.h, panelW: wide?.panelW }));

  // 窄档：右栏偏好 220 → 自动折行且不裁切
  await reloadWithRightWidth(220);
  check(await openNoteAndPanel(), "窄右栏（220）下 AI 面板与底部按钮就绪");
  const narrow = await footerProbe();
  check(!!narrow, "窄档读取到底部按钮布局");
  const narrowOk = narrow ? footerOk(narrow) : null;
  check(
    narrow && narrowOk.noOverflow,
    "窄档所有按钮仍在工具条内（不再截断「写操作需确认」等按钮）",
    JSON.stringify({ footer: narrow?.footer, controls: narrow?.controls }),
  );
  check(narrow && narrowOk.allVisible, "窄档所有按钮可见（宽高 > 0）", JSON.stringify(narrow?.controls));
  check(narrow && narrowOk.noScroll, "窄档输入框无横向滚动溢出", JSON.stringify({ footer: narrow?.footer, wrap: narrow?.wrap }));
  check(
    narrow && narrow.controls.length >= 6,
    "窄档按钮齐全",
    JSON.stringify(narrow?.controls.map((c) => c.cls)),
  );
  check(
    narrow && wide && narrow.rowCount >= 2 && narrow.footer.h > wide.footer.h + 4,
    "窄档自动折成多行（高度高于宽档单行）",
    JSON.stringify({ narrowRows: narrow?.rowCount, narrowH: narrow?.footer.h, wideH: wide?.footer.h, panelW: narrow?.panelW }),
  );
  // 窄档下每个按钮的文案完整显示（按钮宽度 >= 内容最小宽：文本不截断）
  const chipClipped = narrow
    ? await evaluate(
        `(() => {
          const f = document.querySelector(".ai-input-footer");
          if (!f) return ["no-footer"];
          const clipped = [];
          for (const el of f.querySelectorAll("button")) {
            const r = el.getBoundingClientRect();
            const fr = f.getBoundingClientRect();
            if (r.right > fr.right + 1 || r.left < fr.left - 1) clipped.push((el.textContent || "").replace(/\\s+/g, "") || el.className);
            // 按钮自身文本溢出（scrollWidth > clientWidth 表示文字被内部裁）
            if (el.scrollWidth > el.clientWidth + 1) clipped.push("self:" + ((el.textContent || "").replace(/\\s+/g, "") || el.className));
          }
          return clipped;
        })()`,
      )
    : ["no-data"];
  check(Array.isArray(chipClipped) && chipClipped.length === 0, "窄档按钮文字未被内部裁切", JSON.stringify(chipClipped));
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
