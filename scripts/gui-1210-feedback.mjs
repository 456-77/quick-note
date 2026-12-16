// 12-10 反馈批冒烟（隔离实例 + mock 对话网关）：
// ①AI 多会话并行：A 慢请求跑着时新建 B 发送，两个请求并发；B 完成 A 仍在跑；
//   切换对话底部状态互不干扰；停止只停当前会话（12-10 14:55）
// ②历史对话重命名（行内输入 + localStorage title/titleLocked）（14:57）
// ③回复下方「工作时刻 HH:mm」；工具折叠头「已工作 mm:ss · N 个工具调用」（14:01）
// ④折叠态过滤空 text 块：注入含空块的历史会话，折叠后只有正文（13:43）
// ⑤选中文本 chip 在输入框内部（无 .ai-context-row 常驻空行）（13:44 + 15:12）
// ⑥后台完成红点：面板收起 → 完成 → 右缘 AI 红点；打开 AI 面板红点消失；
//   Rust set_taskbar_badge 命令可用（14:39）
// ⑦草稿视图：只列文件名含「草稿」的笔记（17:29）
// ⑧docx：宿主铺满（无 860 上限）、放大后由预览容器横向滚动（17:34）
// 前置：npm run dev；npx tauri build --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";

const port = process.argv[2] ?? "9497";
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
  if (r.exceptionDetails) {
    throw new Error(`页面内异常: ${r.exceptionDetails.text}\n${r.result?.description ?? ""}`);
  }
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
const tripleClick = async (ws, x, y) => {
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  for (let count = 1; count <= 3; count += 1) {
    await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: count });
    await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: count });
  }
};
const centerOf = (ws, selector, text = "") =>
  evaluate(
    ws,
    `(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = ${text ? `nodes.find((n) => n.textContent.includes(${JSON.stringify(text)}))` : "nodes[0]"};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 3 || r.height < 3) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
const clickSelector = async (ws, selector, text = "") => {
  const spot = await centerOf(ws, selector, text);
  if (!spot) return false;
  await clickReal(ws, spot.x, spot.y);
  await sleep(180);
  return true;
};
const typeInto = async (ws, text) => {
  await cdp(ws, "Input.insertText", { text });
  await sleep(120);
};
const enterKey = async (ws) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(160);
};

// ---------------------------------------------------------------- mock 网关
// 按最后一条 user 文本决定延迟：含「慢」= 8s，否则 0.8s；记录并发峰值与请求体
const state = { peak: 0, active: 0, requests: [] };
const mock = http.createServer((req, res) => {
  if (req.method === "GET" && String(req.url).endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
    return;
  }
  if (req.method === "POST" && String(req.url).endsWith("/chat/completions")) {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      state.requests.push(body);
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
      const delay = text.includes("慢") ? 8000 : 800;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({
            id: "mock-1",
            object: "chat.completion.chunk",
            created: Date.now(),
            model: "mock-model",
            choices: [{ index: 0, delta: { content: `已处理：${text.slice(0, 40)}` }, finish_reason: null }],
          })}\n\n`,
        );
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              id: "mock-1",
              object: "chat.completion.chunk",
              created: Date.now(),
              model: "mock-model",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          state.active -= 1;
        }, 120);
      }, delay);
      req.on("close", () => {
        // 客户端停止：连接先关，回调里不再 end
      });
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1210-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
writeFileSync(join(vault, "测试笔记.md"), "# 测试笔记\n\n第一行正文，用于三击选中。\n\n第二行。\n", "utf8");
writeFileSync(join(vault, "普通笔记.md"), "# 普通笔记\n\n内容。\n", "utf8");
writeFileSync(join(vault, "2026-12-10 项目-草稿.md"), "# 项目草稿\n\n草稿内容。\n", "utf8");

// 最小 docx（与 gui-1207 同款）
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
    "<w:p><w:r><w:t>Hello DOCX 测试 12-10</w:t></w:r></w:p>",
    "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\"/></w:sectPr>",
    "</w:body></w:document>''')",
    "z.close()",
  ].join("\n"),
  docxPath,
]);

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
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    mock.close();
  } catch {}
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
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
  // 视口放大到 1800×900：docx「铺满」断言需要宽视口（左右栏占掉后编辑区仍 > 860）
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width: 1800,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch {
    // 覆盖失败就按当前尺寸继续
  }
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);
  check(true, "应用启动");

  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");

  // 注入 AI 配置 + 一条含空 text 块的历史会话，然后 reload
  await evaluate(
    ws,
    `(() => {
      const raw = localStorage.getItem("quicknote.settings");
      const settings = raw ? JSON.parse(raw) : {};
      Object.assign(settings, {
        aiBaseUrl: "http://127.0.0.1:${mockPort}/v1",
        aiApiKey: "smoke-key",
        aiModel: "mock-model",
        aiModelList: ["mock-model"],
        aiExtraHeaders: "",
        aiWebMode: "tool"
      });
      localStorage.setItem("quicknote.settings", JSON.stringify(settings));
      const now = Date.now();
      const vault = localStorage.getItem("quicknote.vault") || "";
      localStorage.setItem("quicknote.aiChatSessions.v1:" + vault, JSON.stringify({
        sessions: [{
          id: "smoke-empty-block",
          title: "空块折叠会话",
          createdAt: now - 120000,
          updatedAt: now - 90000,
          turns: [
            { role: "user", content: "历史提问", display: "历史提问" },
            { role: "assistant", content: "\\n\\n正式正文", elapsedMs: 65000, finishedAt: now - 90000, blocks: [
              { kind: "text", text: "" },
              { kind: "tool", id: "t1", name: "read_note", args: "{}", status: "ok", summary: "读取完成" },
              { kind: "text", text: "\\n\\n正式正文" }
            ] }
          ]
        }],
        activeId: "smoke-empty-block"
      }));
      return true;
    })()`,
  );
  // 注意：reload 会触发 AiChatPanel 的 beforeunload（用内存 store 覆盖写
  // quicknote.aiChatSessions.v1）——先把该键的写入吞掉，否则注入的会话被冲掉。
  await evaluate(
    ws,
    `(() => {
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("quicknote.aiChatSessions.v1")) return;
        return rawSet.call(this, key, value);
      };
      location.reload();
      return true;
    })()`,
  );
  await sleep(1200);
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);

  // ============ ⑦ 草稿视图 ============
  const draftClick = await clickSelector(ws, ".side-strip-left .left-view-tab", "草稿");
  check(draftClick, "左缘图标条有「草稿」按钮");
  await sleep(600);
  const draftRows = await evaluate(
    ws,
    `[...document.querySelectorAll('.tree-item.tree-file .tree-label')].map((n) => n.textContent)`,
  );
  check(
    draftRows.length === 1 && draftRows[0].includes("草稿"),
    "草稿视图只列文件名含「草稿」的笔记",
    JSON.stringify(draftRows),
  );
  const draftTitle = await evaluate(ws, `document.querySelector('.panel-title')?.textContent ?? ''`);
  check(String(draftTitle).includes("草稿"), "面板标题显示「草稿」", String(draftTitle));

  // ============ ⑧ docx 铺满 + 横向滚动 ============
  await clickSelector(ws, ".side-strip-left .left-view-tab", "知识库");
  await sleep(500);
  await clickSelector(ws, ".tree-item.tree-file", "测试文档.docx");
  const docxReady = await waitFor(ws, `!!document.querySelector('.file-preview-docx .docx-wrapper section.docx')`, 20000);
  check(!!docxReady, "docx 预览渲染完成");
  await sleep(900); // 等 fit 重测（300ms 后补一次）
  const docxLayout = await evaluate(
    ws,
    `(() => {
      const host = document.querySelector('.file-preview-docx');
      const body = document.querySelector('.file-preview-body');
      const page = host?.querySelector('section.docx');
      const wrapper = host?.querySelector('.docx-wrapper');
      if (!host || !page || !wrapper) return null;
      return {
        hostW: host.clientWidth,
        maxW: getComputedStyle(host).maxWidth,
        overflowX: getComputedStyle(host).overflowX,
        pageW: Math.round(page.getBoundingClientRect().width),
        zoom: Number(wrapper.style.zoom || 1),
        bodyCW: body.clientWidth,
        bodySW: body.scrollWidth,
      };
    })()`,
  );
  check(!!docxLayout, "量取 docx 布局");
  if (docxLayout) {
    check(docxLayout.maxW === "none", "docx 宿主不再封顶 860px", JSON.stringify(docxLayout));
    check(
      docxLayout.hostW > 860,
      "docx 宿主铺满预览区（宽 > 860）",
      `hostW=${docxLayout.hostW}`,
    );
    // fit 后页面视觉宽接近宿主可用宽（铺满；页面自然宽 A4=794）
    check(
      Math.abs(docxLayout.pageW - (docxLayout.hostW - 26)) < 30,
      "fit 缩放让页面铺满可用宽度",
      `pageW=${docxLayout.pageW} hostW=${docxLayout.hostW} zoom=${docxLayout.zoom}`,
    );
  }
  // 放大 3 档 → 内容超宽，预览容器（body）可横向滚动（嵌入态的放大钮在右上浮条里）
  const zoomClicks = [];
  for (let i = 0; i < 3; i += 1) {
    zoomClicks.push(
      await evaluate(
        ws,
        `(() => {
          const b = document.querySelector('.pdf-float-tools button[aria-label="放大"]');
          if (!b || b.disabled) return false;
          b.click();
          return true;
        })()`,
      ),
    );
    await sleep(300);
  }
  const zoomed = await evaluate(
    ws,
    `(() => {
      const body = document.querySelector('.file-preview-body');
      body.scrollLeft = 120;
      return {
        zoom: document.querySelector('.pdf-float-zoom-value')?.textContent ?? "",
        bodyCW: body.clientWidth,
        bodySW: body.scrollWidth,
        scrollLeft: body.scrollLeft,
      };
    })()`,
  );
  check(
    zoomed.bodySW > zoomed.bodyCW + 20 && zoomed.scrollLeft > 0,
    "放大后横向滚动在预览容器上生效（左右可移动）",
    JSON.stringify({ ...zoomed, zoomClicks }),
  );

  // ============ AI 面板 ============
  const ensureAi = async () => {
    const on = await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
    if (!on) await clickSelector(ws, ".side-strip-right .sidebar-tab", "AI");
    await sleep(400);
  };
  await ensureAi();
  check(
    await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`),
    "AI 面板已展开",
  );

  // ===== ④ 折叠态过滤空 text 块 + ③ 工作时刻/已工作耗时（注入的历史会话） =====
  await clickSelector(ws, ".ai-head-btn", "");
  await sleep(300);
  const historyOpen = await evaluate(ws, `!!document.querySelector('.ai-history')`);
  if (!historyOpen) {
    // 第一个 .ai-head-btn 是历史（title=历史对话），用 title 兜底
    await clickSelector(ws, `.ai-head-btn[title="历史对话"]`);
    await sleep(300);
  }
  await clickSelector(ws, ".ai-history-row", "空块折叠会话");
  await sleep(500);
  const folded = await evaluate(
    ws,
    `(() => {
      const msg = [...document.querySelectorAll('.ai-msg.is-assistant')].pop();
      if (!msg) return null;
      const blocks = msg.querySelector('.ai-blocks');
      const mds = [...(blocks?.querySelectorAll('.ai-md') ?? [])];
      const emptyMd = mds.filter((n) => n.textContent.trim() === "").length;
      return {
        toggle: msg.querySelector('.ai-tools-toggle-label')?.textContent ?? "",
        childCount: blocks?.children.length ?? 0,
        mdCount: mds.length,
        emptyMd,
        elapsed: msg.querySelector('.ai-msg-elapsed')?.textContent ?? "",
      };
    })()`,
  );
  check(!!folded, "注入会话渲染成功");
  if (folded) {
    check(folded.childCount === 2 && folded.mdCount === 1, "折叠态没有空 text 块占位（折叠头 + 1 段正文）", JSON.stringify(folded));
    check(folded.emptyMd === 0, "折叠态无空 .ai-md 段落", JSON.stringify(folded));
    check(
      folded.toggle.includes("已工作") && folded.toggle.includes("01:05") && folded.toggle.includes("1 个工具调用"),
      "工具折叠头显示工作耗时（已工作 01:05）",
      folded.toggle,
    );
    check(folded.elapsed.includes("工作时刻") && !folded.elapsed.includes("耗时"), "回复下方显示「工作时刻」而不是「耗时」", folded.elapsed);
    check(/工作时刻 \d{2}:\d{2}/.test(folded.elapsed), "工作时刻是 HH:mm 时刻格式", folded.elapsed);
  }

  // ===== ① 多会话并行 + ② 重命名 =====
  const ensureHistory = async () => {
    const open = await evaluate(ws, `!!document.querySelector('.ai-history')`);
    if (!open) {
      await clickSelector(ws, `.ai-head-btn[title="历史对话"]`);
      await sleep(350);
    }
  };
  const closeHistory = async () => {
    if (await evaluate(ws, `!!document.querySelector('.ai-history')`)) {
      await clickSelector(ws, ".ai-history-backdrop");
      await sleep(250);
    }
  };
  // 新建 B 会话
  await clickSelector(ws, `.ai-head-btn[title*="新建对话"]`);
  await sleep(400);
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await typeInto(ws, "快请求");
  await enterKey(ws);
  const fastDone = await waitFor(
    ws,
    `(() => {
      const btn = document.querySelector('.ai-send.is-stop');
      const elapsed = [...document.querySelectorAll('.ai-msg-elapsed')].pop();
      return !btn && elapsed ? elapsed.textContent.includes('工作时刻') : false;
    })()`,
    15000,
  );
  check(!!fastDone, "B 会话请求完成并显示工作时刻");

  // ===== ② 历史对话重命名（B 是最新一行） =====
  await ensureHistory();
  const renameSpot = await evaluate(
    ws,
    `(() => {
      const row = [...document.querySelectorAll('.ai-history-row')].find(
        (n) => n.textContent.includes("快请求") && !n.textContent.includes("快请求二"),
      );
      if (!row) return null;
      const btn = [...row.parentElement.querySelectorAll('.ai-history-arch')].find((b) => b.textContent.includes("改名"));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width < 3) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  check(!!renameSpot, "历史行有「改名」按钮");
  if (renameSpot) {
    await clickReal(ws, renameSpot.x, renameSpot.y);
    await sleep(350);
    const renameOpen = await evaluate(ws, `!!document.querySelector('.ai-history-rename-input')`);
    check(!!renameOpen, "点「改名」出现行内输入框");
    if (renameOpen) {
      await evaluate(ws, `(() => { const i = document.querySelector('.ai-history-rename-input'); i.focus(); i.select(); return true; })()`);
      await typeInto(ws, "重命名后的对话");
      await enterKey(ws);
      await sleep(900); // 等状态防抖落盘
      const renamed = await evaluate(
        ws,
        `(() => {
          const keys = Object.keys(localStorage).filter((k) => k.startsWith("quicknote.aiChatSessions.v1"));
          let hit = null;
          for (const k of keys) {
            try {
              const raw = JSON.parse(localStorage.getItem(k) || "{}");
              hit = hit ?? (raw.sessions ?? []).find((s) => s.title === "重命名后的对话");
            } catch {}
          }
          return {
            stored: !!hit,
            locked: hit?.titleLocked === true,
            rows: [...document.querySelectorAll('.ai-history-title')].map((n) => n.textContent),
          };
        })()`,
      );
      check(renamed.stored && renamed.locked, "重命名写进 localStorage（title + titleLocked）", JSON.stringify(renamed));
      check(renamed.rows.includes("重命名后的对话"), "历史列表显示新标题", JSON.stringify(renamed.rows));
    }
  }
  await closeHistory();

  // B 里发一个慢请求，然后新建 C 检查底部状态不串
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await typeInto(ws, "慢请求一");
  await enterKey(ws);
  const bRunning = await waitFor(ws, `!!document.querySelector('.ai-send.is-stop')`, 5000);
  check(!!bRunning, "B 会话运行中（停止按钮）");
  await clickSelector(ws, `.ai-head-btn[title*="新建对话"]`);
  await sleep(500);
  const cRunning = await evaluate(ws, `!!document.querySelector('.ai-send.is-stop') || !!document.querySelector('.ai-running')`);
  check(!cRunning, "切到新会话 C：底部不显示 B 的「执行中」", String(cRunning));
  // C 发快请求：与 B 的慢请求并发
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await typeInto(ws, "快请求二");
  await enterKey(ws);
  const cDone = await waitFor(
    ws,
    `(() => {
      const btn = document.querySelector('.ai-send.is-stop');
      const elapsed = [...document.querySelectorAll('.ai-msg-elapsed')].pop();
      return !btn && elapsed ? elapsed.textContent.includes('工作时刻') : false;
    })()`,
    15000,
  );
  check(!!cDone, "C 会话快请求完成（与 B 并行）");
  check(state.peak >= 2, "两个会话的请求确实并发（mock 并发峰值 ≥ 2）", `peak=${state.peak}`);
  // 切回 B：B 仍在跑
  await ensureHistory();
  await clickSelector(ws, ".ai-history-row", "重命名后的对话");
  await sleep(500);
  const bStillRunning = await evaluate(ws, `!!document.querySelector('.ai-send.is-stop') || !!document.querySelector('.ai-running')`);
  check(!!bStillRunning, "切回 B：B 仍在后台运行（会话并行）");
  // 停止只停 B
  await clickSelector(ws, ".ai-send.is-stop");
  await sleep(700);
  const bStopped = await evaluate(ws, `!document.querySelector('.ai-send.is-stop') && !document.querySelector('.ai-running')`);
  check(!!bStopped, "停止按钮只停当前会话 B");

  // ===== ⑤ 选中文本 chip 进输入框 =====
  // 打开「测试笔记.md」并三击正文行
  await clickSelector(ws, ".tree-item.tree-file", "测试笔记.md");
  await sleep(700);
  const lineSpot = await evaluate(
    ws,
    `(() => {
      const line = [...document.querySelectorAll('.cm-content .cm-line')].find((n) => n.textContent.includes("第一行正文"));
      if (!line) return null;
      const r = line.getBoundingClientRect();
      return { x: r.left + Math.min(180, r.width / 2), y: r.top + r.height / 2 };
    })()`,
  );
  check(!!lineSpot, "找到正文行坐标");
  if (lineSpot) {
    await tripleClick(ws, lineSpot.x, lineSpot.y);
    await sleep(500);
    const selectBtn = await evaluate(ws, `!!document.querySelector('.ai-select-btn')`);
    check(!!selectBtn, "选中正文后输入框工具条出现「选中文本」");
    if (selectBtn) {
      await clickSelector(ws, ".ai-select-btn");
      await sleep(400);
      const chip = await evaluate(
        ws,
        `(() => ({
          inInput: !!document.querySelector('.ai-inputwrap .ai-context-chip'),
          contextRow: !!document.querySelector('.ai-context-row'),
          chipText: document.querySelector('.ai-inputwrap .ai-context-chip')?.textContent ?? "",
        }))()`,
      );
      check(chip.inInput, "选中文本 chip 渲染在输入框内部", JSON.stringify(chip));
      check(!chip.contextRow, "不再有输入框上方的常驻空行（.ai-context-row）", JSON.stringify(chip));
    }
  }

  // ===== ⑥ 后台完成红点 =====
  await ensureAi();
  await evaluate(ws, `document.querySelector('.ai-input')?.focus(); true`);
  await typeInto(ws, "慢请求二");
  await enterKey(ws);
  await waitFor(ws, `!!document.querySelector('.ai-send.is-stop')`, 5000);
  // 收起 AI：切到日历面板（AI 变 hidden）
  await clickSelector(ws, ".side-strip-right .sidebar-tab", "日历");
  await sleep(500);
  check(!(await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`)), "AI 面板已收起（切到日历）");
  const unreadAppeared = await waitFor(
    ws,
    `!!document.querySelector('.side-strip-right .sidebar-tab[title="AI"] .side-strip-badge.is-dot')`,
    13000,
  );
  check(!!unreadAppeared, "后台执行完成后 AI 图标出现红点");
  const badgeCall = await evaluate(
    ws,
    `(async () => {
      try {
        await window.__TAURI_INTERNALS__.invoke("set_taskbar_badge", { visible: true });
        await window.__TAURI_INTERNALS__.invoke("set_taskbar_badge", { visible: false });
        return "ok";
      } catch (e) { return String(e?.message ?? e); }
    })()`,
  );
  check(badgeCall === "ok", "Rust set_taskbar_badge 命令可调用（任务栏红点）", String(badgeCall));
  // 打开 AI → 红点清零
  await clickSelector(ws, ".side-strip-right .sidebar-tab", "AI");
  await sleep(700);
  const unreadCleared = await evaluate(
    ws,
    `!document.querySelector('.side-strip-right .sidebar-tab[title="AI"] .side-strip-badge.is-dot')`,
  );
  check(!!unreadCleared, "打开 AI 面板后红点清除");
} catch (error) {
  console.error("脚本异常:", error);
  failures += 1;
} finally {
  console.log(`\n${failures === 0 ? "全部通过" : `失败 ${failures} 项`}（mock 请求数 ${state.requests.length}，并发峰值 ${state.peak}）`);
  cleanup();
  process.exit(failures === 0 ? 0 : 1);
}
