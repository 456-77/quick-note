/**
 * 仓库加密访问（0.40.24）的客户端加解密与云端安全接口封装：
 * - Rust 加解密命令（PBKDF2-SHA256 / AES-256-GCM / QNC1 分块附件）的 invoke 包装；
 * - 密钥包（keyBlob）的生成/解开（密码 → KEK → 包裹 DEK）；
 * - daily-sync 安全接口（vault-key / 邮箱绑定 / 托管恢复）的 JSON 调用（带 accessToken 缓存）。
 *
 * 纯格式在 `vaultEncFormat.ts`（Node 可测）；这里薄薄一层组合与网络。
 */

import { invoke } from "@tauri-apps/api/core";
import { httpRequest } from "./api.ts";
import {
  DEK_BYTES,
  KDF_ITERATIONS,
  SALT_BYTES,
  aadForAttachment,
  aadForKey,
  aadForRecoveryKey,
  aadForText,
  formatKeyBlob,
  formatRecoveryKeyBlob,
  makeEnvelope,
  normalizeRecoveryCode,
  parseEnvelope,
  parseKeyBlob,
  parseRecoveryKeyBlob,
} from "./vaultEncFormat.ts";

export {
  aadForAttachment,
  aadForKey,
  aadForRecoveryKey,
  aadForText,
  generateRecoveryCode,
  isValidRecoveryCode,
  maskEmail,
  normalizeRecoveryCode,
  parseEnvelope,
  parseKeyBlob,
  parseRecoveryKeyBlob,
  isQnc1Bytes,
} from "./vaultEncFormat.ts";

// ------------------------------------------------------------ Rust 命令

export const cryptoPbkdf2 = (password: string, salt: string, iterations: number) =>
  invoke<string>("crypto_pbkdf2", { password, salt, iterations });

export const cryptoEncryptText = (key: string, text: string, aad: string) =>
  invoke<string>("crypto_encrypt_text", { key, text, aad });

export const cryptoDecryptText = (key: string, ct: string, aad: string) =>
  invoke<string>("crypto_decrypt_text", { key, ct, aad });

export const cryptoEncryptBytes = (key: string, b64: string, aad: string) =>
  invoke<{ ct: string; sha256: string }>("crypto_encrypt_bytes", { key, b64, aad });

export const cryptoDecryptBytes = (key: string, ct: string, aad: string) =>
  invoke<string>("crypto_decrypt_bytes", { key, ct, aad });

/** 本地磁盘加密（0.40.28）：解锁后把 DEK 交给 Rust；锁定时清内存密钥等待解锁；释放/切仓时报错唤醒。 */
export const vaultCryptoSetKey = (vault: string, key: string) =>
  invoke<void>("vault_crypto_set_key", { vault, key });
export const vaultCryptoLock = (vault: string) => invoke<void>("vault_crypto_lock", { vault });
export const vaultCryptoRelease = (vault: string) => invoke<void>("vault_crypto_release", { vault });
/** 把仓库内所有明文文件就地加密成 QNL1（开启加密/升级迁移用，幂等）。返回处理文件数。 */
export const vaultEncryptLocal = (vault: string) => invoke<number>("vault_encrypt_local", { vault });
/** 把仓库内所有 QNL1 文件解回明文并删标记（关闭加密用，幂等）。返回处理文件数。 */
export const vaultDecryptLocal = (vault: string) => invoke<number>("vault_decrypt_local", { vault });

/** 生成 n 字节随机数的 base64（salt/DEK）；WebView 的 crypto.getRandomValues 可用。 */
export function randomBytesB64(n: number): string {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** 新仓库 DEK（32 字节随机，base64）。 */
export function newVaultDek(): string {
  return randomBytesB64(DEK_BYTES);
}

/** 用仓库密码包裹 DEK 生成密钥包（开启/改密/邮箱重置共用同一口径）。 */
export async function createKeyBlob(password: string, dekB64: string, vaultName: string): Promise<string> {
  const salt = randomBytesB64(SALT_BYTES);
  const kek = await cryptoPbkdf2(password, salt, KDF_ITERATIONS);
  const wrapped = await cryptoEncryptText(kek, dekB64, aadForKey(vaultName));
  return formatKeyBlob(KDF_ITERATIONS, salt, wrapped);
}

/** 用仓库密码解开密钥包 → DEK 的 base64；密码不对（GCM 校验失败）抛「仓库密码错误」。 */
export async function unwrapKeyBlob(keyBlob: string, password: string, vaultName: string): Promise<string> {
  const parsed = parseKeyBlob(keyBlob);
  if (!parsed) throw new Error("密钥包格式无效");
  const kek = await cryptoPbkdf2(password, parsed.salt, parsed.iter);
  try {
    return await cryptoDecryptText(kek, parsed.wrapped, aadForKey(vaultName));
  } catch {
    throw new Error("仓库密码错误");
  }
}

/** 用离线恢复密钥包裹 DEK 生成恢复密钥包裹（0.40.28）。 */
export async function createRecoveryKeyBlob(
  recoveryCode: string,
  dekB64: string,
  vaultName: string,
): Promise<string> {
  const salt = randomBytesB64(SALT_BYTES);
  const normalized = normalizeRecoveryCode(recoveryCode);
  const kek = await cryptoPbkdf2(normalized, salt, KDF_ITERATIONS);
  const wrapped = await cryptoEncryptText(kek, dekB64, aadForRecoveryKey(vaultName));
  return formatRecoveryKeyBlob(KDF_ITERATIONS, salt, wrapped);
}

/** 用离线恢复密钥解开恢复密钥包裹 → DEK base64；密钥不对抛「恢复密钥错误」。 */
export async function unwrapRecoveryKeyBlob(
  recoveryKeyBlob: string,
  recoveryCode: string,
  vaultName: string,
): Promise<string> {
  const parsed = parseRecoveryKeyBlob(recoveryKeyBlob);
  if (!parsed) throw new Error("恢复密钥数据无效");
  const normalized = normalizeRecoveryCode(recoveryCode);
  if (!normalized) throw new Error("请输入恢复密钥");
  const kek = await cryptoPbkdf2(normalized, parsed.salt, parsed.iter);
  try {
    return await cryptoDecryptText(kek, parsed.wrapped, aadForRecoveryKey(vaultName));
  } catch {
    throw new Error("恢复密钥错误");
  }
}

/** 正文明文 → 密文信封字符串（envelope）。 */
export async function encryptTextEnvelope(
  keyB64: string,
  vaultName: string,
  path: string,
  plain: string,
): Promise<string> {
  const ct = await cryptoEncryptText(keyB64, plain, aadForText(vaultName, path));
  return makeEnvelope(ct);
}

/** 密文信封字符串 → 明文。 */
export function decryptTextEnvelope(
  keyB64: string,
  vaultName: string,
  path: string,
  content: string,
): Promise<string> {
  const env = parseEnvelope(content);
  if (!env) return Promise.reject(new Error("不是加密信封"));
  return cryptoDecryptText(keyB64, env.ct, aadForText(vaultName, path));
}

/** 附件（本地文件内容 base64）→ QNC1 密文 base64 + 密文 sha256。 */
export function encryptAttachmentB64(keyB64: string, vaultName: string, path: string, plainB64: string) {
  return cryptoEncryptBytes(keyB64, plainB64, aadForAttachment(vaultName, path));
}

/** 附件 QNC1 密文 base64 → 明文 base64。 */
export function decryptAttachmentB64(keyB64: string, vaultName: string, path: string, cipherB64: string) {
  return cryptoDecryptBytes(keyB64, cipherB64, aadForAttachment(vaultName, path));
}

// ------------------------------------------------------------ 云端安全接口

export interface CloudCreds {
  serverUrl: string;
  username: string;
  password: string;
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** accessToken 缓存（按 服务端+账号）：登录接口限流 10 次/分钟/IP，一次恢复流程会调多个接口。 */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function tokenKey(creds: CloudCreds): string {
  return `${creds.serverUrl.replace(/\/+$/, "")}|${creds.username.trim()}`;
}

async function rawCall(
  creds: CloudCreds,
  method: "GET" | "POST" | "PUT",
  path: string,
  bodyText: string | undefined,
  token: string | undefined,
): Promise<{ status: number; body: string }> {
  const url = `${creds.serverUrl.replace(/\/+$/, "")}${path}`;
  const headers: { name: string; value: string }[] = [{ name: "Content-Type", value: "application/json" }];
  if (token) headers.push({ name: "Authorization", value: `Bearer ${token}` });
  const res = await httpRequest({ method, url, headers, bodyText });
  return { status: res.status, body: res.bodyBase64 ? decodeBase64Utf8(res.bodyBase64) : "" };
}

async function cloudLogin(creds: CloudCreds): Promise<string> {
  const res = await rawCall(
    creds,
    "POST",
    "/api/v1/auth/login",
    JSON.stringify({ username: creds.username.trim(), password: creds.password }),
    undefined,
  );
  let json: { code?: number; message?: string; data?: { accessToken: string; expiresIn?: number } } = {};
  try {
    json = JSON.parse(res.body);
  } catch {
    // 非 JSON 响应按错误处理
  }
  if (res.status !== 200 || json.code !== 0 || !json.data?.accessToken) {
    throw new Error(
      res.status === 401 ? "云同步账号或密码错误" : json.message || `登录失败（HTTP ${res.status}）`,
    );
  }
  const ttlMs = Math.max(60, (json.data.expiresIn ?? 7200) - 120) * 1000;
  tokenCache.set(tokenKey(creds), { token: json.data.accessToken, expiresAt: Date.now() + ttlMs });
  return json.data.accessToken;
}

async function cloudToken(creds: CloudCreds, force = false): Promise<string> {
  if (!creds.serverUrl || !creds.username || !creds.password) {
    throw new Error("请先在设置里配置云同步服务器与账号");
  }
  const cached = tokenCache.get(tokenKey(creds));
  if (!force && cached && cached.expiresAt > Date.now()) return cached.token;
  return cloudLogin(creds);
}

/** 调一个 /api/v1 JSON 接口（自动带 token、401 重登录一次、错误抛服务端 message）。 */
export async function cloudJson<T = unknown>(
  creds: CloudCreds,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<T> {
  const bodyText = body === undefined ? undefined : JSON.stringify(body);
  let token = await cloudToken(creds, false);
  let res = await rawCall(creds, method, path, bodyText, token);
  if (res.status === 401) {
    token = await cloudToken(creds, true);
    res = await rawCall(creds, method, path, bodyText, token);
  }
  let json: { code?: number; message?: string; data?: T } = {};
  try {
    json = JSON.parse(res.body);
  } catch {
    // 非 JSON
  }
  if (res.status !== 200 || json.code !== 0) {
    throw new Error(json.message || `请求失败（HTTP ${res.status}）`);
  }
  return json.data as T;
}

/** 读取仓库加密状态与密钥包；仓库在云端还不存在（404）→ 视为未加密。 */
export interface VaultKeyInfo {
  encrypted: boolean;
  keyBlob: string | null;
  /** 离线恢复密钥包裹（0.40.28；vaults.recovery_key_blob，服务端只存不解析）。 */
  recoveryKeyBlob: string | null;
}

export async function fetchVaultKey(creds: CloudCreds, vaultName: string): Promise<VaultKeyInfo> {
  try {
    const data = await cloudJson<VaultKeyInfo>(
      creds,
      "GET",
      `/api/v1/sync/vault-key?vault=${encodeURIComponent(vaultName)}`,
    );
    return {
      encrypted: data?.encrypted === true,
      keyBlob: data?.keyBlob ?? null,
      recoveryKeyBlob: data?.recoveryKeyBlob ?? null,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("仓库不存在") || msg.includes("HTTP 404")) {
      return { encrypted: false, keyBlob: null, recoveryKeyBlob: null };
    }
    throw e;
  }
}

export interface VaultKeyUpdate {
  encrypted: boolean;
  keyBlob?: string;
  /** DEK 的 base64：服务端用主密钥加密存 recovery_blob（邮箱托管恢复）。 */
  recoveryDek?: string;
  /** 离线恢复密钥包裹（0.40.28；空串/null 表示不修改或清除由服务端口径决定）。 */
  recoveryKeyBlob?: string | null;
}

export function putVaultKey(creds: CloudCreds, vaultName: string, body: VaultKeyUpdate) {
  return cloudJson<{ encrypted: boolean; keyBlob: string | null; recoveryKeyBlob?: string | null }>(
    creds,
    "PUT",
    `/api/v1/sync/vault-key?vault=${encodeURIComponent(vaultName)}`,
    body,
  );
}

export function cloudMe(creds: CloudCreds) {
  return cloudJson<{ username: string; email: string | null }>(creds, "GET", "/api/v1/me");
}

export function sendEmailBindCode(creds: CloudCreds, email: string) {
  return cloudJson(creds, "POST", "/api/v1/me/email/send-code", { email });
}

export function verifyEmailBind(creds: CloudCreds, email: string, code: string) {
  return cloudJson<{ email: string | null }>(creds, "POST", "/api/v1/me/email/verify", { email, code });
}

export function sendRecoveryCode(creds: CloudCreds, vaultName: string) {
  return cloudJson<{ email: string }>(creds, "POST", "/api/v1/me/vault-recovery/send-code", {
    vault: vaultName,
  });
}

export function verifyRecoveryCode(creds: CloudCreds, vaultName: string, code: string) {
  return cloudJson<{ dek: string }>(creds, "POST", "/api/v1/me/vault-recovery/verify", {
    vault: vaultName,
    code,
  });
}

// ------------------------------------------------------------ 服务端 SMTP 配置（管理员，0.40.25）

/** 服务端邮件发送（SMTP）配置视图：密码不回显（只有 hasPassword）。 */
export interface SmtpSettingsView {
  configured: boolean;
  source: "db" | "env" | "none";
  host: string;
  port: number;
  username: string;
  from: string;
  ssl: boolean;
  starttls: boolean;
  hasPassword: boolean;
}

export interface SmtpSettingsPatch {
  host: string;
  port: number;
  username: string;
  password: string;
  from: string;
  ssl: boolean;
  starttls: boolean;
}

export function getSmtpSettings(creds: CloudCreds) {
  return cloudJson<SmtpSettingsView>(creds, "GET", "/api/v1/admin/smtp");
}

export function putSmtpSettings(creds: CloudCreds, body: SmtpSettingsPatch) {
  return cloudJson<SmtpSettingsView>(creds, "PUT", "/api/v1/admin/smtp", body);
}

export function testSmtpSettings(creds: CloudCreds, to: string) {
  return cloudJson<{ sent: boolean; to: string }>(creds, "POST", "/api/v1/admin/smtp/test", { to });
}
