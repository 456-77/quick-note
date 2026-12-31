// GUI 回归（0.40.28，12-31 反馈「云同步失败：写入附件失败: 拒绝访问。(os error 5)」）：
// 附件写入本地遇到「拒绝访问」时的健壮性（桩服务端模拟 daily-sync，明文仓库）：
//   A) 本地 attachments/ro.png 带只读属性、云端有更新版本 → 同步时 Rust 侧清只读 +
//      原子替换成功，本地更新为云端内容、只读属性被清除；
//   B) 本地 attachments/held.png 被其他程序以「允许读、拒绝写」方式打开（模拟看图
//      软件/杀软占用）、云端有更新版本 → 写入失败（重试后报人话错误）：
//        · 整轮同步不再被这个附件打断：云端新笔记 cloud.md 照常落盘、本地新笔记
//          hello.md 照常推上云端（0.40.28 之前 write_binary 抛错会中止整轮、游标不推进）；
//        · 横幅提示「附件 attachments/held.png 写入本地失败…稍后自动重试」；
//        · 本地旧文件不被破坏；云端版本不被本地的旧内容反向覆盖；
//   C) 释放占用 → 再次同步（立即同步）→ 待重试附件用缓存字节落盘成功，本地变为云端内容。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1231-write-fail.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createHash } from "node:crypto";

const port = Number(process.argv[2] ?? "9570");
const stubPort = port + 500;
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
const waitUntil = async (fn, timeoutMs, label = "") => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {}
    await sleep(150);
  }
  if (label) console.log(`  （等待超时：${label}）`);
  return false;
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// ---------------------------------------------------------------- 桩 daily-sync 服务端
const vaultName = "synctest";
const USER = { username: "tester", password: "pw123456" };
const CLOUD_HELD = Buffer.from("CLOUD-HELD-IMAGE-V2\n");
const CLOUD_RO = Buffer.from("CLOUD-RO-IMAGE-NEW\n");
const LOCAL_HELD = Buffer.from("LOCAL-HELD-OLD\n");
const LOCAL_RO = Buffer.from("LOCAL-RO-OLD\n");
const CLOUD_NOTE = "# 云端笔记\n\n从云端拉下来的内容\n";

const stub = {
  vault: {
    version: 3,
    records: new Map([["cloud.md", { content: CLOUD_NOTE, version: 1, deleted: 0 }]]),
    attachments: new Map([
      [
        "attachments/held.png",
        { bytes: CLOUD_HELD, sha256: sha256(CLOUD_HELD), size: CLOUD_HELD.length, version: 2, deleted: 0, name: "held.png" },
      ],
      [
        "attachments/ro.png",
        { bytes: CLOUD_RO, sha256: sha256(CLOUD_RO), size: CLOUD_RO.length, version: 3, deleted: 0, name: "ro.png" },
      ],
    ]),
  },
  pullCount: 0,
  /** 云端收到过的附件上传记录：{path, sha256} */
  attPosts: [],
};
const bump = () => {
  stub.vault.version += 1;
  return stub.vault.version;
};
const sendJson = (res, status, obj) => {
  res.writeHead(status, { "Content-Type": "application/json;charset=UTF-8" });
  res.end(JSON.stringify(obj));
};
const ok = (res, data) => sendJson(res, 200, { code: 0, message: "ok", data });
const fail = (res, status, message) => sendJson(res, status, { code: status, message });

const stubServer = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    try {
      handle(req, res, body);
    } catch (e) {
      fail(res, 500, `stub error: ${e?.message ?? e}`);
    }
  });
});

function handle(req, res, body) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = req.method ?? "GET";
  const v = stub.vault;

  if (pathname === "/api/v1/auth/login" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    if (j.username !== USER.username || j.password !== USER.password) {
      return fail(res, 401, "用户名或密码错误");
    }
    return ok(res, { accessToken: "stub-token", refreshToken: "stub-refresh", expiresIn: 7200 });
  }
  if (pathname === "/api/v1/auth/refresh" && method === "POST") {
    return ok(res, { accessToken: "stub-token", refreshToken: "stub-refresh", expiresIn: 7200 });
  }
  const auth = req.headers["authorization"] ?? "";
  if (!auth.startsWith("Bearer ")) {
    return fail(res, 401, "未登录或令牌已失效");
  }

  // ---- 同步正文
  if (pathname === "/api/v1/sync" && method === "GET") {
    const since = Number(url.searchParams.get("since") ?? "0");
    stub.pullCount += 1;
    const records = [...v.records.entries()]
      .map(([path, r]) => ({ path, ...r }))
      .filter((r) => r.version > since)
      .sort((a, b) => a.version - b.version);
    const attachments = [...v.attachments.entries()]
      .map(([path, a]) => ({
        path,
        name: a.name,
        sha256: a.sha256,
        size: a.size,
        deleted: a.deleted,
        version: a.version,
      }))
      .filter((a) => a.version > since)
      .sort((a, b) => a.version - b.version);
    return ok(res, { vaultVersion: v.version, hasMore: false, records, attachments });
  }
  if (pathname === "/api/v1/sync" && method === "POST") {
    const reqJson = JSON.parse(body.toString("utf8"));
    const items = reqJson.items ?? [];
    const changed = [];
    for (const it of items) {
      const ex = v.records.get(it.path);
      if (it.deleted) {
        if (ex && !ex.deleted) changed.push({ it, ex });
        else if (!ex) v.records.set(it.path, { content: "", version: v.version, deleted: 1 });
      } else {
        const changedOne = !ex || ex.deleted || ex.content !== it.content;
        if (changedOne) changed.push({ it, ex });
      }
    }
    if (changed.length > 0) {
      const version = bump();
      for (const { it } of changed) {
        v.records.set(it.path, {
          content: it.deleted ? "" : it.content,
          version,
          deleted: it.deleted ? 1 : 0,
        });
      }
    }
    return ok(res, {
      version: v.version,
      results: items.map((it) => ({ path: it.path, status: "updated" })),
    });
  }

  // ---- 附件
  if (pathname === "/api/v1/sync/attachments" && method === "POST") {
    const path = url.searchParams.get("path") ?? "";
    const hash = sha256(body);
    stub.attPosts.push({ path, sha256: hash });
    const ex = v.attachments.get(path);
    if (ex && !ex.deleted && ex.sha256 === hash && ex.size === body.length) {
      return ok(res, { path, sha256: hash, size: body.length, version: v.version, status: "unchanged" });
    }
    const version = bump();
    v.attachments.set(path, {
      bytes: Buffer.from(body),
      sha256: hash,
      size: body.length,
      version,
      deleted: 0,
      name: path.split("/").pop(),
    });
    return ok(res, { path, sha256: hash, size: body.length, version, status: "stored" });
  }
  if (pathname === "/api/v1/sync/attachments" && method === "DELETE") {
    const path = url.searchParams.get("path") ?? "";
    const ex = v.attachments.get(path);
    if (ex && !ex.deleted) {
      ex.deleted = 1;
      ex.version = bump();
    }
    return ok(res, { path, version: v.version, status: "deleted" });
  }
  if (pathname === "/api/v1/sync/attachments" && method === "GET") {
    const path = url.searchParams.get("path") ?? "";
    const a = v.attachments.get(path);
    if (!a || a.deleted) return fail(res, 404, "附件不存在");
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(a.bytes.length),
      ETag: `"${a.sha256}"`,
      "X-Attachment-Path": encodeURI(path).replace(/\+/g, "%20"),
    });
    res.end(a.bytes);
    return;
  }

  // ---- 仓库密钥包（明文仓库；打开设置/启动时可能被查询）
  if (pathname === "/api/v1/sync/vault-key" && method === "GET") {
    if (url.searchParams.get("vault") !== vaultName) return fail(res, 404, "仓库不存在");
    return ok(res, { encrypted: false, keyBlob: null });
  }
  // ---- 服务端 SMTP 状态（打开设置 → 云同步面板时读取）
  if (pathname === "/api/v1/admin/smtp" && method === "GET") {
    return ok(res, {
      configured: false,
      source: "none",
      host: "",
      port: 465,
      username: "",
      from: "",
      ssl: true,
      starttls: false,
      hasPassword: false,
    });
  }

  return fail(res, 404, "not found");
}

// ---------------------------------------------------------------- 临时仓库与配置
const vaultKey = (v) =>
  v
    .replace(/[\\/]+/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_\-\u4e00-\u9fff]/g, "~");

const work = join(tmpdir(), `qn-write-${Date.now()}`);
// 仓库文件夹名 = 云端仓库名（首次加载会清空状态里的 vaultName 回落文件夹名，0.39.22 迁移）
const vault = join(work, vaultName).replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(join(vault, "attachments"), { recursive: true });
mkdirSync(udf, { recursive: true });
const HELLO_TEXT = "# Hello\n\n本地新笔记\n";
writeFileSync(join(vault, "hello.md"), HELLO_TEXT, "utf8");
writeFileSync(join(vault, "attachments", "held.png"), LOCAL_HELD);
writeFileSync(join(vault, "attachments", "ro.png"), LOCAL_RO);
// 只读属性：Windows 上 chmod 0o444 → FILE_ATTRIBUTE_READONLY
chmodSync(join(vault, "attachments", "ro.png"), 0o444);

const key = vaultKey(vault);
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
const baseState = {
  vault,
  serverUrl: `http://127.0.0.1:${stubPort}`,
  username: USER.username,
  password: USER.password,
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
  enabledByVault: { [key]: true },
  encrypted: false,
  vaultKeyBlob: "",
  attachmentCloudHashes: {},
  rescanAll: false,
};
writeFileSync(join(appConfigDir, "sync-state.json"), JSON.stringify(baseState, null, 2), "utf8");
writeFileSync(join(appConfigDir, `sync-state-${key}.json`), JSON.stringify(baseState, null, 2), "utf8");

// ---------------------------------------------------------------- 占用锁（PowerShell：FileShare.Read）
// 语义：别人可以读（scanAttachments 读文件不受影响），但不能写/替换
// ——等价于看图软件/杀软正开着这张图，正是 0.40.28 拒绝访问的典型场景。
let lockChild = null;
const holdReadShareLock = async (target) => {
  const ps = [
    `$p = '${target.replace(/'/g, "''")}'`,
    `$fs = [System.IO.File]::Open($p, 'Open', 'Read', 'Read')`,
    `[Console]::Out.WriteLine('READY')`,
    `[Console]::Out.Flush()`,
    `Start-Sleep -Seconds 180`,
    `$fs.Close()`,
  ].join("; ");
  lockChild = spawn("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(ps, "utf16le").toString("base64"),
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const ready = await new Promise((resolve) => {
    let out = "";
    const timer = setTimeout(() => resolve(false), 8000);
    lockChild.stdout.on("data", (d) => {
      out += String(d);
      if (out.includes("READY")) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    lockChild.on("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  return ready;
};
const releaseLock = async () => {
  if (!lockChild) return;
  const pid = lockChild.pid;
  lockChild = null;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  await sleep(600);
};

// ---------------------------------------------------------------- CDP / 应用生命周期
let child = null;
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
  if (r.exceptionDetails) throw new Error(`页面内异常: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
};
const waitFor = async (expr, timeoutMs, pollMs = 150) => {
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    const hit = await evaluate(expr).catch(() => false);
    if (hit) return hit;
    await sleep(pollMs);
  }
  return false;
};

const launchApp = async () => {
  child = spawn(exe, [vault], {
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: udf,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
    stdio: "ignore",
  });
  let target = null;
  for (let i = 0; i < 120 && !target; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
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
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
};
const stopApp = async () => {
  try { ws?.close(); } catch {}
  ws = null;
  try { child?.kill(); } catch {}
  child = null;
  await sleep(1600);
};
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  try { ws?.close(); } catch {}
  try { child?.kill(); } catch {}
  try { stubServer.close(); } catch {}
  if (lockChild) {
    try { spawnSync("taskkill", ["/PID", String(lockChild.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    lockChild = null;
  }
  for (const name of backupNames) {
    try { copyFileSync(join(backupDir, name), join(appConfigDir, name)); } catch {}
  }
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);

const openSettingsSync = async () => {
  const opened = await evaluate(
    `(() => {
      const b = [...document.querySelectorAll(".icon-btn")].find((el) => (el.getAttribute("title") || "").startsWith("设置"));
      if (!b) return false;
      b.click();
      return true;
    })()`,
  );
  if (!opened) return false;
  const panel = await waitFor(`!!document.querySelector(".settings-panel")`, 5000);
  if (!panel) return false;
  await evaluate(
    `(() => { [...document.querySelectorAll(".settings-nav-item")].find((b) => b.textContent.includes("云同步"))?.click(); return true; })()`,
  );
  await sleep(300);
  return true;
};
const clickSyncNowInSettings = async () =>
  evaluate(
    `(() => { const b = [...document.querySelectorAll(".settings-panel button")].find((el) => el.textContent.trim() === "立即同步"); if (!b) return false; b.click(); return true; })()`,
  );
const readLocalBytes = (rel) => readFileSync(join(vault, rel));

const heldPath = join(vault, "attachments", "held.png");
const roPath = join(vault, "attachments", "ro.png");

try {
  // 先上锁（App 启动前就处于「被其他程序以只读方式打开」状态）
  await new Promise((resolve, reject) => stubServer.listen(stubPort, "127.0.0.1", () => resolve()).once("error", reject));
  const locked = await holdReadShareLock(heldPath);
  check(locked, "测试准备：用 FileShare.Read 占住 attachments/held.png（可读不可写）");

  await launchApp();
  const treeOk = await waitFor(`document.querySelectorAll(".tree-item").length > 0`, 30000);
  check(!!treeOk, "应用启动并打开测试仓库");

  // ============================================== A) 只读附件自愈（ro.png）
  const roHealed = await waitUntil(
    () => readLocalBytes("attachments/ro.png").equals(CLOUD_RO),
    20000,
    "只读附件更新",
  );
  check(roHealed, "只读目标附件被自动清只读 + 原子替换：本地更新为云端新内容");
  let roReadonly = true;
  try {
    roReadonly = !(statSync(roPath).mode & 0o200);
  } catch {}
  check(!roReadonly, "写入后只读属性已清除（可再次写入）");

  // ============================================== B) 被占用附件的降级与不中断整轮
  const cloudNoteArrived = await waitUntil(
    () => existsSync(join(vault, "cloud.md")) && readFileSync(join(vault, "cloud.md"), "utf8") === CLOUD_NOTE,
    20000,
    "云端正文 cloud.md 落盘",
  );
  check(cloudNoteArrived, "附件写入失败没有中断整轮：云端新笔记 cloud.md 照常落盘");
  const helloPushed = await waitUntil(
    () => {
      const r = stub.vault.records.get("hello.md");
      return !!r && !r.deleted && r.content === HELLO_TEXT;
    },
    20000,
    "本地 hello.md 推上云端",
  );
  check(helloPushed, "附件写入失败没有中断整轮：本地新笔记 hello.md 照常推送");

  const bannerText = async () =>
    evaluate(`[...document.querySelectorAll(".banner-error span")].map((el) => el.textContent ?? "").join(" | ")`);
  const writeFailShown = await waitFor(
    `[...document.querySelectorAll(".banner-error span")].some((el) => {
      const t = el.textContent ?? "";
      return t.includes("附件 attachments/held.png 写入本地失败") && t.includes("稍后自动重试");
    })`,
    10000,
  );
  check(!!writeFailShown, "横幅提示附件写入本地失败并稍后自动重试", await bannerText());
  const bannerNow = await bannerText();
  check(
    !bannerNow.includes("云同步失败：写入附件失败"),
    "不再是整轮同步失败报错（旧版会显示「云同步失败：写入附件失败: 拒绝访问」）",
    bannerNow,
  );

  // 本地旧文件未被破坏；云端版本没被旧内容反向覆盖
  const heldStillOld = readLocalBytes("attachments/held.png").equals(LOCAL_HELD);
  check(heldStillOld, "占用期间本地 held.png 保持原样（未被破坏/未写一半）");
  const cloudHeld = stub.vault.attachments.get("attachments/held.png");
  const heldPosts = stub.attPosts.filter((p) => p.path === "attachments/held.png");
  check(
    cloudHeld && cloudHeld.sha256 === sha256(CLOUD_HELD) && heldPosts.length === 0,
    "云端 held.png 未被本地旧内容反向覆盖（不推送待重试的附件）",
    JSON.stringify({ cloudSha: cloudHeld?.sha256?.slice(0, 12), posts: heldPosts.length }),
  );
  const treeStillOk = await waitFor(`document.querySelectorAll(".tree-item").length > 0`, 3000);
  check(!!treeStillOk, "同步后界面文件树仍在（应用未异常）");

  // ============================================== C) 释放占用 → 再次同步 → 待重试附件落盘
  await releaseLock();
  const settingsOk = await openSettingsSync();
  check(settingsOk, "打开设置 → 云同步");
  check(await clickSyncNowInSettings(), "点击「立即同步」（释放占用后重试）");
  const heldHealed = await waitUntil(
    () => readLocalBytes("attachments/held.png").equals(CLOUD_HELD),
    20000,
    "待重试附件落盘",
  );
  check(heldHealed, "释放占用后同步成功：held.png 更新为云端内容（缓存字节重试）");
  const cloudHeldAfter = stub.vault.attachments.get("attachments/held.png");
  check(
    cloudHeldAfter && cloudHeldAfter.sha256 === sha256(CLOUD_HELD),
    "重试落盘后云端 held.png 仍是云端版本（未发生往返覆盖）",
  );
  // 只读附件与常规正文在第二轮依然正常
  const noNewWriteFail = await waitUntil(() => stub.pullCount >= 2, 10000, "第二轮拉取");
  check(noNewWriteFail, "第二轮同步正常发起");
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常: ${e?.stack ?? e}`);
} finally {
  await releaseLock();
  await stopApp();
  cleanup();
}
console.log(failures === 0 ? "\n12-31 附件写入失败健壮性 GUI 断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
