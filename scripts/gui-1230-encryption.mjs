// GUI 回归（0.40.24，12-30 需求「仓库进行加密访问」)：
// 端到端加密同步全链路（桩服务端模拟 daily-sync）：
//   A) 设置 → 云同步 → 开启加密访问：云端只收到密文信封（正文）与 QNC1 密文（附件），
//      本地磁盘仍为明文；用密码可从 keyBlob 解出 DEK 并验证密文内容；
//   B) 重启应用 → 锁屏出现 → 错误密码报错 → 正确密码解锁进入主界面并恢复同步；
//   C) 云端新增加密记录 → 手动同步 → 本地解密落盘明文；
//   D) 锁屏忘记密码：先绑定验证恢复邮箱 → 发恢复验证码 → 校验拿回 DEK → 重设新密码解锁；
//      新密码持久化（再次重启能解锁）；keyBlob 变更但 DEK 不变；
//   E) 设置里关闭加密 → 云端解除加密标记并收到明文（正文/附件重新上传覆盖）。
//
// 用法：node --experimental-strip-types --no-warnings scripts/gui-1230-encryption.mjs [port]

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";

const port = Number(process.argv[2] ?? "9569");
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

// ---------------------------------------------------------------- 加解密（Node 侧验证用）
const b64 = (b) => Buffer.from(b).toString("base64");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const sha256b64 = (data) => createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");

/** 客户端信封/keyBlob 的格式：base64(iv[12] | ciphertext | tag[16])；aad 参与 GCM 认证。 */
function decryptGcm(key, ctB64, aad) {
  const raw = Buffer.from(ctB64, "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
function encryptGcm(key, text, aad) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(Buffer.from(text, "utf8")), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64");
}
const isEnvelope = (s) =>
  typeof s === "string" &&
  s.startsWith('{"qnEnc":1,"ct":"') &&
  s.endsWith('"}') &&
  /^[A-Za-z0-9+/=]+$/.test(s.slice(17, -2));
const isQnc1 = (buf) => buf.length >= 8 && buf.subarray(0, 4).toString("latin1") === "QNC1";
const isQnl1 = (buf) => buf.length >= 16 && buf.subarray(0, 4).toString("latin1") === "QNL1";
/** Node 侧解本地 QNL1 密文（格式：QNL1 + chunk u32 + plainLen u64 + 逐块 iv12|密文+tag，AAD qn-local-v1|<idx>）。 */
function decryptQnl1(key, buf) {
  const chunkSize = buf.readUInt32LE(4);
  const plainLen = Number(buf.readBigUInt64LE(8));
  const parts = [];
  let pos = 16;
  let index = 0;
  let produced = 0;
  while (produced < plainLen) {
    const thisPlain = Math.min(chunkSize, plainLen - produced);
    const iv = buf.subarray(pos, pos + 12);
    const ct = buf.subarray(pos + 12, pos + 12 + thisPlain);
    const tag = buf.subarray(pos + 12 + thisPlain, pos + 12 + thisPlain + 16);
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(Buffer.from(`qn-local-v1|${index}`, "utf8"));
    d.setAuthTag(tag);
    parts.push(d.update(ct), d.final());
    pos += 12 + thisPlain + 16;
    produced += thisPlain;
    index += 1;
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- 桩 daily-sync 服务端
const vaultName = "enctest";
const USER = { username: "tester", password: "pw123456", email: null, emailVerified: false };
const BIND_CODE = "123456";
const RECOVERY_CODE = "654321";
const stub = {
  vault: {
    version: 0,
    encrypted: false,
    keyBlob: null,
    recoveryKeyBlob: null,
    recoveryDek: null,
    records: new Map(), // path -> {content, version, deleted}
    attachments: new Map(), // path -> {bytes, sha256, size, version, deleted, name}
  },
  pullCount: 0,
  pushLog: [],
  keyUpdates: 0,
  codes: {},
  // 0.40.25 服务端 SMTP 配置（管理员接口）
  smtp: {
    configured: false,
    source: "none",
    host: "",
    port: 465,
    username: "",
    from: "",
    ssl: true,
    starttls: false,
    password: "",
    lastTestTo: "",
  },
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
const maskEmail = (e) => {
  const at = e.indexOf("@");
  if (at <= 0) return "***";
  const local = e.slice(0, at);
  return `${local.length <= 1 ? "*" : `${local[0]}***`}${e.slice(at)}`;
};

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
  // 其余接口要求 Bearer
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
    return ok(res, {
      vaultVersion: v.version,
      hasMore: false,
      records,
      attachments,
    });
  }
  if (pathname === "/api/v1/sync" && method === "POST") {
    const reqJson = JSON.parse(body.toString("utf8"));
    const items = reqJson.items ?? [];
    // 加密仓库只收密文信封（与服务端 SyncService.push 同口径）
    if (v.encrypted) {
      for (const it of items) {
        if (it.deleted) continue;
        if (!isEnvelope(it.content)) {
          return fail(res, 400, "该仓库已开启加密访问，只接受加密内容（请升级到新版客户端或关闭加密）");
        }
      }
    }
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
    stub.pushLog.push({ encrypted: v.encrypted, items: items.map((i) => ({ path: i.path, deleted: !!i.deleted, len: (i.content ?? "").length })) });
    return ok(res, {
      version: v.version,
      results: items.map((it) => ({ path: it.path, status: "updated" })),
    });
  }

  // ---- 附件
  if (pathname === "/api/v1/sync/attachments" && method === "POST") {
    const path = url.searchParams.get("path") ?? "";
    if (v.encrypted && !isQnc1(body)) {
      return fail(res, 400, "该仓库已开启加密访问，附件必须为加密内容（请升级到新版客户端或关闭加密）");
    }
    const hash = sha256(body);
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

  // ---- 仓库密钥包
  if (pathname === "/api/v1/sync/vault-key" && method === "GET") {
    if (url.searchParams.get("vault") !== vaultName) return fail(res, 404, "仓库不存在");
    return ok(res, {
      encrypted: v.encrypted,
      keyBlob: v.encrypted ? v.keyBlob : null,
      recoveryKeyBlob: v.encrypted ? v.recoveryKeyBlob : null,
    });
  }
  if (pathname === "/api/v1/sync/vault-key" && method === "PUT") {
    const name = url.searchParams.get("vault");
    if (name !== vaultName) return fail(res, 404, "仓库不存在");
    const j = JSON.parse(body.toString("utf8") || "{}");
    if (!j.encrypted) {
      v.encrypted = false;
      v.keyBlob = null;
      v.recoveryKeyBlob = null;
      v.recoveryDek = null;
      stub.keyUpdates += 1;
      return ok(res, { encrypted: false, keyBlob: null, recoveryKeyBlob: null });
    }
    const kb = j.keyBlob ?? "";
    if (!kb.startsWith("{") || !kb.includes('"qnVaultKey"') || !kb.includes('"salt"') || !kb.includes('"wrapped"')) {
      return fail(res, 400, "密钥包格式不正确");
    }
    v.encrypted = true;
    v.keyBlob = kb;
    if (typeof j.recoveryDek === "string" && j.recoveryDek) {
      v.recoveryDek = j.recoveryDek;
    }
    if (typeof j.recoveryKeyBlob === "string" && j.recoveryKeyBlob) {
      if (!j.recoveryKeyBlob.includes('"qnRecoveryKey"') || !j.recoveryKeyBlob.includes('"salt"') || !j.recoveryKeyBlob.includes('"wrapped"')) {
        return fail(res, 400, "离线恢复密钥包裹格式不正确");
      }
      v.recoveryKeyBlob = j.recoveryKeyBlob;
    }
    stub.keyUpdates += 1;
    return ok(res, { encrypted: true, keyBlob: kb, recoveryKeyBlob: v.recoveryKeyBlob });
  }

  // ---- 服务端 SMTP 配置（管理员，0.40.25）
  if (pathname === "/api/v1/admin/smtp" && method === "GET") {
    const s = stub.smtp;
    return ok(res, {
      configured: s.configured,
      source: s.source,
      host: s.host,
      port: s.port,
      username: s.username,
      from: s.from,
      ssl: s.ssl,
      starttls: s.starttls,
      hasPassword: s.password.length > 0,
    });
  }
  if (pathname === "/api/v1/admin/smtp" && method === "PUT") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    const s = stub.smtp;
    const host = String(j.host ?? "").trim();
    if (!host) {
      s.configured = false;
      s.source = "none";
      s.host = "";
      s.password = "";
      return ok(res, { configured: false, source: "none", host: "", port: 465, username: "", from: "", ssl: true, starttls: false, hasPassword: false });
    }
    s.configured = true;
    s.source = "db";
    s.host = host;
    s.port = Number(j.port) || 465;
    s.username = String(j.username ?? "");
    s.from = String(j.from ?? "") || s.username;
    s.ssl = j.ssl !== false;
    s.starttls = !!j.starttls;
    if (typeof j.password === "string" && j.password) s.password = j.password;
    return ok(res, {
      configured: true,
      source: "db",
      host: s.host,
      port: s.port,
      username: s.username,
      from: s.from,
      ssl: s.ssl,
      starttls: s.starttls,
      hasPassword: s.password.length > 0,
    });
  }
  if (pathname === "/api/v1/admin/smtp/test" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    const to = String(j.to ?? "").trim();
    if (!stub.smtp.configured) return fail(res, 503, "服务端尚未配置邮件发送（SMTP），无法发送验证码");
    if (!to.includes("@")) return fail(res, 400, "请填写测试收件邮箱");
    stub.smtp.lastTestTo = to;
    return ok(res, { sent: true, to: maskEmail(to) });
  }

  // ---- 当前用户 / 邮箱绑定 / 托管恢复
  if (pathname === "/api/v1/me" && method === "GET") {
    return ok(res, {
      id: 1,
      username: USER.username,
      nickName: null,
      email: USER.email,
      role: "USER",
      createdAt: "2026-01-01T00:00:00",
    });
  }
  if (pathname === "/api/v1/me/email/send-code" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    stub.codes.bind = { email: j.email, code: BIND_CODE };
    return ok(res, null);
  }
  if (pathname === "/api/v1/me/email/verify" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    if (!stub.codes.bind || stub.codes.bind.email !== j.email || j.code !== BIND_CODE) {
      return fail(res, 400, "验证码错误或已过期，请重新获取");
    }
    USER.email = j.email;
    USER.emailVerified = true;
    stub.codes.bind = null;
    return ok(res, { id: 1, username: USER.username, nickName: null, email: USER.email, role: "USER", createdAt: "2026-01-01T00:00:00" });
  }
  if (pathname === "/api/v1/me/vault-recovery/send-code" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    if (j.vault !== vaultName) return fail(res, 404, "仓库不存在");
    if (!v.encrypted) return fail(res, 400, "该仓库未开启加密访问");
    if (!v.recoveryDek) return fail(res, 400, "该仓库未设置邮箱恢复，无法通过邮箱重置密码");
    if (!USER.email || !USER.emailVerified) return fail(res, 400, "请先绑定并验证恢复邮箱");
    stub.codes.recovery = RECOVERY_CODE;
    return ok(res, { email: maskEmail(USER.email) });
  }
  if (pathname === "/api/v1/me/vault-recovery/verify" && method === "POST") {
    const j = JSON.parse(body.toString("utf8") || "{}");
    if (j.vault !== vaultName) return fail(res, 404, "仓库不存在");
    if (!USER.emailVerified) return fail(res, 400, "请先绑定并验证恢复邮箱");
    if (!stub.codes.recovery || j.code !== RECOVERY_CODE) {
      return fail(res, 400, "验证码错误或已过期，请重新获取");
    }
    stub.codes.recovery = null;
    return ok(res, { dek: v.recoveryDek });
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

const work = join(tmpdir(), `qn-enc-${Date.now()}`);
// 仓库文件夹名 = 云端仓库名（首次加载会清空状态里的 vaultName 回落文件夹名，0.39.22 迁移）
const vault = join(work, "enctest").replace(/\\/g, "/");
const udf = join(work, "udf");
mkdirSync(vault, { recursive: true });
mkdirSync(udf, { recursive: true });
const HELLO_TEXT = "# Hello\n\n你好加密世界\n\n![[pixel.png]]\n";
// 0.40.28：用真实的 1x1 PNG（假 PNG 头无法被浏览器解码，qnasset 协议断言会误判失败）
const PIXEL_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
writeFileSync(join(vault, "hello.md"), HELLO_TEXT, "utf8");
writeFileSync(join(vault, "pixel.png"), PIXEL_BYTES);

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
  recoveryKeyBlob: "",
  localEncrypted: false,
  localPending: "",
};
writeFileSync(join(appConfigDir, "sync-state.json"), JSON.stringify(baseState, null, 2), "utf8");
writeFileSync(join(appConfigDir, `sync-state-${key}.json`), JSON.stringify(baseState, null, 2), "utf8");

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
const setInput = async (selector, value) =>
  evaluate(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
const click = async (selector) =>
  evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);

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
const cleanup = () => {
  try { ws?.close(); } catch {}
  try { child?.kill(); } catch {}
  try { stubServer.close(); } catch {}
  for (const name of backupNames) {
    try { copyFileSync(join(backupDir, name), join(appConfigDir, name)); } catch {}
  }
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

const readLocal = (name) => readFileSync(join(vault, name), "utf8");

try {
  await new Promise((resolve, reject) => stubServer.listen(stubPort, "127.0.0.1", () => resolve()).once("error", reject));

  // ============================================== A) 开启加密访问
  await launchApp();
  const treeOk = await waitFor(`document.querySelectorAll(".tree-item").length > 0`, 30000);
  check(!!treeOk, "应用启动并打开测试仓库（明文模式）");

  const plainPushed = await waitUntil(
    () => v_hasRecord("hello.md", (c) => c.includes("你好加密世界")) && v_hasAttachment("pixel.png"),
    20000,
    "首轮明文同步",
  );
  check(plainPushed, "初始普通同步：云端收到明文正文与附件");
  check(stub.vault.encrypted === false, "初始云端仓库未加密");

  const settingsOk = await openSettingsSync();
  check(settingsOk, "打开设置 → 云同步");

  // 0.40.25 服务端 SMTP 软件内配置（管理员）
  const smtpLoaded = await waitFor(
    `(document.querySelector(".vault-smtp-status")?.textContent ?? "").includes("未配置")`,
    6000,
  );
  check(!!smtpLoaded, "设置页读取并显示服务端 SMTP 状态（未配置）");
  await setInput(".vault-smtp-host", "smtp.example.test");
  await setInput(".vault-smtp-user", "bot@example.test");
  await setInput(".vault-smtp-pass", "app-password");
  await setInput(".vault-smtp-from", "bot@example.test");
  check(await click(".vault-smtp-save"), "点击「保存配置」");
  const smtpSaved = await waitUntil(
    () => stub.smtp.configured && stub.smtp.host === "smtp.example.test" && stub.smtp.password === "app-password",
    8000,
    "PUT /admin/smtp",
  );
  check(!!smtpSaved, "软件内保存 SMTP 配置到服务端（host/账号/授权码）");
  const smtpSavedMsg = await waitFor(
    `(document.querySelector(".vault-smtp-msg")?.textContent ?? "").includes("已保存")`,
    5000,
  );
  const smtpStatusText = await evaluate(`document.querySelector(".vault-smtp-status")?.textContent ?? ""`);
  check(
    !!smtpSavedMsg && smtpStatusText.includes("smtp.example.test:465") && smtpStatusText.includes("软件内设置"),
    "保存后立即显示已配置状态（软件内设置）",
    smtpStatusText,
  );
  await setInput(".vault-smtp-test-to", "ops@example.test");
  check(await click(".vault-smtp-test"), "点击「发送测试」");
  const smtpTested = await waitUntil(() => stub.smtp.lastTestTo === "ops@example.test", 6000, "POST /admin/smtp/test");
  check(!!smtpTested, "测试邮件请求到达服务端（收件 ops@example.test）");
  const smtpTestMsg = await waitFor(
    `(document.querySelector(".vault-smtp-msg")?.textContent ?? "").includes("测试邮件已发送")`,
    5000,
  );
  check(!!smtpTestMsg, "界面反馈测试邮件已发送");

  await setInput(".vault-enc-pass", "pass123456");
  await setInput(".vault-enc-pass2", "pass123456");
  check(await click(".vault-enc-enable"), "点击「开启加密访问」");

  const encryptedNow = await waitUntil(() => stub.vault.encrypted === true && !!stub.vault.keyBlob, 15000, "PUT vault-key");
  check(encryptedNow, "云端仓库标记为加密并保存密钥包");
  const recEnc = await waitUntil(
    () => v_hasRecord("hello.md", (c) => isEnvelope(c)),
    20000,
    "正文重新加密上传",
  );
  check(recEnc, "云端 hello.md 内容变为密文信封");
  const attEnc = await waitUntil(
    () => v_hasAttachment("pixel.png", (a) => isQnc1(a.bytes)),
    20000,
    "附件重新加密上传",
  );
  check(attEnc, "云端 pixel.png 变为 QNC1 密文");
  // 0.40.28 本地加密：磁盘上的笔记/附件都应是 QNL1 密文（外部软件打开看不到明文）
  const rawHello = readFileSync(join(vault, "hello.md"));
  check(
    rawHello.subarray(0, 4).toString("latin1") === "QNL1" && !rawHello.toString("utf8").includes("你好加密世界"),
    "本地磁盘 hello.md 变成 QNL1 密文（不再含明文）",
    rawHello.subarray(0, 8).toString("latin1"),
  );
  const rawPixel = readFileSync(join(vault, "pixel.png"));
  check(
    rawPixel.subarray(0, 4).toString("latin1") === "QNL1" && !rawPixel.equals(PIXEL_BYTES),
    "本地磁盘 pixel.png 变成 QNL1 密文（不再等于原 PNG 字节）",
  );
  check(existsSync(join(vault, ".qn-local-enc")), "仓库根生成本地加密标记 .qn-local-enc");
  const rkPanel = await waitFor(`!!document.querySelector(".vault-recoverykey-code")`, 8000);
  check(!!rkPanel, "开启加密后一次性展示离线恢复密钥面板");
  let recoveryKey = (await evaluate(`document.querySelector(".vault-recoverykey-code")?.textContent ?? ""`)).trim();
  let oldRecoveryKey = "";
  check(
    /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/.test(recoveryKey),
    "恢复密钥格式为 8 组 4 位（Crockford Base32）",
    recoveryKey,
  );
  check(
    typeof stub.vault.recoveryKeyBlob === "string" && stub.vault.recoveryKeyBlob.includes('"qnRecoveryKey"'),
    "云端保存离线恢复密钥包裹（recoveryKeyBlob）",
  );
  const initialRecoveryBlob = stub.vault.recoveryKeyBlob;
  const settingsShowsOn = await waitFor(`!!document.querySelector(".vault-enc-on")`, 5000);
  check(!!settingsShowsOn, "设置页显示「已开启加密访问」");
  if (process.env.QN_SHOT_DIR) {
    // 可选截图（布局回归人工核对用；不设 QN_SHOT_DIR 不产出文件）
    try {
      await evaluate(
        `(() => { document.querySelector(".vault-enc-on")?.scrollIntoView({ block: "start" }); return true; })()`,
      );
      await sleep(350);
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(process.env.QN_SHOT_DIR, "settings-enc.png"), Buffer.from(shot.data, "base64"));
      await evaluate(
        `(() => { document.querySelector(".vault-smtp-status")?.scrollIntoView({ block: "start" }); return true; })()`,
      );
      await sleep(350);
      const shot2 = await cdp("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(process.env.QN_SHOT_DIR, "settings-smtp.png"), Buffer.from(shot2.data, "base64"));
    } catch {}
  }
  // 0.40.25 布局修复：多个输入/按钮包进 .settings-inline 同排、按钮尺寸紧凑
  const layout = await evaluate(
    `(() => {
      const old = document.querySelector(".vault-enc-old-pass");
      const neu = document.querySelector(".vault-enc-new-pass");
      const btn = document.querySelector(".vault-enc-change");
      if (!old || !neu || !btn) return null;
      const top = (el) => Math.round(el.getBoundingClientRect().top);
      return {
        sameLine: Math.abs(top(old) - top(btn)) <= 2 && Math.abs(top(neu) - top(btn)) <= 2,
        inInline: !!btn.closest(".settings-inline.vault-enc-inline") && !!old.closest(".settings-inline.vault-enc-inline"),
        btnH: Math.round(btn.getBoundingClientRect().height),
        oldW: Math.round(old.getBoundingClientRect().width),
      };
    })()`,
  );
  check(
    !!layout && layout.sameLine && layout.inInline && layout.btnH <= 34 && layout.oldW <= 200,
    "加密设置行控件同排且按钮/输入框尺寸紧凑",
    JSON.stringify(layout),
  );

  // 用密码从 keyBlob 解出 DEK，验证云端密文内容
  const oldKeyBlob = stub.vault.keyBlob;
  const kb = JSON.parse(oldKeyBlob);
  const kek = pbkdf2Sync("pass123456", Buffer.from(kb.salt, "base64"), kb.iter, 32, "sha256");
  const dekStr = decryptGcm(kek, kb.wrapped, "qn-vkey-v1|enctest").toString("utf8");
  const dek = Buffer.from(dekStr, "base64");
  check(dek.length === 32, "keyBlob 用仓库密码解出 32 字节 DEK");
  const rkParsed = JSON.parse(stub.vault.recoveryKeyBlob);
  const rkKek = pbkdf2Sync(recoveryKey.toUpperCase().replace(/[^0-9A-Z]/g, ""), Buffer.from(rkParsed.salt, "base64"), rkParsed.iter, 32, "sha256");
  const rkDek = Buffer.from(decryptGcm(rkKek, rkParsed.wrapped, "qn-rkey-v1|enctest").toString("utf8"), "base64");
  check(rkDek.equals(dek), "云端恢复密钥包裹用显示的恢复密钥可解出同一把 DEK");
  const envHello = JSON.parse(v_getRecord("hello.md").content);
  const decHello = decryptGcm(dek, envHello.ct, "qn-enc-v1|enctest|hello.md").toString("utf8");
  check(decHello.trim() === HELLO_TEXT.trim(), "密文信封解密后等于本地明文", JSON.stringify(decHello.slice(0, 40)));
  const attBytes = v_getAttachment("pixel.png").bytes;
  const decAtt = decryptQnc1(dek, attBytes, "qn-att-v1|enctest|pixel.png");
  check(decAtt.equals(PIXEL_BYTES), "QNC1 附件密文解密后等于原图字节");

  // ============================================== B) 重启 → 锁屏 → 解锁
  await stopApp();
  await launchApp();
  const lockShown = await waitFor(`!!document.querySelector(".vault-lock-screen")`, 30000);
  check(!!lockShown, "重启后加密仓库显示解锁界面（锁屏）");
  check(
    (await evaluate(`document.querySelector(".vault-lock-title")?.textContent ?? ""`)) === "加密仓库" &&
      (await evaluate(`document.querySelector(".vault-lock-subtitle")?.textContent ?? ""`)).includes(vaultName),
    "锁屏标题与仓库名正确",
  );
  // 0.40.27（实机反馈「打开文件后不显示文件内容」）：锁屏改为覆盖层——主界面
  // 不卸载（editor-host 必须留着，否则解锁后编辑器 DOM 挂不回来）但必须不可见/不可交互
  const lockHide = await evaluate(
    `(() => {
      const app = document.querySelector(".app");
      const cs = app ? getComputedStyle(app) : null;
      return {
        hasApp: !!app,
        lockedClass: !!app?.classList.contains("is-vault-locked"),
        visibility: cs?.visibility ?? "",
        inert: !!app?.hasAttribute("inert"),
        ariaHidden: app?.getAttribute("aria-hidden") ?? "",
      };
    })()`,
  );
  check(
    lockHide.hasApp &&
      lockHide.lockedClass &&
      lockHide.visibility === "hidden" &&
      lockHide.inert &&
      lockHide.ariaHidden === "true",
    "锁定时主界面不可见/不可交互（保留挂载：hidden + inert）",
    JSON.stringify(lockHide),
  );
  // 0.40.25 实机反馈「无法输入密码」：锁屏的全局按键拦截曾把密码框的 keydown
  // preventDefault 掉（setInput 直赋 value 的测试写法发现不了）——锁屏内按键必须放行
  const keyProbe = await evaluate(
    `(() => {
      const input = document.querySelector(".vault-lock-password");
      const ev = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      const bodyEv = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
      document.body.dispatchEvent(bodyEv);
      return { inputPrevented: ev.defaultPrevented, bodyPrevented: bodyEv.defaultPrevented };
    })()`,
  );
  check(keyProbe.inputPrevented === false, "锁屏密码框内按键不被全局锁定拦截（可正常输入密码）", JSON.stringify(keyProbe));
  check(keyProbe.bodyPrevented === true, "锁屏外的全局快捷键仍被拦截", JSON.stringify(keyProbe));

  await setInput(".vault-lock-password", "wrongpass");
  await click(".vault-lock-submit");
  const wrongErr = await waitFor(
    `(document.querySelector(".vault-lock-error")?.textContent ?? "").includes("仓库密码错误")`,
    8000,
  );
  check(!!wrongErr, "错误密码提示「仓库密码错误」");

  await setInput(".vault-lock-password", "pass123456");
  await click(".vault-lock-submit");
  const unlocked = await waitFor(`!!document.querySelector(".tree-item") && !document.querySelector(".vault-lock-screen")`, 12000);
  check(!!unlocked, "正确密码解锁并进入主界面");

  // 0.40.27 回归：解锁后主界面恢复可见可用，打开笔记编辑区正常显示内容
  // （0.40.24 锁屏卸载主界面导致 editor-host 被摘掉：标签/状态栏有内容但编辑区空白）
  const unlockedUi = await evaluate(
    `(() => {
      const app = document.querySelector(".app");
      const cs = app ? getComputedStyle(app) : null;
      return {
        lockedClass: !!app?.classList.contains("is-vault-locked"),
        visibility: cs?.visibility ?? "",
        inert: !!app?.hasAttribute("inert"),
      };
    })()`,
  );
  check(
    !unlockedUi.lockedClass &&
      unlockedUi.visibility !== "hidden" &&
      !unlockedUi.inert &&
      !(await evaluate(`!!document.querySelector(".vault-lock-screen")`)),
    "解锁后主界面恢复可见可用",
    JSON.stringify(unlockedUi),
  );
  const openedHello = await evaluate(
    `(() => { const t = [...document.querySelectorAll(".tree-item")].find((el) => (el.textContent ?? "").includes("hello.md")); t?.click(); return !!t; })()`,
  );
  check(!!openedHello, "解锁后点击文件树打开 hello.md");
  const editorAfterUnlock = await waitFor(
    `(() => { const cm = document.querySelector(".editor-host .cm-content"); return !!cm && (cm.innerText ?? "").includes("你好加密世界"); })()`,
    8000,
  );
  check(
    !!editorAfterUnlock,
    "解锁后打开笔记编辑区正常显示内容（0.40.27 回归）",
    await evaluate(
      `JSON.stringify({ cm: document.querySelectorAll(".cm-content").length, hostChildren: document.querySelector(".editor-host")?.children.length ?? -1, status: document.querySelector(".statusbar")?.innerText?.slice(0, 80) ?? "" })`,
    ),
  );
  // 0.40.28：本地加密后的图片走 qnasset 自定义协议解密显示（hello.md 里的 ![[pixel.png]]）
  const imgLoaded = await waitFor(
    `(() => { const img = document.querySelector(".cm-lp-image"); return !!img && img.src.includes("qnasset") && img.complete && img.naturalWidth > 0; })()`,
    8000,
  );
  check(!!imgLoaded, "加密仓库解锁后图片经 qnasset 协议解密加载成功", await evaluate(`document.querySelector(".cm-lp-image")?.getAttribute("src") ?? "(none)"`));
  // 0.40.28：编辑保存也走本地加密（明文改动 → 磁盘 QNL1 密文）
  const editedOk = await evaluate(
    `(() => { const v = window.__qnView; if (!v) return false; const len = v.state.doc.length; v.dispatch({ changes: { from: len, insert: "\\n新增一行 by 加密编辑\\n" } }); return true; })()`,
  );
  check(!!editedOk, "解锁后向加密笔记追加一行（触发自动保存）");
  const savedOk = await waitUntil(
    () => {
      const raw = readFileSync(join(vault, "hello.md"));
      return isQnl1(raw) && decryptQnl1(dek, raw).toString("utf8").includes("新增一行 by 加密编辑");
    },
    10000,
    "加密仓库自动保存",
  );
  check(savedOk, "编辑保存后磁盘仍为 QNL1 密文且解密含新内容");

  const pullAfterUnlock = await waitUntil(() => stub.pullCount >= 2, 15000, "解锁后同步");
  check(pullAfterUnlock, "解锁后同步引擎恢复（发起拉取）");

  // ============================================== C) 云端新增加密记录 → 拉取解密
  const remotePlain = "远端加密笔记 from server\n";
  const remoteEnv = `{"qnEnc":1,"ct":"${encryptGcm(dek, remotePlain, "qn-enc-v1|enctest|remote-enc.md")}"}`;
  const remoteVersion = bump();
  stub.vault.records.set("remote-enc.md", { content: remoteEnv, version: remoteVersion, deleted: 0 });

  const settingsOk2 = await openSettingsSync();
  check(settingsOk2, "（解锁后）打开设置 → 云同步");
  const syncClicked = await evaluate(
    `(() => { const b = [...document.querySelectorAll(".settings-panel button")].find((el) => el.textContent.trim() === "立即同步"); if (!b) return false; b.click(); return true; })()`,
  );
  check(syncClicked, "点击「立即同步」");
  const remoteArrived = await waitUntil(
    () => {
      if (!existsSync(join(vault, "remote-enc.md"))) return false;
      const raw = readFileSync(join(vault, "remote-enc.md"));
      return isQnl1(raw) && decryptQnl1(dek, raw).toString("utf8").trim() === remotePlain.trim();
    },
    15000,
    "远端加密记录拉取解密落盘（本地 QNL1 密文）",
  );
  check(
    remoteArrived,
    "远端密文记录被拉取、解密后以本地 QNL1 密文落盘（不露明文）",
    existsSync(join(vault, "remote-enc.md"))
      ? `head=${readFileSync(join(vault, "remote-enc.md")).subarray(0, 4).toString("latin1")}`
      : "(missing)",
  );
  if (existsSync(join(vault, "remote-enc.md"))) {
    check(
      !readFileSync(join(vault, "remote-enc.md")).toString("utf8").includes("远端加密笔记"),
      "远端加密笔记落盘后磁盘上不含明文",
    );
  }

  // 0.40.28：设置页重新生成离线恢复密钥（需当前密码）→ 旧密钥失效、新密钥生效
  await setInput(".vault-enc-recovery-pass", "pass123456");
  check(await click(".vault-enc-recovery-gen"), "点击「重新生成恢复密钥」");
  const rkRegenShown = await waitFor(`!!document.querySelector(".vault-recoverykey-code")`, 10000);
  check(!!rkRegenShown, "重新生成后展示新的离线恢复密钥面板");
  oldRecoveryKey = recoveryKey;
  const newRecoveryKey = (await evaluate(`document.querySelector(".vault-recoverykey-code")?.textContent ?? ""`)).trim();
  check(
    /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/.test(newRecoveryKey) && newRecoveryKey !== oldRecoveryKey,
    "新的恢复密钥格式正确且与旧的不同",
    newRecoveryKey,
  );
  check(stub.vault.recoveryKeyBlob !== initialRecoveryBlob, "云端 recoveryKeyBlob 已更新为新包裹");
  const regeneratedRecoveryBlob = stub.vault.recoveryKeyBlob;
  recoveryKey = newRecoveryKey;
  check(await click(".vault-recoverykey-dismiss"), "关闭恢复密钥展示面板");

  // ============================================== D) 忘记密码 → 绑定邮箱 → 托管恢复 → 重设密码
  await stopApp();
  await launchApp();
  const lockShown2 = await waitFor(`!!document.querySelector(".vault-lock-screen")`, 30000);
  check(!!lockShown2, "再次重启 → 锁屏");
  await click(".vault-lock-forgot");
  await waitFor(`!!document.querySelector(".vault-lock-recovery")`, 3000);
  check(await click(".vault-lock-send-code"), "点「发送恢复验证码」（未绑定邮箱时应被拒）");
  const needBind = await waitFor(
    `(document.querySelector(".vault-lock-error")?.textContent ?? "").includes("绑定并验证恢复邮箱")`,
    6000,
  );
  check(!!needBind, "未绑定恢复邮箱时提示先绑定并验证");

  check(await click(".vault-lock-bind-email"), "点「绑定 / 更换邮箱」");
  await waitFor(`!!document.querySelector(".vault-lock-email-input")`, 3000);
  await setInput(".vault-lock-email-input", "recover@example.test");
  check(await click(".vault-lock-send-bind-code"), "发送绑定验证码");
  const bindCodeInput = await waitFor(`!!document.querySelector(".vault-lock-bind-code-input")`, 6000);
  check(!!bindCodeInput, "绑定验证码输入框出现");
  await setInput(".vault-lock-bind-code-input", BIND_CODE);
  check(await click(".vault-lock-bind-submit"), "提交绑定验证码");
  const bindDone = await waitFor(`(document.querySelector(".vault-lock-message")?.textContent ?? "").includes("已绑定并验证")`, 8000);
  check(!!bindDone && USER.emailVerified === true && USER.email === "recover@example.test", "恢复邮箱绑定并验证成功");

  check(await click(".vault-lock-send-code"), "发送恢复验证码");
  const verifyInput = await waitFor(`!!document.querySelector(".vault-lock-code-input")`, 8000);
  check(!!verifyInput, "恢复验证码输入框出现");
  await setInput(".vault-lock-code-input", RECOVERY_CODE);
  check(await click(".vault-lock-verify"), "提交恢复验证码");
  const resetForm = await waitFor(`!!document.querySelector(".vault-lock-new-password")`, 8000);
  check(!!resetForm, "验证通过进入重设密码表单");
  await setInput(".vault-lock-new-password", "newpass789");
  await setInput(".vault-lock-confirm-password", "newpass789");
  check(await click(".vault-lock-reset-submit"), "提交新密码并解锁");
  const unlocked2 = await waitFor(`!!document.querySelector(".tree-item") && !document.querySelector(".vault-lock-screen")`, 12000);
  check(!!unlocked2, "邮箱恢复重设密码后解锁进入主界面");
  check(stub.vault.keyBlob !== oldKeyBlob, "云端密钥包已更新（新密码重新包裹）");
  const kb2 = JSON.parse(stub.vault.keyBlob);
  const kek2 = pbkdf2Sync("newpass789", Buffer.from(kb2.salt, "base64"), kb2.iter, 32, "sha256");
  const dek2 = Buffer.from(decryptGcm(kek2, kb2.wrapped, "qn-vkey-v1|enctest").toString("utf8"), "base64");
  check(dek2.equals(dek), "新密钥包解出的 DEK 与原 DEK 相同（云端密文无需重传）");

  // 新密码持久化：再重启用新密码解锁
  await stopApp();
  await launchApp();
  const lockShown3 = await waitFor(`!!document.querySelector(".vault-lock-screen")`, 30000);
  check(!!lockShown3, "重设密码后重启仍显示锁屏");
  await setInput(".vault-lock-password", "newpass789");
  await click(".vault-lock-submit");
  const unlocked3 = await waitFor(`!!document.querySelector(".tree-item") && !document.querySelector(".vault-lock-screen")`, 12000);
  check(!!unlocked3, "用重设后的新密码解锁成功");

  // ============================================== D2) 离线恢复密钥重设密码（0.40.28）
  await stopApp();
  await launchApp();
  const lockShownRk = await waitFor(`!!document.querySelector(".vault-lock-screen")`, 30000);
  check(!!lockShownRk, "再次重启 → 锁屏（准备用离线恢复密钥）");
  check(await click(".vault-lock-use-rk"), "点击「使用恢复密钥」");
  const rkInputReady = await waitFor(`!!document.querySelector(".vault-lock-rk-input")`, 4000);
  check(!!rkInputReady, "进入离线恢复密钥表单");
  await setInput(".vault-lock-rk-input", oldRecoveryKey || "0000-0000-0000-0000-0000-0000-0000-0000");
  await setInput(".vault-lock-rk-new-password", "rkpass123");
  await setInput(".vault-lock-rk-confirm-password", "rkpass123");
  check(await click(".vault-lock-rk-submit"), "提交已失效的旧恢复密钥");
  const rkWrongErr = await waitFor(
    `(document.querySelector(".vault-lock-error")?.textContent ?? "").includes("恢复密钥错误")`,
    8000,
  );
  check(!!rkWrongErr, "旧恢复密钥失效并提示「恢复密钥错误」");
  await setInput(".vault-lock-rk-input", recoveryKey);
  await setInput(".vault-lock-rk-new-password", "rkpass123");
  await setInput(".vault-lock-rk-confirm-password", "rkpass123");
  check(await click(".vault-lock-rk-submit"), "提交正确恢复密钥 + 新密码");
  const unlockedRk = await waitFor(`!!document.querySelector(".tree-item") && !document.querySelector(".vault-lock-screen")`, 12000);
  check(!!unlockedRk, "用离线恢复密钥重设密码并解锁成功（无需联网验证）");
  check(stub.vault.recoveryKeyBlob === regeneratedRecoveryBlob, "恢复密钥包裹保持不变（新密码只换 keyBlob）");
  const kbRk = JSON.parse(stub.vault.keyBlob);
  const kekRk = pbkdf2Sync("rkpass123", Buffer.from(kbRk.salt, "base64"), kbRk.iter, 32, "sha256");
  const dekRk = Buffer.from(decryptGcm(kekRk, kbRk.wrapped, "qn-vkey-v1|enctest").toString("utf8"), "base64");
  check(dekRk.equals(dek), "恢复密钥重置后的新 keyBlob 仍解出同一把 DEK");
  // 持久化：重启后用恢复密钥设置的新密码解锁
  await stopApp();
  await launchApp();
  const lockShownRk2 = await waitFor(`!!document.querySelector(".vault-lock-screen")`, 30000);
  check(!!lockShownRk2, "恢复密钥重置后重启仍显示锁屏");
  await setInput(".vault-lock-password", "rkpass123");
  await click(".vault-lock-submit");
  const unlockedRk2 = await waitFor(`!!document.querySelector(".tree-item") && !document.querySelector(".vault-lock-screen")`, 12000);
  check(!!unlockedRk2, "用恢复密钥重置后的新密码解锁成功");
  check(existsSync(join(vault, ".qn-local-enc")) && readFileSync(join(vault, "hello.md")).subarray(0, 4).toString("latin1") === "QNL1", "解锁后本地文件仍保持 QNL1 密文");

  // ============================================== E) 关闭加密访问 → 云端重新收到明文
  const settingsOk3 = await openSettingsSync();
  check(settingsOk3, "打开设置 → 云同步（已加密态）");
  await setInput(".vault-enc-disable-pass", "rkpass123");
  check(await click(".vault-enc-disable"), "点击「关闭加密」");
  const disabledNow = await waitUntil(() => stub.vault.encrypted === false && stub.vault.keyBlob === null, 12000, "PUT encrypted=false");
  check(disabledNow, "云端仓库解除加密标记并清空密钥包");
  const plainAgain = await waitUntil(
    () => v_hasRecord("hello.md", (c) => c.includes("你好加密世界") && !isEnvelope(c)),
    20000,
    "正文明文重新上传",
  );
  check(plainAgain, "关闭加密后 hello.md 以明文重新上传覆盖云端");
  const attPlainAgain = await waitUntil(
    () => v_hasAttachment("pixel.png", (a) => !isQnc1(a.bytes) && a.bytes.equals(PIXEL_BYTES)),
    20000,
    "附件明文重新上传",
  );
  check(attPlainAgain, "关闭加密后附件明文重新上传覆盖云端");
  check(
    !isQnl1(readFileSync(join(vault, "hello.md"))) && readLocal("hello.md").includes("你好加密世界"),
    "关闭加密后本地磁盘恢复明文（含编辑追加内容）",
  );
  check(readFileSync(join(vault, "pixel.png")).equals(PIXEL_BYTES), "关闭加密后本地附件字节恢复原样");
  check(!existsSync(join(vault, ".qn-local-enc")), "关闭加密后删除本地加密标记");
} catch (e) {
  failures += 1;
  console.log(`✗ 测试异常: ${e?.stack ?? e}`);
} finally {
  await stopApp();
  cleanup();
}
console.log(failures === 0 ? "\n12-30 仓库加密访问 GUI 断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);

// ---------------------------------------------------------------- stub 读取辅助（提升到文件作用域）
function v_hasRecord(path, pred) {
  const r = stub.vault.records.get(path);
  return !!r && !r.deleted && pred(r.content ?? "");
}
function v_getRecord(path) {
  return stub.vault.records.get(path);
}
function v_hasAttachment(path, pred = () => true) {
  const a = stub.vault.attachments.get(path);
  return !!a && !a.deleted && pred(a);
}
function v_getAttachment(path) {
  return stub.vault.attachments.get(path);
}
/** 解密 QNC1 分块附件（单块测试文件；AAD = aad|chunkIndex）。 */
function decryptQnc1(key, bytes, aad) {
  if (!isQnc1(bytes)) throw new Error("not QNC1");
  const chunkSize = bytes.readUInt32LE(4);
  let pos = 8;
  let index = 0;
  const parts = [];
  while (pos < bytes.length) {
    const iv = bytes.subarray(pos, pos + 12);
    const remaining = bytes.length - pos - 12;
    const ctLen = remaining > chunkSize + 16 ? chunkSize + 16 : remaining;
    const body = bytes.subarray(pos + 12, pos + 12 + ctLen);
    const tag = body.subarray(body.length - 16);
    const ct = body.subarray(0, body.length - 16);
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(Buffer.from(`${aad}|${index}`, "utf8"));
    d.setAuthTag(tag);
    parts.push(Buffer.concat([d.update(ct), d.final()]));
    pos += 12 + ctLen;
    index += 1;
  }
  return Buffer.concat(parts);
}
