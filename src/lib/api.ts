import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { normalizeOcrText } from "./ocrText.ts";

/** 仓库内的一个条目：目录或文件。 */
export interface EntryMeta {
  /** 仓库内相对路径，始终 `/` 分隔。 */
  path: string;
  name: string;
  /** 目录条目。空目录同样会出现。 */
  isDir: boolean;
  /** 目录为 0。 */
  size: number;
  modified: number;
}

/** 读取结果。content 已剥离 BOM，换行符保持文件原样。 */
export interface NoteContent {
  path: string;
  content: string;
  /**
   * **原始字节**（含 BOM）的 SHA-256。用于界面显示，以及"这次写入是不是我自己产生的
   * 事件"这类本机内判断。**不要拿它做同步比对**。
   */
  sha256: string;
  /** **同步口径**的哈希：已剥 BOM 的正文 UTF-8 字节，见 `syncScan` 的说明。 */
  syncSha256: string;
  /** crlf | lf | cr | none */
  lineEnding: string;
  mixedLineEndings: boolean;
  hasBom: boolean;
  size: number;
  modified: number;
}

/** 同步扫描到的一个文件（不含内容，只给哈希与元信息）。 */
export interface SyncFileMeta {
  path: string;
  syncSha256: string;
  hasBom: boolean;
  size: number;
  modified: number;
}

/** 扫描到了但不能同步的文件。 */
export interface SyncSkip {
  path: string;
  reason: string;
}

export interface SyncScanResult {
  files: SyncFileMeta[];
  skipped: SyncSkip[];
}

/** 一次 HTTP 响应：状态码与字节全部原样带回，由调用方解释。 */
export interface HttpResponse {
  status: number;
  /** **含大小写**的原样响应头，取值用 `headerValue` 按小写比对。 */
  headers: { name: string; value: string }[];
  bodyBase64: string;
}

export interface HttpRequestOptions {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers?: { name: string; value: string }[];
  /** JSON 等文本请求体。 */
  bodyText?: string;
  /** 二进制请求体（附件用）。与 bodyText 二选一。 */
  bodyBase64?: string;
  timeoutMs?: number;
  /**
   * TLS 通道（0.39.25）：`webpki` = Rust 强制 rustls+WebPki。
   * AI 供应商（opencode.ai 等）证书链带交叉签名根，桌面默认的 native-tls
   * （SChannel）会报 "unable to find any user-specified roots"——与 0.37 有道
   * 查词同一个坑。同步/附件保持平台默认。
   */
  tls?: "webpki";
}

export interface WriteResult {
  sha256: string;
  bytes: number;
  /** 内容与磁盘一致时为 false，此时文件未被触碰。 */
  changed: boolean;
}

/**
 * 列出仓库内的目录与文件（不含隐藏路径）。
 *
 * 一份数据同时供三处使用：文件树（**含空目录**）、wiki 语法的「文件名 → 路径」索引、
 * 笔记计数。目录条目不可少——空目录如果不返回，文件树里就根本没有这个节点。
 */
export const listEntries = (vault: string, includeQuicknote = false) =>
  invoke<EntryMeta[]>("list_entries", { vault, includeQuicknote });

export const readNote = (vault: string, path: string) =>
  invoke<NoteContent>("read_note", { vault, path });

/**
 * 读取一个可能不存在的文件；不存在时返回 `null` 而不是报错。
 *
 * 库内配置 `quick-daily-note.json`、模板文件都属于"可有可无"：用 `readNote` 会让
 * "没有这个文件"和"文件读不出来"走同一条错误路径，前端就没法区分该按默认值继续，
 * 还是该提示用户。
 */
export const readNoteOptional = (vault: string, path: string) =>
  invoke<NoteContent | null>("read_note_optional", { vault, path });

/** 提取 docx 正文（0.39.47 agent 阅读 Word；纯文本，不保留样式）。 */
export const readDocxText = (vault: string, path: string) =>
  invoke<string>("read_docx_text", { vault, path });

/** 全文搜索的一个命中行。 */
export interface SearchHit {
  path: string;
  /** 命中行（0 基）。 */
  line: number;
  /** 命中行文本（Rust 侧已截断超长行）。 */
  text: string;
}

/** 按文件聚合的全文搜索结果（0.34.2）：一个文件一条，完整命中数 + 样本行。 */
export interface SearchFileHit {
  path: string;
  /** 该文件命中行总数（完整统计）。 */
  count: number;
  /** 命中行样本（最多 3 条），预览与点击跳转用。 */
  samples: SearchHit[];
}

/**
 * 仓库内全文搜索（大小写不敏感，空格分隔多个关键词，全部命中才算），
 * 结果按文件聚合：全库必扫（不在命中条数到限后提前收工），file_limit 只限
 * 返回的文件数。Rust 侧逐文件扫描，个人库量级下是毫秒级的；调用方自行防抖。
 */
export const searchVault = (vault: string, query: string, fileLimit = 120) =>
  invoke<SearchFileHit[]>("search_vault", { vault, query, fileLimit });

export const writeNote = (vault: string, path: string, content: string, hasBom: boolean) =>
  invoke<WriteResult>("write_note", { vault, path, content, hasBom });

/** 在线查词结果（Rust 侧有道词典 jsonapi 解析；查不到时 reject "未找到在线释义"）。 */
export interface VocabLookup {
  word: string;
  /** 音标（形如 `/səˈnɑːriəʊ/`；没有则空串）。 */
  phonetic: string;
  /** 中文释义（ec 词典；fallback 网络释义）。 */
  meaning: string;
  /** 释义来源："ec" = 词典正文 / "web" = 网络释义。 */
  source: string;
}

/** 在线查询单词释义（免 key 的有道词典接口；网络失败/查不到都走 reject）。 */
export const vocabLookup = (word: string) => invoke<VocabLookup>("vocab_lookup", { word });

/**
 * 写入一个附件（二进制走 base64），返回实际写入的仓库相对路径。
 *
 * 重名时 Rust 侧会自动加序号，不会覆盖已有文件。
 */
export const writeAttachment = (
  vault: string,
  folder: string,
  filename: string,
  dataBase64: string,
) => invoke<string>("write_attachment", { vault, folder, filename, dataBase64 });

/**
 * 新建笔记（空文件），返回新文件的仓库相对路径。
 *
 * `name` 缺 `.md` 会自动补；重名自动加序号，不会覆盖已有笔记。
 */
export const createNote = (vault: string, folder: string, name: string) =>
  invoke<string>("create_note", { vault, folder, name });

/** 新建文件夹，返回新目录的仓库相对路径。重名自动加序号。 */
export const createFolder = (vault: string, folder: string, name: string) =>
  invoke<string>("create_folder", { vault, folder, name });

export interface RenameResult {
  /** 新的仓库相对路径。 */
  path: string;
  /** 引用被改写的其他笔记（wiki 语法按文件名解析，改名必须同步更新）。 */
  updated: string[];
}

/**
 * 重命名文件或目录，并更新其他笔记里对它的 wiki 引用。
 *
 * 只改名称、不支持移动位置；目标已存在时报错（不覆盖、也不静默加序号）。
 */
export const renameEntry = (vault: string, path: string, newName: string) =>
  invoke<RenameResult>("rename_entry", { vault, path, newName });

/**
 * 删除文件或目录：移进仓库内的 `.trash/` 而不是直接抹掉，返回回收位置。
 * 误删笔记不可逆，先保证能找回。
 */
export const deleteEntry = (vault: string, path: string) =>
  invoke<string>("delete_entry", { vault, path });

/** 把一组绝对路径放入系统剪贴板（资源管理器语义的"复制文件"，可粘贴到 Explorer）。 */
export const copyPathsToClipboard = (paths: string[]) =>
  invoke<void>("copy_paths_to_clipboard", { paths });

/** 复制仓库内文件/目录到目标目录（重名自动加序号），返回新仓库相对路径。 */
export const copyEntry = (vault: string, path: string, destDir: string) =>
  invoke<string>("copy_entry", { vault, path, destDir });

/** 移动仓库内文件/目录到目标目录（拖拽"剪切"），返回新仓库相对路径。 */
export const moveEntry = (vault: string, path: string, destDir: string) =>
  invoke<string>("move_entry", { vault, path, destDir });

/** 读取系统剪贴板里的文件/目录绝对路径列表（资源管理器"复制文件"语义）；没有则空数组。 */
export const readClipboardFilePaths = () => invoke<string[]>("read_clipboard_file_paths");

/**
 * 用系统默认程序打开本地路径（0.39.32 本地文件链接）。
 *
 * **不要用 `@tauri-apps/plugin-opener` 的 openPath**：那条通道受 capability 的
 * opener scope 约束，本项目没配 allow 路径，实测一律 `Not allowed to open path`。
 * 这个命令走 Rust 侧 `OpenerExt`，桌面/安卓都能用。
 */
export const openLocalPath = (path: string) => invoke<void>("open_local_path", { path });

export interface CopyExternalResult {
  /** 成功拷入的仓库相对路径。 */
  copied: string[];
  /** 拷入失败的来源（文件消失、占用等）。 */
  failed: string[];
}

/** 把一组绝对路径的文件/目录复制进仓库目标目录（重名自动加序号）。 */
export const copyExternalIntoVault = (vault: string, sources: string[], destDir: string) =>
  invoke<CopyExternalResult>("copy_external_into_vault", { vault, sources, destDir });

/** 弹出目录选择框；取消返回 null。 */
export async function pickVault(): Promise<string | null> {
  const picked = await open({
    directory: true,
    multiple: false,
    title: "选择笔记仓库目录",
  });
  return typeof picked === "string" ? picked : null;
}

/** 弹出目录选择框（通用）。取消返回 null。 */
export async function pickDirectory(title: string): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false, title });
  return typeof picked === "string" ? picked : null;
}

/** 列出任意绝对路径下的一级子目录（0.34.6：安卓上 plugin-dialog 没实现目录
    选择——「选择目录」点了没反应，改用应用内目录浏览器，靠这条命令翻目录）。 */
export const listSubdirs = (path: string) => invoke<string[]>("list_subdirs", { path });

/** 命令行参数指定的仓库目录（没有则为 null）。 */
export const startupVault = () => invoke<string | null>("startup_vault");

/** 移动端默认仓库（app 私有数据目录下的 vault）。桌面恒为 null——仓库由用户选择。 */
export const defaultVaultDir = () => invoke<string | null>("default_vault_dir");

/** 移动端仓库列表里的一项（基础目录下的一级子目录）。 */
export interface VaultInfo {
  /** 仓库绝对路径（真实路径，可直接当 vault 参数用）。 */
  path: string;
  /** 目录名（= 默认云端仓库名）。 */
  name: string;
  /** 深度限定的 .md 数量。 */
  noteCount: number;
  /** 最新一篇 .md 的修改时间（毫秒），空仓库为 0。 */
  lastModified: number;
  /** 有 quick-daily-note.json 或 .obsidian（强仓库特征）。 */
  hasVaultMarker: boolean;
}

/** 移动端仓库基础目录（未设置返回 null）。 */
export const vaultHomeGet = () => invoke<string | null>("vault_home_get");

/** 用 SAF 目录选择器返回的 URI 设置基础目录（换算真实路径 + 建目录 + 可写探测）。 */
export const vaultHomeSetFromUri = (uri: string) =>
  invoke<string>("vault_home_set_from_uri", { uri });

/** 直接用真实路径设置基础目录（Android 引导页「建议目录」通道）。 */
export const vaultHomeSetFromPath = (path: string) =>
  invoke<string>("vault_home_set_from_path", { path });

/** 清除基础目录设置（回引导页；仓库文件不动）。 */
export const vaultHomeClear = () => invoke<void>("vault_home_clear");

/** 列出基础目录下的仓库（未设置基础目录时为空列表）。 */
export const listVaults = () => invoke<VaultInfo[]>("list_vaults");

/** 在基础目录下新建仓库，返回其路径。 */
export const createVault = (name: string) => invoke<string>("create_vault", { name });

/** 存储/基础目录可写性探测（「所有文件访问」授权后回查用）。 */
export const storageWritable = () => invoke<boolean>("storage_writable");

/** 启动参数里的笔记文件（资源管理器双击 .md / 打开方式）：进仓库后自动打开。 */
export const startupFile = () => invoke<string | null>("startup_file");

/** 另起一个应用窗口打开指定仓库（「在新窗口打开」）。 */
export const openNewWindow = (vault: string, file?: string) =>
  invoke<void>("open_new_window", { vault, file: file ?? null });

/**
 * 登记本窗口正打开的仓库（跨进程登记表，识别「已在其他窗口打开」用）。
 * 失败重试一次：登记表也是热键仲裁的依据，持有热键的窗口若没登记上，
 * 新窗口会误判"占用者不是自己人"而当面弹"注册快捷键失败"（0.24 用户反馈）。
 */
export const registerOpenVault = async (vault: string): Promise<void> => {
  const attempt = () => invoke("open_vaults_register", { vault });
  try {
    await attempt();
  } catch {
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      await attempt();
    } catch {
      // 登记失败只影响「跳过弹窗直接聚焦」与热键仲裁的准确性
    }
  }
};

/** 注销本窗口的仓库登记（退出时调用；崩溃条目由 Rust 侧按 pid 清理兜底）。 */
export const unregisterOpenVault = async (): Promise<void> => {
  try {
    await invoke("open_vaults_unregister");
  } catch {
    // 尽力而为
  }
};

/** 其他窗口正打开着的仓库列表。 */
export const openedVaults = async (): Promise<string[]> => {
  try {
    return await invoke<string[]>("open_vaults_list");
  } catch {
    return [];
  }
};

/** 把已在其他窗口打开的仓库调到前台；失败（平台不支持/登记过期）返回 false。 */
export const focusVaultWindow = async (vault: string): Promise<boolean> => {
  try {
    return await invoke<boolean>("open_vaults_focus", { vault });
  } catch {
    return false;
  }
};

/** 应用数据目录信息（设置面板「存储」分区用）。 */
export interface AppDataPaths {
  /** 配置目录：同步状态与数据目录指针文件所在。 */
  config_dir: string;
  /** 默认数据目录的上级（WebView 数据默认在它的 EBWebView 子目录）。 */
  local_data_dir: string;
  /** 当前生效的 WebView 数据目录（自定义 > 默认）。 */
  webview_data_dir: string;
  /** 自定义数据目录；未设置时为 null。 */
  custom_data_dir: string | null;
}

export const appDataPaths = () => invoke<AppDataPaths>("app_data_paths");

/** 设置/清除自定义数据目录（null = 恢复默认）。改动重启后生效。 */
export const setCustomDataDir = (path: string | null) =>
  invoke<AppDataPaths>("set_custom_data_dir", { path });

/**
 * 读应用配置目录下的文本文件（账户级数据：跨仓库共用的单词本）。
 * 文件不存在返回 null；name 只允许纯文件名。
 */
export const readAppText = (name: string) => invoke<string | null>("read_app_text", { name });

/** 原子写应用配置目录下的文本文件。 */
export const writeAppText = (name: string, contents: string) =>
  invoke<void>("write_app_text", { name, contents });

/** 应用级文本文件的绝对路径（「在文件夹中显示」用）。 */
export const appTextPath = (name: string) => invoke<string>("app_text_path_of", { name });

/** 目录体积（设置 → 存储 的缓存大小展示用）。 */
export interface DirStat {
  files: number;
  bytes: number;
}

/** 递归统计一个目录的体积（文件数 + 字节数）。 */
export const dirStat = (path: string) => invoke<DirStat>("dir_stat", { path });

/** 清理 WebView 缓存（HTTP/代码/GPU 缓存；登录态与本地数据不动），返回释放的字节数。 */
export const clearWebviewCache = () => invoke<number>("clear_webview_cache");

/** WebView 缓存的合计体积（与清理同一份目录清单）。 */
export const webviewCacheStat = () => invoke<DirStat>("webview_cache_stat");

/** 读取用户经系统对话框选择的文本文件（UTF-8）。快捷键配置导入用。 */
/** 读取任意二进制文件（base64；分享图片经 Kotlin 落缓存目录后用）。上限 10MB。 */
export const readBinaryFile = (path: string) => invoke<string>("read_binary_file", { path });

export const readTextFile = (path: string) => invoke<string>("read_text_file", { path });

/** 写入文本文件（UTF-8，覆盖）。路径来自系统保存对话框。快捷键配置导出用。 */
export const writeTextFile = (path: string, contents: string) =>
  invoke<void>("write_text_file", { path, contents });

/** 返回候选路径里第一个存在的（探测 Edge/Chrome 安装位置）。 */
export const firstExistingPath = (paths: string[]) =>
  invoke<string | null>("first_existing_path", { paths });

/** 用无头浏览器把本地 HTML 打印成 PDF 文件（导出 PDF 文件的落盘通道）。 */
export const exportPdfViaBrowser = (browserPath: string, htmlPath: string, pdfPath: string) =>
  invoke<void>("export_pdf_via_browser", { browserPath, htmlPath, pdfPath });

/** 开始监听仓库变化（Rust 侧 notify，带去抖）。 */
export const watchVault = (vault: string) => invoke<void>("watch_vault", { vault });

/** 把仓库目录加入 asset 协议白名单，供加载库内图片。 */
export const allowAssetDir = (vault: string) => invoke<void>("allow_asset_dir", { vault });

/** 把一个任意目录（壁纸轮换目录，0.32）加入 asset 协议白名单。 */
export const allowAssetAnyDir = (dir: string) => invoke<void>("allow_asset_any_dir", { dir });

/** 列出目录下的图片文件（直接子文件，绝对路径，按路径排序）。壁纸轮换用（0.32）。 */
export const listDirImages = (dir: string) => invoke<string[]>("list_dir_images", { dir });

/** 确保一个任意绝对路径的目录存在（不存在则创建），返回其中直接子项数。
 * 云端仓库落地用（0.32.2）：>0 表示非空，前端应拦下换空目录。 */
export const ensureDirectory = (dir: string) => invoke<number>("ensure_directory", { dir });

/** 本机已配置过同步的仓库的云端名集合（扫配置目录全部 sync-state*.json）。
 * 云端仓库列表过滤「已在本机」用（0.32.2）。 */
export const localSyncedVaults = () => invoke<string[]>("local_synced_vaults");

export interface HotkeyCheck {
  combo: string;
  /** free / occupied / own / invalid */
  status: string;
}

/** 试探性检测一组快捷键是否被其他程序系统级占用（注册成功即注销还原）。
 * own 传本程序当前注册的组合（全局截图键），它们标 own 不算冲突。 */
export const checkHotkeyConflicts = (combos: string[], own: string[]) =>
  invoke<HotkeyCheck[]>("check_hotkey_conflicts", { combos, own });

// ---------------- 全局截图 + OCR（仅桌面，0.20） ----------------

export interface ScreenCapture {
  /** PNG 内容的 base64（无 data: 前缀）。 */
  imageBase64: string;
  width: number;
  height: number;
}

/** 抓取整个虚拟屏幕为 PNG（base64）。 */
export const screenshotCapture = () => invoke<ScreenCapture>("screenshot_capture");

/**
 * 对一段 PNG（base64）做 OCR，返回识别出的纯文本。
 * 0.40.12（12-23 反馈「识别图片时中文之间会有空格」）：WinRT OCR 按词拼空格，
 * 中文被拆成单字后输出满屏空格——统一在出口规范化（图片预览/灯箱/截图弹窗共用）。
 */
export const screenshotOcr = (imageBase64: string) =>
  invoke<string>("screenshot_ocr", { imageBase64 }).then(normalizeOcrText);

/**
 * 注册/更换全局截图快捷键（空串 = 取消注册）。
 * 返回本进程是否真的持有热键：false = 让位给了兄弟窗口（先启动的进程持有），
 * 前端据此置"未持有"标志，等窗口聚焦时重试接管。
 */
export const setScreenshotHotkey = (hotkey: string) =>
  invoke<boolean>("set_screenshot_hotkey", { hotkey });

/** 订阅全局截图快捷键按下事件（Rust 侧插件 handler 发出）。 */
export function onScreenshotHotkey(handler: () => void): Promise<UnlistenFn> {
  return listen("screenshot-hotkey", () => handler());
}

/**
 * 扫描同步范围内的笔记，返回每个文件的同步哈希（**不返回内容**）。
 *
 * 同步口径 = 已剥离 BOM 的正文 UTF-8 字节的 SHA-256，这是与 Obsidian 插件对齐过的
 * 结果（详见 `docs/M3-实现说明.md`）。逐文件读盘与哈希都在 Rust 侧做完，前端一次
 * IPC 拿到整张表。
 */
export const syncScan = (vault: string, scope: string, folder: string) =>
  invoke<SyncScanResult>("sync_scan", { vault, scope, folder });

/**
 * 发一次 HTTP 请求。
 *
 * 走 Rust 而不是渲染进程的 `fetch`：后端没有配置 CORS 响应头，WebView 的源
 * （`http://tauri.localhost`）不在白名单里，页面里发不出去。而且同步要带账号密码
 * 与 JWT，放在页面脚本能直接读到的地方也没必要。
 *
 * 这一层**不解释业务状态码**：401 要不要续期、404 是不是"云端没有这个附件"，
 * 都是同步逻辑的事。
 */
export const httpRequest = (options: HttpRequestOptions) =>
  invoke<HttpResponse>("http_request", {
    method: options.method,
    url: options.url,
    headers: options.headers ?? [],
    bodyText: options.bodyText ?? null,
    bodyBase64: options.bodyBase64 ?? null,
    timeoutMs: options.timeoutMs ?? null,
    tls: options.tls ?? null,
  });

/** AI agent 的 shell 命令结果（用户确认后才会调用）。 */
export interface ShellCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 在指定目录执行一条非交互命令；桌面需要 Git Bash，移动端用 sh。 */
export const runShellCommand = (command: string, cwd: string | null, timeoutMs = 60_000) =>
  invoke<ShellCommandResult>("run_shell_command", { command, cwd, timeoutMs });

/** 读取本机同步状态（JSON 文本）。不存在返回 null（首次使用不是错误）。 */
export const syncStateLoad = () => invoke<string | null>("sync_state_load");

/** 写入本机同步状态。 */
/** 批量同步：读取某个仓库的独立同步状态（不存在返回 null）。 */
export const syncStateLoadFor = (name: string) => invoke<string | null>("sync_state_load_for", { name });

/**
 * 批量同步：写某个仓库的独立同步状态（原子写）。
 * 注意参数名是 **text**——Rust 命令签名是 `text: String`，此前传成 `state`
 * 一直被 Tauri 以缺参数拒绝，per-vault 状态（批量轮游标/哈希）从未落过盘
 * （0.24 批测抓出来：每轮批量同步都在全量重拉，冲突裁决也留不到下一轮）。
 */
export const syncStateSaveFor = (name: string, state: string) =>
  invoke<void>("sync_state_save_for", { name, text: state });

export const syncStateSave = (text: string) => invoke<void>("sync_state_save", { text });

/** 被范围内笔记引用到、且本地存在的附件（已解析出路径）。 */
export interface ReferencedAttachment {
  path: string;
  name: string;
  size: number;
  modified: number;
}

/** 被引用、但本地没有的附件：只能带着文件名去云端问。 */
export interface MissingAttachment {
  name: string;
  /** 引用它的笔记路径。服务端解析同名文件时优先看这个目录（与 Obsidian 一致）。 */
  from: string;
}

export interface AttachmentScanResult {
  referenced: ReferencedAttachment[];
  missing: MissingAttachment[];
}

/**
 * 扫描被范围内笔记引用到的附件：本地有的给路径，本地缺的给名字。
 *
 * 与插件同一套策略——按引用扫，不按目录扫：粘贴图片的落点取决于用户配置，盯目录必然
 * 漏；按引用扫与落点无关。没被任何笔记引用的图片不上云，不镜像无用的二进制。
 */
export const syncScanAttachments = (vault: string, scope: string, folder: string) =>
  invoke<AttachmentScanResult>("sync_scan_attachments", { vault, scope, folder });

/** 附件的原始字节（base64）与哈希。同步上传用。 */
export interface BinaryContent {
  path: string;
  base64: string;
  sha256: string;
  size: number;
  modified: number;
}

/** 读取附件的原始字节。不做任何规范化。 */
export const readBinary = (vault: string, path: string) =>
  invoke<BinaryContent>("read_binary", { vault, path });

/** 把附件写到**指定路径**（允许覆盖、逐级建目录），返回实际写入的哈希。 */
export const writeBinary = (vault: string, path: string, dataBase64: string) =>
  invoke<{ path: string; sha256: string; bytes: number }>("write_binary", {
    vault,
    path,
    dataBase64,
  });

/** 压缩包内的一条附件：包内名称 + 仓库相对路径。 */
export interface NoteZipEntry {
  name: string;
  path: string;
}

/** 幂等创建仓库内目录（已存在直接成功，不改名）。 */
export const ensureVaultDir = (vault: string, dir: string) =>
  invoke<string>("ensure_vault_dir", { vault, dir });

/**
 * 把仓库根的功能/设置文件迁进 `.quicknote/`（0.39.53）：幂等，目标已存在则跳过。
 * 返回本次实际移动的文件名。
 */
export const migrateQuicknoteFiles = (vault: string) =>
  invoke<string[]>("migrate_quicknote_files", { vault });

/**
 * 导出笔记压缩包（0.39.50）：正文由前端传入（引用已改写为包内路径），
 * 附件从仓库逐条读取。返回压缩包字节数。
 */
export const exportNoteZip = (
  vault: string,
  noteName: string,
  noteContent: string,
  entries: NoteZipEntry[],
  dest: string,
) => invoke<number>("export_note_zip", { vault, noteName, noteContent, entries, dest });

/**
 * 订阅仓库变化事件。回调收到的是仓库相对路径列表（已去抖、已排序）。
 * 返回取消订阅函数。
 */
export function onVaultChanged(handler: (paths: string[]) => void): Promise<UnlistenFn> {
  return listen<string[]>("vault-changed", (event) => handler(event.payload));
}

// ---- 开机自启（0.38 用户反馈「添加开机自启功能设置」，桌面专用）-----------------
// 走 tauri-plugin-autostart：Windows 落注册表 Run 键。插件只在桌面注册，移动端
// 调用会失败——统一 try/catch 回退（isEnabled=false / enable/disable 抛错给调用方）。

/** 当前是否已开启开机自启；插件不可用（移动端/未注册）返回 false。 */
export async function autostartIsEnabled(): Promise<boolean> {
  try {
    const { isEnabled } = await import("@tauri-apps/plugin-autostart");
    return await isEnabled();
  } catch {
    return false;
  }
}

/** 开启开机自启；失败抛出（调用方提示）。 */
export async function autostartEnable(): Promise<void> {
  const { enable } = await import("@tauri-apps/plugin-autostart");
  await enable();
}

/** 关闭开机自启；失败抛出（调用方提示）。 */
export async function autostartDisable(): Promise<void> {
  const { disable } = await import("@tauri-apps/plugin-autostart");
  await disable();
}

// ---------------------------------------------------------------- 测试版更新（M9 门户配套）

/** 测试版检查结果（Rust beta_update_check 的返回）。 */
export interface BetaCheckInfo {
  available: boolean;
  version: string;
  notes: string;
}

/**
 * 检查测试版更新（桌面）。清单地址指向 daily-sync 服务器，端点切换必须在
 * Rust 侧完成（updater 插件的 JS API 不支持换端点），所以这里只是 invoke。
 */
export const betaUpdateCheck = (manifestUrl: string) =>
  invoke<BetaCheckInfo>("beta_update_check", { manifestUrl });

/**
 * 下载并安装测试版（桌面）。下载进度走 `qn-beta-update-progress` 事件
 * （0-100 整数），安装完成进程直接重启（NSIS 安装器接手收尾并拉起新版本）。
 */
export const betaUpdateInstall = (manifestUrl: string) =>
  invoke<void>("beta_update_install", { manifestUrl });

// ---------------------------------------------------------------- 任务栏红点（0.39.55）

/** 设置/清除任务栏图标红点（Windows overlay icon；其他平台静默忽略）。 */
export const setTaskbarBadge = (visible: boolean) =>
  invoke<void>("set_taskbar_badge", { visible });
