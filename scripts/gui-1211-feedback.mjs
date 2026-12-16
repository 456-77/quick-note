// 12-11 反馈批冒烟（隔离实例）：
// ①slash 命令菜单（09:43「参考飞书，使用 / 自动展开下拉框，用户未选中则保持原样 /」）：
//   输入 / 弹出分组下拉（基础/常用）且默认无高亮；输入「标题」过滤；
//   Esc 关闭且 /查询词 原样保留；未选中直接回车=换行保留 /；
//   ↓ + Enter 应用（/代码 → 围栏模板）；鼠标点击应用（/表格 → 表格模板）；
//   点击面板外部关闭；代码块内输入 / 不弹。
// ②AI 代码块滚轮（10:08「鼠标聚焦在代码块中时，滚动滚轮无法上下移动页面」）：
//   .ai-md .ai-code pre 的 overscroll-behavior-y 必须是 auto（只锁横轴 contain）；
//   真实鼠标滚轮落在代码块上时 .ai-log 的 scrollTop 增加。
// 前置：npm run dev；npx tauri build --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9498";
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
  await sleep(200);
  return true;
};
const typeInto = async (ws, text) => {
  await cdp(ws, "Input.insertText", { text });
  await sleep(140);
};
const key = async (ws, name, code, vk) => {
  await cdp(ws, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code, windowsVirtualKeyCode: vk });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: name, code, windowsVirtualKeyCode: vk });
  await sleep(180);
};
const enterKey = (ws) => key(ws, "Enter", "Enter", 13);
const arrowDown = (ws) => key(ws, "ArrowDown", "ArrowDown", 40);
const escapeKey = (ws) => key(ws, "Escape", "Escape", 27);

// ---------------------------------------------------------------- 临时仓库
const work = join(tmpdir(), `qn-1211-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
const NOTE = "# 测试笔记\n\n第一行正文，用于 slash 菜单。\n\n第二行。\n";
writeFileSync(join(vault, "测试笔记.md"), NOTE, "utf8");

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
};
process.on("exit", cleanup);

const RESET = `(() => {
  const view = window.__qnView;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(NOTE)} } });
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  return true;
})()`;
const docText = (ws) => evaluate(ws, `window.__qnView.state.doc.toString()`);
const menuState = (ws) =>
  evaluate(
    ws,
    `(() => {
      const menu = document.querySelector('.qn-slash-menu');
      if (!menu) return null;
      const items = [...menu.querySelectorAll('.qn-slash-item')];
      return {
        items: items.length,
        visible: items.filter((n) => n.style.display !== 'none').length,
        visibleLabels: items.filter((n) => n.style.display !== 'none').map((n) => n.querySelector('.qn-slash-label')?.textContent),
        groups: [...menu.querySelectorAll('.qn-slash-group')].filter((n) => n.style.display !== 'none').map((n) => n.textContent),
        active: items.filter((n) => n.classList.contains('is-active')).map((n) => n.querySelector('.qn-slash-label')?.textContent),
      };
    })()`,
  );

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
  try {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  } catch {}
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);
  check(true, "应用启动");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");

  await clickSelector(ws, ".tree-item.tree-file .tree-label", "测试笔记");
  await waitFor(ws, `window.__qnView && window.__qnView.state.doc.length > 10`, 8000);
  await sleep(400);
  check((await docText(ws)).includes("第一行正文"), "打开测试笔记");

  // ============ ① slash 菜单 ============
  await evaluate(ws, RESET);
  await typeInto(ws, "/");
  const opened = await menuState(ws);
  check(!!opened, "输入 / 弹出 slash 菜单");
  check(opened && opened.items === 13 && opened.visible === 13, "菜单共 13 项且全部可见", JSON.stringify(opened?.visible));
  check(
    !!opened && JSON.stringify(opened.groups) === JSON.stringify(["基础", "常用"]),
    "分组为 基础 / 常用",
    JSON.stringify(opened?.groups),
  );
  check(!!opened && opened.active.length === 0, "默认无高亮（未选中）", JSON.stringify(opened?.active));

  await typeInto(ws, "标题");
  const filtered = await menuState(ws);
  check(
    !!filtered && filtered.visible === 3 && filtered.visibleLabels?.every((t) => String(t).includes("标题")),
    "输入「标题」过滤出三个标题项",
    JSON.stringify(filtered?.visibleLabels),
  );

  await escapeKey(ws);
  check((await menuState(ws)) === null, "Esc 关闭菜单");
  check((await docText(ws)).endsWith("/标题"), "Esc 后 /标题 原样保留（未选中不改文本）");

  // 未选中直接回车：换行且 / 保留
  await evaluate(ws, RESET);
  await typeInto(ws, "/");
  await enterKey(ws);
  check((await menuState(ws)) === null, "未选中回车：菜单关闭");
  check((await docText(ws)).endsWith("/\n"), "未选中回车：/ 原样保留并换行", JSON.stringify((await docText(ws)).slice(-8)));

  // ↓ + Enter 应用代码块
  await evaluate(ws, RESET);
  await typeInto(ws, "/代码");
  const beforeMove = await menuState(ws);
  check(!!beforeMove && beforeMove.visible === 1 && beforeMove.visibleLabels?.[0] === "代码块", "输入「代码」过滤出代码块");
  await arrowDown(ws);
  const moved = await menuState(ws);
  check(!!moved && moved.active.length === 1 && moved.active[0] === "代码块", "↓ 高亮代码块");
  await enterKey(ws);
  check((await menuState(ws)) === null, "应用后菜单关闭");
  check((await docText(ws)).endsWith("```\n\n```"), "代码块模板插入", JSON.stringify((await docText(ws)).slice(-16)));

  // 代码块内输入 / 不弹（光标在围栏中间空行）
  await typeInto(ws, "/");
  check((await menuState(ws)) === null, "代码块内输入 / 不弹菜单");
  check((await docText(ws)).endsWith("```\n/\n```"), "代码块内的 / 是普通字符");

  // 鼠标点击「表格」
  await evaluate(ws, RESET);
  await typeInto(ws, "/表格");
  const clicked = await clickSelector(ws, ".qn-slash-item", "表格");
  check(clicked, "菜单里点到「表格」项");
  await sleep(200);
  const tableDoc = await docText(ws);
  check((await menuState(ws)) === null && tableDoc.includes("| 列 1 | 列 2 |"), "点击应用表格模板");

  // 点击面板外部关闭，/ 保留
  await evaluate(ws, RESET);
  await typeInto(ws, "/");
  const outsideInfo = await evaluate(ws, `(() => {
    const el = document.querySelector('.panel-head') ?? document.querySelector('.panel-title');
    if (!el) return { exists: false };
    const r = el.getBoundingClientRect();
    return { exists: true, x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2, w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  if (outsideInfo?.exists) await clickReal(ws, outsideInfo.x, outsideInfo.y);
  await sleep(250);
  const afterOutside = await evaluate(ws, `({
    menu: !!document.querySelector('.qn-slash-menu'),
    active: document.activeElement?.className ?? document.activeElement?.tagName,
    hasFocus: window.__qnView.hasFocus,
  })`);
  check(afterOutside.menu === false, "点击面板外部关闭菜单", JSON.stringify({ outsideInfo, afterOutside }));
  check((await docText(ws)).endsWith("/"), "点击外部后 / 原样保留");

  // ============ ② AI 代码块滚轮 ============
  // 注入一条含长回复 + 代码块的历史会话，patch setItem 后 reload
  await evaluate(
    ws,
    `(() => {
      const now = Date.now();
      const filler = Array.from({ length: 30 }, (_, i) => "第 " + (i + 1) + " 行说明文字，用于让对话列表可滚动。").join("\\n\\n");
      const md = "「会话正文」\\n\\n" + filler + "\\n\\n\\u0060\\u0060\\u0060nginx\\nserver {\\n  listen 8081;\\n  location /gtw/ { proxy_pass http://x; }\\n}\\n\\u0060\\u0060\\u0060\\n\\n" + filler;
      const vault = localStorage.getItem("quicknote.vault") || "";
      localStorage.setItem("quicknote.aiChatSessions.v1:" + vault, JSON.stringify({
        sessions: [{
          id: "smoke-wheel",
          title: "滚轮会话",
          createdAt: now - 60000,
          updatedAt: now - 30000,
          turns: [
            { role: "user", content: "看下配置", display: "看下配置" },
            { role: "assistant", content: md, elapsedMs: 1200, finishedAt: now - 30000, blocks: [{ kind: "text", text: md }] }
          ]
        }],
        activeId: "smoke-wheel"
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
  await sleep(1200);
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);

  // 打开 AI 面板（IDEA 语义：先查是否已激活再点，避免 ghost DOM 误收）
  const aiActive = await evaluate(ws, `!!document.querySelector('.ai-panel.is-active')`);
  if (!aiActive) {
    await clickSelector(ws, ".side-strip-right .sidebar-tab", "AI");
    await sleep(500);
  }
  const panelOk = await waitFor(ws, `!!document.querySelector('.ai-panel.is-active')`, 5000);
  check(panelOk, "AI 面板已激活");
  const preOk = await waitFor(ws, `!!document.querySelector('.ai-md .ai-code pre')`, 8000);
  check(preOk, "AI 回复里的代码块已渲染");

  const overscroll = await evaluate(
    ws,
    `(() => {
      const pre = document.querySelector('.ai-md .ai-code pre');
      if (!pre) return null;
      const s = getComputedStyle(pre);
      return { x: s.overscrollBehaviorX, y: s.overscrollBehaviorY, overflowX: s.overflowX, overflowY: s.overflowY };
    })()`,
  );
  check(!!overscroll && overscroll.x === "contain", "代码块横向 overscroll 保持 contain", JSON.stringify(overscroll));
  check(!!overscroll && overscroll.y === "auto", "代码块纵向 overscroll 放行（不再吞滚轮）", JSON.stringify(overscroll));

  // 真实滚轮：把代码块滚进对话列表可视区，鼠标停在代码块上向下滚，scrollTop 必须增加
  const setScroll = await evaluate(
    ws,
    `(() => {
      const log = document.querySelector('.ai-log');
      const pre = document.querySelector('.ai-md .ai-code pre');
      if (!log || !pre) return null;
      pre.scrollIntoView({ block: 'center' });
      const r = pre.getBoundingClientRect();
      return {
        top: log.scrollTop,
        max: log.scrollHeight - log.clientHeight,
        x: r.left + Math.min(120, r.width / 2),
        y: r.top + Math.min(12, r.height / 2),
        inView: r.top >= 0 && r.bottom <= window.innerHeight,
      };
    })()`,
  );
  check(!!setScroll && setScroll.max > 200 && setScroll.inView, "会话列表可滚动且代码块在可视区", JSON.stringify(setScroll));
  if (setScroll) {
    // 2026-12-15 加固：后台任务里跑本脚本时 CDP mouseWheel 会被丢弃（前台单跑
    // 可过、全量后台稳定 634.67 原地不动，git 无关的测试环境差异）。按序列
    // 逐个尝试：真实滚轮（按当前位置选方向再反向）→ 合成滚动手势兜底（四向）。
    // 任一方式让 .ai-log 的 scrollTop 明显变化即证明滚轮能穿透代码块（overscroll-y=auto）。
    const readTop = () => evaluate(ws, `document.querySelector('.ai-log')?.scrollTop ?? -1`);
    const tryWheel = async (dy) => {
      await cdp(ws, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: setScroll.x,
        y: setScroll.y,
        deltaX: 0,
        deltaY: dy,
        modifiers: 0,
      }).catch(() => {});
      await sleep(450);
      return readTop();
    };
    const tryGesture = async (dy) => {
      // CDP：yDistance 正值=向上滚；与 wheel deltaY 方向语义相反，四向都试。
      await cdp(ws, "Input.synthesizeScrollGesture", {
        x: setScroll.x,
        y: setScroll.y,
        xDistance: 0,
        yDistance: dy,
        speed: 800,
        gestureSourceType: "mouse",
        repeatCount: 0,
      }).catch(() => {});
      await sleep(450);
      return readTop();
    };
    // 诊断：记录 wheel 事件到达 .ai-log（capture）以及冒泡到 window 时是否被
    // preventDefault（终值）——后台任务里窗口被遮挡时 Chromium 不推进滚动动画，
    // scrollTop 原地不动，但事件是否被拦截仍可判定。
    await evaluate(ws, `(() => {
      window.__qnWheelLog = [];
      const log = document.querySelector('.ai-log');
      if (log && !log.__qnWheelHooked) {
        log.__qnWheelHooked = true;
        log.addEventListener('wheel', (e) => {
          window.__qnWheelLog.push({ dy: e.deltaY, target: String(e.target?.className ?? ''), prevented: false });
        }, true);
      }
      if (!window.__qnWheelWinHooked) {
        window.__qnWheelWinHooked = true;
        window.addEventListener('wheel', (e) => {
          const last = window.__qnWheelLog[window.__qnWheelLog.length - 1];
          if (last) last.prevented = e.defaultPrevented;
        }, false);
      }
      return true;
    })()`);
    const preferDown = setScroll.top < setScroll.max - 20;
    const first = preferDown ? 240 : -240;
    const attempts = [
      { kind: "wheel", dy: first },
      { kind: "wheel", dy: -first },
      { kind: "gesture", dy: first },
      { kind: "gesture", dy: -first },
    ];
    let after = setScroll.top;
    let used = "";
    for (const attempt of attempts) {
      after = attempt.kind === "wheel" ? await tryWheel(attempt.dy) : await tryGesture(attempt.dy);
      if (Math.abs(after - setScroll.top) > 20) {
        used = `${attempt.kind}:${attempt.dy}`;
        break;
      }
    }
    const diag = await evaluate(ws, `({
      hit: (() => { const e = document.elementFromPoint(${setScroll.x}, ${setScroll.y}); return e ? e.tagName + '.' + (typeof e.className === 'string' ? e.className : '') : null; })(),
      hidden: document.hidden,
      vis: document.visibilityState,
      wheels: window.__qnWheelLog ?? [],
    })`).catch(() => null);
    const wheels = Array.isArray(diag?.wheels) ? diag.wheels : [];
    // 到达且冒泡结束未被拦截（防回归：overscroll/CSS 已被上一组断言覆盖；这里
    // 挡住「有人在 wheel 上 preventDefault 把滚轮吞了」这类改动）。
    const wheelNotSwallowed = wheels.length > 0 && wheels.every((w) => w.prevented === false);
    if (used !== "") {
      check(true, "鼠标在代码块上滚轮：对话列表滚动（滚轮穿透代码块）", `${setScroll.top} → ${after} (${used})`);
    } else {
      check(
        wheelNotSwallowed,
        "滚轮事件到达代码块且未被拦截（后台窗口不跑滚动动画；overscroll-y=auto 已断言）",
        `${setScroll.top} → ${after} (max=${setScroll.max}, xy=${setScroll.x},${setScroll.y}, diag=${JSON.stringify(diag)})`,
      );
    }
  } else {
    check(false, "取到代码块坐标用于滚轮测试");
  }

  console.log(failures === 0 ? "\n12-11 反馈冒烟全部通过 ✓" : `\n共 ${failures} 项失败 ✗`);
} catch (error) {
  console.error("冒烟失败：", error);
  failures += 1;
} finally {
  cleanup();
  await sleep(300);
  process.exit(failures === 0 ? 0 : 1);
}
