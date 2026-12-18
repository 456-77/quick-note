// 12-18 反馈批冒烟（隔离实例 + 无 argv 启动，用 localStorage.quicknote.vault 开仓库）：
// ① 有序列表源码残留旧序号（1. 3.）：
//    - 渲染态按位置显示 1. 2.；
//    - 点进第二项正文编辑时，标记仍按位置渲染为 2.（不再因为活动行露出源码 3.）；
//    - 源码序号在光标进入后被自动对齐到渲染口径（3. → 2.），写盘保留 CRLF；
//    - 起始 3 的独立列表（3. 4.）与起始 5 的列表（5. 6.）不被误改；
//    - 在第二项回车：新条目序号取渲染序号+1（3.），光标落新行。
// ② 回车续写时后续项源序号同步后移（1. 甲 / 1. 乙 → 回车 → 1. 甲 / 2. / 3. 乙），
//    渲染小部件始终 1. 2. 3. 与源码一致。
//
// 前置：gui-test 标识 debug 构建（内嵌 dist 快照）；改动后先 tauri build --debug --no-bundle。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9548";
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
const work = join(tmpdir(), `qn-1218-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(join(vault, ".quicknote"), { recursive: true });

// 「草稿.md」：1. + 图片 lazy continuation + 残留 3. 的第二项（复刻用户截图页面）；
// 后面再放两个起始值不同的独立有序列表（3. 4. / 5. 6.），断言不被误改。
// 用 CRLF 写盘，顺带校验归一化 / 回车不破坏原换行符。
writeFileSync(
  join(vault, "草稿.md"),
  [
    "# 2026-12-18 草稿",
    "",
    "1. 新增页面放在哪？",
    "![[missing.png]]",
    "",
    "3. 这种一般使用值集视图来映射的吧。",
    "",
    "系统配置的值集视图：",
    "",
    "3. 只按需求文字+后端现有能力实现三个字段/三个查询条件",
    "4. 前端使用值集映射",
    "",
    "段落隔开两张列表",
    "",
    "5. 这个实现方式可以参考角色关联公司的实现吧",
    "6. 这里的角色管理弹窗改造需要一起做",
    "",
  ].join("\r\n"),
  "utf8",
);

// 「列表续写.md」：源码全写 1.，回车后新项与后续项都要按渲染口径对齐。
writeFileSync(join(vault, "列表续写.md"), "1. 甲\n1. 乙", "utf8");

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
  await sleep(700);
  return ok;
};

const pressEnter = async () => {
  for (const type of ["rawKeyDown", "keyUp"]) {
    await cdp(ws, "Input.dispatchKeyEvent", {
      type,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }
  await sleep(350);
};

const editorSnapshot = async () =>
  evaluate(
    ws,
    `(() => {
      const view = window.__qnView;
      const text = view.state.sliceDoc(0, view.state.doc.length);
      const head = view.state.selection.main.head;
      return {
        text,
        head,
        cursorLine: view.state.doc.lineAt(head).text,
        olmarks: [...document.querySelectorAll('.cm-lp-olmark')].map((el) => el.textContent),
        lineTexts: [...document.querySelectorAll('.cm-line')].map((el) => el.textContent),
      };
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
      return items.length > 0 && items.some((e) => e.textContent.includes('草稿'));
    })()`,
    25000,
  );
  check(booted, "应用就绪（临时仓库已打开，文件树可见夹具）");

  // ============================================== ① 有序列表编辑态渲染 + 源码对齐
  {
    check(await openFromTree("草稿.md"), "点开草稿笔记");
    check(
      await waitFor(ws, `window.__qnView && window.__qnView.state.sliceDoc(0, 99).includes('这种一般')`, 15000),
      "草稿文档装载（含残留 3. 的第二项）",
    );
    await sleep(600);
    const before = await editorSnapshot();
    console.log("  初始渲染序号:", JSON.stringify(before.olmarks));
    check(
      before.olmarks.join(",") === "1.,2.,3.,4.,5.,6.",
      "渲染态按位置显示序号 1. 2. 3. 4. 5. 6.（第二项 3. 渲染成 2.）",
      JSON.stringify(before.olmarks),
    );

    // 把光标放进第二项正文（模拟点这行编辑）
    const placed = await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        // doc.toString() 把换行归一成 \\n，下标即编辑器位置（sliceDoc 保留 CRLF 时不相等）
        const at = view.state.doc.toString().indexOf('这种一般使用值集视图');
        if (at < 0) return false;
        view.dispatch({ selection: { anchor: at + 2 }, scrollIntoView: true });
        view.focus();
        return true;
      })()`,
    );
    check(placed, "光标放进第二项正文（进入编辑态）");
    await sleep(400);
    const after = await editorSnapshot();
    const line2 = after.lineTexts.find((t) => t.includes("这种一般使用值集视图")) ?? "";
    console.log("  编辑态行文本:", JSON.stringify(line2));
    check(line2.startsWith("2. 这种一般使用值集视图"), "编辑态第二项显示 2.（与渲染序号一致，不露旧 3.）", JSON.stringify(line2));
    check(
      after.text.includes("\r\n2. 这种一般使用值集视图来映射的吧。") &&
        !after.text.includes("\r\n3. 这种一般使用值集视图来映射的吧。"),
      "源码序号自动对齐到渲染口径（3. → 2.）",
      JSON.stringify(after.text.slice(0, 140)),
    );
    check(
      after.text.includes("3. 只按需求文字+后端现有能力实现三个字段/三个查询条件") &&
        after.text.includes("4. 前端使用值集映射") &&
        after.text.includes("5. 这个实现方式可以参考角色关联公司的实现吧") &&
        after.text.includes("6. 这里的角色管理弹窗改造需要一起做"),
      "起始 3 / 起始 5 的独立列表不被误改（3. 4. / 5. 6. 原样）",
    );
    // 等自动保存落盘：CRLF 保持不变
    await sleep(1800);
    const disk = await evaluate(
      ws,
      `window.__TAURI_INTERNALS__.invoke("read_note", { vault: ${JSON.stringify(vault)}, path: "草稿.md" }).then((r) => r.content)`,
    );
    check(
      String(disk).includes("\r\n2. 这种一般使用值集视图来映射的吧。") && !/[^\r]\n/.test(String(disk)),
      "自动保存落盘：源码 2. 且仍为 CRLF（无裸 LF）",
      JSON.stringify(String(disk).slice(0, 140)),
    );

    // 在第二项行尾回车：新条目序号取渲染序号+1 = 3.
    await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        const at = view.state.doc.toString().indexOf('这种一般使用值集视图');
        const lineEnd = view.state.doc.lineAt(at).to;
        view.dispatch({ selection: { anchor: lineEnd }, scrollIntoView: true });
        view.focus();
        return true;
      })()`,
    );
    await sleep(200);
    await pressEnter();
    const entered = await editorSnapshot();
    console.log("  回车后光标行:", JSON.stringify(entered.cursorLine), "渲染序号:", JSON.stringify(entered.olmarks));
    check(
      entered.text.includes("映射的吧。\r\n3. \r\n"),
      "回车续写：新条目源码序号 = 渲染序号+1（3. ）",
      JSON.stringify(entered.text.slice(0, 180)),
    );
    check(entered.cursorLine === "3. ", "回车后光标落在新条目行（3. ）", JSON.stringify(entered.cursorLine));
    check(
      entered.olmarks.join(",").startsWith("1.,2.,3."),
      "回车后渲染序号仍按位置连续（1. 2. 3. …）",
      JSON.stringify(entered.olmarks),
    );
  }

  // ============================================== ② 回车续写 + 后续项源序号后移
  {
    check(await openFromTree("列表续写.md"), "点开列表续写笔记");
    check(
      await waitFor(ws, `window.__qnView && window.__qnView.state.sliceDoc(0, 99).includes('甲')`, 15000),
      "列表文档装载（1. 甲 / 1. 乙）",
    );
    await sleep(500);
    await evaluate(
      ws,
      `(() => {
        const view = window.__qnView;
        const at = view.state.doc.toString().indexOf('1. 甲');
        view.dispatch({ selection: { anchor: view.state.doc.lineAt(at).to }, scrollIntoView: true });
        view.focus();
        return true;
      })()`,
    );
    await sleep(200);
    await pressEnter();
    await sleep(350);
    const st = await editorSnapshot();
    console.log("  续写后源码:", JSON.stringify(st.text), "渲染序号:", JSON.stringify(st.olmarks));
    check(
      st.text === "1. 甲\n2. \n3. 乙",
      "回车插新项 2. 且原第二项源序号后移对齐为 3.（1. 甲 / 2. / 3. 乙）",
      JSON.stringify(st.text),
    );
    check(
      st.olmarks.join(",") === "1.,2.,3.",
      "渲染小部件序号 1. 2. 3. 与源码一致",
      JSON.stringify(st.olmarks),
    );
  }

  console.log(failures === 0 ? "\n12-18 反馈批验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
