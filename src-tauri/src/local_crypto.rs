//! 本地磁盘加密（0.40.28，用户反馈「加密后文件还是能用其他软件查看，这是掩耳盗铃」）。
//!
//! 与 0.40.24 的云同步端到端加密共用同一把 DEK（`vaultKeyBlob` 里的 32 字节密钥）：
//! 仓库开启加密后，本地所有笔记/附件/`.quicknote` 功能文件都以 `QNL1` 分块密文落盘，
//! 只有解锁后在应用内（内存有 key）才解密显示；用记事本/其他编辑器直接打开始终是密文。
//!
//! ## 本地密文格式 `QNL1`（改动必须与迁移/读取函数同步）
//!
//! ```text
//! "QNL1"(4) | chunk_size u32 LE(4) | plain_len u64 LE(8) | 逐块 iv(12) | 密文+tag(16)
//! ```
//!
//! - AES-256-GCM，每块 4MB 明文（空文件只有 16 字节头）；
//! - 块 AAD = `qn-local-v1|<块序号>`（**不绑定路径**：AAD 不绑路径，重命名/移动/复制
//!   密文文件无需解密重加密，对本地存储更简单也更不容易出错；跨仓库解密因 DEK 不同
//!   自然失败）；
//! - 头部记录 `plain_len`：同步扫描/状态栏等需要「明文大小」时只读 16 字节头即可，
//!   不用为拿大小把几百 MB 附件整套解密。
//!
//! ## 密钥与锁
//!
//! - DEK 只在解锁后由前端通过 `vault_crypto_set_key` 送进 Rust 内存（按仓库根路径
//!   归一化后存表），`vault_crypto_lock`（锁定，读请求挂起等待解锁）或
//!   `vault_crypto_release`（切仓库/关闭仓库，唤醒等待者并报错）清空；
//! - 仓库根目录用隐藏标记文件 `.qn-local-enc` 标记「本地已启用密文」（点开头，文件
//!   监听/遍历/同步都不碰它）。**锁定时读密文会挂起等待解锁**（`Condvar`）：解锁
//!   界面盖住主界面期间，主界面挂载时的各类初始化读取（笔记/配置/DDL…）不会被
//!   误判失败，解锁后自动拿到正确内容；
//! - 明文文件（旧版遗留/占位）即使有 key 也能读（按原文返回），写入时才加密——
//!   这让开启加密的迁移可以崩溃后幂等重跑，也兼容升级前已开启云端加密的旧仓库。

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rand::RngCore;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const KEY_LEN: usize = 32;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
const CHUNK_SIZE: usize = 4 * 1024 * 1024;
const MAGIC: &[u8; 4] = b"QNL1";
const HEADER_LEN: usize = 16;
const AAD_BASE: &str = "qn-local-v1";
/// 仓库根下的隐藏标记文件：存在即表示本地文件应加密（点开头，不被遍历/监听/同步看到）。
const MARKER_NAME: &str = ".qn-local-enc";

#[derive(Default)]
struct KeyEntry {
    key: Option<[u8; KEY_LEN]>,
    /// true = 仓库已被释放（切走/关闭）：等待者应立刻失败而不是继续等解锁。
    aborted: bool,
}

type Store = (Mutex<HashMap<String, KeyEntry>>, Condvar);

fn store() -> &'static Store {
    static STORE: OnceLock<Store> = OnceLock::new();
    STORE.get_or_init(|| (Mutex::new(HashMap::new()), Condvar::new()))
}

/// 仓库路径归一化键：去掉 Windows `\\?\` 前缀、分隔符统一 `/`、小写、去尾斜杠。
pub fn vault_id(root: &Path) -> String {
    let canon = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let text = canon.to_string_lossy().replace('\\', "/");
    let trimmed = text.strip_prefix("//?/").unwrap_or(&text);
    trimmed.trim_end_matches('/').to_lowercase()
}

pub fn marker_path(root: &Path) -> PathBuf {
    root.join(MARKER_NAME)
}

pub fn has_marker(root: &Path) -> bool {
    marker_path(root).is_file()
}

// ---------------------------------------------------------------- 密钥表

pub fn set_key(root: &Path, key: [u8; KEY_LEN]) {
    let (map, cv) = store();
    if let Ok(mut guard) = map.lock() {
        let entry = guard.entry(vault_id(root)).or_default();
        entry.key = Some(key);
        entry.aborted = false;
        cv.notify_all();
    }
}

/// 锁定仓库：清掉内存密钥但不中止等待者（锁屏期间主界面初始化读取挂起，解锁后继续）。
pub fn lock_key(root: &Path) {
    let (map, cv) = store();
    if let Ok(mut guard) = map.lock() {
        if let Some(entry) = guard.get_mut(&vault_id(root)) {
            entry.key = None;
            entry.aborted = false;
        }
        cv.notify_all();
    }
}

/// 释放仓库（切走/关闭）：清密钥并唤醒等待者返回错误。
pub fn release_key(root: &Path) {
    let (map, cv) = store();
    if let Ok(mut guard) = map.lock() {
        let entry = guard.entry(vault_id(root)).or_default();
        entry.key = None;
        entry.aborted = true;
        cv.notify_all();
    }
}

pub fn key_now(root: &Path) -> Option<[u8; KEY_LEN]> {
    let (map, _) = store();
    let guard = map.lock().ok()?;
    guard.get(&vault_id(root)).and_then(|entry| entry.key)
}

fn entry_exists(root: &Path) -> bool {
    let (map, _) = store();
    map.lock().map(|guard| guard.contains_key(&vault_id(root))).unwrap_or(false)
}

/// 拿密钥：已有直接返回；锁定中（条目存在但无密钥 / 或密文文件所在仓库带标记）则等待解锁。
/// 释放过的仓库立刻报错。
fn key_or_wait(root: &Path) -> Result<[u8; KEY_LEN], String> {
    let id = vault_id(root);
    let (map, cv) = store();
    let mut guard = map.lock().map_err(|_| "密钥状态锁不可用".to_string())?;
    loop {
        match guard.get(&id) {
            Some(entry) => {
                if let Some(key) = entry.key {
                    return Ok(key);
                }
                if entry.aborted {
                    return Err("仓库已关闭或已切换，无法读取加密文件".into());
                }
            }
            None => {
                if !has_marker(root) {
                    return Err("文件已加密，但当前仓库尚未解锁".into());
                }
                guard.insert(id.clone(), KeyEntry::default());
            }
        }
        let (next, _) = cv
            .wait_timeout(guard, Duration::from_secs(30))
            .map_err(|_| "等待仓库解锁失败".to_string())?;
        guard = next;
    }
}

/// 写入时是否需要加密（需要则返回密钥；锁定中等待解锁）。
fn key_for_write(root: &Path) -> Result<Option<[u8; KEY_LEN]>, String> {
    if let Some(key) = key_now(root) {
        return Ok(Some(key));
    }
    if has_marker(root) || entry_exists(root) {
        return key_or_wait(root).map(Some);
    }
    Ok(None)
}

// ---------------------------------------------------------------- QNL1 字节加解密

fn cipher_for(key: &[u8; KEY_LEN]) -> Result<Aes256Gcm, String> {
    Aes256Gcm::new_from_slice(key).map_err(|e| format!("本地密钥无效: {e}"))
}

fn random_iv() -> [u8; IV_LEN] {
    let mut iv = [0u8; IV_LEN];
    rand::rng().fill_bytes(&mut iv);
    iv
}

fn chunk_aad(index: usize) -> String {
    format!("{AAD_BASE}|{index}")
}

pub fn is_local_encrypted(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && &bytes[..4] == MAGIC
}

/// 从 16 字节头取明文长度（不是 QNL1 或长度不够返回 None）。
pub fn plain_len_from_header(bytes: &[u8]) -> Option<u64> {
    if bytes.len() < HEADER_LEN || &bytes[..4] != MAGIC {
        return None;
    }
    let chunk_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if chunk_size == 0 || chunk_size > 64 * 1024 * 1024 {
        return None;
    }
    Some(u64::from_le_bytes([
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15],
    ]))
}

pub fn encrypt_bytes(key: &[u8; KEY_LEN], plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = cipher_for(key)?;
    let chunks = if plain.is_empty() {
        0
    } else {
        (plain.len() + CHUNK_SIZE - 1) / CHUNK_SIZE
    };
    let mut out = Vec::with_capacity(HEADER_LEN + plain.len() + chunks * (IV_LEN + TAG_LEN));
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(CHUNK_SIZE as u32).to_le_bytes());
    out.extend_from_slice(&(plain.len() as u64).to_le_bytes());
    for (index, chunk) in plain.chunks(CHUNK_SIZE).enumerate() {
        let iv = random_iv();
        let aad = chunk_aad(index);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: chunk,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|e| format!("本地加密失败: {e}"))?;
        out.extend_from_slice(&iv);
        out.extend_from_slice(&ct);
    }
    Ok(out)
}

pub fn decrypt_bytes(key: &[u8; KEY_LEN], raw: &[u8]) -> Result<Vec<u8>, String> {
    if raw.len() < HEADER_LEN || &raw[..4] != MAGIC {
        return Err("不是有效的本地密文（缺少 QNL1 魔数）".into());
    }
    let chunk_size = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    if chunk_size == 0 || chunk_size > 64 * 1024 * 1024 {
        return Err("本地密文块大小非法".into());
    }
    let plain_len_u64 = u64::from_le_bytes([
        raw[8], raw[9], raw[10], raw[11], raw[12], raw[13], raw[14], raw[15],
    ]);
    let plain_len = usize::try_from(plain_len_u64).map_err(|_| "本地密文明文长度非法".to_string())?;
    let cipher = cipher_for(key)?;
    let mut out = Vec::with_capacity(plain_len.min(raw.len()));
    let mut pos = HEADER_LEN;
    let mut index = 0usize;
    while out.len() < plain_len {
        let this_plain = chunk_size.min(plain_len - out.len());
        let ct_len = this_plain + TAG_LEN;
        if pos + IV_LEN + ct_len > raw.len() {
            return Err("本地密文被截断".into());
        }
        let iv = &raw[pos..pos + IV_LEN];
        let body = &raw[pos + IV_LEN..pos + IV_LEN + ct_len];
        let aad = chunk_aad(index);
        let plain = cipher
            .decrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: body,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| "本地解密失败（密钥不匹配或文件损坏）".to_string())?;
        if plain.len() != this_plain {
            return Err("本地密文块长度不一致".into());
        }
        out.extend_from_slice(&plain);
        pos += IV_LEN + ct_len;
        index += 1;
    }
    if pos != raw.len() {
        return Err("本地密文尾部有多余数据".into());
    }
    Ok(out)
}

// ---------------------------------------------------------------- 仓库文件读写辅助

fn decode_if_needed(root: &Path, raw: Vec<u8>) -> Result<Vec<u8>, String> {
    if !is_local_encrypted(&raw) {
        return Ok(raw);
    }
    // 明文仓库里恰好有以 QNL1 开头的普通文件（概率极低）：没有标记/密钥/条目时按原文返回
    let encrypted_vault = has_marker(root) || key_now(root).is_some() || entry_exists(root);
    if !encrypted_vault {
        return Ok(raw);
    }
    let key = key_or_wait(root)?;
    decrypt_bytes(&key, &raw)
}

/// 读取仓库文件并按其是否为本地密文透明解密（明文平文件原样返回；锁定中的密文等待解锁）。
pub fn read_plain_for_vault(root: &Path, full: &Path) -> Result<Vec<u8>, String> {
    let raw = fs::read(full).map_err(|e| format!("读取失败: {e}"))?;
    decode_if_needed(root, raw)
}

/// 把明文编码成应落盘的字节（加密仓库 → QNL1；明文仓库 → 原样）。
pub fn encode_for_vault(root: &Path, plain: &[u8]) -> Result<Vec<u8>, String> {
    match key_for_write(root)? {
        Some(key) => encrypt_bytes(&key, plain),
        None => Ok(plain.to_vec()),
    }
}

/// 文件在仓库中的「明文大小」：只读 16 字节头，不整套解密；明文文件返回磁盘大小。
pub fn plain_size_for_vault(root: &Path, full: &Path, disk_len: u64) -> u64 {
    if !has_marker(root) && key_now(root).is_none() && !entry_exists(root) {
        return disk_len;
    }
    let mut head = [0u8; HEADER_LEN];
    let Ok(mut file) = File::open(full) else {
        return disk_len;
    };
    let mut read = 0usize;
    while read < HEADER_LEN {
        match file.read(&mut head[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => return disk_len,
        }
    }
    plain_len_from_header(&head[..read]).unwrap_or(disk_len)
}

// ---------------------------------------------------------------- 流式文件迁移

fn temp_sibling(full: &Path) -> PathBuf {
    let dir = full.parent().unwrap_or_else(|| Path::new("."));
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!(".qnl-tmp-{}-{stamp}.tmp", std::process::id()))
}

fn read_chunk(reader: &mut File, buf: &mut [u8]) -> Result<usize, String> {
    let mut filled = 0usize;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) => return Err(format!("读取失败: {e}")),
        }
    }
    Ok(filled)
}

/// 把一个明文文件就地加密成 QNL1（已是密文跳过；返回是否发生了加密）。
pub fn encrypt_file_in_place(root: &Path, full: &Path) -> Result<bool, String> {
    let meta = fs::metadata(full).map_err(|e| format!("读取元信息失败: {e}"))?;
    if !meta.is_file() {
        return Ok(false);
    }
    let plain_len = meta.len();
    if plain_len >= 4 {
        let mut magic = [0u8; 4];
        let mut head = File::open(full).map_err(|e| format!("读取失败: {e}"))?;
        let mut got = 0usize;
        while got < 4 {
            match head.read(&mut magic[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) => return Err(format!("读取失败: {e}")),
            }
        }
        if got == 4 && &magic == MAGIC {
            return Ok(false); // 已经是密文
        }
    }
    let key = key_for_write(root)?.ok_or_else(|| "仓库已锁定，无法加密本地文件".to_string())?;
    let cipher = cipher_for(&key)?;
    let temp = temp_sibling(full);
    let result = (|| -> Result<(), String> {
        let mut reader = File::open(full).map_err(|e| format!("读取失败: {e}"))?;
        let mut writer = File::create(&temp).map_err(|e| format!("创建临时文件失败: {e}"))?;
        writer
            .write_all(MAGIC)
            .and_then(|_| writer.write_all(&(CHUNK_SIZE as u32).to_le_bytes()))
            .and_then(|_| writer.write_all(&(plain_len as u64).to_le_bytes()))
            .map_err(|e| format!("写入本地密文头失败: {e}"))?;
        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut index = 0usize;
        let mut total = 0u64;
        loop {
            let n = read_chunk(&mut reader, &mut buf)?;
            if n == 0 {
                break;
            }
            let iv = random_iv();
            let aad = chunk_aad(index);
            let ct = cipher
                .encrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: &buf[..n],
                        aad: aad.as_bytes(),
                    },
                )
                .map_err(|e| format!("本地加密失败: {e}"))?;
            writer
                .write_all(&iv)
                .and_then(|_| writer.write_all(&ct))
                .map_err(|e| format!("写入本地密文失败: {e}"))?;
            total += n as u64;
            index += 1;
        }
        if total != plain_len {
            return Err("加密期间文件发生变化，已放弃本次改写".into());
        }
        writer.flush().map_err(|e| format!("写入本地密文失败: {e}"))?;
        drop(writer);
        fs::rename(&temp, full).map_err(|e| format!("替换文件失败: {e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map(|_| true)
}

/// 把一个 QNL1 密文文件就地解密回明文（明文跳过；返回是否发生了解密）。
pub fn decrypt_file_in_place(root: &Path, full: &Path) -> Result<bool, String> {
    let meta = fs::metadata(full).map_err(|e| format!("读取元信息失败: {e}"))?;
    if !meta.is_file() || meta.len() < HEADER_LEN as u64 {
        return Ok(false);
    }
    let mut head = [0u8; HEADER_LEN];
    {
        let mut file = File::open(full).map_err(|e| format!("读取失败: {e}"))?;
        let mut got = 0usize;
        while got < HEADER_LEN {
            match file.read(&mut head[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) => return Err(format!("读取失败: {e}")),
            }
        }
        if got < HEADER_LEN || &head[..4] != MAGIC {
            return Ok(false);
        }
    }
    let chunk_size = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
    if chunk_size == 0 || chunk_size > 64 * 1024 * 1024 {
        return Err(format!("本地密文块大小非法: {}", full.display()));
    }
    let plain_len = u64::from_le_bytes([
        head[8], head[9], head[10], head[11], head[12], head[13], head[14], head[15],
    ]);
    let key = key_or_wait(root)?;
    let cipher = cipher_for(&key)?;
    let temp = temp_sibling(full);
    let result = (|| -> Result<(), String> {
        let mut reader = File::open(full).map_err(|e| format!("读取失败: {e}"))?;
        let mut writer = File::create(&temp).map_err(|e| format!("创建临时文件失败: {e}"))?;
        let mut skip = [0u8; HEADER_LEN];
        reader
            .read_exact(&mut skip)
            .map_err(|e| format!("读取本地密文头失败: {e}"))?;
        let mut remaining = plain_len;
        let mut index = 0usize;
        while remaining > 0 {
            let this_plain = (chunk_size as u64).min(remaining) as usize;
            let mut iv = [0u8; IV_LEN];
            let mut body = vec![0u8; this_plain + TAG_LEN];
            reader
                .read_exact(&mut iv)
                .and_then(|_| reader.read_exact(&mut body))
                .map_err(|_| format!("本地密文被截断: {}", full.display()))?;
            let aad = chunk_aad(index);
            let plain = cipher
                .decrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: &body,
                        aad: aad.as_bytes(),
                    },
                )
                .map_err(|_| format!("本地解密失败（密钥不匹配或文件损坏）: {}", full.display()))?;
            if plain.len() != this_plain {
                return Err(format!("本地密文块长度不一致: {}", full.display()));
            }
            writer
                .write_all(&plain)
                .map_err(|e| format!("写入明文失败: {e}"))?;
            remaining -= this_plain as u64;
            index += 1;
        }
        let mut extra = [0u8; 1];
        if reader.read(&mut extra).map_err(|e| format!("读取失败: {e}"))? != 0 {
            return Err(format!("本地密文尾部有多余数据: {}", full.display()));
        }
        writer.flush().map_err(|e| format!("写入明文失败: {e}"))?;
        drop(writer);
        fs::rename(&temp, full).map_err(|e| format!("替换文件失败: {e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map(|_| true)
}

/// 收集需要迁移的仓库文件：同 walk_entries 口径（跳过隐藏路径，只放行根 `.quicknote/`，
/// 跳过标记文件自身与临时文件）。
fn collect_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == MARKER_NAME {
            continue;
        }
        if name.starts_with('.') && !(depth == 0 && name == ".quicknote") {
            continue;
        }
        if name.ends_with(".qntmp") || name.ends_with(".tmp") {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            collect_files(&path, depth + 1, out);
        } else if file_type.is_file() {
            out.push(path);
        }
    }
}

/// 外部拷入的目录递归加密（不跳过隐藏文件——外部目录里的东西一律加密）。
fn encrypt_tree_all(root: &Path, dir: &Path, count: &mut u64) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            encrypt_tree_all(root, &path, count)?;
        } else if file_type.is_file() {
            if encrypt_file_in_place(root, &path)? {
                *count += 1;
            }
        }
    }
    Ok(())
}

/// 外部拷入的文件/目录：加密仓库下把新拷入的明文就地加密成 QNL1。
pub fn encrypt_copied_path(root: &Path, target: &Path) -> Result<(), String> {
    if key_for_write(root)?.is_none() {
        return Ok(());
    }
    if target.is_dir() {
        let mut count = 0u64;
        encrypt_tree_all(root, target, &mut count)
    } else if target.is_file() {
        encrypt_file_in_place(root, target).map(|_| ())
    } else {
        Ok(())
    }
}

// ---------------------------------------------------------------- Tauri 命令

/// 解锁后把 DEK（base64 32 字节）交给 Rust 内存（本地加解密用）。
#[tauri::command]
pub fn vault_crypto_set_key(vault: String, key: String) -> Result<(), String> {
    let root = crate::vault::vault_root(&vault)?;
    let raw = STANDARD
        .decode(key.trim().as_bytes())
        .map_err(|e| format!("本地密钥解码失败: {e}"))?;
    if raw.len() != KEY_LEN {
        return Err("本地密钥长度必须为 32 字节".into());
    }
    let mut key_bytes = [0u8; KEY_LEN];
    key_bytes.copy_from_slice(&raw);
    set_key(&root, key_bytes);
    Ok(())
}

/// 锁定仓库：清内存密钥（锁屏期间读取挂起等待解锁，不报错）。
#[tauri::command]
pub fn vault_crypto_lock(vault: String) -> Result<(), String> {
    let root = crate::vault::vault_root(&vault)?;
    lock_key(&root);
    Ok(())
}

/// 释放仓库（切仓/关闭）：清内存密钥并唤醒等待者报错。
#[tauri::command]
pub fn vault_crypto_release(vault: String) -> Result<(), String> {
    let path = PathBuf::from(&vault);
    if let Ok(root) = path.canonicalize() {
        release_key(&root);
    }
    Ok(())
}

/// 开启加密/解锁恢复：把仓库内所有明文文件就地加密成 QNL1（已加密跳过；幂等）。
/// 返回本次实际加密的文件数。写完/开始前落隐藏标记文件。
#[tauri::command]
pub async fn vault_encrypt_local(vault: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || vault_encrypt_local_sync(vault))
        .await
        .map_err(|e| format!("本地加密任务失败: {e}"))?
}

fn vault_encrypt_local_sync(vault: String) -> Result<u64, String> {
    let root = crate::vault::vault_root(&vault)?;
    if key_now(&root).is_none() {
        key_or_wait(&root)?;
    }
    fs::write(marker_path(&root), b"{\"v\":1}\n")
        .map_err(|e| format!("写入本地加密标记失败: {e}"))?;
    let mut files = Vec::new();
    collect_files(&root, 0, &mut files);
    let mut count = 0u64;
    for file in files {
        if encrypt_file_in_place(&root, &file)? {
            count += 1;
        }
    }
    Ok(count)
}

/// 关闭加密：把所有 QNL1 密文文件就地解密回明文（幂等）；全部成功后删除标记文件。
#[tauri::command]
pub async fn vault_decrypt_local(vault: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || vault_decrypt_local_sync(vault))
        .await
        .map_err(|e| format!("本地解密任务失败: {e}"))?
}

fn vault_decrypt_local_sync(vault: String) -> Result<u64, String> {
    let root = crate::vault::vault_root(&vault)?;
    if key_now(&root).is_none() {
        key_or_wait(&root)?;
    }
    let mut files = Vec::new();
    collect_files(&root, 0, &mut files);
    let mut count = 0u64;
    for file in files {
        if decrypt_file_in_place(&root, &file)? {
            count += 1;
        }
    }
    if has_marker(&root) {
        let _ = fs::remove_file(marker_path(&root));
    }
    Ok(count)
}

// ---------------------------------------------------------------- 自定义协议 qnasset

fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "html" | "htm" => "text/html; charset=utf-8",
        "txt" | "md" | "log" | "csv" | "json" => "text/plain; charset=utf-8",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn find_crypto_root(path: &Path) -> Option<PathBuf> {
    let canon = path.canonicalize().ok()?;
    let mut cur = canon.parent();
    while let Some(dir) = cur {
        if has_marker(dir) || key_now(dir).is_some() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// 自定义协议 `qnasset` 的响应：读文件；若是本地密文（QNL1）则找所属仓库根并解密
/// （锁定中的仓库会等待解锁，与命令层一致）。明文/非仓库文件按原字节返回。
pub fn asset_response(request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let respond = |status: u16, content_type: &str, body: Vec<u8>| {
        tauri::http::Response::builder()
            .status(status)
            .header(tauri::http::header::CONTENT_TYPE, content_type)
            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(tauri::http::header::CACHE_CONTROL, "no-store")
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    };
    let path = request.uri().path().as_bytes();
    let decoded = percent_decode(path.strip_prefix(b"/").unwrap_or(path));
    let text = String::from_utf8_lossy(&decoded).to_string();
    let mut candidate = PathBuf::from(&text);
    if !candidate.exists() {
        let with_slash = format!("/{text}");
        if Path::new(&with_slash).exists() {
            candidate = PathBuf::from(with_slash);
        }
    }
    if !candidate.is_file() {
        return respond(404, "text/plain; charset=utf-8", Vec::new());
    }
    let raw = match fs::read(&candidate) {
        Ok(bytes) => bytes,
        Err(e) => return respond(500, "text/plain; charset=utf-8", e.to_string().into_bytes()),
    };
    let plain = if is_local_encrypted(&raw) {
        match find_crypto_root(&candidate) {
            Some(root) => match decode_if_needed(&root, raw) {
                Ok(bytes) => bytes,
                Err(e) => {
                    return respond(403, "text/plain; charset=utf-8", e.to_string().into_bytes())
                }
            },
            None => {
                return respond(
                    403,
                    "text/plain; charset=utf-8",
                    "文件已加密，但当前仓库尚未解锁".as_bytes().to_vec(),
                )
            }
        }
    } else {
        raw
    };
    respond(200, mime_for_path(&candidate), plain)
}

fn percent_decode(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut index = 0usize;
    while index < input.len() {
        if input[index] == b'%' && index + 2 < input.len() {
            let hi = (input[index + 1] as char).to_digit(16);
            let lo = (input[index + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                index += 3;
                continue;
            }
        }
        out.push(input[index]);
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_roundtrip_multichunk_and_empty() {
        let key = [7u8; KEY_LEN];
        let plain: Vec<u8> = (0..(CHUNK_SIZE + 1234)).map(|i| (i % 251) as u8).collect();
        let enc = encrypt_bytes(&key, &plain).unwrap();
        assert_eq!(&enc[..4], b"QNL1");
        assert_eq!(plain_len_from_header(&enc), Some(plain.len() as u64));
        let dec = decrypt_bytes(&key, &enc).unwrap();
        assert_eq!(dec, plain);
        assert!(decrypt_bytes(&[9u8; KEY_LEN], &enc).is_err());
        // 篡改密文字节 → 认证失败
        let mut tampered = enc.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        assert!(decrypt_bytes(&key, &tampered).is_err());
        // 空文件
        let empty = encrypt_bytes(&key, &[]).unwrap();
        assert_eq!(empty.len(), HEADER_LEN);
        assert_eq!(decrypt_bytes(&key, &empty).unwrap(), Vec::<u8>::new());
        assert_eq!(plain_len_from_header(&empty), Some(0));
    }

    #[test]
    fn marker_and_key_store_roundtrip() {
        let dir = std::env::temp_dir().join(format!("qn-local-crypto-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        // 明文仓库：无 key 编码原样
        assert_eq!(encode_for_vault(&root, b"hello").unwrap(), b"hello".to_vec());
        // set_key 后编码密文、读回明文
        set_key(&root, [3u8; KEY_LEN]);
        let enc = encode_for_vault(&root, b"hello").unwrap();
        assert!(is_local_encrypted(&enc));
        assert_eq!(read_plain_for_vault(&root, &{
            let f = root.join("a.md");
            fs::write(&f, &enc).unwrap();
            f
        })
        .unwrap(), b"hello");
        // lock：读明文不阻塞；读密文应等待 → 另线程解锁后拿到明文
        lock_key(&root);
        let f = root.join("a.md");
        let reader = std::thread::spawn(move || read_plain_for_vault(&root, &f));
        std::thread::sleep(Duration::from_millis(80));
        assert!(!reader.is_finished());
        set_key(&dir.canonicalize().unwrap(), [3u8; KEY_LEN]);
        assert_eq!(reader.join().unwrap().unwrap(), b"hello");
        // release：等待者报错（无等待者，直接读报错）
        release_key(&dir.canonicalize().unwrap());
        let f2 = dir.canonicalize().unwrap().join("a.md");
        assert!(read_plain_for_vault(&dir.canonicalize().unwrap(), &f2).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_commands_work_transparently_when_encrypted() {
        let dir = std::env::temp_dir().join(format!("qn-local-crypto-vault-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        fs::write(root.join("a.md"), "A 内容 [[b]]").unwrap();
        fs::write(root.join("b.md"), "B 原内容").unwrap();
        fs::write(root.join("img.png"), [1u8, 2, 3, 4]).unwrap();
        set_key(&root, [9u8; KEY_LEN]);
        let vault_str = root.to_string_lossy().to_string();
        vault_encrypt_local_sync(vault_str.clone()).unwrap();
        assert!(is_local_encrypted(&fs::read(root.join("a.md")).unwrap()));
        assert!(!String::from_utf8_lossy(&fs::read(root.join("b.md")).unwrap()).contains("B 原内容"));

        // 读笔记：透明解密，size/sha 按明文口径
        let note = crate::vault::read_note(vault_str.clone(), "a.md".into()).unwrap();
        assert_eq!(note.content, "A 内容 [[b]]");
        assert_eq!(note.size, "A 内容 [[b]]".len() as u64);

        // 搜索：能搜到密文里的明文
        let hits = crate::vault::search_vault(vault_str.clone(), "内容".into(), 10).unwrap();
        assert_eq!(hits.len(), 2);

        // 写笔记：磁盘仍为密文，读回归属明文
        let written = crate::vault::write_note(vault_str.clone(), "b.md".into(), "B 新内容".into(), false).unwrap();
        assert!(written.changed);
        assert!(!String::from_utf8_lossy(&fs::read(root.join("b.md")).unwrap()).contains("B 新内容"));
        let b_back = crate::vault::read_note(vault_str.clone(), "b.md".into()).unwrap();
        assert_eq!(b_back.content, "B 新内容");

        // 改名：wiki 引用更新要能读/写密文笔记
        let renamed = crate::vault::rename_entry(vault_str.clone(), "b.md".into(), "c".into()).unwrap();
        assert_eq!(renamed.path, "c.md");
        assert!(renamed.updated.contains(&"a.md".to_string()), "updated={:?}", renamed.updated);
        let a_after = crate::vault::read_note(vault_str.clone(), "a.md".into()).unwrap();
        assert_eq!(a_after.content, "A 内容 [[c]]");
        assert!(is_local_encrypted(&fs::read(root.join("a.md")).unwrap()));

        // 附件：read_binary 解密并报明文大小
        let bin = crate::vault::read_binary(vault_str.clone(), "img.png".into()).unwrap();
        assert_eq!(bin.size, 4);
        use sha2::Digest;
        let expect: String = sha2::Sha256::digest([1u8, 2, 3, 4]).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(bin.sha256, expect);

        // 关闭加密：解密回明文并移除标记
        vault_decrypt_local_sync(vault_str.clone()).unwrap();
        assert_eq!(fs::read(root.join("a.md")).unwrap(), "A 内容 [[c]]".as_bytes());
        assert_eq!(fs::read(root.join("b.md")).unwrap_or_default(), Vec::<u8>::new()); // b 已改名不存在
        assert_eq!(fs::read(root.join("c.md")).unwrap(), "B 新内容".as_bytes());
        assert!(!marker_path(&root).exists());
        release_key(&root);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn streaming_migration_roundtrip() {
        let dir = std::env::temp_dir().join(format!("qn-local-crypto-mig-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".quicknote")).unwrap();
        let root = dir.canonicalize().unwrap();
        let note = root.join("n.md");
        let att = root.join("big.bin");
        let empty = root.join("empty.md");
        let qn = root.join(".quicknote/ddl.md");
        fs::write(&note, "# 标题\n正文").unwrap();
        fs::write(&att, vec![42u8; CHUNK_SIZE + 10]).unwrap();
        fs::write(&empty, b"").unwrap();
        fs::write(&qn, "DDL content").unwrap();
        set_key(&root, [5u8; KEY_LEN]);
        assert!(encrypt_file_in_place(&root, &note).unwrap());
        assert!(!encrypt_file_in_place(&root, &note).unwrap()); // 幂等
        fs::write(marker_path(&root), b"{\"v\":1}\n").unwrap();
        let _ = qn;
        let mut files = Vec::new();
        collect_files(&root, 0, &mut files);
        assert!(files.iter().any(|p| p.ends_with("big.bin")));
        assert!(files.iter().any(|p| p.ends_with(".quicknote/ddl.md")) || files.iter().any(|p| p.ends_with("ddl.md")));
        for file in &files {
            let _ = encrypt_file_in_place(&root, file).unwrap();
        }
        // 磁盘上都是 QNL1，明文不可见
        let raw = fs::read(&note).unwrap();
        assert_eq!(&raw[..4], b"QNL1");
        assert!(!String::from_utf8_lossy(&raw).contains("标题"));
        assert_eq!(plain_size_for_vault(&root, &att, 0), (CHUNK_SIZE + 10) as u64);
        // 解密回来内容一致
        assert_eq!(read_plain_for_vault(&root, &note).unwrap(), "# 标题\n正文".as_bytes());
        assert_eq!(read_plain_for_vault(&root, &att).unwrap().len(), CHUNK_SIZE + 10);
        assert_eq!(read_plain_for_vault(&root, &empty).unwrap(), Vec::<u8>::new());
        for file in &files {
            let _ = decrypt_file_in_place(&root, file).unwrap();
        }
        assert_eq!(fs::read(&note).unwrap(), "# 标题\n正文".as_bytes());
        assert_eq!(fs::read(&att).unwrap().len(), CHUNK_SIZE + 10);
        assert_eq!(fs::read(&empty).unwrap(), Vec::<u8>::new());
        release_key(&root);
        let _ = fs::remove_dir_all(&dir);
    }
}
