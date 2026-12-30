//! 仓库（vault）文件操作。
//!
//! 设计原则：**Rust 侧不做任何内容规范化**。换行符、BOM、尾随换行都由文件本身决定，
//! 读进来什么样，写回去就什么样。原因是同步协议用内容的 SHA-256 判断增量，
//! 任何隐式改写都会制造虚假改动与虚假冲突。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

// PowerShell 调用要抑制控制台窗口（CREATE_NO_WINDOW，0.23 用户反馈：终端闪出
// 来挡住要截的区域还被截进图里）；非 Windows 平台没有这个方法。
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 目录递归深度上限，防止符号链接成环导致无限递归。
const MAX_DEPTH: usize = 32;

/// Quick Note 的功能文件目录（0.39.53，12-08 用户需求「设置/功能文件收进
/// .quicknote」）。点开头目录默认一律拒绝，只对这一个第一段做特判：
/// 文件树/list_entries 仍隐藏它，读写/搜索/同步/监听按需放行。
pub(crate) const QUICKNOTE_DIR: &str = ".quicknote";

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryMeta {
    /// 仓库内相对路径，始终用 `/` 分隔。
    pub path: String,
    pub name: String,
    /// 目录条目。**空目录也必须返回**——否则文件树里根本不存在这个节点。
    pub is_dir: bool,
    /// 目录为 0。
    pub size: u64,
    /// 修改时间，Unix 毫秒。
    pub modified: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteContent {
    pub path: String,
    /// 已剥离 BOM 的正文；换行符保持文件原样。
    pub content: String,
    /// **原始字节**（含 BOM）的 SHA-256。用于界面显示与"这次写入是不是我自己产生的事件"
    /// 这类**本机内**的判断，不参与同步。
    pub sha256: String,
    /// **同步口径**的 SHA-256：正文（已剥 BOM）UTF-8 字节的哈希，见 [`sync_hash`]。
    pub sync_sha256: String,
    /// `crlf` | `lf` | `cr` | `none`
    pub line_ending: String,
    /// 文件内混用了多种换行符；UI 应提示。
    pub mixed_line_endings: bool,
    pub has_bom: bool,
    pub size: u64,
    pub modified: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    /// 实际落盘内容的哈希（含 BOM）。
    pub sha256: String,
    pub bytes: usize,
    /// 内容与磁盘一致时为 false，此时不会触碰文件（mtime 不变）。
    pub changed: bool,
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

/// **同步口径**的内容哈希：正文（已剥离 BOM 的 UTF-8 文本）字节的 SHA-256。
///
/// 为什么不是原始文件字节：同步的对端是 Obsidian 插件，它的哈希算在 `vault.read()`
/// 的返回值上，而 Obsidian 的实现是 `fs.readFile(path, "utf8")` **再剥掉开头的 BOM**
/// （见 `obsidian.asar` 里 `Vault.prototype.read` 的 `65279 === charCodeAt(0)`），
/// 换行符不做任何规范化。于是两侧口径是：
///
/// - 剥 BOM ✅（`read_note` 返回的 content 本来就已剥掉，这里直接哈希它）
/// - CRLF / 单独 CR / 混合换行 ✅ 原样，双方都不规范化
/// - 尾随换行 ✅ 原样
///
/// 差异只在"含 BOM 的文件"上体现：按原始字节算会得到另一个值，那会让所有带 BOM 的
/// 文件在双方之间反复被判成"已改动"。这条口径已用插件真实库里的 9 个文件交叉验证过
/// （插件存下的哈希与按本函数算出的值逐条相同）。
///
/// 注意：写盘时 BOM 仍然原样保留（`write_note` 按 `has_bom` 补回），同步不影响文件的
/// 字节精度——BOM 只是不参与哈希与上传内容。
fn sync_hash(content: &str) -> String {
    sha256_hex(content.as_bytes())
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 判断换行符风格。返回 (首选分隔符, 是否混用)。
///
/// 混用文件也能无损往返：CodeMirror 配置 lineSeparator 后只把该分隔符当换行，
/// 其余分隔符会作为普通字符留在行内，写回时原样保留。
fn detect_line_ending(s: &str) -> (&'static str, bool) {
    let crlf = s.matches("\r\n").count();
    let total_lf = s.matches('\n').count();
    let total_cr = s.matches('\r').count();
    let lone_lf = total_lf - crlf;
    let lone_cr = total_cr - crlf;

    let kinds = [crlf > 0, lone_lf > 0, lone_cr > 0].iter().filter(|b| **b).count();
    if kinds == 0 {
        return ("none", false);
    }
    let mixed = kinds > 1;
    // 首选：文件中最先出现的分隔符，减少编辑器里的观感异常。
    let first = match (s.find("\r\n"), s.find('\n'), s.find('\r')) {
        (Some(a), _, Some(c)) => {
            if a <= c {
                "crlf"
            } else {
                "cr"
            }
        }
        (Some(_), _, None) => "crlf",
        (None, Some(_), Some(c)) => {
            if s.find('\n').unwrap() < c {
                "lf"
            } else {
                "cr"
            }
        }
        (None, Some(_), None) => "lf",
        (None, None, Some(_)) => "cr",
        (None, None, None) => "none",
    };
    (first, mixed)
}

/// 校验相对路径：拒绝绝对路径、反斜杠、`..`/`.`、隐藏（点开头）路径段。
fn validate_rel(rel: &str) -> Result<PathBuf, String> {
    if rel.trim().is_empty() {
        return Err("路径为空".into());
    }
    if rel.contains('\\') {
        return Err(format!("路径不能含反斜杠: {rel}"));
    }
    if rel.starts_with('/') {
        return Err(format!("路径必须是相对路径: {rel}"));
    }
    let mut out = PathBuf::new();
    let mut first = true;
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(s) => {
                let s = s.to_str().ok_or_else(|| format!("路径含非法字符: {rel}"))?;
                if s.is_empty() {
                    continue;
                }
                // 0.39.53：只放行第一段 `.quicknote`（功能文件目录）；其余点开头
                // 路径（.trash/.obsidian/嵌套隐藏目录）仍然拒绝。
                if s.starts_with('.') && !(first && s == QUICKNOTE_DIR) {
                    return Err(format!("不允许访问隐藏路径: {rel}"));
                }
                out.push(s);
                first = false;
            }
            _ => return Err(format!("非法路径: {rel}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("路径为空".into());
    }
    Ok(out)
}

pub(crate) fn vault_root(vault: &str) -> Result<PathBuf, String> {
    if vault.trim().is_empty() {
        return Err("未选择仓库目录".into());
    }
    let c = PathBuf::from(vault)
        .canonicalize()
        .map_err(|e| format!("仓库目录不可访问: {e}"))?;
    if !c.is_dir() {
        return Err(format!("仓库路径不是目录: {vault}"));
    }
    Ok(c)
}

/// 解析一个已存在的文件路径，并确认没有越出仓库。
pub(crate) fn resolve_existing(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let full = root.join(validate_rel(rel)?);
    let c = full
        .canonicalize()
        .map_err(|e| format!("文件不可访问: {} ({e})", full.display()))?;
    if !c.starts_with(root) {
        return Err(format!("路径越出仓库范围: {rel}"));
    }
    Ok(c)
}

/// 解析一个可能尚不存在的文件路径，必要时创建父目录。
fn resolve_new(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let full = root.join(validate_rel(rel)?);
    let parent = full.parent().ok_or_else(|| format!("非法路径: {rel}"))?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let cp = parent
        .canonicalize()
        .map_err(|e| format!("目录不可访问: {e}"))?;
    if !cp.starts_with(root) {
        return Err(format!("路径越出仓库范围: {rel}"));
    }
    Ok(full)
}

/// 递归收集仓库内的目录与文件（默认跳过点开头的隐藏项）。
///
/// 目录也会作为条目返回，**包括空目录**：文件树需要它们，否则"新建了一个空文件夹"
/// 在界面上完全看不到。非 `.md` 文件同样返回（界面上以弱化样式列出，不可编辑）。
///
/// `include_quicknote`（0.39.53）：同步/搜索/改名引用需要看见 `.quicknote/` 里的
/// 功能文件；文件树（list_entries）传 false，继续隐藏。只放行仓库根这一层。
fn walk_entries(
    dir: &Path,
    root: &Path,
    out: &mut Vec<EntryMeta>,
    depth: usize,
    include_quicknote: bool,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        // 单个子目录不可读（权限等）不应让整次列举失败。
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        // 跳过点开头的文件与目录：.obsidian / .git / .trash 等。
        // 例外：仓库根的 `.quicknote`（仅当调用方要求包含时）。
        if name.starts_with('.') && !(include_quicknote && depth == 0 && name == QUICKNOTE_DIR) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let relative = rel.to_string_lossy().replace('\\', "/");
        let meta = entry.metadata().ok();

        if file_type.is_dir() {
            out.push(EntryMeta {
                path: relative,
                name,
                is_dir: true,
                size: 0,
                modified: meta.as_ref().map(mtime_ms).unwrap_or(0),
            });
            walk_entries(&path, root, out, depth + 1, false);
        } else if file_type.is_file() {
            out.push(EntryMeta {
                path: relative,
                name,
                is_dir: false,
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                modified: meta.as_ref().map(mtime_ms).unwrap_or(0),
            });
        }
    }
}

/// 校验并净化附件文件名：只允许单纯的文件名，不接受路径分隔符或隐藏名。
fn sanitize_attachment_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("附件文件名为空".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(format!("附件文件名不能含路径分隔符: {trimmed}"));
    }
    if trimmed.starts_with('.') {
        return Err(format!("附件文件名不能以点开头: {trimmed}"));
    }
    if trimmed.contains(['<', '>', ':', '"', '|', '?', '*']) {
        return Err(format!("附件文件名含非法字符: {trimmed}"));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("附件文件名含控制字符".into());
    }
    Ok(trimmed.to_string())
}

/// 在目录里找一个不冲突的文件名：`a.png` → `a 1.png` → `a 2.png` …
///
/// 在沙箱里检查再写入无法完全避免竞态，但足以应付"同一秒粘贴多张"这类常见情况，
/// 而且不覆盖已有文件是这里最重要的性质。新建笔记/文件夹也复用它。
fn unique_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, extension) = match filename.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem.to_string(), format!(".{ext}")),
        _ => (filename.to_string(), String::new()),
    };
    for index in 1..10_000 {
        let next = dir.join(format!("{stem} {index}{extension}"));
        if !next.exists() {
            return next;
        }
    }
    candidate
}

/// 校验并净化用户输入的笔记/文件夹名称。
///
/// 允许 `子目录/名称` 的写法：逐段校验，最后一段再按文件名规则净化。
/// 拒绝隐藏名（点开头）与路径越界，其余交给 `resolve_new` 兜底。
fn sanitize_new_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".into());
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    let mut segments: Vec<String> = Vec::with_capacity(parts.len());

    for (index, part) in parts.iter().enumerate() {
        let segment = part.trim();
        if segment.is_empty() {
            return Err("名称里有空的路径段".into());
        }
        if index == parts.len() - 1 {
            segments.push(sanitize_attachment_name(segment)?);
        } else {
            if segment.starts_with('.') {
                return Err(format!("不允许创建隐藏目录: {segment}"));
            }
            if segment.contains(['\\', ':', '*', '?', '"', '<', '>', '|']) {
                return Err(format!("目录名含非法字符: {segment}"));
            }
            segments.push(segment.to_string());
        }
    }
    Ok(segments.join("/"))
}

/// 把「上级目录 + 名称」拼成仓库相对路径，并做与笔记相同的路径校验。
fn join_relative(folder: &str, name: &str) -> Result<String, String> {
    let parent = folder.trim().trim_matches('/');
    if parent.is_empty() {
        return Ok(name.to_string());
    }
    let checked = validate_rel(parent)?;
    Ok(format!(
        "{}/{}",
        checked.to_string_lossy().replace('\\', "/"),
        name
    ))
}

/// 相对路径取回绝对路径（用于返回给前端的仓库相对路径）。
fn to_relative(root: &Path, path: &Path) -> Result<String, String> {
    path.strip_prefix(root)
        .map_err(|_| "结果越出仓库范围".to_string())
        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
}

/// 新建笔记（空文件）。名称缺 `.md` 自动补；重名自动加序号，不覆盖已有笔记。
///
/// 返回新文件的仓库相对路径。
pub fn create_note(vault: String, folder: String, name: String) -> Result<String, String> {
    let root = vault_root(&vault)?;
    let clean = sanitize_new_name(&name)?;
    let filename = if clean.to_lowercase().ends_with(".md") {
        clean
    } else {
        format!("{clean}.md")
    };

    let full = resolve_new(&root, &join_relative(&folder, &filename)?)?;
    let parent = full.parent().ok_or_else(|| format!("非法路径: {filename}"))?;
    let leaf = full
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "名称含非法字符".to_string())?
        .to_string();

    let target = unique_path(parent, &leaf);
    let stored = crate::local_crypto::encode_for_vault(&root, b"")?;
    fs::write(&target, stored).map_err(|e| format!("新建笔记失败: {e}"))?;
    to_relative(&root, &target)
}

/// 新建文件夹。重名自动加序号。返回新建目录的仓库相对路径。
#[tauri::command(async)]
pub fn create_folder(vault: String, folder: String, name: String) -> Result<String, String> {
    let root = vault_root(&vault)?;
    let clean = sanitize_new_name(&name)?;
    if clean.to_lowercase().ends_with(".md") {
        return Err("文件夹名称不要以 .md 结尾".into());
    }

    let full = resolve_new(&root, &join_relative(&folder, &clean)?)?;
    let parent = full.parent().ok_or_else(|| format!("非法路径: {clean}"))?;
    let leaf = full
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "名称含非法字符".to_string())?
        .to_string();

    let target = unique_path(parent, &leaf);
    fs::create_dir(&target).map_err(|e| format!("新建文件夹失败: {e}"))?;
    to_relative(&root, &target)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    /// 新的仓库相对路径。
    pub path: String,
    /// 引用被改写的其他笔记（仓库相对路径）。
    pub updated: Vec<String>,
}

/// 把 wiki 语法里的目标名替换掉。
///
/// 只处理 `[[旧名]]` / `![[旧名]]` / `[[旧名|别名]]` / `[[旧名#小节]]` 这类写法——
/// wiki 语法是**按文件名解析**的，所以改名必须同步更新，否则引用会静默失效。
/// Markdown 的相对路径链接不动（那是路径，改名后本就该由用户自己决定怎么处理）。
fn replace_wiki_targets(content: &str, old_stem: &str, new_stem: &str) -> String {
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut index = 0usize;

    while index < content.len() {
        if content[index..].starts_with("[[") {
            if let Some(offset) = content[index + 2..].find("]]") {
                let end = index + 2 + offset;
                let inner = &content[index + 2..end];
                let (target, rest) = match inner.find(['|', '#']) {
                    Some(position) => (&inner[..position], &inner[position..]),
                    None => (inner, ""),
                };
                if target.trim().eq_ignore_ascii_case(old_stem) {
                    out.push_str(&content[cursor..index]);
                    out.push_str("[[");
                    out.push_str(new_stem);
                    out.push_str(rest);
                    out.push_str("]]");
                    cursor = end + 2;
                    index = end + 2;
                    continue;
                }
            }
        }
        // 按字符前进，保证 index 始终落在 UTF-8 边界上
        index += content[index..]
            .chars()
            .next()
            .map(|character| character.len_utf8())
            .unwrap_or(1);
    }

    out.push_str(&content[cursor..]);
    out
}

/// 扫描仓库内所有笔记，把指向 `old_name` 的 wiki 引用改成 `new_name`。
/// 返回被改动的笔记（仓库相对路径）。
fn update_wiki_references(
    root: &Path,
    old_name: &str,
    new_name: &str,
) -> Result<Vec<String>, String> {
    let old_stem = old_name.trim_end_matches(".md");
    let new_stem = new_name.trim_end_matches(".md");
    if old_stem == new_stem {
        return Ok(Vec::new());
    }

    let mut notes = Vec::new();
    walk_entries(root, root, &mut notes, 0, true);

    let mut updated = Vec::new();
    for note in notes {
        if note.is_dir || !note.name.to_lowercase().ends_with(".md") {
            continue;
        }
        let full = root.join(&note.path);
        // 0.40.28：本地加密仓库的笔记是 QNL1 密文——读前透明解密、写前加密
        let Ok(raw) = crate::local_crypto::read_plain_for_vault(root, &full) else {
            continue; // 读取失败/非法密文跳过，不影响改名本身
        };
        let Ok(content) = String::from_utf8(raw) else {
            continue; // 非 UTF-8 等异常文件跳过，不影响改名本身
        };
        let replaced = replace_wiki_targets(&content, old_stem, new_stem);
        if replaced != content {
            let stored = crate::local_crypto::encode_for_vault(root, replaced.as_bytes())?;
            fs::write(&full, stored)
                .map_err(|e| format!("更新引用失败（{}）: {e}", note.path))?;
            updated.push(note.path);
        }
    }
    Ok(updated)
}

/// 重命名文件或目录，并同步更新其他笔记里对它的 wiki 引用。
///
/// 只改名称、不支持移动位置（想移动就改父目录，属于另一件事）。目标已存在时报错，
/// 不覆盖、也不静默加序号——重命名是"改名"，名字被占用应当让用户知道。
/// 同名改位的重试版 `fs::rename`。
///
/// Windows 上 `ERROR_ACCESS_DENIED`(5) / `ERROR_SHARING_VIOLATION`(32) 的头号成因
/// 是目标（或其子孙文件）被别的进程短暂占用——杀软/索引器正在扫描、同步客户端正在
/// 读写。这类锁通常毫秒级释放，间隔重试几次就能过；Excel/WPS 那种长占用救不了，
/// 交给 [`rename_busy_error`] 说人话。只对占用类错误重试，目标已存在之类的
/// 确定性错误立即返回。
fn rename_with_retry(source: &Path, target: &Path) -> std::io::Result<()> {
    let mut last: Option<std::io::Error> = None;
    for attempt in 0..4 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        match fs::rename(source, target) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let code = e.raw_os_error().unwrap_or(0);
                if code != 5 && code != 32 && e.kind() != std::io::ErrorKind::PermissionDenied {
                    return Err(e);
                }
                last = Some(e);
            }
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("重命名失败")))
}

/// 把占用类 io 错误翻成人话（0.39.3 用户反馈「重命名失败: 拒绝访问 os error 5」
/// 看不懂）：文件夹里开着 Excel 表格、杀软正在扫描是最常见的两种成因。
fn rename_busy_error(action: &str, e: &std::io::Error) -> String {
    let code = e.raw_os_error().unwrap_or(0);
    if code == 5 || code == 32 || e.kind() == std::io::ErrorKind::PermissionDenied {
        format!(
            "{action}失败：目标可能被其他程序占用（比如 Excel/WPS 正开着里面的文件，或杀毒软件正在扫描），请关闭后重试（{e}）"
        )
    } else {
        format!("{action}失败: {e}")
    }
}

pub fn rename_entry(vault: String, path: String, new_name: String) -> Result<RenameResult, String> {
    let root = vault_root(&vault)?;
    let source = resolve_existing(&root, &path)?;

    let clean = sanitize_new_name(&new_name)?;
    if clean.contains('/') {
        return Err("重命名只能改名称，不能改所在位置".into());
    }

    let is_dir = source.is_dir();
    let old_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "原名称含非法字符".to_string())?
        .to_string();

    // 笔记缺 .md 自动补；其余文件（图片等附件）缺扩展名时补**原扩展名**——
    // 附件改名丢扩展名等于把文件用废，之前统一补 .md 的行为是个 bug
    let filename = if is_dir {
        clean
    } else if clean.to_lowercase().ends_with(".md") {
        clean
    } else {
        match source.extension().and_then(|value| value.to_str()) {
            Some(ext) if !ext.eq_ignore_ascii_case("md") => {
                let with_ext = format!("{clean}.{ext}");
                if clean.to_lowercase().ends_with(&ext.to_lowercase()) {
                    clean
                } else {
                    with_ext
                }
            }
            _ => format!("{clean}.md"),
        }
    };
    if filename == old_name {
        return Ok(RenameResult {
            path,
            updated: Vec::new(),
        });
    }

    let parent = source.parent().ok_or_else(|| "非法路径".to_string())?;
    let target = parent.join(&filename);
    if target.exists() {
        return Err(format!("「{filename}」已存在，请换个名字"));
    }

    rename_with_retry(&source, &target).map_err(|e| rename_busy_error("重命名", &e))?;

    // 笔记改名要同步引用；目录改名后里面的文件路径变了，但 wiki 引用按文件名解析，不受影响。
    // 附件（图片）的 wiki 嵌入 `![[图.png]]` 带扩展名，同样按文件名匹配更新。
    let updated = if !is_dir {
        update_wiki_references(&root, &old_name, &filename).unwrap_or_default()
    } else {
        Vec::new()
    };

    Ok(RenameResult {
        path: to_relative(&root, &target)?,
        updated,
    })
}

/// 删除文件或目录：移进仓库内的 `.trash/`，**不是直接 unlink**。
///
/// 误删笔记是不可逆的损失，先保证能找回来是底线。`.trash` 是隐藏目录，不会出现在
/// 文件树与 wiki 索引里（枚举时跳过点开头的路径）。
/// （Obsidian 允许改为"移到系统回收站"，那需要额外的平台 API，暂未提供。）
#[tauri::command(async)]
pub fn delete_entry(vault: String, path: String) -> Result<String, String> {
    let root = vault_root(&vault)?;
    let source = resolve_existing(&root, &path)?;

    if source == root {
        return Err("不能删除仓库根目录".into());
    }

    let trash = root.join(".trash");
    fs::create_dir_all(&trash).map_err(|e| format!("创建回收目录失败: {e}"))?;

    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "名称含非法字符".to_string())?
        .to_string();
    let target = unique_path(&trash, &name);

    rename_with_retry(&source, &target).map_err(|e| rename_busy_error("删除", &e))?;
    to_relative(&root, &target)
}

/// 写入一个附件（图片等二进制文件），返回实际写入的**仓库相对路径**。
///
/// 文件名冲突时自动加序号，不覆盖已有文件——粘贴附件属"新增"，静默覆盖用户文件
/// 是不可接受的。
pub fn write_attachment(
    vault: String,
    folder: String,
    filename: String,
    data_base64: String,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let root = vault_root(&vault)?;
    let bytes = STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("附件数据解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("附件内容为空".into());
    }
    // 上限 64MB：足够放截图与照片，同时挡住误操作
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(format!("附件过大（{} 字节）", bytes.len()));
    }

    let name = sanitize_attachment_name(&filename)?;
    let folder_rel = folder.trim().trim_matches('/').to_string();
    let rel = if folder_rel.is_empty() {
        name.clone()
    } else {
        // folder 走与笔记相同的路径校验（拒绝隐藏目录与越界）
        let checked = validate_rel(&folder_rel)?;
        format!("{}/{}", checked.to_string_lossy().replace('\\', "/"), name)
    };

    let full = resolve_new(&root, &rel)?;
    let parent = full.parent().ok_or_else(|| format!("非法路径: {rel}"))?;
    let target = unique_path(parent, &name);

    // 原子写：先写临时文件再改名。直接写目标文件的话，文件监听会在"已创建、
    // 内容还没落盘"的窗口里触发事件，同步引擎立刻去读就会拿到半个文件甚至
    // 撞上"文件不存在"（实测踩过：粘贴文件后立刻弹出读取失败的横幅）。
    // 临时文件用 .qntmp 扩展名：同步范围只认 .md，监听事件也只会是"创建"一个
    // 无关文件，重命名之后读到的必然是完整内容。
    let temp = target.with_extension("qntmp");
    // 0.40.28 本地加密：附件明文加密成 QNL1 后再落盘（大小上限仍按明文算）
    let stored = crate::local_crypto::encode_for_vault(&root, &bytes)?;
    fs::write(&temp, &stored).map_err(|e| format!("写入附件失败: {e}"))?;
    if let Err(e) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(format!("写入附件失败: {e}"));
    }

    let relative = target
        .strip_prefix(&root)
        .map_err(|_| "写入结果越出仓库范围".to_string())?
        .to_string_lossy()
        .replace('\\', "/");
    Ok(relative)
}

/// 列出仓库内的目录与文件（不含隐藏路径）。
///
/// 前端用一份数据同时做三件事：渲染文件树（**含空目录**）、建立 wiki 语法的
/// 「文件名 → 相对路径」索引、统计笔记数量。因此目录与非 `.md` 文件都要返回。
#[tauri::command(async)]
pub fn list_entries(
    vault: String,
    include_quicknote: Option<bool>,
) -> Result<Vec<EntryMeta>, String> {
    let root = vault_root(&vault)?;
    let mut out = Vec::new();
    walk_entries(
        &root,
        &root,
        &mut out,
        0,
        include_quicknote.unwrap_or(false),
    );
    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    Ok(out)
}

fn read_note_at(root: &Path, path: &str) -> Result<NoteContent, String> {
    let full = resolve_existing(root, path)?;
    // 0.40.28 本地加密：QNL1 密文先解密（锁定中的加密仓库会挂起等待解锁）
    let bytes = crate::local_crypto::read_plain_for_vault(root, &full)?;
    let meta = fs::metadata(&full).map_err(|e| format!("读取元信息失败: {e}"))?;

    let has_bom = bytes.starts_with(UTF8_BOM);
    let body = if has_bom { &bytes[UTF8_BOM.len()..] } else { &bytes[..] };

    // 严格 UTF-8 优先。失败时分流（0.39 用户反馈「预览日志文件报错 文件不是合法
    // UTF-8（偏移 0）」：Windows 工具写的 .log 常是 GBK/UTF-16）：
    // - Markdown 保持严格——笔记要字节级往返，静默转码等于改写内容；
    // - 其它文本（log/txt/jsonl…）兼容解码：UTF-16 BOM → UTF-16，否则按 GBK
    //   （中文 Windows 日志最常见），解不干净的字节替换成 U+FFFD，宁可显示出来。
    //   保存时会写回 UTF-8（见 write_note）——对日志这类「看为主」的文件可接受。
    let is_markdown = {
        let lower = path.to_lowercase();
        lower.ends_with(".md") || lower.ends_with(".markdown")
    };
    let content = match std::str::from_utf8(body) {
        Ok(value) => value.to_string(),
        Err(e) if is_markdown => {
            return Err(format!("文件不是合法 UTF-8（偏移 {}）", e.valid_up_to()));
        }
        Err(_) => decode_legacy_text(body),
    };

    let (line_ending, mixed) = detect_line_ending(&content);

    Ok(NoteContent {
        path: path.to_string(),
        sync_sha256: sync_hash(&content),
        content,
        sha256: sha256_hex(&bytes),
        line_ending: line_ending.to_string(),
        mixed_line_endings: mixed,
        has_bom,
        // 0.40.28：大小一律按明文口径（状态栏/外部改动判定与加密前保持一致）
        size: bytes.len() as u64,
        modified: mtime_ms(&meta),
    })
}

/// 非 UTF-8 文本的兼容解码：UTF-16 BOM → UTF-16，否则按 GBK（encoding_rs 的
/// decode 带 BOM 嗅探，这里手动判过 BOM，直接用 without_bom_handling 走指定编码）。
fn decode_legacy_text(body: &[u8]) -> String {
    if body.starts_with(&[0xFF, 0xFE]) {
        let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(body);
        return cow.into_owned();
    }
    if body.starts_with(&[0xFE, 0xFF]) {
        let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(body);
        return cow.into_owned();
    }
    let (cow, _) = encoding_rs::GBK.decode_without_bom_handling(body);
    cow.into_owned()
}

pub fn read_note(vault: String, path: String) -> Result<NoteContent, String> {
    let root = vault_root(&vault)?;
    read_note_at(&root, &path)
}

/// 提取 docx 正文（0.39.47 用户需求「agent 要支持阅读 pdf/word」）。
/// 纯文本结构（段落/表格行），不保留样式；路径必须是仓库内文件。
pub fn read_docx_text(vault: String, path: String) -> Result<String, String> {
    let root = vault_root(&vault)?;
    let full = resolve_existing(&root, &path)?;
    let bytes = crate::local_crypto::read_plain_for_vault(&root, &full)
        .map_err(|e| format!("读取文件失败: {e}"))?;
    crate::docx::extract_docx_text(&bytes)
}

/// 读取一个**可能不存在**的文件：不存在时返回 `None`，而不是报错。
///
/// 库内配置 `quick-daily-note.json` 属于可有可无的文件——用户可能从没用过
/// Obsidian 插件，也可能是第一次用 Quick Note。用 `read_note` 会让"配置不存在"
/// 走报错路径，与"读盘失败"混成同一件事，前端就没法区分"没有配置"（按默认值走、
/// 首次修改时创建）和"配置读不出来"（应当提示用户）。
pub fn read_note_optional(vault: String, path: String) -> Result<Option<NoteContent>, String> {
    let root = vault_root(&vault)?;
    let full = root.join(validate_rel(&path)?);
    if !full.is_file() {
        return Ok(None);
    }
    read_note_at(&root, &path).map(Some)
}

/// 云端仓库落地（0.32.2 用户需求）：确保一个**任意绝对路径**的目录存在
/// （不存在则连同父目录一起创建）。返回目录内的直接子项数——落地到非空目录
/// 会把本地内容与云端混起来（首轮同步会把本地已有文件全部推上云端），前端
/// 拿到 >0 就拦下让用户换空目录。
#[tauri::command]
pub fn ensure_directory(dir: String) -> Result<usize, String> {
    let path = PathBuf::from(&dir);
    if !path.is_dir() {
        fs::create_dir_all(&path).map_err(|e| format!("创建目录失败: {e}"))?;
        return Ok(0);
    }
    let count = fs::read_dir(&path).map_err(|e| format!("读取目录失败: {e}"))?.count();
    Ok(count)
}

/// 壁纸轮换（0.32 用户需求）：列出一个**任意**目录（不在仓库里也行）下的图片/// 文件，返回绝对路径。只列直接子文件（不递归——壁纸目录平铺一层是常态，递归
/// 会把缩略图缓存之类的东西也卷进来），按完整路径排序保证「顺序轮换」可预期。
/// 扩展名白名单与浏览器可解码的静态图片格式对齐。
#[tauri::command(async)]
pub fn list_dir_images(dir: String) -> Result<Vec<String>, String> {
    let root = PathBuf::from(&dir);
    if !root.is_dir() {
        return Err(format!("目录不存在: {dir}"));
    }
    const IMAGE_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];
    let mut out = Vec::new();
    let entries = fs::read_dir(&root).map_err(|e| format!("读取目录失败: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if IMAGE_EXTS.contains(&ext.to_lowercase().as_str()) {
            out.push(path.to_string_lossy().to_string());
        }
    }
    out.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    Ok(out)
}

/// 全文搜索的一个命中。Debug 供测试断言打印。
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    /// 命中行（0 基），供前端打开后直接跳转。
    pub line: usize,
    /// 命中行文本（超长行截断，避免撑爆结果列表）。
    pub text: String,
}

/// 字段名变体（0.23 用户反馈；与 src/lib/searchVariants.ts 的 `fieldVariants`
/// 互为镜像，两边改动必须同步）：搜一个字段时它可能以 camelCase（属性名）或
/// snake_case（表字段）出现。返回"或"匹配的字面集合：
/// - 含 `_`：补无分隔形态（user_name → username，小写化后与 userName 同形）；
/// - 有驼峰边界（必须在**原始大小写**上判断，小写化后边界就丢了）：补 snake
///   形态（userName / UserName → user_name）。
fn field_variants(term: &str) -> Vec<String> {
    let mut out = vec![term.to_string()];
    if term.contains('_') {
        out.push(term.replace('_', ""));
    } else {
        let mut snake = String::with_capacity(term.len() + 4);
        let chars: Vec<char> = term.chars().collect();
        for (index, &char) in chars.iter().enumerate() {
            if char.is_ascii_uppercase() {
                let prev = chars.get(index.wrapping_sub(1)).copied();
                if prev.is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit()) {
                    snake.push('_');
                }
                snake.push(char.to_ascii_lowercase());
            } else {
                snake.push(char);
            }
        }
        if snake != term {
            out.push(snake);
        }
    }
    out
}

/// 按文件聚合的全文搜索结果（0.34.2 用户反馈：一个文件在结果里只出现一次，
/// 完整命中数带出去，进笔记后用文件内搜索看所有命中）。
#[derive(Serialize, Debug)]
pub struct SearchFileHit {
    pub path: String,
    /// 该文件的命中行总数（完整统计，不受样本截断影响）。
    pub count: usize,
    /// 命中行样本（0 基行号 + 截断文本），供结果列表预览与点击跳转。
    pub samples: Vec<SearchHit>,
}

/// 大小写不敏感的全文搜索（多关键词 AND，空格分隔；每个关键词按 [`field_variants`]
/// 的变体"或"匹配），结果**按文件聚合**。
///
/// 遍历仓库内全部 `.md`（跳过点开头的隐藏路径）：统计每个文件的完整命中行数，
/// 样本最多记 [`SAMPLES_PER_FILE`] 条（0.32 用户反馈"搜不到表格中的内容"：表格
/// 行与普通行一样参与匹配）。**不再在命中总量到限后提前收工**——0.34.2 用户
/// 反馈「搜索内容并没有搜全」，根因就是旧版在 `hits.len() >= limit` 时 break，
/// 按文件序排在后面的笔记根本没被扫到；现在每篇必扫，只有结果文件数受
/// `file_limit` 约束（超出部分前端标「共 y 个文件」）。个人库的量级（数百篇）
/// 在 Rust 侧全量扫描是毫秒级的，刻意不做倒排索引。
pub fn search_vault(
    vault: String,
    query: String,
    file_limit: usize,
) -> Result<Vec<SearchFileHit>, String> {
    /// 结果里每文件最多带的命中行样本数：预览与跳转用，完整数在 count 里。
    const SAMPLES_PER_FILE: usize = 3;
    let root = vault_root(&vault)?;
    // 变体在**原始大小写**上生成（驼峰边界依赖大写字母），再统一小写参与子串匹配
    let term_groups: Vec<Vec<String>> = query
        .split_whitespace()
        .map(|raw| {
            let mut seen: Vec<String> = Vec::new();
            for variant in field_variants(raw) {
                let lowered = variant.to_lowercase();
                if !seen.contains(&lowered) {
                    seen.push(lowered);
                }
            }
            seen
        })
        .collect();
    // 空查询与「全是空白」都不产生结果，前端把它当作"清空搜索"。
    if term_groups.is_empty() {
        return Ok(Vec::new());
    }
    let file_limit = file_limit.clamp(1, 500);

    /** 一行的全部关键词是否都按变体命中。 */
    fn line_matches(line_lower: &str, term_groups: &[Vec<String>]) -> bool {
        term_groups
            .iter()
            .all(|variants| variants.iter().any(|variant| line_lower.contains(variant)))
    }

    let mut entries = Vec::new();
    walk_entries(&root, &root, &mut entries, 0, true);

    let mut files = Vec::new();
    for entry in entries {
        if entry.is_dir || !entry.name.to_lowercase().ends_with(".md") {
            continue;
        }
        let Ok(bytes) = crate::local_crypto::read_plain_for_vault(&root, &root.join(&entry.path)) else {
            continue;
        };
        let body = if bytes.starts_with(UTF8_BOM) {
            &bytes[UTF8_BOM.len()..]
        } else {
            &bytes[..]
        };
        let Ok(content) = std::str::from_utf8(body) else {
            continue;
        };
        // 先对全文（一次小写化）做快速预筛，再逐行统计——不含关键词的文件
        // 不进逐行循环，全库扫描的大头在这里省掉
        let lowered = content.to_lowercase();
        if !line_matches(&lowered, &term_groups) {
            continue;
        }
        let mut count = 0usize;
        let mut samples: Vec<SearchHit> = Vec::new();
        for (line_index, line) in content.lines().enumerate() {
            let line_lower = line.to_lowercase();
            if line_matches(&line_lower, &term_groups) {
                count += 1;
                if samples.len() < SAMPLES_PER_FILE {
                    let text: String = if line.chars().count() > 160 {
                        let truncated: String = line.chars().take(160).collect();
                        format!("{truncated}…")
                    } else {
                        line.to_string()
                    };
                    samples.push(SearchHit {
                        path: entry.path.clone(),
                        line: line_index,
                        text,
                    });
                }
            }
        }
        if count > 0 {
            files.push(SearchFileHit {
                path: entry.path.clone(),
                count,
                samples,
            });
            if files.len() >= file_limit {
                break;
            }
        }
    }
    Ok(files)
}

pub fn write_note(
    vault: String,
    path: String,
    content: String,
    has_bom: bool,
) -> Result<WriteResult, String> {
    let root = vault_root(&vault)?;
    let full = resolve_new(&root, &path)?;

    let mut bytes = Vec::with_capacity(content.len() + UTF8_BOM.len());
    if has_bom {
        bytes.extend_from_slice(UTF8_BOM);
    }
    bytes.extend_from_slice(content.as_bytes());

    // 内容一致则不落盘：避免无谓地更新 mtime，触发同步与文件监听的连锁反应。
    // 0.40.28 本地加密：比较的是明文（密文每次随机 IV 都不同，不能比磁盘字节）。
    if let Ok(existing) = crate::local_crypto::read_plain_for_vault(&root, &full) {
        if existing == bytes {
            return Ok(WriteResult {
                sha256: sha256_hex(&bytes),
                bytes: bytes.len(),
                changed: false,
            });
        }
    }

    // 原子写：先写临时文件再改名。直接覆盖的话，并发读者（Obsidian、同步进程、
    // 验收脚本）可能读到半截 JSON/Markdown。
    let stored = crate::local_crypto::encode_for_vault(&root, &bytes)?;
    let temp = full.with_extension("qntmp");
    fs::write(&temp, &stored).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&temp, &full).map_err(|e| format!("替换文件失败: {e}"))?;

    Ok(WriteResult {
        sha256: sha256_hex(&bytes),
        bytes: bytes.len(),
        changed: true,
    })
}

/// 同步扫描的一个文件。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFileMeta {
    pub path: String,
    /// 同步口径的哈希，见 [`sync_hash`]。
    pub sync_sha256: String,
    pub has_bom: bool,
    pub size: u64,
    pub modified: u64,
}

/// 扫描到了但**不能同步**的文件。必须如实报告：静默跳过在界面上就是"这篇永远不同步"。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSkip {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncScanResult {
    pub files: Vec<SyncFileMeta>,
    pub skipped: Vec<SyncSkip>,
}

/// 是否在同步范围内。
///
/// 与插件 `inScope` 逐条对齐，其中两条是**刻意**的：
///
/// - `.md` 后缀**区分大小写**：服务端的扩展名白名单是 `path.endsWith(".md")`，
///   `笔记.MD` 推上去会让整批 400 被拒。少同步一个文件，好过让整批推送失败。
/// - 点开头的路径段跳过（`walk_entries` 已经做了），`.obsidian`、`.trash` 不会出去。
fn in_sync_scope(path: &str, scope: &str, folder: &str) -> bool {
    if !path.ends_with(".md") {
        return false;
    }
    // folder 归一化与前缀判定与附件通道共用一份（避免两处漂移）
    in_attachment_scope(path, scope, folder)
}

/// 扫描同步范围内的笔记，返回每个文件的同步哈希（**不返回内容**——内容只在真要推送时读）。
///
/// 一次调用把"哪些文件与上次同步不一样"的原料全部取回，避免前端为每个文件来回一次
/// IPC；读盘与哈希都在这里做完，渲染进程只拿到一张小表。
///
/// 不是合法 UTF-8 的文件**跳过并报告**，不当成错误：Obsidian 读这种文件会把非法字节
/// 替换成 U+FFFD 再推上去，等于把文件改坏；我们宁可不同步它，也不制造这个改写。
#[tauri::command]
pub async fn sync_scan(
    vault: String,
    scope: String,
    folder: String,
) -> Result<SyncScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = vault_root(&vault)?;
        let mut entries = Vec::new();
        walk_entries(&root, &root, &mut entries, 0, true);

        let mut files = Vec::new();
        let mut skipped = Vec::new();
        for entry in entries {
            if entry.is_dir || !in_sync_scope(&entry.path, &scope, &folder) {
                continue;
            }
            let full = root.join(&entry.path);
            // 0.40.28 本地加密：先解密再按明文算同步哈希（与加密前的哈希表口径一致）
            let bytes = match crate::local_crypto::read_plain_for_vault(&root, &full) {
                Ok(value) => value,
                Err(e) => {
                    skipped.push(SyncSkip {
                        path: entry.path,
                        reason: format!("读取失败: {e}"),
                    });
                    continue;
                }
            };
            let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(&bytes);
            let content = match std::str::from_utf8(body) {
                Ok(value) => value,
                Err(e) => {
                    skipped.push(SyncSkip {
                        path: entry.path,
                        reason: format!("不是合法 UTF-8（偏移 {}）", e.valid_up_to()),
                    });
                    continue;
                }
            };
            files.push(SyncFileMeta {
                path: entry.path,
                sync_sha256: sync_hash(content),
                has_bom: bytes.starts_with(UTF8_BOM),
                size: bytes.len() as u64,
                modified: entry.modified,
            });
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        skipped.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(SyncScanResult { files, skipped })
    })
    .await
    .map_err(|e| format!("扫描线程失败: {e}"))?
}

/// 把一组**绝对路径**放入系统剪贴板（资源管理器语义的"复制文件"）。
///
/// 之后在资源管理器里 Ctrl+V 就是粘贴这些文件/文件夹。走 PowerShell 的
/// Set-Clipboard：Windows 内置、支持文件与目录，免去引入剪贴板依赖。
#[tauri::command]
pub fn copy_paths_to_clipboard(paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Err("没有可复制的路径".into());
    }
    let list = paths
        .iter()
        .map(|p| format!("'{}'", p.replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(",");
    let script = format!("Set-Clipboard -LiteralPath @({list}) | Out-Null");
    let mut command = std::process::Command::new("powershell");
    command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    // CREATE_NO_WINDOW：别让控制台窗口在写剪贴板时闪一下（0.23 用户反馈同源）
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = command
        .output()
        .map_err(|e| format!("启动 PowerShell 失败: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "写入剪贴板失败: {}",
            String::from_utf8_lossy(&output.stderr)
        ))
    }
}

/// 复制仓库内的文件或目录到目标目录（重名自动加序号，不覆盖）。
/// 返回新的仓库相对路径。目录会整棵递归复制。
#[tauri::command(async)]
pub fn copy_entry(vault: String, path: String, dest_dir: String) -> Result<String, String> {
    let root = vault_root(&vault)?;
    let source = resolve_existing(&root, &path)?;
    let dest_root = if dest_dir.trim().is_empty() {
        root.clone()
    } else {
        root.join(validate_rel(&dest_dir)?)
    };
    if !dest_root.is_dir() {
        return Err(format!("目标目录不存在: {dest_dir}"));
    }
    // 目录不能复制进它自己（或自己的子目录）里
    if source.is_dir() && dest_root.starts_with(&source) {
        return Err("目标目录在源目录内部，不能复制".into());
    }
    let filename = source
        .file_name()
        .ok_or_else(|| "源路径没有文件名".to_string())?
        .to_string_lossy()
        .to_string();
    let target = unique_path(&dest_root, &filename);
    if source.is_dir() {
        crate::data_dir::copy_dir_all(&source, &target)
            .map_err(|e| format!("复制目录失败: {e}"))?;
    } else {
        fs::copy(&source, &target).map_err(|e| format!("复制文件失败: {e}"))?;
    }
    to_relative(&root, &target)
}

/// 移动仓库内的文件或目录到目标目录（拖拽"剪切"的落点）。
/// 同卷 `fs::rename`，瞬时完成；重名自动加序号，不覆盖。返回新的仓库相对路径。
#[tauri::command(async)]
pub fn move_entry(vault: String, path: String, dest_dir: String) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("不能移动仓库根目录".into());
    }
    let root = vault_root(&vault)?;
    let source = resolve_existing(&root, &path)?;
    let dest_root = if dest_dir.trim().is_empty() {
        root.clone()
    } else {
        root.join(validate_rel(&dest_dir)?)
    };
    if !dest_root.is_dir() {
        return Err(format!("目标目录不存在: {dest_dir}"));
    }
    // 目录不能移动进它自己（或自己的子目录）里
    if source.is_dir() && dest_root.starts_with(&source) {
        return Err("目标目录在源目录内部，不能移动".into());
    }
    if source.parent() == Some(dest_root.as_path()) {
        return Err("目标目录就是它现在所在的位置".into());
    }
    let filename = source
        .file_name()
        .ok_or_else(|| "源路径没有文件名".to_string())?
        .to_string_lossy()
        .to_string();
    let target = unique_path(&dest_root, &filename);
    rename_with_retry(&source, &target).map_err(|e| rename_busy_error("移动", &e))?;
    to_relative(&root, &target)
}

/// 读取系统剪贴板里的**文件/目录列表**（资源管理器"复制文件"的语义）。
///
/// 走 PowerShell 的 `Get-Clipboard -Format FileDropList`，与
/// `copy_paths_to_clipboard`（Set-Clipboard）同一套思路：不引入剪贴板依赖。
/// 剪贴板里是文本/图片（没有文件列表）时返回空数组——调用方据此决定是否
/// 回落到应用内剪贴板的粘贴。
#[tauri::command(async)]
pub fn read_clipboard_file_paths() -> Result<Vec<String>, String> {
    // 先把控制台输出编码设成 UTF-8：默认按系统 OEM 代码页（中文系统是 GBK），
    // 带中文的路径会变乱码
    let script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; \
                  $ErrorActionPreference='SilentlyContinue'; \
                  $fl = Get-Clipboard -Format FileDropList; \
                  if ($fl) { $fl | ForEach-Object { $_.FullName } }";
    let output = {
        let mut command = std::process::Command::new("powershell");
        command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command
            .output()
            .map_err(|e| format!("启动 PowerShell 失败: {e}"))?
    };
    if !output.status.success() {
        return Err(format!(
            "读取剪贴板失败: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

/// 外部文件拷入仓库的结果：成功的落点与失败的名字分开报，部分成功也要反馈清楚。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyExternalResult {
    pub copied: Vec<String>,
    pub failed: Vec<String>,
}

/// 把剪贴板（或任意来源）的**绝对路径**文件/目录复制进仓库的目标目录。
/// 重名自动加序号，不覆盖；单个源失败不拦着其余的，失败清单随结果返回。
pub fn copy_external_into_vault(
    vault: String,
    sources: Vec<String>,
    dest_dir: String,
) -> Result<CopyExternalResult, String> {
    let root = vault_root(&vault)?;
    let dest_root = if dest_dir.trim().is_empty() {
        root.clone()
    } else {
        root.join(validate_rel(&dest_dir)?)
    };
    if !dest_root.is_dir() {
        return Err(format!("目标目录不存在: {dest_dir}"));
    }
    let mut result = CopyExternalResult {
        copied: Vec::new(),
        failed: Vec::new(),
    };
    for source in sources {
        let source_path = PathBuf::from(&source);
        let filename = match source_path.file_name() {
            Some(name) => name.to_string_lossy().to_string(),
            None => {
                result.failed.push(source);
                continue;
            }
        };
        if !source_path.exists() {
            result.failed.push(source);
            continue;
        }
        let target = unique_path(&dest_root, &filename);
        let copied = if source_path.is_dir() {
            crate::data_dir::copy_dir_all(&source_path, &target)
                .map_err(|e| format!("复制目录失败: {e}"))
        } else {
            fs::copy(&source_path, &target).map(|_| ()).map_err(|e| format!("复制文件失败: {e}"))
        };
        // 0.40.28 本地加密：外部拷入的是明文，加密仓库下落盘前就地加密
        let copied = copied.and_then(|_| crate::local_crypto::encrypt_copied_path(&root, &target));
        match copied.and_then(|_| to_relative(&root, &target)) {
            Ok(rel) => result.copied.push(rel),
            Err(_) => result.failed.push(source),
        }
    }
    Ok(result)
}

/// 读取一个附件（二进制）供同步上传。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryContent {
    pub path: String,
    /// 原始字节的 base64（附件不走文本，也不做任何编码转换）。
    pub base64: String,
    /// 原始字节的 SHA-256。与同步服务端的哈希口径一致（都是对文件字节）。
    pub sha256: String,
    pub size: u64,
    pub modified: u64,
}

/// 读取附件的原始字节。**不做任何规范化**——图片被改写一个字节，云端就多一份新版本。
pub fn read_binary(vault: String, path: String) -> Result<BinaryContent, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let root = vault_root(&vault)?;
    let full = resolve_existing(&root, &path)?;
    let bytes = crate::local_crypto::read_plain_for_vault(&root, &full)
        .map_err(|e| format!("读取附件失败: {e}"))?;
    let meta = fs::metadata(&full).map_err(|e| format!("读取元信息失败: {e}"))?;
    Ok(BinaryContent {
        path,
        base64: STANDARD.encode(&bytes),
        sha256: sha256_hex(&bytes),
        size: bytes.len() as u64,
        modified: mtime_ms(&meta),
    })
}

/// 写入结果：实际写出的字节数与哈希。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryWriteResult {
    pub path: String,
    pub sha256: String,
    pub bytes: usize,
}

/// 把附件写到**指定路径**（同步用），返回实际写入的哈希。
///
/// 与 `write_attachment` 的区别是**不自动加序号**：那个是"粘贴新附件"，重名必须让路、
/// 绝不覆盖用户文件；这个是"把云端那份原样落回来"，路径由服务端指定，写偏了下一轮扫描
/// 就会把它当成另一个附件重复上传。所以这里允许覆盖，且逐级创建父目录。
pub fn write_binary(vault: String, path: String, data_base64: String) -> Result<BinaryWriteResult, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let root = vault_root(&vault)?;
    let bytes = STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("附件数据解码失败: {e}"))?;
    // 与服务端同一条上限（0.39.26 起 200MB），本地再挡一道，省一次注定被 413 拒
    // 绝的请求。留了点余量。
    if bytes.len() > 220 * 1024 * 1024 {
        return Err(format!("附件过大（{} 字节）", bytes.len()));
    }

    let full = resolve_new(&root, &path)?;
    let stored = crate::local_crypto::encode_for_vault(&root, &bytes)?;
    fs::write(&full, &stored).map_err(|e| format!("写入附件失败: {e}"))?;

    Ok(BinaryWriteResult {
        path: to_relative(&root, &full)?,
        sha256: sha256_hex(&bytes),
        bytes: bytes.len(),
    })
}

// ---------------------------------------------------------------- 附件引用扫描

/// 库内路径是否走附件（字节）通道：非 .md（区分大小写）即附件（M8 全类型同步）。
///
/// - `.md` 后缀区分大小写，与正文白名单同一口径：`笔记.MD` 两边都不收，避免歧义；
/// - 待办快照是**虚拟文件**（不落盘、走正文 JSON 通道），盘上残留的同名文件不参与，
///   否则同一路径会同时走两条通道（文本推送 + 字节上传），内容互相覆盖；
/// - 点开头的路径段排除（walk_entries 已滤，这里是双保险，供其他调用方复用）。
fn is_attachment_path(path: &str) -> bool {
    if path.ends_with(".md") {
        return false;
    }
    if path == "daily-sync-todos.json" || path == ".quicknote/daily-sync-todos.json" {
        // TODO_SYNC_PATH，与 src/lib/todos.ts 的常量一致（两处必须同步改）
        return false;
    }
    if path == "quick-daily-note.json" || path == ".quicknote/quick-daily-note.json" {
        // 库内配置（0.39.3 用户反馈「更新后设置项被重置」）：多端各自读写的共享
        // 配置不能整文件双向同步——旧副本会把其他端的新设置覆盖掉，且可能含插件
        // 凭据。与 src/lib/sync.ts 的 isAttachmentPath 同口径（两处必须同步改）。
        // 0.39.53 配置迁到 .quicknote/ 后新路径同样排除。
        return false;
    }
    // 0.39.53：只放行第一段 `.quicknote`；其他点开头路径仍排除（walk 已滤，
    // 这里是双保险，供其他调用方复用）。
    let mut segments = path.split('/');
    if let Some(first) = segments.next() {
        if first.starts_with('.') && first != QUICKNOTE_DIR {
            return false;
        }
    }
    !segments.any(|segment| segment.starts_with('.'))
}

/// 附件通道的范围判定：与 in_sync_scope 同一套 folder 归一化与前缀逻辑，但不限 .md
/// （M8 全类型同步：范围内的一切非 .md 文件都走字节通道）。
fn in_attachment_scope(path: &str, scope: &str, folder: &str) -> bool {
    if scope != "folder" {
        return true;
    }
    let folder = folder
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if folder.is_empty() {
        return true;
    }
    path.starts_with(&format!("{folder}/"))
}

/// 取路径的文件名部分。
fn basename_of(path: &str) -> &str {
    match path.rfind('/') {
        Some(index) => &path[index + 1..],
        None => path,
    }
}

/// 解码 `%XX`（markdown 链接里的中文/空格会写成这个形式）。
///
/// 非法序列**原样保留**而不是报错：一段坏链接不该让整轮扫描失败。
/// `+` 不当作空格——URL 路径里它是字面量（与服务端 `URLEncoder` 后的 `%20` 约定一致）。
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 去掉行内的代码片段（反引号包裹的部分）。
///
/// 笔记里讲用法的示例文本（```![[图.png]]```）不该被当成真引用，否则每轮同步都会为
/// 一张根本不存在的图发一次请求。判定办法：把成对的反引号之间的内容丢掉。
fn strip_inline_code(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find('`') {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let ticks = after.chars().take_while(|c| *c == '`').count();
        let marker: String = std::iter::repeat('`').take(ticks).collect();
        let body_start = ticks;
        match after[body_start..].find(&marker) {
            Some(end) => {
                out.push(' ');
                rest = &after[body_start + end + ticks..];
            }
            None => {
                // 没有闭合：按普通文本处理（与 markdown 的宽容行为一致）
                out.push_str(after);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// 从一行文本里收集附件引用的文件名（wiki 与 markdown 两种写法）。
fn collect_names_from_line(line: &str, out: &mut Vec<String>) {
    let text = strip_inline_code(line);
    let bytes = text.as_bytes();
    let mut index = 0;

    while index + 3 < bytes.len() {
        // `![[名字]]` / `![[名字|宽度]]`
        if bytes[index] == b'!' && bytes[index + 1] == b'[' && bytes[index + 2] == b'[' {
            let start = index + 3;
            if let Some(offset) = text[start..].find("]]") {
                let inner = &text[start..start + offset];
                let target = match inner.find('|') {
                    Some(pipe) => &inner[..pipe],
                    None => inner,
                };
                let name = basename_of(target.trim());
                if !name.is_empty() {
                    out.push(name.to_string());
                }
                index = start + offset + 2;
                continue;
            }
        }
        // `![](路径/名字.png)`，跳过外链
        if bytes[index] == b'!' && bytes[index + 1] == b'[' {
            if let Some(close) = text[index + 2..].find(']') {
                let after = index + 2 + close + 1;
                if after < bytes.len() && bytes[after] == b'(' {
                    let target_start = after + 1;
                    let rest = &text[target_start..];
                    let end = rest
                        .find(|c: char| c == ')' || c.is_whitespace())
                        .unwrap_or(rest.len());
                    let raw = &rest[..end];
                    // 外链（http:、data: 等）不碰
                    let is_external = raw
                        .find(':')
                        .map(|colon| {
                            colon > 0
                                && raw[..colon].chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
                                && raw[..colon]
                                    .chars()
                                    .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '.' || c == '-')
                        })
                        .unwrap_or(false);
                    if !is_external && !raw.is_empty() {
                        let decoded = percent_decode(raw);
                        let name = basename_of(&decoded);
                        if !name.is_empty() {
                            out.push(name.to_string());
                        }
                    }
                    index = target_start + end;
                    continue;
                }
            }
        }
        index += 1;
    }
}

/// 从一篇笔记的正文里提取所有附件引用的文件名（跳过围栏代码块与行内代码）。
fn extract_attachment_names(content: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut fence: Option<char> = None;
    for line in content.split('\n') {
        let trimmed = line.trim_start();
        let fence_char = if trimmed.starts_with("```") {
            Some('`')
        } else if trimmed.starts_with("~~~") {
            Some('~')
        } else {
            None
        };
        if let Some(marker) = fence_char {
            // 只用同一种字符的围栏才能闭合（与 markdown 一致）
            if fence.is_none() {
                fence = Some(marker);
            } else if fence == Some(marker) {
                fence = None;
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        collect_names_from_line(line, &mut names);
    }
    names
}

/// 被范围内笔记引用到的附件。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencedAttachment {
    /// 解析出的库内路径（本地确实存在这个文件）。
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: u64,
}

/// 被引用、但本地没有这个文件：只能带着文件名去云端问。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingAttachment {
    pub name: String,
    /// 引用它的笔记路径。服务端解析同名文件时优先看这个目录（与 Obsidian 一致）。
    pub from: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentScanResult {
    /// 被引用且本地存在的附件（**已解析出路径**，与 Obsidian 的 resolvedLinks 等价）。
    pub referenced: Vec<ReferencedAttachment>,
    /// 被引用但本地没有的（等价于 Obsidian 的 unresolvedLinks）。
    pub missing: Vec<MissingAttachment>,
}

/// 在候选路径里挑一个：**同目录优先 → 最短路径 → 字典序**。
///
/// 这套顺序必须与**服务端**（`AttachmentService.resolveByName`）一致。不一致的后果不是
/// 显示问题：按名字取回的文件会落到另一个路径上，而下一轮扫描会把它当成另一个附件
/// 重复上传，云端就多出一份。
fn resolve_by_name(candidates: &[String], name: &str, from: &str) -> Option<String> {
    let lower = name.to_lowercase();
    let matching: Vec<&String> = candidates
        .iter()
        .filter(|path| basename_of(path).to_lowercase() == lower)
        .collect();
    if matching.is_empty() {
        return None;
    }
    // 同目录优先
    if let Some(slash) = from.rfind('/') {
        let dir = &from[..slash + 1];
        let same_dir = format!("{dir}{name}");
        if let Some(found) = matching
            .iter()
            .find(|path| path.to_lowercase() == same_dir.to_lowercase())
        {
            return Some((*found).clone());
        }
    }
    let mut sorted = matching;
    sorted.sort_by(|a, b| {
        a.chars()
            .count()
            .cmp(&b.chars().count())
            .then_with(|| a.cmp(b))
    });
    sorted.first().map(|path| (*path).clone())
}

/// 扫描同步范围内的一切非 `.md` 文件（M8 全类型同步：**按目录扫**），并集上
/// 「范围内笔记引用到、全库解析得到的文件」——附件目录常在日记目录之外
/// （用户贴图默认落点），按引用上传是既有语义，目录扫是补充而非替代；两者
/// 取并集，孤儿文件（无引用）也上云正是全类型同步的目的。
///
/// 另有「引用得到名字、却找不到文件」的 missing 上报（**引用反推补缺**——
/// 从云端按名拉回唯一的入口）。名字不再按扩展名过滤（任意类型都允许按名去
/// 云端问，404 由引擎静默处理）。
#[tauri::command]
pub async fn sync_scan_attachments(
    vault: String,
    scope: String,
    folder: String,
) -> Result<AttachmentScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = vault_root(&vault)?;
        let mut entries = Vec::new();
        walk_entries(&root, &root, &mut entries, 0, true);

        // 引用解析的候选：全库非 .md 且非 todo 快照的文件（**不**套 scope：
        // 引用解析与 Obsidian 一致是全库的）
        let candidates: Vec<String> = entries
            .iter()
            .filter(|entry| !entry.is_dir && is_attachment_path(&entry.path))
            .map(|entry| entry.path.clone())
            .collect();
        let meta_of = |path: &str| {
            entries
                .iter()
                .find(|entry| entry.path == path)
                .map(|entry| {
                    let full = root.join(&entry.path);
                    // 0.40.28：附件密文文件的 size 按明文大小报（只读 QNL1 头，不整套解密）
                    (
                        crate::local_crypto::plain_size_for_vault(&root, &full, entry.size),
                        entry.modified,
                    )
                })
                .unwrap_or((0, 0))
        };

        // 并集收集：目录扫（范围内全部）+ 引用解析（被范围内笔记引用、全库命中）
        let mut referenced: Vec<ReferencedAttachment> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut push_referenced = |path: String, seen: &mut HashSet<String>, out: &mut Vec<ReferencedAttachment>| {
            if seen.insert(path.clone()) {
                let name = basename_of(&path).to_string();
                let (size, modified) = meta_of(&path);
                out.push(ReferencedAttachment {
                    path,
                    name,
                    size,
                    modified,
                });
            }
        };
        // ① 目录扫：范围内全部非 .md 文件都上云（孤儿文件也是目的本身）
        for entry in &entries {
            if entry.is_dir
                || !is_attachment_path(&entry.path)
                || !in_attachment_scope(&entry.path, &scope, &folder)
            {
                continue;
            }
            push_referenced(entry.path.clone(), &mut seen, &mut referenced);
        }
        // ② 引用解析：范围内 .md 引用到、全库解析得到的文件（含范围外的附件目录）
        let mut missing: Vec<MissingAttachment> = Vec::new();
        for entry in &entries {
            if entry.is_dir || !in_sync_scope(&entry.path, &scope, &folder) {
                continue;
            }
            let Ok(bytes) = crate::local_crypto::read_plain_for_vault(&root, &root.join(&entry.path)) else {
                continue;
            };
            let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(&bytes);
            let Ok(content) = std::str::from_utf8(body) else {
                continue; // 不是合法 UTF-8 的笔记已在 sync_scan 里报告过
            };
            for name in extract_attachment_names(content) {
                match resolve_by_name(&candidates, &name, &entry.path) {
                    Some(path) => push_referenced(path, &mut seen, &mut referenced),
                    None => {
                        // 同一个名字在多篇笔记里被引用时只取第一处（服务端只需要一个"从哪来"）
                        if !missing.iter().any(|item| item.name == name) {
                            missing.push(MissingAttachment {
                                name,
                                from: entry.path.clone(),
                            });
                        }
                    }
                }
            }
        }

        referenced.sort_by(|a, b| a.path.cmp(&b.path));
        missing.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(AttachmentScanResult {
            referenced,
            missing,
        })
    })
    .await
    .map_err(|e| format!("扫描线程失败: {e}"))?
}

/// 幂等创建仓库内目录（0.39.50 整理附件用）：已存在直接成功，不改名、不加序号。
#[tauri::command(async)]
pub fn ensure_vault_dir(vault: String, dir: String) -> Result<String, String> {
    let clean = dir.replace('\\', "/").trim_matches('/').to_string();
    if clean.is_empty() {
        return Ok(String::new());
    }
    let root = vault_root(&vault)?;
    let target = resolve_new(&root, &clean)?;
    fs::create_dir_all(&target).map_err(|e| format!("创建目录失败: {e}"))?;
    Ok(clean)
}

/// 把仓库根的功能/设置文件迁进 `.quicknote/`（0.39.53，12-08 用户需求）。
///
/// 幂等：目标已存在就跳过（不覆盖、也不动旧文件，留给用户处理）；没有旧文件时
/// 不会凭空创建 `.quicknote/`。返回本次实际移动的文件名（仓库根原名）。
#[tauri::command(async)]
pub fn migrate_quicknote_files(vault: String) -> Result<Vec<String>, String> {
    let root = vault_root(&vault)?;
    let target_dir = root.join(QUICKNOTE_DIR);
    // 与 src/lib/functionalFiles.ts 的迁移清单保持一致
    let legacy = [
        "quick-daily-note.json",
        "AI 记忆.md",
        "数据库表DDL.md",
        "Java实体.md",
        "单词本.md",
    ];
    let mut moved = Vec::new();
    for name in legacy {
        let source = root.join(name);
        if !source.is_file() {
            continue;
        }
        let target = target_dir.join(name);
        if target.exists() {
            // 目标已有同名文件：不覆盖（可能是用户后来新建的/另一台设备同步来的）
            continue;
        }
        fs::create_dir_all(&target_dir).map_err(|e| format!("创建 .quicknote 失败: {e}"))?;
        rename_with_retry(&source, &target).map_err(|e| format!("迁移 {name} 失败: {e}"))?;
        moved.push(name.to_string());
    }
    Ok(moved)
}

/// 压缩包内条目：包内名称 + 仓库相对路径（附件）。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteZipEntry {
    pub name: String,
    pub path: String,
}

/// zip 条目名校验：统一正斜杠，禁止绝对路径、空段与 `..`。
fn zip_entry_name(name: &str) -> Result<String, String> {
    let clean = name.replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') {
        return Err(format!("压缩包条目名不合法: {name}"));
    }
    if clean
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(format!("压缩包条目名不合法: {name}"));
    }
    Ok(clean)
}

/// 导出笔记压缩包（0.39.50，12-07 用户需求「导出成 md 文件，压缩包（md 文件+图片和附件）」）。
///
/// 正文由前端传入（可包含未保存的编辑，且引用已改写成包内路径）；附件按
/// `entries` 逐条从仓库读取。包内布局：笔记在根、附件在 `attachments/`。
pub fn export_note_zip(
    vault: String,
    note_name: String,
    note_content: String,
    entries: Vec<NoteZipEntry>,
    dest: String,
) -> Result<u64, String> {
    use std::io::Write;

    if dest.trim().is_empty() {
        return Err("导出路径为空".into());
    }
    let root = vault_root(&vault)?;
    let file = fs::File::create(&dest).map_err(|e| format!("创建压缩包失败: {e}"))?;
    let mut writer = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);

    writer
        .start_file(zip_entry_name(&note_name)?, options)
        .map_err(|e| format!("写入压缩包失败: {e}"))?;
    writer
        .write_all(note_content.as_bytes())
        .map_err(|e| format!("写入压缩包失败: {e}"))?;

    for entry in entries {
        let source = resolve_existing(&root, &entry.path)?;
        if !source.is_file() {
            return Err(format!("附件不是文件: {}", entry.path));
        }
        let bytes = crate::local_crypto::read_plain_for_vault(&root, &source)
            .map_err(|e| format!("读取附件失败 {}: {e}", entry.path))?;
        writer
            .start_file(zip_entry_name(&entry.name)?, options)
            .map_err(|e| format!("写入压缩包失败: {e}"))?;
        writer
            .write_all(&bytes)
            .map_err(|e| format!("写入压缩包失败: {e}"))?;
    }

    writer.finish().map_err(|e| format!("收尾压缩包失败: {e}"))?;
    Ok(fs::metadata(&dest).map(|meta| meta.len()).unwrap_or(0))
}


/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "create_note")]
pub async fn create_note_cmd(vault: String, folder: String, name: String) -> Result<String, String> {
    let result = tauri::async_runtime::spawn_blocking(move || create_note(vault, folder, name))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "write_attachment")]
pub async fn write_attachment_cmd(vault: String, folder: String, filename: String, data_base64: String) -> Result<String, String> {
    let result = tauri::async_runtime::spawn_blocking(move || write_attachment(vault, folder, filename, data_base64))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "read_note")]
pub async fn read_note_cmd(vault: String, path: String) -> Result<NoteContent, String> {
    let result = tauri::async_runtime::spawn_blocking(move || read_note(vault, path))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "read_docx_text")]
pub async fn read_docx_text_cmd(vault: String, path: String) -> Result<String, String> {
    let result = tauri::async_runtime::spawn_blocking(move || read_docx_text(vault, path))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "read_note_optional")]
pub async fn read_note_optional_cmd(vault: String, path: String) -> Result<Option<NoteContent>, String> {
    let result = tauri::async_runtime::spawn_blocking(move || read_note_optional(vault, path))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "search_vault")]
pub async fn search_vault_cmd(vault: String, query: String, file_limit: usize) -> Result<Vec<SearchFileHit>, String> {
    let result = tauri::async_runtime::spawn_blocking(move || search_vault(vault, query, file_limit))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "write_note")]
pub async fn write_note_cmd(vault: String, path: String, content: String, has_bom: bool) -> Result<WriteResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || write_note(vault, path, content, has_bom))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "rename_entry")]
pub async fn rename_entry_cmd(vault: String, path: String, new_name: String) -> Result<RenameResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || rename_entry(vault, path, new_name))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "copy_external_into_vault")]
pub async fn copy_external_into_vault_cmd(vault: String, sources: Vec<String>, dest_dir: String) -> Result<CopyExternalResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || copy_external_into_vault(vault, sources, dest_dir))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "read_binary")]
pub async fn read_binary_cmd(vault: String, path: String) -> Result<BinaryContent, String> {
    let result = tauri::async_runtime::spawn_blocking(move || read_binary(vault, path))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "write_binary")]
pub async fn write_binary_cmd(vault: String, path: String, data_base64: String) -> Result<BinaryWriteResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || write_binary(vault, path, data_base64))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}

/// 0.40.28：本地加密的读写可能要等待解锁（Condvar），必须放到阻塞线程池执行——
/// 直接 async 同步命令会占住 tokio worker，锁屏解锁期间大量并发读取会把运行时耗干。
#[tauri::command(rename = "export_note_zip")]
pub async fn export_note_zip_cmd(vault: String, note_name: String, note_content: String, entries: Vec<NoteZipEntry>, dest: String) -> Result<u64, String> {
    let result = tauri::async_runtime::spawn_blocking(move || export_note_zip(vault, note_name, note_content, entries, dest))
        .await
        .map_err(|e| format!("任务执行失败: {e}"))?;
    result
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_variants_cover_snake_and_camel() {
        // 与 src/lib/searchVariants.ts 的用例同口径（镜像约束）
        assert_eq!(field_variants("userName"), vec!["userName", "user_name"]);
        assert_eq!(field_variants("UserName"), vec!["UserName", "user_name"]);
        assert_eq!(field_variants("user_name"), vec!["user_name", "username"]);
        assert_eq!(field_variants("USER_NAME"), vec!["USER_NAME", "USERNAME"]);
        // 纯小写、数字：没有第二种形态
        assert_eq!(field_variants("username"), vec!["username"]);
        assert_eq!(field_variants("table2"), vec!["table2"]);
        // 下划线分隔的蛇形含数字段
        assert_eq!(field_variants("order_item_2"), vec!["order_item_2", "orderitem2"]);
        // HTTP 连续大写只按"小写→大写"边界拆（宽口径，原词兜底）
        assert_eq!(field_variants("parseHTTP"), vec!["parseHTTP", "parse_http"]);
    }

    #[test]
    fn search_vault_returns_multiple_hits_per_file() {
        // 0.32 用户反馈"搜不到表格中的内容"：表格行是普通文本行，本来就能匹配。
        // 0.34.2 起结果按文件聚合：count 完整统计，samples 带前 3 条行号。
        let root = std::env::temp_dir().join(format!("qn-search-multihit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("tables.md"),
            [
                "# 表清单",
                "",
                "git commit -m \"fix\" 是常见写法",
                "",
                "| 命令 | 说明 |",
                "| --- | --- |",
                "| git commit -m | 提交 |",
                "| curl -s -m 10 | 超时 |",
                "",
                "收尾再提一次 git commit -m。",
            ]
            .join("\n"),
        )
        .unwrap();
        // 0.34.2「搜索没搜全」回归：命中文件数达到 file_limit 后才停，排在
        // 文件序后面的笔记不会被漏扫（旧版在命中**条数**到限后就 break）
        fs::write(root.join("另一篇.md"), "这里也有 git commit -m 的用法。\n").unwrap();

        let vault = root.to_string_lossy().to_string();
        let files = search_vault(vault, "-m".into(), 10).unwrap();
        assert_eq!(files.len(), 2, "两个命中文件都在: {:?}", files);
        let tables = files.iter().find(|f| f.path == "tables.md").unwrap();
        assert!(tables.count >= 4, "完整命中数: {}", tables.count);
        assert_eq!(tables.samples.len(), 3, "样本最多 3 条: {:?}", tables.samples);
        let lines: Vec<usize> = tables.samples.iter().map(|h| h.line).collect();
        assert!(lines.contains(&2), "正文行样本在结果里: {lines:?}");
        assert!(lines.contains(&6), "表格数据行样本在结果里: {lines:?}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_directory_creates_and_counts() {
        // 0.32.2 云端仓库落地：不存在则创建（含父目录）返回 0；已存在返回子项数
        let root = std::env::temp_dir().join(format!("qn-ensure-dir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let target = root.join("nested/云仓A");
        assert_eq!(ensure_directory(target.to_string_lossy().to_string()).unwrap(), 0);
        assert!(target.is_dir());
        // 空目录再查还是 0
        assert_eq!(ensure_directory(target.to_string_lossy().to_string()).unwrap(), 0);
        fs::write(target.join("a.md"), "x").unwrap();
        fs::write(target.join("b.md"), "y").unwrap();
        assert_eq!(ensure_directory(target.to_string_lossy().to_string()).unwrap(), 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_vault_matches_field_variants() {
        let root = std::env::temp_dir().join(format!("qn-search-variants-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("ops")).unwrap();
        fs::write(
            root.join("ops/camel.md"),
            "# 记录\n\nuserName 是属性名\n",
        )
        .unwrap();
        fs::write(
            root.join("ops/snake.md"),
            "# 建表\n\nuser_name VARCHAR(64) NOT NULL\n",
        )
        .unwrap();
        fs::write(root.join("ops/other.md"), "# 无关\n\n完全不同的内容\n").unwrap();

        let vault = root.to_string_lossy().to_string();
        // 搜驼峰也能命中表字段的 snake 写法
        let hits = search_vault(vault.clone(), "userName".into(), 50).unwrap();
        let paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert!(paths.contains(&"ops/camel.md"), "原词命中: {paths:?}");
        assert!(paths.contains(&"ops/snake.md"), "变体命中: {paths:?}");
        // 反方向：搜 snake 也命中驼峰
        let hits = search_vault(vault.clone(), "user_name".into(), 50).unwrap();
        let paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert!(paths.contains(&"ops/snake.md"), "原词命中: {paths:?}");
        assert!(paths.contains(&"ops/camel.md"), "变体命中: {paths:?}");
        // 多关键词 AND 语义保持（同一行里同时出现两个词）
        let hits = search_vault(vault.clone(), "user_name NOT".into(), 50).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "ops/snake.md");
        // 第二个词只在一篇里、且与第一词不在同一行 → 无命中（行级 AND）
        let hits = search_vault(vault.clone(), "user_name 建表".into(), 50).unwrap();
        assert_eq!(hits.len(), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_hash_ignores_bom_but_keeps_line_endings() {
        let lf = "# 标题\n正文\n";
        let crlf = "# 标题\r\n正文\r\n";
        let cr = "# 标题\r正文\r";

        // 换行符风格不同 -> 哈希不同（两侧都不规范化，这正是要的）
        assert_ne!(sync_hash(lf), sync_hash(crlf));
        assert_ne!(sync_hash(lf), sync_hash(cr));
        assert_eq!(sync_hash(lf), sync_hash(lf));
        // 尾随换行参与哈希
        assert_ne!(sync_hash("a\n"), sync_hash("a"));
        // 与 sha256 库的已知值一致（空串）
        assert_eq!(
            sync_hash(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn sync_scope_matches_plugin_rules() {
        assert!(in_sync_scope("日记/2026-09-15 测试.md", "folder", "日记"));
        assert!(in_sync_scope("日记/2026-09-15 测试.md", "folder", "日记/"));
        assert!(in_sync_scope("日记/2026-09-15 测试.md", "folder", " 日记 "));
        assert!(in_sync_scope("日记/2026-09-15 测试.md", "folder", "日记\\"));
        assert!(in_sync_scope("anywhere/at/all.md", "vault", "日记"));
        // 根目录（folder 为空）时整个库都在范围内——与插件的 `folder === ""` 一致
        assert!(in_sync_scope("a.md", "folder", ""));

        // 日记目录之外的不推
        assert!(!in_sync_scope("笔记/a.md", "folder", "日记"));
        // 前缀相同但不是子目录
        assert!(!in_sync_scope("日记本/a.md", "folder", "日记"));
        // 只推 .md；.MD 会被服务端整批拒绝，刻意与插件一致地放过它
        assert!(!in_sync_scope("日记/a.txt", "folder", "日记"));
        assert!(!in_sync_scope("日记/a.MD", "folder", "日记"));
        assert!(!in_sync_scope("quick-daily-note.json", "vault", ""));
    }

    #[test]
    fn rejects_traversal_and_hidden_paths() {
        assert!(validate_rel("notes/a.md").is_ok());
        assert!(validate_rel("../secret.md").is_err());
        assert!(validate_rel("notes/../../secret.md").is_err());
        assert!(validate_rel("/etc/passwd").is_err());
        assert!(validate_rel("notes\\a.md").is_err());
        assert!(validate_rel("").is_err());
        // 点开头的路径段一律拒绝
        assert!(validate_rel(".obsidian/app.json").is_err());
        assert!(validate_rel("notes/.hidden/a.md").is_err());
        // 文件名本身以点开头也算隐藏
        assert!(validate_rel("notes/.keep.md").is_err());
        // 0.39.53：唯一例外是第一段 .quicknote（功能文件目录）
        assert!(validate_rel(".quicknote/数据库表DDL.md").is_ok());
        assert!(validate_rel(".quicknote").is_ok());
        assert!(validate_rel(".quicknote/.hidden/a.md").is_err());
        assert!(validate_rel("notes/.quicknote/a.md").is_err());
    }

    #[test]
    fn detects_line_endings() {
        assert_eq!(detect_line_ending("a\nb\n"), ("lf", false));
        assert_eq!(detect_line_ending("a\r\nb\r\n"), ("crlf", false));
        assert_eq!(detect_line_ending("a\rb\r"), ("cr", false));
        assert_eq!(detect_line_ending("no newline"), ("none", false));
        assert_eq!(detect_line_ending("a\r\nb\n"), ("crlf", true));
    }

    // ------------------------------------------------------------ 附件

    /// 引用提取：**围栏与行内代码里的示例不算引用**。
    ///
    /// 这一条直接决定"每轮同步会不会为一张不存在的图发请求"，而且笔记里讲用法的示例
    /// 恰恰最常写这种文本。
    #[test]
    fn extracts_attachment_names_but_skips_code() {
        let names = extract_attachment_names("![[图.png]]");
        assert_eq!(names, vec!["图.png"]);

        // 带宽度、带别名、带目录、带百分号编码
        assert_eq!(
            extract_attachment_names("![[图.png|300]]"),
            vec!["图.png"],
            "wiki 的 |宽度 写法"
        );
        assert_eq!(
            extract_attachment_names("![[image/图.png]]"),
            vec!["图.png"],
            "wiki 目标带目录时只看文件名"
        );
        assert_eq!(
            extract_attachment_names("![](attachments/%E5%9B%BE.png)"),
            vec!["图.png"],
            "markdown 链接里的百分号编码要解码"
        );
        assert_eq!(
            extract_attachment_names("![](attachments/a%20b.png)"),
            vec!["a b.png"],
            "空格在链接里是百分号编码的"
        );
        // 裸空格是 markdown 的「标题分隔符」，不是路径的一部分（`![](a b.png)` 的目标是 a）。
        // 这里**刻意与插件一致**：两边都按空格截断，于是"带空格的文件名"在两种写法下
        // 都解析不到——那本来就不是合法的 markdown 链接。
        assert_eq!(extract_attachment_names("![](a b.png)"), vec!["a"]);

        // 围栏代码块里的示例不算
        let fenced = "```\n![[示例.png]]\n```\n![[真的.png]]\n";
        assert_eq!(extract_attachment_names(fenced), vec!["真的.png"]);
        let tildes = "~~~\n![[示例.png]]\n~~~\n";
        assert!(extract_attachment_names(tildes).is_empty(), "~~~ 围栏同样要跳过");
        // 围栏内外的引号不配对时不能把整篇吞掉
        let unbalanced = "```\n![[示例.png]]\n";
        assert!(extract_attachment_names(unbalanced).is_empty());

        // 行内代码里的示例不算
        assert_eq!(
            extract_attachment_names("写成 `![[示例.png]]` 才是嵌入"),
            Vec::<String>::new()
        );
        assert_eq!(
            extract_attachment_names("`![[示例.png]]` 与 ![[真的.png]]"),
            vec!["真的.png"],
            "行内代码之外的引用仍然要认出来"
        );

        // 外链不碰（那不是一个库内文件）
        assert!(extract_attachment_names("![](https://example.com/a.png)").is_empty());
        assert!(extract_attachment_names("![](data:image/png;base64,AAAA)").is_empty());
        // 提取只管"名字"，不管扩展名——白名单过滤在扫描处做（与插件同构），
        // 但 .md 是 wiki 链接的正常形态，提取层同样交出去
        assert_eq!(extract_attachment_names("![[笔记.md]]"), vec!["笔记.md"]);
        assert_eq!(extract_attachment_names("![[图.svg]]"), vec!["图.svg"]);
    }

    /// 同名文件的解析顺序必须与**服务端**一致，否则取回的图会落到另一个路径上，
    /// 下一轮扫描把它当成另一个附件重复上传。
    #[test]
    fn resolves_referenced_name_same_dir_then_shortest() {
        let candidates = vec![
            "deep/nested/dir/a.png".to_string(),
            "attachments/a.png".to_string(),
            "日记/a.png".to_string(),
        ];
        // 同目录优先（哪怕它不是最短的）
        assert_eq!(
            resolve_by_name(&candidates, "a.png", "日记/2026-09-15.md").unwrap(),
            "日记/a.png"
        );
        // 没有同目录的 -> 最短路径（按字符数，与后端 CHAR_LENGTH 一致）
        assert_eq!(
            resolve_by_name(&candidates, "a.png", "别的/x.md").unwrap(),
            "日记/a.png"
        );
        // 大小写不敏感（Windows 上文件名本来就不区分）
        assert_eq!(
            resolve_by_name(&candidates, "A.PNG", "attachments/x.md").unwrap(),
            "attachments/a.png"
        );
        // 找不到就是找不到
        assert!(resolve_by_name(&candidates, "没有.png", "a.md").is_none());
        // 路径里的目录不参与匹配：调用方应当已经取了 basename
        assert!(resolve_by_name(&candidates, "sub/a.png", "a.md").is_none());
    }

    #[test]
    fn classifies_attachment_paths() {
        // M8 全类型同步：非 .md 即附件（扩展名不再参与判定）
        assert!(is_attachment_path("attachments/图.png"));
        assert!(is_attachment_path("图.JPEG"));
        assert!(is_attachment_path("a/b/c.pdf"));
        assert!(is_attachment_path("图.svg"), "svg 也是附件（服务端强制 attachment 下载防 XSS）");
        assert!(is_attachment_path("a.txt"));
        assert!(is_attachment_path("没有扩展名"));
        assert!(is_attachment_path("notes.json"), "普通 json 也是附件");
        assert!(
            !is_attachment_path("quick-daily-note.json"),
            "库内配置多端各写各的，整文件同步会互相覆盖（0.39.3 设置被重置根因）"
        );
        // 正文与 todo 快照（虚拟文件）不走附件通道
        assert!(!is_attachment_path("日记/a.md"));
        assert!(!is_attachment_path("daily-sync-todos.json"));
        // 点开头的目录整体不同步（.trash 里的东西不该上云）
        assert!(!is_attachment_path(".trash/图.png"));
        assert!(!is_attachment_path("a/.hidden/图.png"));
        // 0.39.53：.quicknote 第一段放行（功能文件要同步），配置文件仍排除
        assert!(is_attachment_path(".quicknote/图.png"));
        assert!(!is_attachment_path(".quicknote/quick-daily-note.json"));
        assert!(!is_attachment_path(".quicknote/.hidden/图.png"));
    }

    #[test]
    fn migrates_functional_files_into_quicknote_dir() {
        let dir = std::env::temp_dir().join(format!("qn-migrate-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("quick-daily-note.json"), "{}").unwrap();
        fs::write(dir.join("数据库表DDL.md"), "# DDL").unwrap();
        fs::write(dir.join("AI 记忆.md"), "# 记忆").unwrap();
        let vault = dir.to_string_lossy().to_string();
        let moved = migrate_quicknote_files(vault.clone()).unwrap();
        assert_eq!(moved.len(), 3);
        assert!(dir.join(".quicknote/quick-daily-note.json").is_file());
        assert!(dir.join(".quicknote/数据库表DDL.md").is_file());
        assert!(dir.join(".quicknote/AI 记忆.md").is_file());
        assert!(!dir.join("数据库表DDL.md").exists());
        // 幂等：第二次什么都不动
        assert!(migrate_quicknote_files(vault.clone()).unwrap().is_empty());
        // 目标已存在时不覆盖旧文件（留根上让用户处理）
        fs::write(dir.join("Java实体.md"), "# 新版").unwrap();
        fs::create_dir_all(dir.join(".quicknote")).unwrap();
        fs::write(dir.join(".quicknote/Java实体.md"), "# 已有").unwrap();
        let moved2 = migrate_quicknote_files(vault).unwrap();
        assert!(moved2.is_empty());
        assert!(dir.join("Java实体.md").is_file());
        assert_eq!(
            fs::read_to_string(dir.join(".quicknote/Java实体.md")).unwrap(),
            "# 已有"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_entry_names_are_sanitized() {
        assert_eq!(
            zip_entry_name("attachments/a.png").unwrap(),
            "attachments/a.png"
        );
        assert_eq!(
            zip_entry_name("attachments\\a.png").unwrap(),
            "attachments/a.png"
        );
        assert!(zip_entry_name("../a.png").is_err());
        assert!(zip_entry_name("/abs.png").is_err());
        assert!(zip_entry_name("a//b.png").is_err());
        assert!(zip_entry_name("a/./b.png").is_err());
        assert!(zip_entry_name("").is_err());
    }

    #[test]
    fn ensure_vault_dir_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("qn-mkdir-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let vault = dir.to_string_lossy().to_string();
        assert_eq!(
            ensure_vault_dir(vault.clone(), "attachments".into()).unwrap(),
            "attachments"
        );
        // 第二次不能变成 attachments 1
        assert_eq!(
            ensure_vault_dir(vault.clone(), "attachments".into()).unwrap(),
            "attachments"
        );
        assert!(dir.join("attachments").is_dir());
        // 空目录名 = 仓库根，什么都不建
        assert_eq!(ensure_vault_dir(vault, "".into()).unwrap(), "");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exports_note_zip_with_attachments() {
        let dir = std::env::temp_dir().join(format!("qn-zip-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("attachments")).unwrap();
        fs::write(dir.join("a.md"), "# a").unwrap();
        fs::write(dir.join("attachments/x.png"), b"PNG").unwrap();
        let dest = dir.join("out.zip");
        let bytes = export_note_zip(
            dir.to_string_lossy().to_string(),
            "a.md".into(),
            "![x](attachments/x.png)".into(),
            vec![NoteZipEntry {
                name: "attachments/x.png".into(),
                path: "attachments/x.png".into(),
            }],
            dest.to_string_lossy().to_string(),
        )
        .unwrap();
        assert!(bytes > 0, "zip 应有内容");
        let file = fs::File::open(&dest).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut names = Vec::new();
        for index in 0..zip.len() {
            names.push(zip.by_index(index).unwrap().name().unwrap().to_string());
        }
        assert!(names.contains(&"a.md".to_string()), "笔记在包根");
        assert!(
            names.contains(&"attachments/x.png".to_string()),
            "附件在 attachments/ 下"
        );
        let mut body = String::new();
        use std::io::Read;
        zip.by_name("a.md").unwrap().read_to_string(&mut body).unwrap();
        assert_eq!(body, "![x](attachments/x.png)");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn percent_decoding_keeps_broken_sequences() {
        assert_eq!(percent_decode("%E5%9B%BE.png"), "图.png");
        assert_eq!(percent_decode("a%20b.png"), "a b.png");
        assert_eq!(percent_decode("50%25.png"), "50%.png");
        // 坏的序列原样保留：一段坏链接不该让整轮扫描失败
        assert_eq!(percent_decode("a%zz.png"), "a%zz.png");
        assert_eq!(percent_decode("a%2.png"), "a%2.png");
        assert_eq!(percent_decode("%"), "%");
    }
}
