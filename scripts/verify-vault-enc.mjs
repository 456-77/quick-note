// 仓库加密访问（0.40.24）纯格式层校验：信封 / keyBlob / AAD / 附件魔数 / 同步状态字段。
// 不碰 Tauri（Rust 命令的加解密往返在 cargo test 的 crypto::tests 里）。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-vault-enc.mjs

import {
  aadForAttachment,
  aadForKey,
  aadForRecoveryKey,
  aadForText,
  formatKeyBlob,
  formatRecoveryKeyBlob,
  generateRecoveryCode,
  isBase64,
  isQnc1Bytes,
  isValidRecoveryCode,
  makeEnvelope,
  maskEmail,
  normalizeRecoveryCode,
  parseEnvelope,
  parseKeyBlob,
  parseRecoveryKeyBlob,
} from "../src/lib/vaultEncFormat.ts";
import { adaptStateToVault, DEFAULT_SYNC_STATE, normalizeSyncState } from "../src/lib/sync.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

// ---------------------------------------------------------------- 正文信封
const ct = "A".repeat(48); // base64 形状、长度 48
const env = makeEnvelope(ct);
check(
  env === `{"qnEnc":1,"ct":"${ct}"}`,
  "makeEnvelope 生成固定前缀的信封（服务端 VaultCrypto.isEnvelope 同口径）",
  env,
);
const parsed = parseEnvelope(env);
check(!!parsed && parsed.ct === ct, "parseEnvelope 往返解析");
check(parseEnvelope("plain text") === null, "普通文本不是信封");
check(parseEnvelope(null) === null && parseEnvelope(undefined) === null, "null/undefined 安全返回 null");
check(parseEnvelope('{"qnEnc":1,"ct":"短"}') === null, "ct 太短（<40）视为非法");
check(parseEnvelope(`{"qnEnc":1,"ct":"${"A".repeat(47)}!"}`) === null, "ct 含非 base64 字符视为非法");
check(parseEnvelope(`{"qnEnc":2,"ct":"${ct}"}`) === null, "qnEnc 版本不是 1 视为非法");
check(parseEnvelope(`{"qnEnc":1,"ct":"${"A".repeat(46)}"}`) === null, "长度不是 4 的倍数视为非法");

// ---------------------------------------------------------------- AAD 口径
check(aadForText("inbox", "日记/2026-12-30.md") === "qn-enc-v1|inbox|日记/2026-12-30.md", "正文 AAD 格式");
check(aadForKey("inbox") === "qn-vkey-v1|inbox", "密钥包 AAD 格式");
check(aadForAttachment("inbox", "attachments/a.png") === "qn-att-v1|inbox|attachments/a.png", "附件 AAD 格式");
check(aadForRecoveryKey("inbox") === "qn-rkey-v1|inbox", "离线恢复密钥 AAD 格式");

// ---------------------------------------------------------------- 密钥包
const salt = "B".repeat(24); // base64 16 字节 = 24 字符
const wrapped = "C".repeat(44);
const blob = formatKeyBlob(600000, salt, wrapped);
const parsedBlob = parseKeyBlob(blob);
check(
  !!parsedBlob && parsedBlob.kdf === "pbkdf2-sha256" && parsedBlob.iter === 600000 && parsedBlob.salt === salt && parsedBlob.wrapped === wrapped,
  "formatKeyBlob / parseKeyBlob 往返",
  blob,
);
check(blob.includes('"qnVaultKey":1') && blob.includes('"salt"') && blob.includes('"wrapped"'), "keyBlob 含服务端校验的关键字段");
check(parseKeyBlob("not json") === null, "非 JSON 密钥包返回 null");
check(parseKeyBlob(JSON.stringify({ qnVaultKey: 2, kdf: "pbkdf2-sha256", iter: 600000, salt, wrapped })) === null, "版本不对返回 null");
check(parseKeyBlob(JSON.stringify({ qnVaultKey: 1, kdf: "md5", iter: 600000, salt, wrapped })) === null, "kdf 不支持返回 null");
check(parseKeyBlob(JSON.stringify({ qnVaultKey: 1, kdf: "pbkdf2-sha256", iter: 10, salt, wrapped })) === null, "迭代次数过低返回 null");
check(parseKeyBlob(JSON.stringify({ qnVaultKey: 1, kdf: "pbkdf2-sha256", iter: 600000, salt: "!!", wrapped })) === null, "salt 非 base64 返回 null");
check(parseKeyBlob(JSON.stringify({ qnVaultKey: 1, kdf: "pbkdf2-sha256", iter: 600000, salt, wrapped: "AB" })) === null, "wrapped 过短返回 null");
check(parseKeyBlob("") === null && parseKeyBlob(null) === null, "空串/null 返回 null");
check(isBase64("AAAA") && !isBase64("AAA") && !isBase64("AA!A"), "isBase64 长度与字符校验");

// ---------------------------------------------------------------- 离线恢复密钥（0.40.28）
const rkBlob = formatRecoveryKeyBlob(600000, salt, wrapped);
const parsedRk = parseRecoveryKeyBlob(rkBlob);
check(
  !!parsedRk && parsedRk.kdf === "pbkdf2-sha256" && parsedRk.iter === 600000 && parsedRk.salt === salt && parsedRk.wrapped === wrapped,
  "formatRecoveryKeyBlob / parseRecoveryKeyBlob 往返",
  rkBlob,
);
check(rkBlob.includes('"qnRecoveryKey":1') && !rkBlob.includes('"qnVaultKey"'), "恢复密钥包裹字段名是 qnRecoveryKey");
check(parseRecoveryKeyBlob(blob) === null, "keyBlob（qnVaultKey）不能当恢复密钥包裹解析");
check(parseKeyBlob(rkBlob) === null, "恢复密钥包裹不能当 keyBlob 解析");
check(parseRecoveryKeyBlob(JSON.stringify({ qnRecoveryKey: 2, kdf: "pbkdf2-sha256", iter: 600000, salt, wrapped })) === null, "恢复密钥版本不对返回 null");
check(parseRecoveryKeyBlob(JSON.stringify({ qnRecoveryKey: 1, kdf: "pbkdf2-sha256", iter: 600000, salt, wrapped: "AB" })) === null, "恢复密钥 wrapped 过短返回 null");
const rkCode = generateRecoveryCode();
check(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/.test(rkCode), "generateRecoveryCode 生成 8 组 4 位 Crockford Base32（带连字符）", rkCode);
check(isValidRecoveryCode(rkCode) && normalizeRecoveryCode(rkCode).length === 32, "生成的恢复密钥规范化后 32 位且合法");
check(normalizeRecoveryCode(" abcd-efgh-ijkl-mnpq-rstu-vwxy-2345-6789 ") === "ABCDEFGH1JK1MNPQRSTUVWXY23456789", "normalizeRecoveryCode 大写/去分隔符并纠正 I→1、L→1、O→0");
check(!isValidRecoveryCode("too-short") && !isValidRecoveryCode("U".repeat(32)), "非法形状/含 U 的恢复密钥判为无效");
const rkGen2 = generateRecoveryCode();
check(rkGen2 !== rkCode && normalizeRecoveryCode(rkGen2) !== normalizeRecoveryCode(rkCode), "两次生成恢复密钥不相同（随机）");

// ---------------------------------------------------------------- 附件魔数 / 邮箱脱敏
check(isQnc1Bytes(new Uint8Array([0x51, 0x4e, 0x43, 0x31, 0x00])), "QNC1 字节魔数识别");
check(!isQnc1Bytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), "PNG 开头不是 QNC1");
check(!isQnc1Bytes(new Uint8Array([0x51, 0x4e])), "过短不算 QNC1");
check(maskEmail("shuiyi@qq.com") === "s***@qq.com" && maskEmail("a@b.c") === "*@b.c" && maskEmail("bad") === "***", "maskEmail 脱敏");

// ---------------------------------------------------------------- 同步状态字段
const fresh = normalizeSyncState(null);
check(
  fresh.encrypted === false && fresh.vaultKeyBlob === "" && Object.keys(fresh.attachmentCloudHashes).length === 0,
  "全新状态默认未加密、无密钥包、无云端密文哈希",
);
const loaded = normalizeSyncState({
  vault: "H:/a",
  encrypted: true,
  vaultKeyBlob: blob,
  attachmentCloudHashes: { "attachments/a.png": "deadbeef" },
});
check(
  loaded.encrypted === true && loaded.vaultKeyBlob === blob && loaded.attachmentCloudHashes["attachments/a.png"] === "deadbeef",
  "加载时保留加密状态/密钥包/云端密文哈希",
);
const switched = adaptStateToVault(loaded, "H:/b");
check(
  switched.encrypted === false && switched.vaultKeyBlob === "" && Object.keys(switched.attachmentCloudHashes).length === 0,
  "换仓库清掉加密状态/密钥包/云端密文哈希（不能拿旧仓库密钥去解新仓库）",
);
const sameVault = adaptStateToVault(loaded, "H:/a");
check(sameVault.encrypted === true && sameVault.vaultKeyBlob === blob, "同一仓库重开保留加密状态");
const withLegacy = normalizeSyncState({ vault: "H:/a", encrypted: "yes", vaultKeyBlob: 123 });
check(withLegacy.encrypted === false && withLegacy.vaultKeyBlob === "", "非法类型按默认兜底");
check(JSON.stringify(DEFAULT_SYNC_STATE).includes('"encrypted":false'), "DEFAULT_SYNC_STATE 含加密字段默认值");

// 0.40.28 本地加密 / 恢复密钥状态字段
check(
  fresh.recoveryKeyBlob === "" && fresh.localEncrypted === false && fresh.localPending === "",
  "全新状态默认无恢复密钥包裹、本地未加密、无挂起迁移",
);
const loadedLocal = normalizeSyncState({
  vault: "H:/a",
  encrypted: true,
  vaultKeyBlob: blob,
  recoveryKeyBlob: rkBlob,
  localEncrypted: true,
  localPending: "encrypt",
});
check(
  loadedLocal.recoveryKeyBlob === rkBlob && loadedLocal.localEncrypted === true && loadedLocal.localPending === "encrypt",
  "加载时保留恢复密钥包裹 / localEncrypted / localPending",
);
const switchedLocal = adaptStateToVault(loadedLocal, "H:/b");
check(
  switchedLocal.recoveryKeyBlob === "" && switchedLocal.localEncrypted === false && switchedLocal.localPending === "",
  "换仓库清掉恢复密钥包裹与本地加密标记",
);
const badPending = normalizeSyncState({ vault: "H:/a", localPending: "delete-everything", localEncrypted: "yes", recoveryKeyBlob: 42 });
check(
  badPending.localPending === "" && badPending.localEncrypted === false && badPending.recoveryKeyBlob === "",
  "非法 localPending/localEncrypted/recoveryKeyBlob 类型按默认兜底",
);

console.log(failures === 0 ? "\n仓库加密纯格式校验全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
