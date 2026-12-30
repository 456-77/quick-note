/**
 * 同步的纯逻辑：状态形状、范围判定、以及**冲突决策**。
 *
 * 这里刻意不放任何 IO。冲突策略（"本地改过没有、云端改过没有、谁赢"）是同步里唯一
 * 会造成数据丢失的部分，把它压成几个纯函数，才能在 Node 里把每个分支都断言到；
 * 真正读盘、写盘、发请求的编排在 `syncEngine.ts` 里。
 *
 * 协议与阈值逐条对齐 Obsidian 插件（`quick-daily-note/sync.ts`），因为两边共用同一个
 * 服务端与同一份仓库：常量一旦分叉，最轻的后果是两边互相把对方推的变更又推一遍。
 */

import { DAILY_CONFIG_FILE } from "./daily.ts";
import { LEGACY_DAILY_CONFIG_FILE, QUICKNOTE_DIR } from "./functionalFiles.ts";
import { mergeTodos, parseSnapshot, TODO_SYNC_PATH, type TodoMap } from "./todos.ts";

/** 本设备独立的同步配置与状态（落盘在应用配置目录，**不进仓库**）。 */
export interface SyncDeviceState {
  /**
   * 这份状态属于哪个仓库（仓库目录的绝对路径）。
   *
   * 状态文件是**按设备一份**的，而游标与各文件哈希是"我在**这个**仓库里看到过什么"。
   * 换仓库时如果把它们带过去，路径相同的文件（`日记/2026-09-15.md` 这种在两边都常见）
   * 会被当成"本地改过"而全推一遍，或更糟——被当成"云端已删"而误删本地文件。
   * 所以换仓库时游标与哈希必须归零，由 {@link adaptStateToVault} 统一处理。
   */
  vault: string;
  /** 后端地址，如 http://your-server:8080 */
  serverUrl: string;
  /** 服务端账号（与 Web 登录同一套用户体系）。 */
  username: string;
  /** 服务端密码。**明文，与插件一样**；它必须在设备本地，绝不能进仓库。 */
  password: string;
  /** 自动同步开关（关掉后只有手动触发）。 */
  enabled: boolean;
  /** 推送范围：folder=日记文件夹，vault=整个库（均限 `.md`，且排除点开头目录）。 */
  scope: "folder" | "vault";
  /**
   * 服务端仓库名。
   *
   * 服务端按 `(用户, 仓库名)` 定位，Obsidian 插件填的是 `app.vault.getName()`
   * （即库文件夹的名字）。Quick Note 打开的是同一个目录，名字默认就取文件夹名；
   * 留空即走默认。允许显式改，是为了应对"文件夹名与 Obsidian 库名不一致"
   * （边同步边改名、或库根被移动过）——那时不写清楚就会同步到**另一个**云端仓库，
   * 表现为"同步成功了，但数据没过来"。
   */
  vaultName: string;
  /** 拉取游标（已同步到的仓库版本号），0 表示全新。 */
  cursor: number;
  /** path -> 上次同步时的内容同步哈希。冲突判定与"跳过无变化推送"的依据。 */
  hashes: Record<string, string>;
  /**
   * 附件 path -> 上次同步时的内容 SHA-256。与 `hashes` 分开存：
   * 正文参与冲突判定，附件有自己的上传方式与体积上限（正文 1MB / 附件 200MB），
   * 混在一起会让「本地改过没有」的判断在两类文件之间串味。
   */
  attachmentHashes: Record<string, string>;
  /**
   * 附件 path -> `${mtime}:${size}`，纯属省算力的旁路缓存：附件动辄几 MB，
   * 每个周期把所有被引用的附件读一遍重算哈希太浪费，时间戳与大小都没变就跳过读取。
   * 它只是优化——缺失或过期只会多算一次哈希，判定始终以 `attachmentHashes` 为准。
   */
  attachmentStamps: Record<string, string>;
  /** 上次成功同步的时间戳（ms），0=从未。 */
  lastSyncAt: number;
  /**
   * 各仓库记住的自动同步开关（归一化仓库路径 -> 开关）。
   *
   * 用户反馈（0.20）："已经在设置中启用同步，每次重新打开仓库又得重新点击同步选项"。
   * 停用仍是换仓库时的默认（0.13 的安全语义：带着上一仓库的开关全量推送太危险），
   * 但每个仓库**用户明确选过**的开关要记住——切回来时恢复，而不是每次都重选。
   */
  enabledByVault: Record<string, boolean>;
  /** 服务端签发的 refreshToken（30 天滚动轮换），用于静默续期 accessToken。 */
  refreshToken: string;
  /**
   * 待用户裁决的冲突（本地与云端都改过）。进入这份名单的文件**扣住不推**：
   * 既不自动推本地（会覆盖云端，正是要避免的），也不自动采纳云端（会丢本地改动），
   * 直到用户在冲突面板里二选一。随状态文件持久化——否则重启后推送扫描会把
   * 扣住的文件当成普通本地修改推上去，裁决就失去意义了。
   */
  pendingConflicts: PendingConflict[];
  /**
   * 0.40.24「仓库加密访问」：该仓库已开启云端端到端加密。
   * 开启后正文与附件都以密文（信封 / QNC1 分块）上传，服务端只收密文。
   * 换仓库时与游标一起重置（见 adaptStateToVault）。
   */
  encrypted: boolean;
  /**
   * 云端密钥包（客户端密码派生 KEK 包裹 DEK 的 JSON）的本地缓存：解锁时用密码
   * 解开它得到 DEK；空串表示还没从云端拉过（解锁时补拉）。**本身是加密的**，可落盘。
   */
  vaultKeyBlob: string;
  /**
   * 附件 path -> 上次同步时**云端密文**的 SHA-256。加密模式下 AES-GCM 每次随机 IV，
   * 同一明文每次加密的密文都不同——本地明文 sha（attachmentHashes）无法与云端密文
   * sha（pull 下发/ETag）直接比较，改用这张表判断「云端是否变了」。非加密模式也记录
   *（=明文 sha），便于开启/关闭加密时切换口径。
   */
  attachmentCloudHashes: Record<string, string>;
  /**
   * 一次性「全部重新上传」标记（0.40.24 开启/关闭加密时置位）：哈希照旧保留
   *（冲突判定不受影响），但扫描把范围内所有文件/附件都排进上传队列、doFlush 也
   * 不因「哈希一致」跳过——让云端内容整体换成密文（或关闭后换回明文）。一轮成功
   * 同步完成后自动清除（见 SyncEngine.syncNow）。不跨仓库（adaptStateToVault 重置）。
   */
  rescanAll: boolean;
  /**
   * 0.40.28 离线恢复密钥包裹（客户端生成的密钥包裹 DEK，本地缓存；云端 vaults.recovery_key_blob
   * 同步一份）。忘记密码且收不到邮箱验证码时凭离线保存的恢复密钥解出 DEK。
   */
  recoveryKeyBlob: string;
  /**
   * 0.40.28 本地磁盘加密是否已就绪（本地所有文件都是 QNL1 密文且标记文件存在）。
   * 旧版 0.40.24~0.40.27 的 encrypted=true 仓库没有这个字段 → 解锁后自动迁移本地文件。
   */
  localEncrypted: boolean;
  /**
   * 本地加密迁移进度标记（崩溃恢复）：encrypt=正在/待把明文加密成密文；decrypt=关闭加密时
   * 正在/待把密文解回明文；空串=无挂起迁移。切换仓库时重置。
   */
  localPending: "" | "encrypt" | "decrypt";
}

/** 一条等待用户裁决的同步冲突。`remoteContent` 为 null 表示云端已删除（选云端 = 删本地）。 */
export interface PendingConflict {
  path: string;
  kind: "note" | "attachment";
  remoteContent: string | null;
  /** 附件冲突时云端内容的 SHA-256；连同 remoteContent 为 null 一起表示「云端已删除」。 */
  remoteSha256?: string;
}

/** 附件同步（M3 范围外）也要用到的占位状态，保持与插件同一份字段，便于将来接上。 */
export const DEFAULT_SYNC_STATE: SyncDeviceState = {
  vault: "",
  serverUrl: "",
  username: "",
  password: "",
  enabled: false,
  scope: "folder",
  vaultName: "",
  cursor: 0,
  hashes: {},
  attachmentHashes: {},
  attachmentStamps: {},
  lastSyncAt: 0,
  refreshToken: "",
  pendingConflicts: [],
  enabledByVault: {},
  encrypted: false,
  vaultKeyBlob: "",
  attachmentCloudHashes: {},
  rescanAll: false,
  recoveryKeyBlob: "",
  localEncrypted: false,
  localPending: "",
};

/** 仓库路径的归一化键：分隔符统一、去尾分隔符、忽略大小写（Windows 盘符/目录大小写不稳）。 */
export function normalizeVaultKey(vault: string): string {
  return vault.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 每仓库同步状态文件（`sync-state-<key>.json`）的文件名键。
 *
 * **为什么按仓库拆文件**：多窗口 = 多个进程共用同一个配置目录。此前所有窗口写
 * **同一份** `sync-state.json`，后写的把先写的游标/哈希整个换掉——被换掉的那个
 * 仓库的窗口重启后游标回退、全量重拉，凡是有未推送本地改动的文件都被判成冲突
 * （0.27 用户反馈：冲突横幅反复出现）。按仓库拆开后各窗口各写各的文件。
 *
 * 键取**整条路径**（不是文件夹名）：不同目录下的同名仓库各有各的状态。文件
 * 系统不接受的字符（盘符冒号、分隔符、空白）逐个换成 `~`（不折叠连续串——
 * 折叠会让 `a:b` 与 `a::b` 撞名）；中文等其余合法字符保留。`~` 本身合法但
 * 极少出现在目录名里，残余歧义概率可忽略（真撞了也只是共享游标，多拉几轮）。
 */
export function vaultStateKey(vault: string): string {
  return normalizeVaultKey(vault).replace(/[^a-z0-9_\-\u4e00-\u9fff]/g, "~");
}

/** 同一个仓库的两种写法（对话框选择 vs 启动参数推导）视为相等。 */
export function sameVaultPath(a: string, b: string): boolean {
  return a !== "" && b !== "" && normalizeVaultKey(a) === normalizeVaultKey(b);
}

/**
 * 把状态对齐到当前仓库：换过仓库就丢掉游标与哈希。
 *
 * 保留的只有与仓库无关的部分：服务端地址、账号密码、范围、refreshToken
 * （它是**账号级**的，不是仓库级的）。
 *
 * 云端仓库名（vaultName）**不能**跨仓库保留（0.40.5 修复）：0.33.1 起它按仓库
 * 各自保存在 per-vault 状态文件里，也不再写进共享薄配置。换仓库时若把它带过去，
 * 新仓库会同步到**旧仓库的云端仓库**——表现为「移动端切换仓库后发现自动同步会
 * 同步原来仓库的内容」（本地与云端撞出大量冲突）。换仓库时清空它，回落到新仓库
 * 文件夹名，与首次打开一个仓库一致；同一仓库重开（路径写法不同）仍然保留。
 *
 * 自动同步开关：换仓库时默认停用仍是刻意为之（0.13 用户要求）——带着上一仓库的开关
 * 直接全量推送可能把不想同步的东西推上去。但用户在某个仓库里**明确选过**的开关按
 * 仓库记进 {@link SyncDeviceState.enabledByVault}，切回该仓库时恢复，不再要求每次重选
 * （0.20 用户反馈）。当前仓库自身重开（含路径写法不同、大小写差异）则原样保留全部状态。
 */
export function adaptStateToVault(state: SyncDeviceState, vault: string): SyncDeviceState {
  if (sameVaultPath(state.vault, vault)) return state;
  const enabledByVault = { ...state.enabledByVault };
  if (state.vault !== "") enabledByVault[normalizeVaultKey(state.vault)] = state.enabled;
  const switchedVault = state.vault !== "";
  return {
    ...state,
    vault,
    vaultName: switchedVault ? "" : state.vaultName,
    enabled: enabledByVault[normalizeVaultKey(vault)] ?? false,
    enabledByVault,
    cursor: 0,
    hashes: {},
    attachmentHashes: {},
    attachmentStamps: {},
    lastSyncAt: 0,
    pendingConflicts: [],
    // 0.40.24：加密状态与密钥包属于具体仓库，换仓库必须清掉（否则会拿旧仓库的
    // 密钥包/加密标记去解锁或加密新仓库——与 vaultName 同一个「不能跨仓库」教训）
    encrypted: false,
    vaultKeyBlob: "",
    attachmentCloudHashes: {},
    rescanAll: false,
    recoveryKeyBlob: "",
    localEncrypted: false,
    localPending: "",
  };
}

/**
 * 从持久化数据恢复同步状态。
 *
 * `hashes` 必须**深拷贝**：`{ ...DEFAULT_SYNC_STATE }` 是浅拷贝，多个实例会共享同一个
 * 默认表对象——插件侧因为这条踩过一次事故（一台设备的状态"串"到另一台，新设备把全部
 * 文件误判为本地离线删除而推墓碑）。这里同样不能省。
 *
 * 返回的状态**尚未对齐仓库**，调用方应当接着走 {@link adaptStateToVault}。
 */
export function normalizeSyncState(raw: Partial<SyncDeviceState> | null | undefined): SyncDeviceState {
  return {
    ...DEFAULT_SYNC_STATE,
    ...raw,
    vault: typeof raw?.vault === "string" ? raw.vault : "",
    hashes: { ...(raw?.hashes ?? {}) },
    attachmentHashes: { ...(raw?.attachmentHashes ?? {}) },
    attachmentStamps: { ...(raw?.attachmentStamps ?? {}) },
    scope: raw?.scope === "vault" ? "vault" : "folder",
    cursor: typeof raw?.cursor === "number" && raw.cursor >= 0 ? raw.cursor : 0,
    lastSyncAt: typeof raw?.lastSyncAt === "number" ? raw.lastSyncAt : 0,
    enabledByVault: Object.fromEntries(
      Object.entries(raw?.enabledByVault ?? {}).filter(([, v]) => typeof v === "boolean"),
    ),
    pendingConflicts: Array.isArray(raw?.pendingConflicts)
      ? raw.pendingConflicts.filter(
          (item): item is PendingConflict =>
            typeof item?.path === "string" &&
            (item.kind === "note" || item.kind === "attachment") &&
            (typeof item.remoteContent === "string" || item.remoteContent === null),
        )
      : [],
    encrypted: raw?.encrypted === true,
    vaultKeyBlob: typeof raw?.vaultKeyBlob === "string" ? raw.vaultKeyBlob : "",
    attachmentCloudHashes: { ...(raw?.attachmentCloudHashes ?? {}) },
    rescanAll: raw?.rescanAll === true,
    recoveryKeyBlob: typeof raw?.recoveryKeyBlob === "string" ? raw.recoveryKeyBlob : "",
    localEncrypted: raw?.localEncrypted === true,
    localPending:
      raw?.localPending === "encrypt" || raw?.localPending === "decrypt" ? raw.localPending : "",
  };
}

export type SyncStatusKind = "off" | "syncing" | "ok" | "error";

/** 本地修改后延迟推送的静默期：防抖合并连续输入。 */
export const PUSH_DEBOUNCE_MS = 3000;
/** 周期性全量同步间隔。 */
export const SYNC_INTERVAL_MS = 5 * 60 * 1000;
/** 启动后延迟首同步，等界面与文件索引就绪。 */
export const STARTUP_DELAY_MS = 5000;
/** 服务端限制：单批 ≤200 条。 */
export const MAX_BATCH = 200;
/**
 * 服务端限制：单条内容 ≤4MB（按 Java String 长度，即 UTF-16 代码单元数）。
 *
 * 2026-12-14 用户反馈「工作文件/国寿/access_log.md 超过 1MB 上限，本条已跳过」——
 * 真实日志笔记 1.5MB，1MB 的门槛直接把它挡在云同步之外。DB 列是 MEDIUMTEXT
 * （16MB 字节），4MB 字符按 UTF-8 最坏 12MB 字节仍在列上限内，留出余量；
 * 再大就该拆笔记而不是硬塞。daily-sync 的 SyncPushRequest @Size 同口径。
 */
export const MAX_CONTENT_CHARS = 4_194_304;
/**
 * 单批推送的正文总字符预算（≈8MB）：服务端 ApiBodyLimitFilter 对非附件请求体
 * 限 64MB，而 JSON 里中文按 UTF-8 3 字节展开。单条 4MB 字符的笔记最坏占 12MB
 * 字节，批内预算按 8MB 字符算，最坏约 24MB 字节 + 转义，离 64MB 有一倍余量。
 * 超过预算就切下一批，避免 200 条大笔记一批发出被服务端 413 整批拒掉。
 */
export const MAX_BATCH_CHARS = 8_388_608;
/** 拉取分页大小（服务端上限 500，取满即 hasMore=true）。 */
export const PULL_LIMIT = 500;
/** 服务端限制：path ≤255 字符。 */
export const MAX_PATH_CHARS = 255;

/**
 * 服务端单文件上限 200MB（0.39.26 从 50MB 放宽：handTraining 里 80MB 的视频
 * 实锤「同步文件过大还是会有报错」——50MB 挡住后哈希永远记不上，每个同步周期
 * 都白读两遍文件再刷一次报错横幅）。daily-sync.attachments.max-file-bytes 同步
 * 改默认值，nginx client_max_body_size 224m。本地先挡一道，省一次注定被 413 拒的上传。
 */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
/**
 * 每个同步周期最多补下多少个附件、多少字节。
 *
 * 新设备首次同步/重置全量对账时云端可能挂着几百个附件（0.40.6 实测 inbox 仓库
 * 10-28 起 281 个）：此前每轮 20 个 / 200MB 且要等 5 分钟下一轮，手机用户几十
 * 分钟都补不完，看起来像「附件丢了」。现在单轮额度提到 100 个 / 300MB，并且
 * 引擎在还有推迟项时自动快速续跑下一轮（ATTACHMENT_FOLLOWUP_MS），不再干等
 * 5 分钟周期。被跳过的下一轮仍会从引用重新推导出来，不会漏。
 */
export const ATTACHMENT_DOWNLOAD_PER_CYCLE = 100;
export const ATTACHMENT_DOWNLOAD_BYTES_PER_CYCLE = 300 * 1024 * 1024;
/** 附件下载额度用尽后，自动续跑下一轮的间隔（0.40.6；原先是等 5 分钟周期）。 */
export const ATTACHMENT_FOLLOWUP_MS = 1500;

/** 取路径的文件名部分。 */
export function basenameOf(path: string): string {
  return path.substring(path.lastIndexOf("/") + 1);
}

/**
 * 路径是否在推送范围内。
 *
 * 与 Rust 侧 `vault::in_sync_scope` 同一套规则，两处都留着是因为判定发生的位置不同：
 * Rust 在扫描时过滤（避免为不该同步的文件算哈希），这里在拉取应用前判断（决定一条
 * 远端记录该不该落到本地）。两边都**区分 `.md` 大小写**——服务端的扩展名白名单是
 * `endsWith(".md")`，`笔记.MD` 推上去会让整批 400 被拒。
 */
export function inScope(path: string, scope: SyncDeviceState["scope"], folder: string): boolean {
  if (!path.endsWith(".md")) return false;
  if (path.split("/").some((segment) => segment.startsWith("."))) return false;
  if (scope === "vault") return true;
  const trimmed = folder.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (trimmed === "") return true;
  return path.startsWith(`${trimmed}/`);
}

/** 服务端地址归一化：去掉尾部斜杠；没写协议就按 http 补（本地联调常只写 ip:port）。 */
export function baseUrl(serverUrl: string): string {
  const base = serverUrl.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(base) ? base : `http://${base}`;
}

/**
 * 从响应头里取值，**大小写无关**。
 *
 * 键的大小写没有契约保证（Node/浏览器普遍小写化，但服务端框架未必），
 * 所以一律按小写比对，别用 `headers["x-xxx"]` 直接取。附件同步（下一步）要用它
 * 读 `X-Attachment-Path`——服务端按"同目录优先 → 最短路径 → 字典序"解析出的真实路径。
 */
export function headerValue(
  headers: { name: string; value: string }[],
  name: string,
): string | undefined {
  const wanted = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === wanted) return header.value;
  }
  return undefined;
}

/**
 * 从仓库路径推出默认的云端仓库名：取最后一段目录名。
 *
 * 与 Obsidian 的 `app.vault.getName()` 对齐（它返回的就是库文件夹的名字）。
 * 末尾的分隔符（`D:\notes\`）先去掉，否则会取到空串。
 */
export function defaultVaultName(vaultPath: string): string {
  const trimmed = vaultPath.trim().replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/**
 * 云端仓库名是否像「本地路径」（0.39.22 用户要求加防护）。
 *
 * 事故现场（2026-11-18）：另一台设备的同步状态里 vaultName 是整条路径
 * `D:\study\inbox`（历史版本残留），它把内容推进了一个名为该路径的云端仓库——
 * 两台设备各自「已同步」却永远看不到对方。名称里出现路径分隔符或盘符冒号，
 * 几乎必然是误配（正常仓库名就是文件夹名，不含这些字符），一律按未设置处理。
 */
export function isPathLikeVaultName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === "") return false;
  return /[\\/:]/.test(trimmed);
}

/**
 * 生效的云端仓库名：配置值正常就用它，像路径则回落文件夹名（防护见上）。
 * `fallback` 由调用方用 {@link defaultVaultName} 给出（本模块不做路径语义）。
 */
export function effectiveVaultName(configured: string, fallback: string): string {
  const trimmed = configured.trim();
  if (trimmed === "" || isPathLikeVaultName(trimmed)) return fallback;
  return trimmed;
}

// ---------------------------------------------------------------- 冲突决策

/** 本地此刻的状态（由调用方查出来，本模块不做 IO）。 */
export interface LocalFileState {
  /** 路径上**存在文件**。 */
  exists: boolean;
  /** 本地内容的同步哈希；文件不存在时为 null。 */
  hash: string | null;
}

/** 一条远端记录要做什么。 */
export type RecordAction =
  /** 内容已一致，只记下哈希。 */
  | "noop-identical"
  /** 云端胜：把远端内容写到本地。 */
  | "adopt-remote"
  /** 本地胜（双边都改过）：保留本地，重新推送。 */
  | "keep-local"
  /** 云端还停在本设备上次推的那份、本地又改了：不是冲突，继续推。 */
  | "push-local"
  /** 跟随云端删除（进回收目录）。 */
  | "delete-local"
  /** 云端已删而本地改过：本地胜，重新推送复活。 */
  | "resurrect-local"
  /** 本地文件已不在、而上次同步的正是远端这份：推墓碑。 */
  | "push-delete"
  /** 云端新增（或本地没有这个文件）：在本地重建。 */
  | "create-local";

export interface RecordDecisionInput {
  remoteDeleted: boolean;
  /** 远端内容的同步哈希（墓碑时为 null）。 */
  remoteHash: string | null;
  /** 本字段（`state.hashes[path]`）：上次同步时双方一致的那一份。undefined = 本设备不知道它。 */
  knownHash: string | undefined;
  local: LocalFileState;
}

/**
 * 冲突策略（**本地改动胜出 + 回推**），与插件逐条一致，只有一处刻意的差别（见下）。
 *
 * 判断的依据只有三个哈希：**上次同步时的**（`knownHash`）、**本地的**、**远端的**。
 * 三种关系对应三种处理：
 *
 * - 本地 == 远端 → 无事可做；
 * - 本地 == 上次同步值（本地没动过） → 采纳云端；
 * - 以上都不是（本地动过、云端也动过） → 本地胜，重新推送。
 *
 * 之所以用"本地 == 上次同步值"而不是记录修改时间：时间戳跨设备不可比（时钟偏差、
 * 时区、夏令时），而哈希是内容本身的指纹。
 *
 * ## 与插件的唯一差别：`knownHash === undefined` 且本地有文件时，本地胜
 *
 * 插件把这个情况当成"本地没动过"，用云端内容直接覆盖本地。它这么做是乐观假设
 * "本设备不认识这个文件 = 这个文件不是我的改动"。但在我们的应用里有个高概率场景
 * 会踩中它：**同步状态损坏后点「重置同步状态」**（哈希全清）。那一刻每个本地文件都
 * 变成"不认识"，云端内容会成片覆盖本地——把一次读取失败放大成一次全库回滚。
 *
 * 反过来（本地胜）不会死循环：本地内容先推上去，对方的 `knownHash` 等于它自己的
 * 旧内容，于是对方采纳我们的版本，两侧收敛。代价只是"两边都改过又都失忆"时由本地赢。
 */
export function decideRecord(input: RecordDecisionInput): RecordAction {
  const { remoteDeleted, remoteHash, knownHash, local } = input;

  if (remoteDeleted) {
    if (!local.exists) {
      // 本地也没有：什么都不用做（哈希由调用方清除）
      return "noop-identical";
    }
    if (knownHash === undefined || local.hash === knownHash) {
      // 本地未改动（或本设备不认识它）-> 跟随云端删除
      return "delete-local";
    }
    // 本地有未同步的修改 + 云端已删 -> 本地胜，重新推送复活
    return "resurrect-local";
  }

  if (local.exists) {
    if (local.hash === remoteHash) return "noop-identical";
    if (knownHash !== undefined && local.hash === knownHash) return "adopt-remote";
    // 云端还停在本设备上次推的那份（remote == known），本地又改了：这不是
    // 双边改动，继续把本地推上去即可。0.39.20 补的分支——推送不推进游标，
    // 下一轮 pull 会把上一推拉回来；此前这条路径落进 keep-local 被当成冲突
    // 扣住（dirty 被撤、conflictHold 写进状态文件），批量轮/多窗口下第二条
    // 速记起永远推不出去，直到用户手动开仓裁决（0.39.19 用户实锤：
    // 「添加完速记收件仓库不会自动同步」的第二天障）。
    if (knownHash !== undefined && knownHash === remoteHash) return "push-local";
    return "keep-local";
  }

  if (knownHash !== undefined && knownHash === remoteHash) {
    // 上次同步的就是这一份、而本地文件已不在 -> 本地删除没推上去，补一个墓碑
    return "push-delete";
  }
  // 云端新文件（或云端改过而本地没有）-> 云端胜，重建
  return "create-local";
}


// ---------------------------------------------------------------- 附件

/**
 * 路径是否走附件（字节）通道：非 .md（区分大小写）即附件（M8 全类型同步，与
 * Rust 侧 `vault::is_attachment_path` 同一套规则）。
 * 待办快照是虚拟文件走正文通道，盘上残留的同名文件不参与；点开头路径段排除。
 *
 * 库内配置 `quick-daily-note.json` 也排除（0.39.3 用户反馈「更新后设置项被重置」）：
 * 它是多端各自读写的共享配置（M8 的「非 .md 即附件」判定会把它整份双向同步），
 * 任何一台设备上的旧副本都会在下一轮同步里整文件覆盖其他端——更新重启后的第一轮
 * 同步拉下云端旧副本，就是那次"设置被重置"。且配置里可能有插件凭据
 * （emailAccessKey），整份上传等于把凭据送到服务端（todos.ts 头注警告过的事）。
 */
export function isAttachmentPath(path: string): boolean {
  if (path.endsWith(".md")) return false;
  if (path === TODO_SYNC_PATH || path === "daily-sync-todos.json") return false;
  if (path === DAILY_CONFIG_FILE || path === LEGACY_DAILY_CONFIG_FILE) return false;
  // 0.39.53：功能文件迁进 .quicknote/ 后要参与同步；只放行第一段 .quicknote，
  // 其余点开头路径仍排除（与 Rust 侧 is_attachment_path 同口径）。
  const segments = path.split("/");
  return !segments.some(
    (segment, index) =>
      segment.startsWith(".") && !(index === 0 && segment === QUICKNOTE_DIR),
  );
}

/** 附件的旁路缓存键：mtime 与 size 都没变就跳过重读重算。 */
export function attachmentStamp(mtimeMs: number, size: number): string {
  return `${mtimeMs}:${size}`;
}

/** 每轮附件下载的记账器。 */
export class DownloadBudget {
  private count = 0;
  private bytes = 0;
  /** 因额度用完被推迟的次数（只用于提示一次，实际下载留给下个周期）。 */
  deferred = 0;
  private readonly maxCount: number;
  private readonly maxBytes: number;

  constructor(
    maxCount: number = ATTACHMENT_DOWNLOAD_PER_CYCLE,
    maxBytes: number = ATTACHMENT_DOWNLOAD_BYTES_PER_CYCLE,
  ) {
    this.maxCount = maxCount;
    this.maxBytes = maxBytes;
  }

  /** 重置每轮额度（上一轮被推迟的附件在这一轮接着下）。 */
  reset(): void {
    this.count = 0;
    this.bytes = 0;
    this.deferred = 0;
  }

  /** 记一笔已完成的下载。 */
  record(bytes: number): void {
    this.count += 1;
    this.bytes += bytes;
  }

  /** 额度是否已用完；用完就记一笔推迟（下一轮扫描会从引用重新推导出来）。 */
  exhausted(): boolean {
    if (this.count >= this.maxCount || this.bytes >= this.maxBytes) {
      this.deferred += 1;
      return true;
    }
    return false;
  }
}

/**
 * 把云端待办快照并进本地（`SyncHost.mergeVirtualFile` 的实现体）。
 *
 * 返回 `null` 表示**这份快照不能用**：解析失败，或版本不是当前版本。
 * 旧格式（条目没有 `id`）无法按条目对齐，此时只推不拉——等本机推上去把云端
 * 覆盖成新格式，比强行整表覆盖安全得多。
 */
export function mergeTodoSnapshot(
  content: string,
  local: TodoMap,
): { todos: TodoMap; changed: boolean } | null {
  const snapshot = parseSnapshot(content);
  if (!snapshot) return null;
  return mergeTodos(local, snapshot.todos);
}
