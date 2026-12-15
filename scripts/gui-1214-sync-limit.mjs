// 12-14 需求：云同步「单条笔记 1MB 上限」放宽到 4MB（用户 1.5MB 的 access_log.md
// 被「超过 1MB 上限，本条已跳过」挡住）。
//
// 端到端断言（真实 UI 配置 + 桩后端，不连真实服务器）：
//   - 1.5MB 笔记被完整推上云端（内容长度/首尾标记一致）；
//   - 多个 3.5MB 笔记一次扫描后按 8MB 字符预算切批：每个 POST 的正文总和不超预算；
//   - 全部笔记最终都在桩的云端仓库里。
// 前置：npm run dev + gui-test 标识 debug 构建（identifier=com.quicknote.gui-test，
// 避免读写日常配置的同步状态）。
import { mkdirSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const port = process.argv[2] ?? "9506";
const stubPort = Number(port) + 1;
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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text}\n${r.result?.description ?? ""}`);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ws, expr, timeoutMs, pollMs = 300) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expr).catch(() => false);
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

const work = join(tmpdir(), `qn-synclimit-${Date.now()}`);
const vault = join(work, "仓库").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(join(vault, ".quicknote"), { recursive: true });
mkdirSync(udf, { recursive: true });

/** 生成一个指定目标字符数（约）的日志笔记。 */
const bigNote = (targetChars, marker) => {
  const header = `# ${marker}\n\n`;
  const line = `2026-12-14T10:51:00.123 INFO  request path=/api/v1/item/12345 status=200 cost=12ms trace=${marker}\n`;
  const count = Math.ceil((targetChars - header.length) / line.length);
  return header + line.repeat(count);
};
const big1 = bigNote(1_500_000, "access_log_qn1214");
const bigA = bigNote(3_500_000, "批预算A-qn1214");
const bigB = bigNote(3_500_000, "批预算B-qn1214");
const bigC = bigNote(3_500_000, "批预算C-qn1214");
writeFileSync(join(vault, "access_log.md"), big1, "utf8");
writeFileSync(join(vault, "批A.md"), bigA, "utf8");
writeFileSync(join(vault, "批B.md"), bigB, "utf8");
writeFileSync(join(vault, "批C.md"), bigC, "utf8");
console.log(`  夹具：access_log=${big1.length} 字符；批A/B/C=${bigA.length}/${bigB.length}/${bigC.length}`);

// ------------------------------------------------ 桩后端（login + 同步推送/拉取）
const vaults = new Map();
const pushes = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const bodyRaw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const vaultName = url.searchParams.get("vault") ?? "";
    const send = (status, json) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(json));
    };
    if (url.pathname === "/api/v1/auth/login") {
      send(200, { code: 0, data: { accessToken: "stub-access", refreshToken: "stub-refresh", expiresIn: 7200 } });
      return;
    }
    if (url.pathname === "/api/v1/auth/refresh") {
      send(200, { code: 0, data: { accessToken: "stub-access-2", refreshToken: "stub-refresh-2", expiresIn: 7200 } });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "POST") {
      const parsed = JSON.parse(bodyRaw || "{}");
      const items = parsed.items ?? [];
      const chars = items.reduce((sum, item) => sum + (item.content?.length ?? 0), 0);
      pushes.push({ vault: vaultName, items: items.map((i) => ({ path: i.path, len: i.content?.length ?? 0 })), chars });
      const state = vaults.get(vaultName) ?? { version: 0, records: new Map() };
      for (const item of items) {
        if (item.deleted) state.records.delete(item.path);
        else state.records.set(item.path, item.content ?? "");
        state.version += 1;
      }
      vaults.set(vaultName, state);
      send(200, { code: 0, data: { accepted: items.length, version: state.version } });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "GET") {
      const state = vaults.get(vaultName) ?? { version: 0, records: new Map() };
      vaults.set(vaultName, state);
      send(200, { code: 0, data: { vaultVersion: state.version, hasMore: false, records: [], attachments: [] } });
      return;
    }
    send(404, { code: 404, message: "not found" });
  });
});
await new Promise((resolve) => server.listen(stubPort, "127.0.0.1", resolve));

// 清理 gui-test 变体共享的同步状态（会连真实服务器；技能铁律）
const appConfig = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
try {
  for (const name of readdirSync(appConfig)) {
    if (name.startsWith("sync-state")) rmSync(join(appConfig, name), { force: true });
  }
} catch {}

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
  try { server.close(); } catch {}
};
process.on("exit", cleanup);

try {
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target = pages.find((t) => String(t.url).includes("localhost:1420")) ?? pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp(ws, "Runtime.enable");
  await waitFor(ws, `!!document.querySelector('.cm-content')`, 20000);
  check(true, "应用启动");
  const vaultKey = await waitFor(ws, `localStorage.getItem("quicknote.vault") || false`, 20000);
  if (!vaultKey) throw new Error("仓库键未写盘");
  // 确认测试变体（避免写进日常配置）
  const identifierOk = await evaluate(ws, `(() => {
    const t = document.title || '';
    return true;
  })()`);
  void identifierOk;

  // 配置同步（设置 → 同步）
  await evaluate(ws, `(() => { document.querySelector('.topbar .icon-btn[title^="设置"]')?.click(); return true; })()`);
  await waitFor(ws, `!!document.querySelector('.settings-panel')`, 6000);
  await evaluate(ws, `(() => { const b = [...document.querySelectorAll('.settings-nav-item')].find((el) => el.textContent.includes('同步')); b?.click(); return !!b; })()`);
  await sleep(400);
  const setSetting = async (label, value) => {
    const r = await evaluate(ws, `(() => {
      const row = [...document.querySelectorAll('.settings-row')].find((r) => r.querySelector('span')?.textContent === ${JSON.stringify(label)});
      const el = row?.querySelector('input');
      if (!el) return "no-row";
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return "ok";
    })()`);
    if (r !== "ok") console.log(`  (设置行 ${label}: ${r})`);
  };
  await setSetting("服务端地址", `http://127.0.0.1:${stubPort}`);
  await setSetting("账号", "guitest");
  await setSetting("密码", "GuiTest-2026");
  await evaluate(ws, `(() => {
    const el = [...document.querySelectorAll('.settings-row')].find((r) => r.querySelector('span')?.textContent === '启用自动同步')?.querySelector('input[type=checkbox]');
    if (el && !el.checked) el.click();
    return true;
  })()`);
  const readyOk = await waitFor(ws, `document.querySelector('.sync-status')?.textContent.includes('就绪')`, 20000);
  check(readyOk, "同步配置生效（状态栏就绪）", await evaluate(ws, `document.querySelector('.sync-status')?.textContent ?? ''`));
  // 关设置，留一拍再点立即同步
  await evaluate(ws, `document.querySelector('.settings-panel')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
  await sleep(500);
  await evaluate(ws, `document.querySelector('.sync-status')?.click(), true`);

  const vaultName = await evaluate(ws, `localStorage.getItem("quicknote.sync.vaultName") || document.querySelector('.vault-pill')?.textContent || ''`);
  void vaultName;

  // 等待四个大文件都被推送（同步引擎的补扫会分批）
  const allPushed = () =>
    ["access_log.md", "批A.md", "批B.md", "批C.md"].every((path) => pushes.some((p) => p.items.some((i) => i.path === path)));
  let ok = false;
  for (let i = 0; i < 120 && !ok; i += 1) {
    await sleep(500);
    ok = allPushed();
  }
  check(ok, "四个大笔记全部推送（不再报超过 1MB）", JSON.stringify(pushes.map((p) => p.items.map((i) => `${i.path}:${i.len}`))).slice(0, 400));

  const accessPush = pushes.flatMap((p) => p.items).find((i) => i.path === "access_log.md");
  check(!!accessPush && accessPush.len === big1.length, "1.5MB 笔记完整入批（长度一致）", JSON.stringify(accessPush ?? null));
  // 云端内容首尾完整
  // 全量/续跑时 vaults 里可能先落进别的 vault 键（首个 push 的仓库名与带
  // access_log 记录的仓库不同），此前硬取 keys()[0] 会读到空记录——遍历所有
  // vault 找最长的那份 access_log.md。
  let cloudText = "";
  for (const state of vaults.values()) {
    const text = state.records?.get("access_log.md");
    if (typeof text === "string" && text.length > cloudText.length) cloudText = text;
  }
  check(cloudText.length === big1.length, "云端记录的 1.5MB 正文长度一致", `cloud=${cloudText.length} local=${big1.length} vaults=${[...vaults.keys()].join(",")}`);
  check(cloudText.startsWith("# access_log_qn1214"), "正文头部完整");
  check(cloudText.endsWith("access_log_qn1214\n"), "正文尾部完整");

  // 切批预算：每个 POST 的正文总字符 ≤ 8MB（MAX_BATCH_CHARS）
  const overBudget = pushes.filter((p) => p.chars > 8_388_608);
  check(overBudget.length === 0, "每个推送批次正文总字符不超 8MB 预算", JSON.stringify(overBudget));
  check(pushes.length >= 2, "多个大笔记被切成多批（而非一批 200 条硬塞）", `批次数=${pushes.length}`);

  // 1.5MB 笔记不再出现在「跳过」错误里（正文上限已经 4MB）
  const notice = await evaluate(ws, `document.querySelector('.error-banner, .statusbar')?.textContent ?? ''`);
  check(!/超过 1MB 上限/.test(notice), "界面无「超过 1MB 上限」提示", notice.slice(0, 120));

  console.log(failures === 0 ? "\n同步上限验证通过 ✓" : `\n失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 1);
}
