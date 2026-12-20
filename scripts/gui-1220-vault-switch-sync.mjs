// GUI 回归（0.40.5）：切换仓库后，自动同步不能把旧仓库的内容/状态带进新仓库。
//
// 用户反馈（移动端）：「切换仓库后发现自动同步会同步原来仓库内容」——截图是新仓库
// 里冒出旧仓库文件的 8 条冲突。根因是 useSync 的跨仓库竞态：
//   · 旧仓库引擎在切换时仍在跑（同步轮挂起在请求上 / destroy 的 flushPushes），
//     收尾的 persist 把旧仓库状态写进**新仓库**的状态文件并灌回内存；
//   · 新仓库随后用旧仓库的云端仓库名/游标/哈希去同步，把旧云端内容拉进本地、
//     或把本地内容推到旧云端仓库。
// 断言（两个仓库 + 桩后端，两个仓库各自配置云端仓库名 cloud-a / cloud-b）：
//   1. 在 A 仓库启动同步请求挂起时切到 B（真实 UI：仓库胶囊 → 最近仓库 →
//      当前窗口打开），切换成功；
//   2. 切换后释放 A 的挂起请求：A 旧引擎的收尾请求仍只发 cloud-a、只含 A 的
//      文件；cloud-b 的任何请求都不带 A 的文件（也不出现 A 文件的墓碑）；
//   3. B 自动同步把 b-only.md 推到 cloud-b；
//   4. 磁盘状态文件：B 的状态仍是 B（vault=vault-b、vaultName=cloud-b、只有
//      b-only.md 的哈希、无 pendingConflicts）；A 的状态仍是 A；
//   5. 界面没有冲突横幅、文件树只有 B 的笔记。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1220-vault-switch-sync.mjs [port] [stubPort]

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sameVaultPath, vaultStateKey, normalizeVaultKey } from "../src/lib/sync.ts";

const port = Number(process.argv[2] ?? "9510");
const stubPort = Number(process.argv[3] ?? port + 1);
const BASE = `http://127.0.0.1:${stubPort}`;
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体（npx tauri build --debug --no-bundle --config '{"identifier":"com.quicknote.gui-test"}'）`);
  process.exit(2);
}

const USERNAME = "guitest";
const PASSWORD = "GuiTest-2026";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 临时仓库

const work = join(tmpdir(), `qn-vaultswitch-${Date.now()}`);
const vaultA = join(work, "vault-a").replace(/\\/g, "/");
const vaultB = join(work, "vault-b").replace(/\\/g, "/");
const udf = join(work, "udf");
for (const dir of [vaultA, vaultB, udf]) mkdirSync(dir, { recursive: true });
writeFileSync(join(vaultA, "a-only.md"), "# A 仓库笔记\n\nAAA_ONLY_MARKER_1220\n", "utf8");
writeFileSync(join(vaultB, "b-only.md"), "# B 仓库笔记\n\nBBB_ONLY_MARKER_1220\n", "utf8");

const keyA = vaultStateKey(vaultA);
const keyB = vaultStateKey(vaultB);

// ---------------------------------------------------------------- 桩后端

const vaults = new Map(); // vaultName -> { version, records: Map(path, {path,content,deleted,version}) }
const vaultOf = (name) => {
  if (!vaults.has(name)) vaults.set(name, { version: 0, records: new Map() });
  return vaults.get(name);
};
const requests = []; // { at, method, path, vault, since, body }
/** 挂起的 cloud-a 首次拉取（等测试切换完再放行，保证切换发生在旧引擎同步轮进行中）。 */
const heldAGets = [];
let holdFirstAGet = true;

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const bodyRaw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const vaultName = url.searchParams.get("vault") ?? "";
    requests.push({
      at: Date.now(),
      method: req.method,
      path: url.pathname,
      vault: vaultName,
      since: url.searchParams.get("since"),
      body: bodyRaw,
    });
    const send = (status, payload) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/v1/auth/login") {
      send(200, {
        code: 0,
        data: { accessToken: "stub-access", refreshToken: "stub-refresh", expiresIn: 7200 },
      });
      return;
    }
    if (url.pathname === "/api/v1/auth/refresh") {
      send(200, {
        code: 0,
        data: { accessToken: "stub-access-2", refreshToken: "stub-refresh-2", expiresIn: 7200 },
      });
      return;
    }
    if (url.pathname === "/api/v1/vaults") {
      send(200, { code: 0, data: [] });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "POST") {
      let items = [];
      try {
        items = JSON.parse(bodyRaw || "{}").items ?? [];
      } catch {}
      const state = vaultOf(vaultName);
      for (const item of items) {
        state.version += 1;
        state.records.set(item.path, {
          path: item.path,
          content: item.deleted ? null : item.content ?? "",
          deleted: Boolean(item.deleted),
          version: state.version,
        });
      }
      send(200, { code: 0, data: { accepted: items.length, version: state.version } });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const state = vaultOf(vaultName);
      const respond = () =>
        send(200, {
          code: 0,
          data: {
            vaultVersion: state.version,
            hasMore: false,
            records: [...state.records.values()].filter((r) => r.version > since),
            attachments: [],
          },
        });
      if (vaultName === "cloud-a" && since === 0 && holdFirstAGet) {
        holdFirstAGet = false;
        heldAGets.push(respond);
        return;
      }
      respond();
      return;
    }
    if (url.pathname === "/api/v1/sync/attachments") {
      send(404, { code: 404, message: "not found" });
      return;
    }
    send(404, { code: 404, message: "not found" });
  });
});
await new Promise((resolve) => server.listen(stubPort, "127.0.0.1", resolve));

// ---------------------------------------------------------------- 预置同步状态
// 应用配置目录是 Tauri 的 app_config_dir（%APPDATA%/com.quicknote.gui-test）。
// 测试前备份现有 sync-state*.json，结束后原样恢复（测试变体 identifier 与日常隔离）。
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
const existingStateFiles = existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : [];
for (const name of existingStateFiles) {
  if (!readdirSync(backupDir).includes(name)) {
    copyFileSync(join(appConfigDir, name), join(backupDir, name));
  }
  rmSync(join(appConfigDir, name), { force: true });
}
const writeState = (file, obj) =>
  writeFileSync(join(appConfigDir, file), JSON.stringify(obj, null, 2), "utf8");
// enabledByVault 的键由 normalizeVaultKey 生成（正斜杠、小写），按应用同口径写。
const enabledMap = {
  [normalizeVaultKey(vaultA)]: true,
  [normalizeVaultKey(vaultB)]: true,
};
const baseState = (vaultPath, vaultName) => ({
  vault: vaultPath,
  serverUrl: BASE,
  username: USERNAME,
  password: PASSWORD,
  enabled: true,
  scope: "vault",
  vaultName,
  cursor: 0,
  hashes: {},
  attachmentHashes: {},
  attachmentStamps: {},
  lastSyncAt: 0,
  refreshToken: "",
  pendingConflicts: [],
  enabledByVault: enabledMap,
});
writeState("sync-state.json", {
  vault: vaultA,
  serverUrl: BASE,
  username: USERNAME,
  password: PASSWORD,
  scope: "vault",
  refreshToken: "",
  enabledByVault: enabledMap,
});
writeState(`sync-state-${keyA}.json`, baseState(vaultA, "cloud-a"));
writeState(`sync-state-${keyB}.json`, baseState(vaultB, "cloud-b"));

// ---------------------------------------------------------------- 启动应用

const child = spawn(exe, [vaultA], {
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
const waitFor = async (ws, expr, timeoutMs, pollMs = 300) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(ws, expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};

const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  try {
    server.close();
  } catch {}
};
process.on("exit", cleanup);

try {
  // 首次启动（udf 全新）：等就绪后写入 vaultRecents（让 B 出现在仓库下拉）与
  // migrateKey（跳过「首次加载清空 vaultName」的一次性清洗，让预置的
  // cloud-a / cloud-b 生效），然后 reload。
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pages = list.filter(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("edge://"),
      );
      target =
        pages.find((t) => String(t.url).includes("tauri.localhost")) ?? pages[0] ?? null;
    } catch {}
  }
  if (!target) throw new Error("CDP 页面未出现");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  await cdp(ws, "Runtime.enable");
  const ready = await waitFor(ws, `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`, 30000);
  check(!!ready, "首次启动就绪");
  await evaluate(
    ws,
    `(() => {
      localStorage.setItem('quicknote.vaultRecents', JSON.stringify([${JSON.stringify(vaultA)}, ${JSON.stringify(vaultB)}]));
      localStorage.setItem(${JSON.stringify(`quicknote.sync.vaultNameMigrated.${normalizeVaultKey(vaultA)}`)}, '1');
      localStorage.setItem(${JSON.stringify(`quicknote.sync.vaultNameMigrated.${normalizeVaultKey(vaultB)}`)}, '1');
      return true;
    })()`,
  );
  // 重置桩：首次启动期间可能触发的请求不算。
  requests.length = 0;
  vaults.clear();
  heldAGets.length = 0;
  holdFirstAGet = true;
  await cdp(ws, "Page.reload").catch(() => undefined);
  const ready2 = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0 && document.querySelector('.vault-pill')?.textContent.includes('vault-a')`,
    30000,
  );
  check(!!ready2, "重载后停在 A 仓库（vault-a）");

  // 等 A 的启动自动同步（STARTUP_DELAY_MS=5s）发出首次拉取并被桩挂起。
  let held = false;
  for (let i = 0; i < 60 && !held; i += 1) {
    await sleep(300);
    held = heldAGets.length > 0;
  }
  check(held, "A 仓库启动同步进行中（cloud-a 拉取被桩挂起）");

  // ------------------------------------------------ 切换仓库：A → B（真实 UI）
  const openMenu = await evaluate(ws, `(() => {
    const pill = document.querySelector('.vault-pill');
    if (!pill) return false;
    pill.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    pill.click();
    return true;
  })()`);
  check(openMenu && (await waitFor(ws, `!!document.querySelector('.vault-menu')`, 5000)), "仓库下拉菜单打开");
  const clickedB = await evaluate(ws, `(() => {
    const item = [...document.querySelectorAll('.vault-menu button')].find((b) => b.textContent.includes('vault-b'));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  check(clickedB, "在最近仓库里点击 vault-b");
  // 打开方式弹窗（vaultOpenMode 默认 ask）：选「当前窗口打开」。
  const dialog = await waitFor(ws, `!!document.querySelector('.vault-choice')`, 1500);
  if (dialog) {
    await evaluate(ws, `(() => {
      const btn = [...document.querySelectorAll('.vault-choice-actions .btn')].find((b) => b.textContent.includes('当前窗口打开'));
      btn?.click();
      return true;
    })()`);
  }
  const switchedOk = await waitFor(
    ws,
    `document.querySelector('.vault-pill')?.textContent.includes('vault-b')`,
    8000,
  );
  const switchAt = Date.now();
  check(switchedOk, "已通过 UI 切换到 B 仓库（vault-b）", dialog ? "经打开方式弹窗" : "直接切换");

  // 0.40.6（手机反馈「切换仓库时文件列表还是切换前的仓库」）：切换后文件树
  // 必须立刻脱离旧仓库（旧列表清空），很快换成新仓库的 b-only。
  const oldGone = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-label')].every((e) => !e.textContent.includes('a-only'))`,
    1500,
    80,
  );
  check(oldGone, "切换仓库后文件树立即不再显示旧仓库文件（不残留旧列表）");
  const newShown = await waitFor(
    ws,
    `[...document.querySelectorAll('.tree-label')].some((e) => e.textContent.includes('b-only'))`,
    5000,
    120,
  );
  check(newShown, "新仓库 vault-b 的文件树很快显示 b-only");

  // ------------------------------------------------ 切换后放行 A 的挂起拉取
  const heldRespond = heldAGets.shift();
  if (heldRespond) heldRespond();
  await sleep(500);

  // 等 B 的启动自动同步（5s）把 b-only.md 推上 cloud-b。
  let bPushed = false;
  for (let i = 0; i < 100 && !bPushed; i += 1) {
    await sleep(300);
    bPushed = requests.some(
      (r) => r.method === "POST" && r.vault === "cloud-b" && r.body.includes("b-only.md"),
    );
  }
  check(bPushed, "B 仓库自动同步把 b-only.md 推到 cloud-b");
  await sleep(1200); // 等落盘防抖（300ms）与旧引擎收尾完成

  const postSwitch = requests.filter((r) => r.at >= switchAt);
  const cloudAPosts = postSwitch.filter((r) => r.method === "POST" && r.vault === "cloud-a");
  const cloudBPosts = postSwitch.filter((r) => r.method === "POST" && r.vault === "cloud-b");
  check(
    cloudAPosts.some((r) => r.body.includes("a-only.md")),
    "切走后 A 旧引擎收尾仍把 a-only.md 推到它自己的 cloud-a",
    JSON.stringify(cloudAPosts.map((r) => r.body.slice(0, 200))),
  );
  check(
    cloudAPosts.every((r) => !r.body.includes("b-only.md")),
    "cloud-a 没收到 B 仓库文件（b-only.md）",
    JSON.stringify(cloudAPosts.map((r) => r.body)),
  );
  check(
    cloudBPosts.some((r) => r.body.includes("b-only.md")),
    "cloud-b 收到 b-only.md",
  );
  check(
    cloudBPosts.every((r) => !r.body.includes("a-only.md")),
    "cloud-b 没收到 A 仓库文件/墓碑（a-only.md）",
    JSON.stringify(cloudBPosts.map((r) => r.body)),
  );
  const vaultSyncReqs = postSwitch.filter(
    (r) => r.path.startsWith("/api/v1/sync") && r.vault !== "quick-note-vocab",
  );
  check(
    vaultSyncReqs.every((r) => r.vault === "cloud-a" || r.vault === "cloud-b"),
    "切换后仓库同步请求只落到 cloud-a / cloud-b（没有落到文件夹名 vault-a / vault-b）",
    JSON.stringify(vaultSyncReqs.map((r) => `${r.method} ${r.vault}`)),
  );

  // ------------------------------------------------ 磁盘状态文件不串库
  const stateA = JSON.parse(readFileSync(join(appConfigDir, `sync-state-${keyA}.json`), "utf8"));
  const stateB = JSON.parse(readFileSync(join(appConfigDir, `sync-state-${keyB}.json`), "utf8"));
  check(sameVaultPath(stateA.vault, vaultA), "A 状态文件 vault 仍是 vault-a", stateA.vault);
  check(stateA.vaultName === "cloud-a", "A 状态文件 vaultName 仍是 cloud-a", stateA.vaultName);
  check(Boolean(stateA.hashes?.["a-only.md"]), "A 状态含 a-only.md 哈希（A 的同步结果落在 A 文件）");
  check(stateA.hashes?.["b-only.md"] === undefined, "A 状态不含 b-only.md 哈希");
  check(sameVaultPath(stateB.vault, vaultB), "B 状态文件 vault 仍是 vault-b（未被 A 迟到 persist 覆盖）", stateB.vault);
  check(stateB.vaultName === "cloud-b", "B 状态文件 vaultName 仍是 cloud-b", stateB.vaultName);
  check(Boolean(stateB.hashes?.["b-only.md"]), "B 状态含 b-only.md 哈希");
  check(stateB.hashes?.["a-only.md"] === undefined, "B 状态不含 a-only.md 哈希（没带上旧仓库的哈希表）", JSON.stringify(Object.keys(stateB.hashes ?? {})));
  check((stateB.pendingConflicts ?? []).length === 0, "B 没有 pendingConflicts（旧仓库冲突没串过来）");
  check(stateB.enabled === true, "B 的自动同步开关保留");

  // ------------------------------------------------ 界面与本地目录
  const ui = await evaluate(ws, `JSON.stringify({
    text: document.body.innerText.slice(0, 20000),
    pill: document.querySelector('.vault-pill')?.textContent ?? '',
    labels: [...document.querySelectorAll('.tree-label')].map((e) => e.textContent),
  })`);
  const parsedUi = JSON.parse(ui);
  check(parsedUi.pill.includes("vault-b"), "界面停在 B 仓库", parsedUi.pill);
  check(!parsedUi.text.includes("已暂停同步这些文件"), "界面没有冲突横幅（旧仓库冲突未串台）");
  check(parsedUi.labels.some((t) => t.includes("b-only")), "文件树显示 B 的笔记 b-only", JSON.stringify(parsedUi.labels));
  check(!parsedUi.labels.some((t) => t.includes("a-only")), "文件树没有 A 的笔记 a-only");
  check(!existsSync(join(vaultB, "a-only.md")), "B 仓库目录里没有落下 A 的笔记（云端没被串拉）");

  // 桩端两仓库内容互不污染
  check(
    [...(vaultOf("cloud-b").records.keys())].includes("b-only.md") &&
      ![...(vaultOf("cloud-b").records.keys())].includes("a-only.md"),
    "桩云端 cloud-b 只有 b-only.md",
    JSON.stringify([...vaultOf("cloud-b").records.keys()]),
  );
  check(
    [...(vaultOf("cloud-a").records.keys())].includes("a-only.md") &&
      ![...(vaultOf("cloud-a").records.keys())].includes("b-only.md"),
    "桩云端 cloud-a 只有 a-only.md",
    JSON.stringify([...vaultOf("cloud-a").records.keys()]),
  );
} catch (error) {
  failures += 1;
  console.error(error);
}

// 恢复测试前的 sync-state 文件（清理测试产生的）。
try {
  for (const name of readdirSync(appConfigDir)) {
    if (name.startsWith("sync-state") && !readdirSync(backupDir).includes(name)) {
      rmSync(join(appConfigDir, name), { force: true });
    }
  }
  for (const name of readdirSync(backupDir)) {
    copyFileSync(join(backupDir, name), join(appConfigDir, name));
  }
} catch {}
try {
  cleanup();
} catch {}
try {
  rmSync(work, { recursive: true, force: true });
} catch {}

console.log(failures === 0 ? "\n切换仓库同步隔离验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
