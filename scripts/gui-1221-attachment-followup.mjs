// GUI 回归（0.40.6）：大量缺失附件自动续跑补下（不再每轮只下 20 个、干等 5 分钟）。
//
// 背景（用户 12-21 手机反馈）：「手机上同步 box(inbox) 仓库时发现从 10 月 28 号起
// 那个附件就没有了」。云端 281 个附件 blob 都在（服务端核对过），手机是「重置并
// 全量对账」后按轮补下：原先每轮 20 个 / 200MB，被推迟的附件只能等 5 分钟后的下
// 个周期，且 missing 循环每个附件都 listEntries 全库一次。用户等不到补齐，看起来
// 像附件丢了。
//
// 本脚本用桩后端 + 一个引用 130 个缺失附件的笔记复现这条补下通道：
//   · 单轮额度 100 个（常量 ATTACHMENT_DOWNLOAD_PER_CYCLE），130 个必须跨轮；
//   · 轮末 deferred>0 时引擎自动 1.5s 后续跑下一轮（ATTACHMENT_FOLLOWUP_MS）；
//   · 断言全部 130 个附件在 ~20s 内落盘、attachmentHashes 记账 130 条、请求数 130。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1221-attachment-followup.mjs [port] [stubPort]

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
import { normalizeVaultKey, vaultStateKey } from "../src/lib/sync.ts";

const port = Number(process.argv[2] ?? "9520");
const stubPort = Number(process.argv[3] ?? port + 1);
const BASE = `http://127.0.0.1:${stubPort}`;
const root = process.cwd();
const exe = process.env.QN_TEST_EXE || join(root, "src-tauri", "target", "debug", "quick-note.exe");
if (!existsSync(exe)) {
  console.error(`找不到 ${exe}——先构建 gui-test 变体`);
  process.exit(2);
}

const ATT_COUNT = 130;
const USERNAME = "guitest";
const PASSWORD = "GuiTest-2026";
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_B64, "base64");

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 临时仓库

const work = join(tmpdir(), `qn-attfollowup-${Date.now()}`);
const vault = join(work, "vault-att").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
const refs = [];
for (let i = 1; i <= ATT_COUNT; i += 1) {
  refs.push(`![[img-${String(i).padStart(3, "0")}.png]]`);
}
writeFileSync(join(vault, "bundle.md"), `# 附件批量\n\n${refs.join("\n\n")}\n`, "utf8");

// ---------------------------------------------------------------- 桩后端

const attRequests = []; // 附件下载请求（按名）时间戳
const requests = [];

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const bodyRaw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const at = Date.now();
    if (url.pathname.startsWith("/api/v1/sync/attachments")) {
      const name = url.searchParams.get("name") ?? "";
      attRequests.push({ at, name, path: url.searchParams.get("path") });
      if (req.method === "GET" && /^img-\d{3}\.png$/.test(name)) {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(PNG_BYTES.length),
          "X-Attachment-Path": `attachments/${name}`,
        });
        res.end(PNG_BYTES);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: 404, message: "附件不存在" }));
      return;
    }
    requests.push({ at, method: req.method, path: url.pathname, vault: url.searchParams.get("vault") ?? "" });
    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/v1/auth/login") {
      send(200, { code: 0, data: { accessToken: "stub-access", refreshToken: "stub-refresh", expiresIn: 7200 } });
      return;
    }
    if (url.pathname === "/api/v1/auth/refresh") {
      send(200, { code: 0, data: { accessToken: "stub-access-2", refreshToken: "stub-refresh-2", expiresIn: 7200 } });
      return;
    }
    if (url.pathname === "/api/v1/vaults") {
      send(200, { code: 0, data: [] });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "GET") {
      send(200, { code: 0, data: { vaultVersion: 0, hasMore: false, records: [], attachments: [] } });
      return;
    }
    if (url.pathname === "/api/v1/sync" && req.method === "POST") {
      let items = [];
      try {
        items = JSON.parse(bodyRaw || "{}").items ?? [];
      } catch {}
      send(200, { code: 0, data: { accepted: items.length, version: 1 } });
      return;
    }
    send(404, { code: 404, message: "not found" });
  });
});
await new Promise((resolve) => server.listen(stubPort, "127.0.0.1", resolve));

// ---------------------------------------------------------------- 预置同步状态
const appConfigDir = join(process.env.APPDATA ?? "", "com.quicknote.gui-test");
mkdirSync(appConfigDir, { recursive: true });
const backupDir = join(work, "state-backup");
mkdirSync(backupDir, { recursive: true });
const existingStateFiles = existsSync(appConfigDir)
  ? readdirSync(appConfigDir).filter((n) => n.startsWith("sync-state"))
  : [];
for (const name of existingStateFiles) {
  copyFileSync(join(appConfigDir, name), join(backupDir, name));
  rmSync(join(appConfigDir, name), { force: true });
}
const key = vaultStateKey(vault);
const enabledMap = { [normalizeVaultKey(vault)]: true };
const writeSeedState = () => {
  writeFileSync(
    join(appConfigDir, "sync-state.json"),
    JSON.stringify(
      {
        vault,
        serverUrl: BASE,
        username: USERNAME,
        password: PASSWORD,
        scope: "vault",
        refreshToken: "",
        enabledByVault: enabledMap,
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(appConfigDir, `sync-state-${key}.json`),
    JSON.stringify(
      {
        vault,
        serverUrl: BASE,
        username: USERNAME,
        password: PASSWORD,
        enabled: true,
        scope: "vault",
        vaultName: "cloud-att",
        cursor: 0,
        hashes: {},
        attachmentHashes: {},
        attachmentStamps: {},
        lastSyncAt: 0,
        refreshToken: "",
        pendingConflicts: [],
        enabledByVault: enabledMap,
      },
      null,
      2,
    ),
    "utf8",
  );
};
writeSeedState();

// ---------------------------------------------------------------- 启动应用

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
  await cdp(ws, "Runtime.enable");
  const ready = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready, "应用启动并打开仓库");
  // 首次加载会做一次性的 vaultName 清洗（migrateKey 不存在→清空预置的 cloud-att）。
  // 先写 migrateKey 再重载，重载后状态文件按预置值生效（cloud-att），并重新计 5s
  // 启动同步与请求日志。
  await evaluate(
    ws,
    `(() => {
      localStorage.setItem(${JSON.stringify(`quicknote.sync.vaultNameMigrated.${normalizeVaultKey(vault)}`)}, '1');
      return true;
    })()`,
  );
  attRequests.length = 0;
  requests.length = 0;
  // 首次启动若已跑过一轮（慢机器 >5s 才就绪），把状态与本地附件目录恢复成初始态。
  writeSeedState();
  rmSync(join(vault, "attachments"), { recursive: true, force: true });
  await cdp(ws, "Page.reload").catch(() => undefined);
  const ready2 = await waitFor(
    ws,
    `!!document.querySelector('.vault-pill') && document.querySelectorAll('.tree-item').length > 0`,
    30000,
  );
  check(!!ready2, "重载后仓库就绪");

  const startedAt = Date.now();
  const attDir = join(vault, "attachments");
  let count = 0;
  for (let i = 0; i < 120; i += 1) {
    await sleep(300);
    if (existsSync(attDir)) {
      count = readdirSync(attDir).filter((n) => n.endsWith(".png")).length;
      if (count >= ATT_COUNT) break;
    }
  }
  const elapsed = Date.now() - startedAt;
  check(count === ATT_COUNT, `全部 ${ATT_COUNT} 个缺失附件自动补下完成（实际 ${count}）`);
  check(elapsed < 25000, `补齐耗时 < 25s（实际 ${elapsed}ms；旧实现 20 个/轮 + 5 分钟周期不可能做到）`, `${elapsed}ms`);
  check(attRequests.length === ATT_COUNT, `按名下载请求恰好 ${ATT_COUNT} 次`, String(attRequests.length));
  const names = new Set(attRequests.map((r) => r.name));
  check(names.has("img-001.png") && names.has("img-130.png"), "首尾附件（img-001 / img-130）都被请求下载");
  const fileOk =
    existsSync(join(attDir, "img-001.png")) &&
    existsSync(join(attDir, "img-130.png")) &&
    readFileSync(join(attDir, "img-130.png")).length === PNG_BYTES.length;
  check(fileOk, "落盘文件存在且字节数与云端一致");

  // 等落盘防抖（300ms）后核对状态文件记账
  await sleep(900);
  const state = JSON.parse(readFileSync(join(appConfigDir, `sync-state-${key}.json`), "utf8"));
  const hashKeys = Object.keys(state.attachmentHashes ?? {}).filter((p) => p.startsWith("attachments/img-"));
  check(hashKeys.length === ATT_COUNT, `attachmentHashes 记账 ${ATT_COUNT} 条`, String(hashKeys.length));
  check(state.vaultName === "cloud-att" && state.enabled === true, "状态文件仓库名/开关保留");
} catch (error) {
  failures += 1;
  console.error(error);
}

// 恢复测试前的 sync-state 文件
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

console.log(failures === 0 ? "\n附件自动续跑补下验证通过 ✓" : `\n失败 ${failures} 项 ✗`);
process.exit(failures === 0 ? 0 : 1);
