/**
 * 仓库加密访问（0.40.24 用户需求「仓库进行加密访问」）的**纯格式层**：
 * 不碰 DOM、不碰 Tauri、不碰网络，Node 侧 verify 直接断言。
 *
 * 线上格式必须与三处保持同一口径（改一处必须同步其余）：
 * 1. daily-sync 服务端的 `VaultCrypto.java`（信封/keyBlob/附件魔数校验）；
 * 2. quick-note 的 Rust `crypto.rs`（PBKDF2 / AES-256-GCM / QNC1 分块）；
 * 3. 本文件（信封拼装/解析、AAD 构造、keyBlob 序列化校验）。
 *
 * - 正文信封：`{"qnEnc":1,"ct":"<base64(iv[12] | 密文+tag)>"}`
 * - AAD：正文 `qn-enc-v1|<vaultName>|<path>`；密钥包 `qn-vkey-v1|<vaultName>`；
 *   附件 `qn-att-v1|<vaultName>|<path>`（Rust 再拼 `|<块序号>`）
 * - 密钥包 keyBlob：`{"qnVaultKey":1,"kdf":"pbkdf2-sha256","iter":600000,"salt":"<b64>","wrapped":"<b64>"}`
 * - 附件密文：`QNC1` 魔数 + u32 LE 块大小 + 逐块 `iv(12)|密文+tag`
 */

/** PBKDF2-HMAC-SHA256 迭代次数（OWASP 2023 推荐量级；Rust opt 下约亚秒级）。 */
export const KDF_ITERATIONS = 600000;
export const SALT_BYTES = 16;
export const DEK_BYTES = 32;

/** 信封固定前缀（服务端按前缀做廉价的密文校验，字段顺序不可变）。 */
export const ENVELOPE_PREFIX = '{"qnEnc":1,"ct":"';

/** 正文加密的 AAD。 */
export function aadForText(vaultName: string, path: string): string {
  return `qn-enc-v1|${vaultName}|${path}`;
}

/** 密钥包包裹 DEK 的 AAD。 */
export function aadForKey(vaultName: string): string {
  return `qn-vkey-v1|${vaultName}`;
}

/** 附件加密的基础 AAD（Rust 侧再追加 `|<chunkIndex>`）。 */
export function aadForAttachment(vaultName: string, path: string): string {
  return `qn-att-v1|${vaultName}|${path}`;
}

/** 离线恢复密钥包裹 DEK 的 AAD（0.40.28）。 */
export function aadForRecoveryKey(vaultName: string): string {
  return `qn-rkey-v1|${vaultName}`;
}

/** 是否标准 base64（含填充、长度 4 的倍数）。 */
export function isBase64(text: string): boolean {
  return text.length > 0 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

/**
 * 解析正文密文信封；不是信封返回 null。口径与服务端 VaultCrypto.isEnvelope 一致
 *（固定前缀 + base64 长度 ≥40 字符）。
 */
export function parseEnvelope(content: string | null | undefined): { ct: string } | null {
  if (!content || !content.startsWith(ENVELOPE_PREFIX) || !content.endsWith('"}')) return null;
  const ct = content.slice(ENVELOPE_PREFIX.length, -2);
  if (ct.length < 40 || !isBase64(ct)) return null;
  return { ct };
}

/** 密文 base64 → 信封 JSON 字符串（字段顺序固定）。 */
export function makeEnvelope(ct: string): string {
  return `${ENVELOPE_PREFIX}${ct}"}`;
}

export interface VaultKeyBlob {
  kdf: "pbkdf2-sha256";
  iter: number;
  salt: string;
  wrapped: string;
}

/** 解析/校验密钥包；格式不对返回 null（解锁前先验形状，避免拿垃圾 JSON 去跑 PBKDF2）。 */
export function parseKeyBlob(raw: string | null | undefined): VaultKeyBlob | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (data.qnVaultKey !== 1 || data.kdf !== "pbkdf2-sha256") return null;
    const iter = data.iter;
    const salt = data.salt;
    const wrapped = data.wrapped;
    if (typeof iter !== "number" || !Number.isFinite(iter) || iter < 1000 || iter > 2_000_000) return null;
    if (typeof salt !== "string" || typeof wrapped !== "string") return null;
    if (!isBase64(salt) || !isBase64(wrapped) || wrapped.length < 40) return null;
    return { kdf: "pbkdf2-sha256", iter: Math.round(iter), salt, wrapped };
  } catch {
    return null;
  }
}

/** 序列化密钥包（字段顺序固定：qnVaultKey → kdf → iter → salt → wrapped）。 */
export function formatKeyBlob(iter: number, salt: string, wrapped: string): string {
  return JSON.stringify({ qnVaultKey: 1, kdf: "pbkdf2-sha256", iter, salt, wrapped });
}

/** 离线恢复密钥包裹（0.40.28）：形状与 keyBlob 同构，仅字段名换成 qnRecoveryKey。 */
export interface RecoveryKeyBlob {
  kdf: "pbkdf2-sha256";
  iter: number;
  salt: string;
  wrapped: string;
}

/** 解析/校验恢复密钥包裹；格式不对返回 null。 */
export function parseRecoveryKeyBlob(raw: string | null | undefined): RecoveryKeyBlob | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (data.qnRecoveryKey !== 1 || data.kdf !== "pbkdf2-sha256") return null;
    const iter = data.iter;
    const salt = data.salt;
    const wrapped = data.wrapped;
    if (typeof iter !== "number" || !Number.isFinite(iter) || iter < 1000 || iter > 2_000_000) return null;
    if (typeof salt !== "string" || typeof wrapped !== "string") return null;
    if (!isBase64(salt) || !isBase64(wrapped) || wrapped.length < 40) return null;
    return { kdf: "pbkdf2-sha256", iter: Math.round(iter), salt, wrapped };
  } catch {
    return null;
  }
}

/** 序列化恢复密钥包裹（字段顺序固定）。 */
export function formatRecoveryKeyBlob(iter: number, salt: string, wrapped: string): string {
  return JSON.stringify({ qnRecoveryKey: 1, kdf: "pbkdf2-sha256", iter, salt, wrapped });
}

/** 离线恢复密钥字母表（Crockford Base32：无 I/L/O/U，避免手抄混淆）。 */
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * 生成离线恢复密钥（160 bit 熵 → 32 字符，每 4 位一组用连字符分隔）。
 * 用 WebView 的 crypto.getRandomValues。
 */
export function generateRecoveryCode(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let out = "";
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RECOVERY_ALPHABET[(acc >>> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  return out.replace(/(.{4})(?=.)/g, "$1-");
}

/** 规范化用户输入的恢复密钥：大写、去分隔符、把常见误读（I/L→1、O→0）纠正回来。 */
export function normalizeRecoveryCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0")
    .replace(/[^0-9A-Z]/g, "");
}

/** 规范化后的恢复密钥是否具备基本形状（32 位、全部在 Crockford 字母表内）。 */
export function isValidRecoveryCode(input: string): boolean {
  const code = normalizeRecoveryCode(input);
  if (code.length !== 32) return false;
  for (const ch of code) if (!RECOVERY_ALPHABET.includes(ch)) return false;
  return true;
}

/** 附件密文字节是否以 QNC1 魔数开头。 */
export function isQnc1Bytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x51 &&
    bytes[1] === 0x4e &&
    bytes[2] === 0x43 &&
    bytes[3] === 0x31
  );
}

/** 邮箱脱敏（与服务端 MailService.maskEmail 同口径）：ab***@qq.com。 */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  return `${local.length <= 1 ? "*" : `${local[0]}***`}${email.slice(at)}`;
}
