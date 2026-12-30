//! 仓库端到端加密的本地加解密命令（0.40.24 用户需求「仓库进行加密访问」）。
//!
//! 加解密在 Rust 侧做（PBKDF2-SHA256 派生 + AES-256-GCM）：WebView 的 WebCrypto
//! 也能算，但大附件（上限 200MB，经 base64 通道传输）在 JS 里再多一层编解码内存
//! 吃不消；Rust 的 `aes-gcm`/`pbkdf2` 是纯 Rust 实现，桌面与 Android 共用。
//!
//! ## 与 daily-sync 服务端约定的线上格式（改动必须两侧同步）
//!
//! - 正文：前端把 `crypto_encrypt_text` 返回的 base64 包成
//!   `{"qnEnc":1,"ct":"<b64(iv[12] | 密文+tag)>"}` 放进记录 content。
//!   AAD = `qn-enc-v1|<vaultName>|<path>`（绑定仓库与路径，防密文搬家重放）。
//! - 附件：`QNC1` 魔数(4) + 块大小 u32 LE(4) + 逐块 `iv(12) | 密文+tag`；
//!   每块明文 4MB，块 AAD = `<aad>|<块序号>`；空文件只有 8 字节头。
//!   服务端只校验魔数 `QNC1`（见 VaultCrypto.ATTACHMENT_MAGIC）。
//! - 密钥包 keyBlob 的 `wrapped` 同样是 `crypto_encrypt_text` 的输出（明文=32 字节 DEK
//!   的 base64 字符串），AAD = `qn-vkey-v1|<vaultName>`。
//!
//! AES-GCM 的 nonce 每次随机生成（12 字节），绝不复用——这也是密文不可比较、
//! 附件要另记「云端密文 sha」的原因（见 syncEngine 的 attachmentCloudHashes）。

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;
/// 附件分块大小：4MB 明文一块（内存峰值可控，崩溃后也不至于整段不可解）。
const CHUNK_SIZE: usize = 4 * 1024 * 1024;
const ATT_MAGIC: &[u8; 4] = b"QNC1";

fn decode_b64(input: &str) -> Result<Vec<u8>, String> {
    STANDARD
        .decode(input.trim())
        .map_err(|e| format!("base64 解码失败: {e}"))
}

fn cipher_from_key(key_b64: &str) -> Result<Aes256Gcm, String> {
    let key = decode_b64(key_b64)?;
    if key.len() != KEY_LEN {
        return Err("密钥长度必须为 32 字节".to_string());
    }
    Aes256Gcm::new_from_slice(&key).map_err(|e| format!("密钥无效: {e}"))
}

fn random_iv() -> [u8; IV_LEN] {
    let mut iv = [0u8; IV_LEN];
    rand::rng().fill_bytes(&mut iv);
    iv
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// PBKDF2-HMAC-SHA256 派生 32 字节密钥（返回 base64）。仓库密码 → KEK 用。
#[tauri::command]
pub fn crypto_pbkdf2(password: String, salt: String, iterations: u32) -> Result<String, String> {
    if !(1000..=2_000_000).contains(&iterations) {
        return Err("PBKDF2 迭代次数超出范围".to_string());
    }
    let salt_bytes = decode_b64(&salt)?;
    if salt_bytes.len() < 8 {
        return Err("PBKDF2 盐至少 8 字节".to_string());
    }
    let mut out = [0u8; KEY_LEN];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt_bytes, iterations, &mut out);
    Ok(STANDARD.encode(out))
}

/// 加密一段 UTF-8 文本（正文/密钥包裹用）：返回 base64(iv[12] | 密文+tag)。
#[tauri::command]
pub fn crypto_encrypt_text(key: String, text: String, aad: String) -> Result<String, String> {
    let cipher = cipher_from_key(&key)?;
    let iv = random_iv();
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: text.as_bytes(),
                aad: aad.as_bytes(),
            },
        )
        .map_err(|e| format!("加密失败: {e}"))?;
    let mut out = Vec::with_capacity(IV_LEN + ct.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(&ct);
    Ok(STANDARD.encode(out))
}

/// 解密文本：输入 base64(iv[12] | 密文+tag)，返回 UTF-8 明文。
#[tauri::command]
pub fn crypto_decrypt_text(key: String, ct: String, aad: String) -> Result<String, String> {
    let cipher = cipher_from_key(&key)?;
    let raw = decode_b64(&ct)?;
    if raw.len() < IV_LEN + GCM_TAG_LEN {
        return Err("密文格式错误".to_string());
    }
    let (iv, body) = raw.split_at(IV_LEN);
    let plain = cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: body,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "解密失败（密钥或密码错误）".to_string())?;
    String::from_utf8(plain).map_err(|_| "解密结果不是合法 UTF-8".to_string())
}

/// 附件加密结果：密文 base64（QNC1 分块格式）与密文字节的 sha256。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedBytes {
    pub ct: String,
    pub sha256: String,
}

/// 加密附件字节（输入文件内容的 base64）：返回 QNC1 分块密文与密文 sha256。
#[tauri::command]
pub fn crypto_encrypt_bytes(key: String, b64: String, aad: String) -> Result<EncryptedBytes, String> {
    let cipher = cipher_from_key(&key)?;
    let plain = decode_b64(&b64)?;
    let chunks = if plain.is_empty() {
        0
    } else {
        (plain.len() + CHUNK_SIZE - 1) / CHUNK_SIZE
    };
    let mut out = Vec::with_capacity(8 + chunks * (IV_LEN + GCM_TAG_LEN) + plain.len());
    out.extend_from_slice(ATT_MAGIC);
    out.extend_from_slice(&(CHUNK_SIZE as u32).to_le_bytes());
    for (index, chunk) in plain.chunks(CHUNK_SIZE).enumerate() {
        let iv = random_iv();
        let chunk_aad = format!("{aad}|{index}");
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: chunk,
                    aad: chunk_aad.as_bytes(),
                },
            )
            .map_err(|e| format!("加密失败: {e}"))?;
        out.extend_from_slice(&iv);
        out.extend_from_slice(&ct);
    }
    let sha256 = hex(&Sha256::digest(&out));
    Ok(EncryptedBytes {
        ct: STANDARD.encode(&out),
        sha256,
    })
}

/// 解密附件字节（QNC1 分块格式）→ 原始文件内容的 base64。
#[tauri::command]
pub fn crypto_decrypt_bytes(key: String, ct: String, aad: String) -> Result<String, String> {
    let cipher = cipher_from_key(&key)?;
    let raw = decode_b64(&ct)?;
    if raw.len() < 8 || &raw[..4] != ATT_MAGIC {
        return Err("附件密文格式错误（缺少 QNC1 魔数）".to_string());
    }
    let chunk_size = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    if chunk_size == 0 || chunk_size > 64 * 1024 * 1024 {
        return Err("附件密文块大小非法".to_string());
    }
    let mut out = Vec::new();
    let mut pos = 8usize;
    let mut index = 0usize;
    while pos < raw.len() {
        if pos + IV_LEN + GCM_TAG_LEN > raw.len() {
            return Err("附件密文被截断".to_string());
        }
        let iv = &raw[pos..pos + IV_LEN];
        let remaining = raw.len() - pos - IV_LEN;
        // 除最后一块外每块明文都是 chunk_size，密文块长 = chunk_size + tag；
        // 最后一块按剩余字节数收口（密文长 = 剩余明文 + tag）。
        let ct_len = if remaining > chunk_size + GCM_TAG_LEN {
            chunk_size + GCM_TAG_LEN
        } else {
            remaining
        };
        let body = &raw[pos + IV_LEN..pos + IV_LEN + ct_len];
        let chunk_aad = format!("{aad}|{index}");
        let plain = cipher
            .decrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: body,
                    aad: chunk_aad.as_bytes(),
                },
            )
            .map_err(|_| "附件解密失败（密钥或密码错误）".to_string())?;
        out.extend_from_slice(&plain);
        pos += IV_LEN + ct_len;
        index += 1;
    }
    Ok(STANDARD.encode(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_b64() -> String {
        let key = [7u8; KEY_LEN];
        STANDARD.encode(key)
    }

    #[test]
    fn pbkdf2_is_deterministic_and_salt_sensitive() {
        let salt = STANDARD.encode([1u8; 16]);
        let salt2 = STANDARD.encode([2u8; 16]);
        let a = crypto_pbkdf2("passw0rd".into(), salt.clone(), 1000).unwrap();
        let b = crypto_pbkdf2("passw0rd".into(), salt, 1000).unwrap();
        let c = crypto_pbkdf2("passw0rd".into(), salt2, 1000).unwrap();
        assert_eq!(a, b);
        assert_ne!(a, c);
        let raw = decode_b64(&a).unwrap();
        assert_eq!(raw.len(), KEY_LEN);
    }

    #[test]
    fn text_roundtrip_and_aad_binding() {
        let key = key_b64();
        let ct = crypto_encrypt_text(key.clone(), "你好 quick-note".into(), "aad|1".into()).unwrap();
        let plain = crypto_decrypt_text(key.clone(), ct.clone(), "aad|1".into()).unwrap();
        assert_eq!(plain, "你好 quick-note");
        assert!(crypto_decrypt_text(key.clone(), ct.clone(), "aad|2".into()).is_err());
        assert!(crypto_decrypt_text(STANDARD.encode([9u8; KEY_LEN]), ct, "aad|1".into()).is_err());
    }

    #[test]
    fn bytes_roundtrip_multichunk_and_empty() {
        let key = key_b64();
        let plain: Vec<u8> = (0..(CHUNK_SIZE + 1234)).map(|i| (i % 251) as u8).collect();
        let b64 = STANDARD.encode(&plain);
        let enc = crypto_encrypt_bytes(key.clone(), b64.clone(), "qn-att|v|p".into()).unwrap();
        let raw_ct = decode_b64(&enc.ct).unwrap();
        assert_eq!(&raw_ct[..4], b"QNC1");
        let dec = crypto_decrypt_bytes(key.clone(), enc.ct.clone(), "qn-att|v|p".into()).unwrap();
        assert_eq!(dec, b64);
        // 换 AAD / 换密钥都解不开
        assert!(crypto_decrypt_bytes(key.clone(), enc.ct.clone(), "qn-att|v|q".into()).is_err());
        assert!(crypto_decrypt_bytes(STANDARD.encode([3u8; KEY_LEN]), enc.ct, "qn-att|v|p".into()).is_err());
        // 空文件
        let empty = crypto_encrypt_bytes(key.clone(), STANDARD.encode([]), "a".into()).unwrap();
        assert_eq!(crypto_decrypt_bytes(key, empty.ct, "a".into()).unwrap(), "");
    }
}
