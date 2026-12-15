// 12-07/12-08 反馈批冒烟（隔离实例，debug gui-test 版 + Vite）：
// ①工作文件分类内文件缩进 42px（分类头 8px），支持拖拽改变分类 / 拖回根目录
// ②右键「整理附件到附件目录…」：扫描出 3 个附件 → 确认横幅 → 移动 + 改写正文引用；
//   附件目录预置同名文件，验证自动改名不覆盖 + 引用同步（12-07 补充第 3 条）
//③右键菜单含「导出 Markdown 压缩包…」；Rust export_note_zip 直接调用产出可读 zip
//④DOCX 预览：默认 fit ≤100%、左右不截断、浮条放大/适应（12-08 15:02/15:08）
// 前置：npm run dev；npm run tauri build -- --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9493";
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error("找不到 exe（先构建 gui-test debug 版，或 QN_TEST_EXE 指向 dev 版）");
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

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1207-${Date.now()}`);
const vault = join(work, "仓库");
const noteDir = join(vault, "附件整理示例");
mkdirSync(join(noteDir, "图片和附件"), { recursive: true });
mkdirSync(join(vault, "attachments"), { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const noteRel = "附件整理示例/示例笔记.md";
writeFileSync(
  join(vault, ".quicknote", "quick-daily-note.json"),
  JSON.stringify({ pastedImageFolder: "attachments" }),
  "utf8",
);
writeFileSync(
  join(noteDir, "示例笔记.md"),
  [
    "# 示例笔记",
    "",
    "![a](图片和附件/image%2018.png)",
    "![b](<图片和附件/a (1).png>)",
    "![[Pasted local.png]]",
    "",
  ].join("\n"),
  "utf8",
);
// 假 PNG 字节即可：本批测只关心移动与链接，不渲染图片
writeFileSync(join(noteDir, "图片和附件", "image 18.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
writeFileSync(join(noteDir, "图片和附件", "a (1).png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]));
writeFileSync(join(vault, "Pasted local.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 8, 9]));
// 12-07 补充需求「考虑文档中附件名称和仓库中已有附件名称冲突」：附件目录预置同名文件
const existingAttachment = Buffer.from("EXISTING-ATTACHMENT");
writeFileSync(join(vault, "attachments", "image 18.png"), existingAttachment);
writeFileSync(join(vault, "根文件.md"), "# 根文件\n\n内容。\n", "utf8");

// 最小 docx（docx-preview 只需 content types / rels / document.xml）：
// 用于验证「docx 支持缩放 + 窄面板不截断」
const docxPath = join(vault, "测试文档.docx");
execFileSync("python", [
  "-I",
  "-c",
  [
    "import sys, zipfile",
    "z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED)",
    "z.writestr('[Content_Types].xml', '''<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
    "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>",
    "<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
    "<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>",
    "</Types>''')",
    "z.writestr('_rels/.rels', '''<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
    "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>",
    "</Relationships>''')",
    "z.writestr('word/document.xml', '''<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
    "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>",
    "<w:p><w:r><w:t>Hello DOCX 测试</w:t></w:r></w:p>",
    "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr>",
    "</w:body></w:document>''')",
    "z.close()",
  ].join("\n"),
  docxPath,
]);
const zipDest = join(work, "导出产物.zip");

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
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const list = await res.json();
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
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 20000);

  // ---------------------------------------------------------------- 工作文件配置
  // 启动早期 .cm-content 可能已挂载但仓库键还没落盘（偶发）：先等 VAULT_KEY 有值
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");
  await evaluate(ws, `(() => {
    const vaultKey = ${JSON.stringify(vaultKey)};
    localStorage.setItem("quicknote.workingFiles.v1", JSON.stringify({
      [vaultKey]: ${JSON.stringify([noteRel, "根文件.md"])},
    }));
    localStorage.setItem("quicknote.workingFileGroups.v1", JSON.stringify({
      [vaultKey]: { groups: ["测试分类"], paths: { ${JSON.stringify(noteRel)}: "测试分类" } },
    }));
    return true;
  })()`);
  await cdp(ws, "Page.reload", { ignoreCache: true });
  await sleep(1800);
  await waitFor(ws, `!!document.querySelector(".cm-content")`, 20000);
  await evaluate(ws, `(() => {
    for (const b of document.querySelectorAll(".side-strip-left .left-view-tab")) {
      if ((b.title || "").includes("工作文件")) { b.click(); break; }
    }
    return true;
  })()`);
  await waitFor(ws, `!!document.querySelector(".tree-group-head")`, 10000);

  // ============ ① 分类内缩进 ============
  const diag = await evaluate(ws, `(() => ({
    strip: [...document.querySelectorAll(".side-strip-left .left-view-tab")].map((b) => ({ title: b.title, text: b.textContent })),
    treeText: (document.querySelector(".tree")?.textContent ?? "").slice(0, 160),
    treeChildren: document.querySelector(".tree")?.children.length ?? null,
    working: localStorage.getItem("quicknote.workingFiles.v1"),
    groups: localStorage.getItem("quicknote.workingFileGroups.v1"),
    vaultKey: localStorage.getItem("quicknote.vault"),
  }))()`);
  const layout = await evaluate(ws, `(() => {
    const rowOf = (name) =>
      [...document.querySelectorAll(".tree-item.tree-file")].find((n) => n.querySelector(".tree-label")?.textContent === name);
    const head = document.querySelector(".tree-group-head");
    const grouped = rowOf("示例笔记.md");
    const rootRow = rowOf("根文件.md");
    const px = (el) => (el ? Number.parseFloat(getComputedStyle(el).paddingLeft) : null);
    return {
      head: px(head),
      grouped: px(grouped),
      root: px(rootRow),
      inGroup: !!grouped?.closest(".tree-group"),
      guideLines: grouped ? grouped.querySelectorAll(".tree-guides").length : 0,
    };
  })()`);
  check(layout.head === 8 && layout.grouped === 42 && layout.root === 8, "分类头 8 / 分类内文件 42 / 根文件 8", JSON.stringify(layout) + " diag=" + JSON.stringify(diag));  check(layout.inGroup, "分类内文件仍归属分类容器");
  check(layout.guideLines >= 1, "分类内文件带层级竖线（depth 1）", String(layout.guideLines));

  // ============ ①b 拖拽归类（合成 DragEvent 直接打到分类容器） ============
  const dragResult = await evaluate(ws, `(async () => {
    const vaultKey = localStorage.getItem("quicknote.vault") || "";
    const group = document.querySelector(".tree-group");
    const dt = new DataTransfer();
    dt.setData("application/x-quicknote-tree-entry", "根文件.md");
    group.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 120));
    group.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 500));
    const raw = JSON.parse(localStorage.getItem("quicknote.workingFileGroups.v1") || "{}");
    return raw[vaultKey]?.paths ?? {};
  })()`);
  check(dragResult["根文件.md"] === "测试分类", "拖到分类头：文件归类写入 localStorage", JSON.stringify(dragResult));
  await sleep(400);
  const movedRow = await evaluate(ws, `(() => {
    const row = [...document.querySelectorAll(".tree-item.tree-file")].find(
      (n) => n.querySelector(".tree-label")?.textContent === "根文件.md",
    );
    return row ? Number.parseFloat(getComputedStyle(row).paddingLeft) : null;
  })()`);
  check(movedRow === 42, "拖拽后该行进入分类缩进（42）", String(movedRow));

  // ============ ② 右键菜单 + 整理附件 ============
  await evaluate(ws, `(() => {
    for (const b of document.querySelectorAll(".side-strip-left .left-view-tab")) {
      if ((b.title || "").includes("知识库")) { b.click(); break; }
    }
    return true;
  })()`);
  await sleep(600);
  await waitFor(
    ws,
    `!![...document.querySelectorAll(".tree-item.tree-file")].find((n) => n.querySelector(".tree-label")?.textContent === "示例笔记.md")`,
    10000,
  );
  const menuItems = await evaluate(ws, `(async () => {
    const row = [...document.querySelectorAll(".tree-item.tree-file")].find(
      (n) => n.querySelector(".tree-label")?.textContent === "示例笔记.md",
    );
    if (!row) return ["no-row"];
    const rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2,
      clientX: rect.left + 40, clientY: rect.top + 8,
    }));
    await new Promise((r) => setTimeout(r, 400));
    return [...document.querySelectorAll(".context-menu button")].map((b) => b.textContent.trim());
  })()`);
  check(menuItems.includes("整理附件到附件目录…"), "文件右键有「整理附件到附件目录…」", JSON.stringify(menuItems));
  check(menuItems.includes("导出 Markdown 压缩包…"), "文件右键有「导出 Markdown 压缩包…」", JSON.stringify(menuItems));
  await evaluate(ws, `(() => {
    [...document.querySelectorAll(".context-menu button")]
      .find((b) => b.textContent.includes("整理附件到附件目录"))?.click();
    return true;
  })()`);
  const banner = await waitFor(
    ws,
    `(() => {
      const b = document.querySelector(".banner-warn");
      return b && b.textContent.includes("个附件要移动到") ? b.textContent : false;
    })()`,
    6000,
  );
  check(
    typeof banner === "string" && banner.includes("3") && banner.includes("attachments"),
    "确认横幅显示 3 个附件与目标目录",
    String(banner),
  );
  await evaluate(ws, `(() => {
    [...document.querySelectorAll(".banner-warn button")]
      .find((b) => b.textContent.includes("移动并更新引用"))?.click();
    return true;
  })()`);
  await sleep(2500);

  const movedFiles = {
    a: existsSync(join(vault, "attachments", "image 18 1.png")),
    b: existsSync(join(vault, "attachments", "a (1).png")),
    wiki: existsSync(join(vault, "attachments", "Pasted local.png")),
    existingKept: readFileSync(join(vault, "attachments", "image 18.png")).equals(existingAttachment),
    oldGone:
      !existsSync(join(noteDir, "图片和附件", "image 18.png")) &&
      !existsSync(join(noteDir, "图片和附件", "a (1).png")) &&
      !existsSync(join(vault, "Pasted local.png")),
  };
  check(
    movedFiles.a && movedFiles.b && movedFiles.wiki,
    "3 个附件都移动到 attachments/（同名自动改名）",
    JSON.stringify(movedFiles),
  );
  check(movedFiles.existingKept, "附件目录已有同名文件未被覆盖（12-07 第 3 条）");
  check(movedFiles.oldGone, "原位置的附件已移走（不是拷贝）");
  const updated = readFileSync(join(noteDir, "示例笔记.md"), "utf8");
  check(
    updated.includes("![a](../attachments/image%2018%201.png)"),
    "重名冲突后引用同步指向改名文件",
    updated.split("\n")[2],
  );
  check(
    updated.includes("![b](<../attachments/a%20(1).png>)"),
    "带空格/括号的引用保留 <> 包裹与 %20",
    updated.split("\n")[3],
  );
  check(updated.includes("![[Pasted local.png]]"), "wiki 引用按文件名保持可用");

  // ============ ③ DOCX 缩放 + 适应宽度（12-08 15:02/15:08） ============
  const docxProbe = await evaluate(ws, `(async () => {
    const row = [...document.querySelectorAll(".tree-item.tree-file")].find(
      (n) => n.querySelector(".tree-label")?.textContent === "测试文档.docx",
    );
    if (!row) return { error: "no-row" };
    row.click();
    await new Promise((r) => setTimeout(r, 2600));
    const host = document.querySelector(".file-preview-docx");
    const wrapper = host?.querySelector(".docx-wrapper");
    if (!host || !wrapper) {
      return { error: "no-preview", text: document.querySelector(".file-preview-body")?.textContent?.slice(0, 80) };
    }
    const hb = host.getBoundingClientRect();
    const wb = wrapper.getBoundingClientRect();
    return {
      zoom: wrapper.style.zoom,
      fitsLeft: wb.left >= hb.left - 1,
      fitsRight: wb.right <= hb.right + 1,
      tools: !!document.querySelector(".pdf-float-tools"),
      hostWidth: Math.round(hb.width),
      pageWidth: Math.round((wrapper.querySelector("section.docx")?.getBoundingClientRect().width) ?? 0),
    };
  })()`);
  check(
    !docxProbe.error && Number.parseFloat(docxProbe.zoom) <= 1.001,
    "DOCX 预览默认按 fit 落地缩放（≤100%）",
    JSON.stringify(docxProbe),
  );
  check(docxProbe.fitsLeft === true && docxProbe.fitsRight === true, "DOCX 页面左右不再被截断", JSON.stringify(docxProbe));
  check(docxProbe.tools === true, "DOCX 预览出现缩放浮条（放大/缩小/适应）");
  const docxZoomed = await evaluate(ws, `(async () => {
    const btn = [...document.querySelectorAll(".pdf-float-tools button")].find(
      (b) => b.getAttribute("aria-label") === "放大",
    );
    if (!btn) return "no-button";
    btn.click();
    await new Promise((r) => setTimeout(r, 350));
    return document.querySelector(".docx-wrapper")?.style.zoom ?? "none";
  })()`);
  check(
    typeof docxZoomed === "string" && Number.parseFloat(docxZoomed) > Number.parseFloat(docxProbe.zoom) - 0.001,
    "DOCX 点「放大」倍率上升",
    String(docxZoomed),
  );
  const docxFitAgain = await evaluate(ws, `(async () => {
    const btn = [...document.querySelectorAll(".pdf-float-tools button")].find((b) => b.textContent.trim() === "适应");
    if (!btn) return "no-button";
    btn.click();
    await new Promise((r) => setTimeout(r, 350));
    return document.querySelector(".docx-wrapper")?.style.zoom ?? "none";
  })()`);
  check(
    Math.abs(Number.parseFloat(docxFitAgain) - Number.parseFloat(docxProbe.zoom)) < 0.001,
    "DOCX 点「适应」回到初始 fit 倍率",
    String(docxFitAgain),
  );

  // ============ ④ 导出压缩包（直接调 Rust 命令，绕过原生保存对话框） ============
  const zipBytes = await evaluate(ws, `(async () => {
    const res = await window.__TAURI_INTERNALS__.invoke("export_note_zip", {
      vault: ${JSON.stringify(vault)},
      noteName: "导出示例.md",
      noteContent: "![x](attachments/image%2018.png)",
      entries: [{ name: "attachments/image 18.png", path: "attachments/image 18.png" }],
      dest: ${JSON.stringify(zipDest)},
    });
    return res;
  })()`);
  check(typeof zipBytes === "number" && zipBytes > 0 && existsSync(zipDest), "export_note_zip 产出压缩包", String(zipBytes));
  if (existsSync(zipDest)) {
    const info = execFileSync(
      "python",
      [
        "-I",
        "-c",
        [
          "import json,sys,zipfile",
          "z=zipfile.ZipFile(sys.argv[1])",
          "print(json.dumps({'names':z.namelist(),'body':z.read('导出示例.md').decode('utf-8')}))",
        ].join(";"),
        zipDest,
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(info);
    check(
      parsed.names.includes("导出示例.md") && parsed.names.includes("attachments/image 18.png"),
      "包内 = 笔记（根）+ attachments/ 附件",
      JSON.stringify(parsed.names),
    );
    check(parsed.body === "![x](attachments/image%2018.png)", "包内笔记正文与传入内容一致", parsed.body);
  }
} catch (e) {
  console.error("冒烟失败：", e);
  failures += 1;
} finally {
  try { ws?.close(); } catch {}
  child.kill();
  await sleep(600);
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
