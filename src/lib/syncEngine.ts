/**
 * 云同步（daily-sync 服务）的编排层：扫描 → 拉取应用 → 推送。
 *
 * 这是对 Obsidian 插件 `sync.ts` 的移植，协议与阈值逐条对齐。**纯逻辑**（状态形状、
 * 范围判定、冲突决策、URL 归一化）在 `sync.ts` 里，这里只做"读盘/写盘/发请求"的编排
 * ——于是冲突策略那部分能在 Node 里逐分支断言，而编排层由 `scripts/gui-sync.mjs`
 * 用真实应用 + 桩后端端到端验证。
 *
 * ## 协议要点（与后端 M2/M5.1/M7 对应）
 *
 * - 推送 `POST /api/v1/sync?vault=`：批量幂等上传（≤200 条/批，单条 ≤1MB）。
 * - 拉取 `GET /api/v1/sync?vault=&since=&limit=`：按**仓库版本号**增量；
 *   游标是版本号而不是时间戳，`hasMore` 时用"末条 version - 1"翻页并按 path 去重。
 * - 删除以墓碑（`deleted=true`）下发。
 * - 鉴权：账号密码换 accessToken（JWT，约 2 小时），请求带 `Authorization: Bearer`；
 *   401 时先用 refreshToken 换新对（一次性轮换），refresh 也失效才重新登录。
 * - 仓库名：服务端按 `(用户, 仓库名)` 定位，不存在自动创建。
 *
 * ## 与插件的两处实现差异（都不改变协议）
 *
 * 1. **HTTP 在 Rust 侧**：后端没有 CORS 响应头，渲染进程的 `fetch` 发不出去；
 *    而且账号密码与 JWT 不该放在页面脚本能直接读到的地方。走 `api.httpRequest`。
 * 2. **文件操作走 M1 的仓库命令**（`readNote` / `writeNote` / `listEntries`），
 *    因此附带一个明确的收获：**写盘仍是字节精确的**——观测到的 BOM 原样补回，
 *    写入前比较内容、一致则不触碰文件（不刷 mtime）。插件的 `vault.modify` 会把
 *    BOM 丢掉。
 *
 * ## 附件的同步策略（M8 全类型同步）
 *
 * 附件走独立的字节接口（`/api/v1/sync/attachments`，一条一个请求）：
 *
 * - **按目录扫全量同步 + 引用反推补缺**：范围内一切非 `.md` 文件（任意扩展名、
 *   无扩展名）都上云，孤儿文件（无任何引用）也同步——这是目的而非回归；纯观感
 *   文件（背景图等）由 `excludedSyncPaths` 排除。引用的解析（名字 → 路径，同目录
 *   优先 → 最短路径 → 字典序）在 Rust 侧完成，与服务端
 *   `AttachmentService.resolveByName` 同一套顺序。
 * - **本地缺的被引用文件按文件名去云端补**。本地没有这个文件时引用解析不到，
 *   所以"本地缺文件"恰好只会表现为"引用得到名字、找不到文件"；按名去问（名字
 *   不按扩展名过滤，404 由引擎静默处理），服务端用 `X-Attachment-Path` 回真实
 *   路径——必须落到那个路径上，否则下一轮扫描会把它当成另一个附件重复上传。
 * - 上传与下载都有每轮上限（条数 + 字节），被推迟的下一轮由扫描重新推导出来继续，不会漏。
 * - 同步过、但现在盘上没有的附件推墓碑，让其他设备跟着清掉；只是移出了同步范围
 *   （还在盘上）的不推——否则改一次日记目录就会把云端整个目录删掉。
 */

import {
  deleteEntry,
  httpRequest,
  listEntries,
  readBinary,
  readNoteOptional,
  syncScan,
  syncScanAttachments,
  writeBinary,
  writeNote,
  type HttpResponse,
} from "./api.ts";
import { TODO_SYNC_PATH } from "./todos.ts";
import { sha256Hex, sha256HexBytes } from "./hash.ts";
import { isQnc1Bytes, parseEnvelope } from "./vaultEncFormat.ts";
import {
  ATTACHMENT_FOLLOWUP_MS,
  MAX_BATCH,
  MAX_ATTACHMENT_BYTES,
  MAX_BATCH_CHARS,
  MAX_CONTENT_CHARS,
  MAX_PATH_CHARS,
  PULL_LIMIT,
  PUSH_DEBOUNCE_MS,
  STARTUP_DELAY_MS,
  SYNC_INTERVAL_MS,
  DownloadBudget,
  attachmentStamp,
  baseUrl,
  decideRecord,
  headerValue,
  inScope,
  isAttachmentPath,
  type PendingConflict,
  type SyncDeviceState,
  type SyncStatusKind,
} from "./sync.ts";

/** 拉取返回的正文记录。 */
interface RemoteRecord {
  path: string;
  content: string;
  deleted: boolean;
  version: number;
}

/** 拉取返回的附件元数据（与正文共用同一条 version 游标）。 */
interface RemoteAttachment {
  path: string;
  name: string;
  sha256: string;
  size: number;
  deleted: boolean;
  version: number;
}

/** 附件的待处理操作：`mod` 上传/覆盖、`del` 墓碑、`get` 从云端补下本地缺的那个。 */
type AttachmentOp = "mod" | "del" | "get";

/** 附件在客户端的真名（AuthError 等），与服务端 404 的预期区分开。 */
class AttachmentMissingError extends Error {}

interface SyncPullData {
  vaultVersion: number;
  hasMore: boolean;
  records: RemoteRecord[];
  /** 老版本服务端可能不带这个字段。 */
  attachments?: RemoteAttachment[];
}

interface TokenPairData {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/** 401：账号密码被拒，或 refresh 失效且登录失败。**不要**当成网络错误反复重试。 */
export class SyncAuthError extends Error {
  constructor() {
    super("账号或密码错误");
    this.name = "SyncAuthError";
  }
}

export interface SyncHost {
  /** 日记文件夹（`scope=folder` 时的推送前缀）。 */
  getFolder(): string;
  /** 云端仓库名。 */
  getVaultName(): string;
  /** 不参与同步的文件（仓库相对路径）。用于背景图这类纯观感的仓库内文件。 */
  excludedSyncPaths(): string[];
  /**
   * 需要同步但**不在库内落盘**的内容（路径 -> 文本），目前只有待办快照。
   * 这些路径不写文件：内容由宿主维护，云端拉回来的交给 {@link mergeVirtualFile}。
   */
  getVirtualFiles(): Record<string, string>;
  /**
   * 云端虚拟文件内容回流：由宿主并进自己的数据，
   * 返回 `true` 表示本地因此有改动、需要回推（双向同步的关键一步）。
   */
  mergeVirtualFile(path: string, content: string): boolean;
  onStatus(kind: SyncStatusKind, detail?: string): void;
  /** 给用户看的消息。与编辑器的提示共用一条通道。 */
  onNotice(message: string, kind?: "info" | "error"): void;
  /** 待用户裁决的冲突清单变化时回调（新增冲突或用户裁决后都会发）。 */
  onConflicts(items: PendingConflict[], at: number): void;
  /** 持久化同步状态（含游标与各文件哈希）。 */
  persist(state: SyncDeviceState): Promise<void>;
  /**
   * 0.40.24 仓库加密访问：拉取发现云端记录是密文信封但本机还不知道仓库已加密
   *（典型：另一台设备刚开启加密，本机 state.encrypted 还是 false）——请求宿主去
   * 云端核对 vault-key 并进入锁定/解锁流程。引擎本轮中止、不推进游标。
   */
  onEncryptionRequired?(): void;
}

/**
 * 0.40.24 仓库加密访问：同步引擎的加解密钩子（宿主用 vaultEnc 的 Rust 命令实现）。
 * 密钥（DEK）由宿主在解锁后放在内存里；`key()` 返回 null = 未解锁。
 */
export interface SyncCrypto {
  /** 当前解锁的 DEK（base64）；未解锁/锁定为 null。 */
  key(): string | null;
  /** 正文明文 → 密文信封字符串。 */
  encryptText(path: string, plain: string): Promise<string>;
  /** 密文信封字符串 → 明文。 */
  decryptText(path: string, envelope: string): Promise<string>;
  /** 附件（文件内容 base64）→ 密文 base64 + 密文 sha256。 */
  encryptBytes(path: string, plainBase64: string): Promise<{ ct: string; sha256: string }>;
  /** 附件密文 base64 → 明文 base64。 */
  decryptBytes(path: string, cipherBase64: string): Promise<string>;
}

/** 加密仓库单条信封上限（与 daily-sync VaultCrypto.MAX_ENCRYPTED_CONTENT_CHARS 一致）。 */
const MAX_ENCRYPTED_CONTENT_CHARS = 12_000_000;

export class SyncEngine {
  private readonly vault: string;
  private readonly state: SyncDeviceState;
  private readonly host: SyncHost;
  /**
   * 纯虚拟模式（0.29，单词本的账户级同步用）：仓库参数为空串、**不做任何本地
   * 文件扫描**——同步内容只有 host.getVirtualFiles() 提供的虚拟文件，推拉走一个
   * 专用的云端仓库名。鉴权、批量推送、增量拉取、游标/哈希记账全部与普通模式
   * 共用一套实现。
   */
  private readonly virtualOnly: boolean;

  private intervalId: number | null = null;
  private flushTimer: number | null = null;
  private startupTimer: number | null = null;
  private configTimer: number | null = null;
  /** 0.40.6：附件下载额度用尽后的自动续跑定时器（见 scheduleFollowup）。 */
  private followupTimer: number | null = null;
  /** 0.40.6：「有较多附件正在继续补下」提示只报一次，补齐后复位。 */
  private backlogNotified = false;

  /** 待推送队列：path -> 最新操作。 */
  private dirty = new Map<string, "mod" | "del">();
  /** 附件的待处理队列：path -> 操作（`get` 表示从云端补下本地缺的那个）。 */
  private dirtyAttachments = new Map<string, AttachmentOp>();
  /** 本周期「被引用但本地没有」的附件：文件名 -> 引用它的笔记路径。 */
  private missingAttachments = new Map<string, string>();
  /** 每轮附件下载的记账器。 */
  private downloadBudget = new DownloadBudget();
  /** 一个同步周期进行中（拉取+应用+推送整体互斥）。 */
  private syncing = false;
  /** 周期内又收到触发（如手动点了立即同步）：周期结束后补一轮。 */
  private rerun = false;
  private disposed = false;
  /** 错误提示去重：同一错误只提示一次，成功后复位。 */
  private lastErrorNotice = "";
  /**
   * 最近一个完整同步轮的失败原因（null=最近一轮成功）。syncNow 的错误对周期轮
   * 是自吞的（下一周期重试即可），但批量轮（syncVaultOnce）的调用方需要如实
   * 知道成败——0.39.20 起 handleArchiveSync 靠它把速记/归档触发的自动轮失败
   * 亮出来，而不是谎报「已同步」。
   */
  lastRoundError: string | null = null;
  /** 内存中的 accessToken；丢了/过期就重新走 refresh → 登录。 */
  private accessToken: string | null = null;
  /** 本周期认定的虚拟文件路径（不落盘，应用时交给宿主合并）。 */
  private virtualPaths = new Set<string>();
  /** 已经报告过"无法同步"的文件，避免每个周期重复提示同一件事。 */
  private reportedSkips = new Set<string>();
  /** 附件下载失败已报过横幅的路径（0.39.4）：连续多轮失败只报一次，成功即复位。 */
  private reportedDownloadFails = new Set<string>();
  /** 0.40.28：附件写入本地失败（被占用/只读等）已报过横幅的路径。 */
  private reportedWriteFails = new Set<string>();
  /**
   * 0.40.28：写入本地失败待重试的附件（path -> 已下载好的字节）。
   * 旧实现写失败直接抛错打断整轮同步、不推进游标——一个被其他程序占用的附件
   * 会把整个仓库同步永远卡死（0.40.28 用户反馈「写入附件失败: 拒绝访问」）。
   * 现在跳过该附件、其余内容照常同步，下一轮用缓存字节重试写入。
   */
  private pendingAttachmentWrites = new Map<string, { bytes: Uint8Array; cloudSha?: string }>();
  /** 0.40.24：加密记录解密失败/缺少密钥已提示过的路径（每路径只报一次）。 */
  private reportedDecryptFails = new Set<string>();
  /**
   * 超过单文件上限的附件：path -> `${mtime}:${size}`。只存内存（重启后重查一遍、
   * 重报一次横幅，属可接受代价）——超限文件哈希永远记不进 attachmentHashes，
   * 不挡在这里的话扫描通道每轮都会把它整个读一遍再报一次同样的错（0.39.26，
   * handTraining 80MB 视频每周期刷屏实锤）。
   */
  private readonly oversizedStamps = new Map<string, string>();
  /** 本轮拉取是否触发过自愈（vaultVersion 倒退）；syncNow 据此就地补扫一轮。 */
  private healedThisRound = false;
  /**
   * 外部武装的下一轮自愈（resetCursorAndSync/resetState 清空哈希后置位）：
   * 拉取阶段带墓碑守卫（「云端已删而本地还在」以本地为准复活，不误删），
   * 并触发当轮补扫把「本地有云端没有」的内容重新排进推送队列。
   */
  private healNextPull = false;

  /** 待裁决冲突扣住的路径：推送扫描与 doFlush 都跳过，防止未裁决就被自动覆盖云端。 */
  private readonly conflictHold: Set<string>;

  /** 0.40.24 仓库加密访问：加解密钩子（未开启加密的仓库不传）。 */
  private readonly crypto?: SyncCrypto;
  /**
   * 即使本地哈希与上次同步一致也要重新上传的路径（明文遗留转密文 / 旧密文转明文）：
   * 普通笔记用 path，附件用 `att:${path}`。doFlush / uploadAttachment 的「哈希没变
   * 就跳过」判断要放行它们，上传成功后移除。
   */
  private readonly forceEncryptPaths = new Set<string>();
  /** 已经上报过「云端是密文、本机未加密」的轮次去重。 */
  private encryptionRequiredReported = false;

  constructor(
    vault: string,
    state: SyncDeviceState,
    host: SyncHost,
    options: { virtualOnly?: boolean; crypto?: SyncCrypto } = {},
  ) {
    this.vault = vault;
    this.state = state;
    this.host = host;
    this.virtualOnly = options.virtualOnly ?? false;
    this.crypto = options.crypto;
    this.conflictHold = new Set((state.pendingConflicts ?? []).map((item) => item.path));
  }

  /** 服务端地址与账号密码都已配置。 */
  get configured(): boolean {
    return (
      this.state.serverUrl.trim() !== "" &&
      this.state.username.trim() !== "" &&
      this.state.password !== ""
    );
  }

  /** 注册周期定时器与启动首同步（应用就绪后调用）。 */
  start(): void {
    if (this.disposed) return;
    this.intervalId = window.setInterval(() => {
      if (this.state.enabled && this.configured) void this.syncNow("interval");
    }, SYNC_INTERVAL_MS);
    this.refreshStatus();
  }

  /**
   * 启动后延迟首同步。
   *
   * 延迟是必要的：刚开仓库时文件索引还在建、库内配置刚读进来，立刻同步会拿一份
   * 不完整的本地状态去比对，制造一堆虚假的"本地新增"。
   */
  beginStartupSync(): void {
    if (this.disposed || !this.state.enabled || !this.configured) return;
    this.startupTimer = window.setTimeout(() => {
      this.startupTimer = null;
      if (!this.disposed && this.state.enabled) void this.syncNow("startup");
    }, STARTUP_DELAY_MS);
  }

  /** 设置改了之后调用：防抖后做一次同步以验证连通性。 */
  onConfigChanged(): void {
    if (this.configTimer !== null) window.clearTimeout(this.configTimer);
    this.configTimer = window.setTimeout(() => {
      this.configTimer = null;
      if (this.disposed) return;
      if (this.state.enabled && this.configured) void this.syncNow("startup");
      else this.refreshStatus();
    }, 2500);
  }

  /** 外部武装的自愈（下一轮拉取带墓碑守卫+当轮补扫）。 */
  armHeal(): void {
    this.healNextPull = true;
  }

  /**
   * 重置并全量对账（本地状态异常/怀疑丢过内容时的自愈入口）。
   *
   * 0.39.27 起游标与**哈希一起清空**：这是设置页唯一常驻的重置入口，用户点它
   * 的预期就是完整对账。只清游标的话哈希表还 claim「已同步」，扫描排不出任何
   * 推送——「云端丢了历史/本机传丢过附件」永远不会补传（0.39.26 事故的笔电
   * 实锤：用户点了旧版「重置游标并重拉」，11-19 的截图附件始终补传不上）。
   * 哈希清空后墓碑守卫随之武装（healNextPull）：「云端已删而本地还在」不能再
   * 按「本地未改动跟随删除」误删，以本地为准复活。
   */
  resetCursorAndSync(): void {
    this.state.cursor = 0;
    this.state.hashes = {};
    this.state.attachmentHashes = {};
    this.state.attachmentCloudHashes = {};
    this.healNextPull = true;
    this.host.onNotice("云同步：已重置同步状态，正在全量对账（本地有云端没有的内容会重新上传，可能需要几轮）");
    void this.syncNow("manual");
  }

  /**
   * 仓库文件变了（来自编辑器保存或文件监听）。
   *
   * 这里**不需要**区分"是不是自己刚写的"：推送前会比内容哈希，一致就跳过。
   * 插件的 `applyingRemote` 计数器在那边是必要的（它的文件事件是同步回调，
   * 会把应用远端时的每一次写入再排进推送队列）；我们的事件经过 notify 与 250ms
   * 去抖，早已错过那个窗口，靠哈希判定反而更可靠——M1 处理"自己写入的回声"
   * 用的就是同一招。
   *
   * 附件（粘贴图片等）同样从这条路径入队：目录扫（M8）兜底终究要等下一轮扫描，
   * 事件入队让粘贴的图片/文件即刻排上——网页端在那几分钟里看到的是裂图。
   */
  touchPaths(paths: string[]): void {
    if (this.virtualOnly) return; // 纯虚拟模式没有文件事件
    if (!this.state.enabled || !this.configured) return;
    let touched = false;
    for (const path of paths) {
      if (this.conflictHold.has(path)) continue; // 冲突待裁决，不自动推
      if (path.endsWith(".md") && inScope(path, this.state.scope, this.host.getFolder())) {
        this.dirty.set(path, "mod");
        touched = true;
      } else if (isAttachmentPath(path)) {
        this.dirtyAttachments.set(path, "mod");
        touched = true;
      }
    }
    if (touched) this.armFlushTimer();
  }

  /** 虚拟文件内容变化后调用（待办增删改）。它们不落盘，没有文件事件。 */
  touchVirtual(): void {
    if (!this.state.enabled || !this.configured) return;
    for (const path of Object.keys(this.host.getVirtualFiles())) {
      this.dirty.set(path, "mod");
    }
    this.armFlushTimer();
  }

  /** 卸载：清定时器，并尽力把未发出的变更推上去。 */
  destroy(): void {
    this.disposed = true;
    for (const [timer, clear] of [
      [this.intervalId, window.clearInterval],
      [this.flushTimer, window.clearTimeout],
      [this.startupTimer, window.clearTimeout],
      [this.configTimer, window.clearTimeout],
      [this.followupTimer, window.clearTimeout],
    ] as const) {
      if (timer !== null) clear(timer);
    }
    this.intervalId = null;
    this.flushTimer = null;
    this.startupTimer = null;
    this.configTimer = null;
    this.followupTimer = null;
    if (this.dirty.size > 0 && this.configured) void this.flushPushes();
  }

  /** 完整同步周期：扫描本地差异 → 拉取应用 → 推送本地变更。 */
  async syncNow(trigger: "manual" | "startup" | "interval" | "retry"): Promise<void> {
    if (this.disposed) return;
    if (!this.configured) {
      this.refreshStatus();
      if (trigger === "manual") {
        this.host.onNotice("云同步：请先在设置里填写服务端地址与账号密码", "error");
      }
      return;
    }
    // 0.40.24：加密仓库必须解锁后才能同步（没有 DEK 既不能加密上传也不能解密拉取）。
    // 正常情况下锁定时宿主不建引擎；这里是兜底（宿主仍持有旧引擎时）。
    if (this.state.encrypted && !this.crypto?.key()) {
      this.host.onStatus("off");
      if (trigger === "manual") {
        this.host.onNotice("云同步：仓库已开启加密访问，请先解锁后再同步", "error");
      }
      return;
    }
    if (this.syncing) {
      this.rerun = true;
      return;
    }
    this.syncing = true;
    try {
      this.host.onStatus("syncing");
      // 每轮重置下载额度：上一轮被上限推迟的附件在这一轮接着下
      this.downloadBudget.reset();
      await this.scanLocalFiles();
      await this.pullAndApply();
      if (this.healedThisRound) {
        // 0.39.26 自愈当轮就地补扫：拉取阶段清空了哈希表，而扫描发生在拉取之前
        // （当时哈希表还 claim「已同步」，什么都排不上）——此刻重扫一遍，把
        // 「本地有、云端没有」的文件全部排进推送队列，一轮内完成对账。否则要等
        // 下一次触发，速记触发的批量轮可能再也没有下一次。
        this.healedThisRound = false;
        await this.scanLocalFiles();
      }
      // 0.40.28：上一轮写入本地失败的附件（被占用/只读）再试一次落盘
      await this.retryPendingAttachmentWrites();
      await this.doFlush();
      // 0.40.24：开启/关闭加密后的「全部重新上传」一轮成功完成——清掉一次性标记
      if (this.state.rescanAll) this.state.rescanAll = false;
      this.state.lastSyncAt = Date.now();
      this.lastErrorNotice = "";
      this.lastRoundError = null;
      this.host.onStatus("ok");
      if (this.downloadBudget.deferred > 0) {
        // 0.40.6：还有附件被单轮额度推迟——自动快速续跑下一轮（原先要等 5 分钟
        // 周期，手机用户补几百个附件要一个多小时，看起来像「附件丢了」）。
        if (!this.disposed) {
          if (!this.backlogNotified) {
            this.backlogNotified = true;
            this.host.onNotice(
              "云同步：有较多附件待下载，正在分批继续补下（请保持应用在前台）",
            );
          }
          this.scheduleFollowup();
        }
      } else {
        this.backlogNotified = false;
      }
    } catch (err) {
      this.notifyError(err);
      this.lastRoundError = err instanceof Error ? err.message : String(err);
      this.host.onStatus("error", err instanceof Error ? err.message : String(err));
    } finally {
      this.syncing = false;
      await this.host.persist(this.state).catch(() => {});
      if (this.rerun && !this.disposed) {
        this.rerun = false;
        void this.syncNow("retry");
      }
    }
  }

  /** 防抖期结束/卸载时的推送入口（轻量：只发不等）。 */
  async flushPushes(): Promise<void> {
    if (
      this.dirty.size === 0 &&
      this.dirtyAttachments.size === 0 &&
      this.missingAttachments.size === 0
    ) {
      return;
    }
    if (!this.configured) return;
    if (this.syncing) return; // 周期结束时会统一带上这些变更
    this.syncing = true;
    try {
      await this.doFlush();
      this.state.lastSyncAt = Date.now();
      this.host.onStatus("ok");
      if (this.downloadBudget.deferred > 0 && !this.disposed) this.scheduleFollowup();
    } catch (err) {
      this.notifyError(err);
      this.host.onStatus("error", err instanceof Error ? err.message : String(err));
    } finally {
      this.syncing = false;
      await this.host.persist(this.state).catch(() => {});
      if (this.rerun && !this.disposed) {
        this.rerun = false;
        void this.syncNow("retry");
      }
    }
  }

  /**
   * 0.40.6：附件下载额度用尽的自动续跑（间隔 1.5s，直到没有推迟项）。
   * 每轮开始 syncNow 会 reset 下载额度并重新扫描缺失引用；补齐后 deferred 归零，
   * 不再排下一轮。卸载/切仓库时 destroy 清掉定时器，不会泄漏到新仓库。
   */
  private scheduleFollowup(): void {
    if (this.disposed || this.followupTimer !== null) return;
    this.followupTimer = window.setTimeout(() => {
      this.followupTimer = null;
      if (!this.disposed) void this.syncNow("retry");
    }, ATTACHMENT_FOLLOWUP_MS);
  }

  private armFlushTimer(): void {
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushPushes();
    }, PUSH_DEBOUNCE_MS);
  }

  // ------------------------------------------------------------ 扫描本地差异

  /**
   * 扫描本地文件与上次同步哈希的差异（首台设备上传既有日记、离线期间的修改都靠它入队）。
   * 拉取应用阶段认定的冲突也会写 dirty，与这里互不冲突（Map 后写覆盖）。
   */
  private async scanLocalFiles(): Promise<void> {
    // 纯虚拟模式：没有文件系统可扫，只比对虚拟内容的哈希
    if (this.virtualOnly) {
      const virtual = this.host.getVirtualFiles();
      this.virtualPaths = new Set(Object.keys(virtual));
      for (const [path, content] of Object.entries(virtual)) {
        if (this.state.hashes[path] !== (await sha256Hex(content))) this.dirty.set(path, "mod");
      }
      return;
    }
    const result = await syncScan(this.vault, this.state.scope, this.host.getFolder());
    for (const file of result.files) {
      if (this.conflictHold.has(file.path)) continue; // 冲突待裁决，不自动推
      if (this.state.hashes[file.path] !== file.syncSha256 || this.state.rescanAll) {
        this.dirty.set(file.path, "mod");
      }
    }
    // 不能同步的文件必须说出来：静默跳过在界面上就是"这篇永远不同步"。
    // 按路径去重，只在第一次遇到时提示，不每个周期刷一遍。
    for (const skip of result.skipped) {
      if (this.reportedSkips.has(skip.path)) continue;
      this.reportedSkips.add(skip.path);
      this.host.onNotice(`云同步：${skip.path} 未参与同步（${skip.reason}）`, "error");
    }

    // 本地删除的传播。
    //
    // 扫描只看得见"还在范围内的文件"，所以"上次同步过、这次不在扫描结果里"这件事有
    // 两种成因，必须分开：
    //
    // - **文件真的没了**（用户在应用里删了、在资源管理器里删了、改名了）→ 推墓碑。
    //   插件的 deletion 事件能直接告诉它；我们的文件监听只报路径、不报操作类型，
    //   所以用"哈希表里有、磁盘上没有"来判定。少了这一步，本地删除永远不会同步出去。
    // - **只是离开了推送范围**（用户把日记目录从「日记」改到「日记/新」）→ **什么都不做**。
    //   这里若也推墓碑，改一次日记目录就会把云端上整个旧目录的笔记删掉——正是插件
    //   注释里记着的那次事故（游标/哈希错位导致"全部文件被判成本地离线删除"）。
    //
    // 因此这里必须问一次完整的文件表（含范围外的文件），而不是拿扫描结果当全集。
    const hashed = Object.keys(this.state.hashes).filter((path) => path !== TODO_SYNC_PATH);
    if (hashed.length > 0) {
      // 0.39.53：删除判定必须看见 .quicknote/ 里的功能文件，否则每轮都会被当成
      // 本地已删除而推墓碑（文件树仍用默认的隐藏口径）
      const entries = await listEntries(this.vault, true);
      const onDisk = new Set(entries.filter((entry) => !entry.isDir).map((entry) => entry.path));
      for (const path of hashed) {
        if (this.conflictHold.has(path)) continue; // 冲突待裁决，不自动推墓碑
        if (!onDisk.has(path)) this.dirty.set(path, "del");
      }
    }

    // 虚拟文件（待办数据）不在库里，单独比对内存内容的哈希
    const virtual = this.host.getVirtualFiles();
    this.virtualPaths = new Set(Object.keys(virtual));
    for (const [path, content] of Object.entries(virtual)) {
      if (this.state.hashes[path] !== (await sha256Hex(content))) this.dirty.set(path, "mod");
    }

    await this.scanAttachments();
  }

  /**
   * 扫描被引用的附件：本地缺的排「取」，有变化的排「传」。
   *
   * 「本地缺 → 主动去云端取」是附件能拉下来的关键。只靠拉取流下发元数据是不够的：
   * 拉取有游标，任何一台设备用旧版客户端拉过一轮，游标就越过了那些附件的版本号，
   * 之后增量里再也不会出现它们。由**本地日记的引用**反推需要什么、直接按路径去要，
   * 游标跳没跳过都不影响。
   */
  private async scanAttachments(): Promise<void> {
    const result = await syncScanAttachments(this.vault, this.state.scope, this.host.getFolder());
    // 背景图这类"纯观感文件"不参与同步：按名引用扫会把它们扫进来，排除掉
    const excluded = new Set(this.host.excludedSyncPaths().map((p) => p.replace(/\\/g, "/")));

    // 本地有的：mtime+size 没变就跳过重读（哈希拿上次的），变了才算一次哈希、比对入队
    for (const item of result.referenced) {
      if (excluded.has(item.path.replace(/\\/g, "/"))) continue;
      // 0.40.28：写入本地失败待重试的附件先不参与扫描——本地盘上暂时还是旧文件，
      // 直接比对会被当成「本地改动」推上去覆盖云端的更新版本；重试落盘后再清掉标记。
      if (this.hasPendingAttachment(item.path)) continue;
      const stamp = attachmentStamp(item.modified, item.size);
      // 0.39.26：超限文件登记过且没再变化就整条跳过——否则每轮都把几十 MB 的
      // 文件读两遍（扫描一遍、上传通道再读一遍）再弹一次同样的错误横幅
      //（handTraining 里 80MB 的视频实锤：上限内传不上去，哈希永远记不上，
      // 每 5 分钟一个周期白读 160MB + 刷屏报错）。
      if (this.oversizedStamps.get(item.path) === stamp) continue;
      if (item.size > MAX_ATTACHMENT_BYTES) {
        if (!this.oversizedStamps.has(item.path)) {
          this.host.onNotice(
            `云同步：附件 ${item.path} 超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB 上限，不参与同步（文件改动后会重试）`,
            "error",
          );
        }
        this.oversizedStamps.set(item.path, stamp);
        continue;
      }
      const known = this.state.attachmentHashes[item.path];
      const rescanAll = this.state.rescanAll;
      if (!rescanAll && this.state.attachmentStamps[item.path] === stamp && known !== undefined) continue;
      const content = await readBinary(this.vault, item.path);
      this.state.attachmentStamps[item.path] = stamp;
      if (rescanAll || known !== content.sha256) this.dirtyAttachments.set(item.path, "mod");
    }

    // 本地缺的：记下名字与来源，flush 阶段按名去云端问（这是附件拉下来的主通道）
    this.missingAttachments = new Map(
      result.missing.filter((item) => !excluded.has(item.from.replace(/\\/g, "/"))).map((item) => [item.name, item.from]),
    );

    // 同步过、现在盘上没有 → 推墓碑，让其他设备跟着清掉（M8 目录扫后 referenced
    // 已是"范围内盘上文件"全集，不再需要看引用/缺失名）。
    // 必须保留 pathExists 这一问：文件只是**移出了同步范围**（缩小日记目录）时
    // 它还在盘上——此时不推墓碑，否则改一次日记目录就会把云端整个目录删掉
    // （与 scanLocalFiles 正文删除传播用的是同一条教训）。
    const referencedPaths = new Set(result.referenced.map((item) => item.path));
    for (const path of Object.keys(this.state.attachmentHashes)) {
      if (referencedPaths.has(path)) continue;
      if (await this.pathExists(path)) continue;
      this.dirtyAttachments.set(path, "del");
    }
  }

  // ---------------------------------------------------------------- 推送

  /**
   * 把正文与附件两个队列的变更发出（调用方需已持有 syncing 锁）。
   *
   * 附件先行：正文里的 `![[图]]` 一落地就该有图可显示，先传图再传正文能少一次
   * "图裂开"的瞬间。正文每批 ≤200 条（服务端限制）；附件一条一个请求——
   * 服务端"一次上传占一个版本号"而正文"一批占一个版本号"，同一版本号下只有一类行，
   * 拉取时两表归并才不会歧义。
   */
  private async doFlush(): Promise<void> {
    await this.flushAttachments();
    while (this.dirty.size > 0) {
      const items: { path: string; content: string | null; deleted: boolean; hash: string | null }[] =
        [];
      const batchPaths: string[] = [];
      // 本批已累计的正文长度：服务端对整包请求体有 64MB 上限，按字符预算切批
      // 比按条数更可靠（200 条 4MB 笔记能到 800MB）。墓碑不占预算。
      let batchChars = 0;
      for (const [path, op] of this.dirty) {
        if (items.length >= MAX_BATCH) break;
        if (this.conflictHold.has(path)) continue; // 冲突待裁决，不自动推
        if (op === "del") {
          items.push({ path, content: null, deleted: true, hash: null });
          batchPaths.push(path);
          continue;
        }
        if (path.length > MAX_PATH_CHARS) {
          this.host.onNotice(`云同步：路径超过 ${MAX_PATH_CHARS} 字符，本条已跳过：${path}`, "error");
          this.dirty.delete(path);
          continue;
        }
        // 虚拟文件（待办数据）的内容在内存里，库里没有对应文件
        const virtualContent = this.host.getVirtualFiles()[path];
        if (virtualContent !== undefined) {
          const virtualHash = await sha256Hex(virtualContent);
          if (
            this.state.hashes[path] === virtualHash &&
            !this.forceEncryptPaths.has(path) &&
            !this.state.rescanAll
          ) {
            this.dirty.delete(path);
            continue;
          }
          // 0.40.24 加密仓库：推送前把明文加密成密文信封（哈希仍按本地明文记）
          const payload = this.state.encrypted
            ? await this.crypto!.encryptText(path, virtualContent)
            : virtualContent;
          // 预算已满且本批已有内容：留给下一批（dirty 不清，下一轮继续）
          if (items.length > 0 && batchChars + payload.length > MAX_BATCH_CHARS) break;
          batchChars += payload.length;
          // 拉取阶段的 mergeVirtualFile 已经把云端内容并进本地，
          // 所以这里推的就是合并结果（同时含两侧改动），不再需要「云端更新就跳过」
          items.push({ path, content: payload, deleted: false, hash: virtualHash });
          batchPaths.push(path);
          continue;
        }
        const note = await readNoteOptional(this.vault, path);
        if (!note) {
          // 防抖窗口内文件又被删了（或从来不存在）：转为墓碑
          items.push({ path, content: null, deleted: true, hash: null });
          batchPaths.push(path);
          continue;
        }
        if (!this.state.encrypted && note.content.length > MAX_CONTENT_CHARS) {
          this.host.onNotice(
            `云同步：${path} 超过 ${MAX_CONTENT_CHARS / 1024 / 1024}MB 上限，本条已跳过`,
            "error",
          );
          this.dirty.delete(path);
          continue;
        }
        if (
          this.state.hashes[path] === note.syncSha256 &&
          !this.forceEncryptPaths.has(path) &&
          !this.state.rescanAll
        ) {
          this.dirty.delete(path); // 与上次同步一致，无需上传
          continue;
        }
        // 加密仓库：明文 → 密文信封（AES-GCM，base64 膨胀约 1/3，按密文长度计预算/上限）
        const payload = this.state.encrypted
          ? await this.crypto!.encryptText(path, note.content)
          : note.content;
        if (this.state.encrypted && payload.length > MAX_ENCRYPTED_CONTENT_CHARS) {
          this.host.onNotice(
            `云同步：${path} 加密后超过单条上限（约 ${Math.floor(MAX_ENCRYPTED_CONTENT_CHARS / 1_400_000)}MB 原文），本条已跳过`,
            "error",
          );
          this.dirty.delete(path);
          continue;
        }
        if (items.length > 0 && batchChars + payload.length > MAX_BATCH_CHARS) break;
        batchChars += payload.length;
        items.push({ path, content: payload, deleted: false, hash: note.syncSha256 });
        batchPaths.push(path);
      }
      if (items.length === 0) break;
      await this.api("POST", undefined, {
        items: items.map((it) =>
          it.deleted ? { path: it.path, deleted: true } : { path: it.path, content: it.content },
        ),
      });
      for (const it of items) {
        if (it.deleted) delete this.state.hashes[it.path];
        else {
          this.state.hashes[it.path] = it.hash as string;
          this.forceEncryptPaths.delete(it.path);
        }
      }
      for (const path of batchPaths) this.dirty.delete(path);
    }
  }

  // ------------------------------------------------------------ 拉取与应用

  /**
   * 增量拉取并应用到本地（分页规则见文件头，同一 path 取最新版本）。
   *
   * 游标要把**附件**的版本号一起算进来——附件与正文共用同一条版本计数器：只看 records
   * 的话，游标会停在一堆附件版本号之前，同一页每次都被重新拉取，`hasMore` 永远为真。
   * 附件元数据在拉取流里"主动告知"是补充路径；主要的下载入口是按引用反推
   * （见 {@link scanAttachments}），所以游标越过附件版本号也不会漏图。
   */
  private async pullAndApply(): Promise<void> {
    const applied = new Map<string, RemoteRecord>();
    const appliedAttachments = new Map<string, RemoteAttachment>();
    let since = this.state.cursor;
    let finalCursor = this.state.cursor;
    // 本轮是否处于「自愈对账」状态（applyRecord 的墓碑守卫要读，见下）：
    // 外部武装（resetCursorAndSync/resetState 的 healNextPull）或本轮检测到
    // 版本号倒退都算。武装过的轮次同样要当轮补扫，所以 healedThisRound 同步置位。
    let healing = this.healNextPull;
    this.healNextPull = false;
    this.healedThisRound = healing;
    for (;;) {
      const data = await this.api<SyncPullData>("GET", since);
      // 0.39.26 自愈（2026-11-18/19 连续两天的事故形态）：服务端版本号**倒退**
      // = 云端历史被重建/删除重置过，本机游标指向一段已不存在的服务器历史。
      // 不处理的话游标永远高于服务端 → 拉取恒空、哈希表还 claim「已同步」→
      // 双向静默分叉（两端都显示已同步但内容不互通）。自愈 = 游标与哈希全部
      // 作废，按「全新设备」对账一轮：本地有云没有的重新推上去（scan 下一轮
      // 或本轮 doFlush），真双边改动的照旧进冲突面板，本地独有而云端记着删除
      // 的以本地为准复活（applyRecord 的 healing 守卫）。
      if (data.vaultVersion < this.state.cursor) {
        const staleCursor = this.state.cursor;
        healing = true;
        this.healedThisRound = true;
        since = 0;
        finalCursor = 0;
        this.state.cursor = 0;
        this.state.hashes = {};
        this.state.attachmentHashes = {};
        this.state.attachmentCloudHashes = {};
        this.host.onNotice(
          `云同步：检测到云端仓库被重建（版本号从 ${staleCursor} 回退到 ${data.vaultVersion}），已重置本机同步状态并全量对账`,
          "error",
        );
        // 本页是按旧游标查的（服务端版本低于它，必为空且 hasMore=false）——
        // 直接用重置后的游标重拉第一页，不落在下面的 hasMore break 上
        continue;
      }
      const attachments = data.attachments ?? [];
      for (const record of data.records) applied.set(record.path, record);
      for (const attachment of attachments) appliedAttachments.set(attachment.path, attachment);
      for (const record of data.records) {
        if (record.version > finalCursor) finalCursor = record.version;
      }
      for (const attachment of attachments) {
        if (attachment.version > finalCursor) finalCursor = attachment.version;
      }
      if (data.vaultVersion > finalCursor) finalCursor = data.vaultVersion;
      if (!data.hasMore) break;
      // 页尾是本页最大版本号（服务端按 version 归并后截断），所以要取两侧的较大者；
      // 回退一个版本让同版本组整组重取，客户端按 path 去重，重复是预期行为
      const lastRecord = data.records.length > 0 ? data.records[data.records.length - 1].version : 0;
      const lastAttachment =
        attachments.length > 0 ? attachments[attachments.length - 1].version : 0;
      const next = Math.max(lastRecord, lastAttachment) - 1;
      if (next <= since) break; // 防御：正常不会发生
      since = next;
    }

    // 0.40.24 加密仓库协商：拉到的记录里有密文信封、而本机还是「未加密」状态且没有
    // 解密密钥（典型：另一台设备刚开启加密）——通知宿主去云端核对 vault-key 并进入
    // 锁定/解锁流程。本轮中止且**不推进游标**（解锁后会重新拉到这些记录）。
    if (!this.state.encrypted && !this.crypto?.key()) {
      const hasEnvelope = [...applied.values()].some(
        (record) => !record.deleted && parseEnvelope(record.content) !== null,
      );
      if (hasEnvelope) {
        if (!this.encryptionRequiredReported) {
          this.encryptionRequiredReported = true;
          this.host.onEncryptionRequired?.();
        }
        return;
      }
    }

    // 附件先落地再落正文：正文里的 ![[图]] 一出现就该有图可看，不用等下一轮
    if (!this.virtualOnly) {
      for (const attachment of appliedAttachments.values()) {
        await this.applyAttachment(attachment);
      }
    }
    for (const record of applied.values()) {
      await this.applyRecord(record, healing);
    }
    this.reportConflicts();
    this.state.cursor = finalCursor;
  }

  /** 加密仓库里遇到明文遗留（开启加密前推上云的旧记录）：强制再推一次让云端变密文。 */
  private forceReupload(path: string): void {
    if (!this.state.encrypted) return;
    this.forceEncryptPaths.add(path);
    this.dirty.set(path, "mod");
  }

  /**
   * 应用单条远端记录。
   *
   * 冲突（双边都改过 / 云端删而本地改）不再默认「本地胜并重推」——那会静默覆盖云端，
   * 多端同时编辑时后同步的一端丢改动。冲突路径进入待裁决清单并**扣住**：推送扫描、
   * doFlush、文件事件都不碰它，直到用户在冲突面板里选「用云端覆盖」或「用本地覆盖云端」。
   */
  private async applyRecord(record: RemoteRecord, healing = false): Promise<void> {
    if (this.virtualOnly && !this.virtualPaths.has(record.path)) {
      // 纯虚拟模式的专用仓库里出现了别的路径（不该发生）：忽略，不落盘、不入冲突
      return;
    }
    // 0.39.26：虚拟路径只归虚拟清单管。syncVaultOnce 临时轮的 getVirtualFiles
    // 恒为空，待办快照的远端记录落到这里会被当普通笔记写盘，在仓库根生成
    // daily-sync-todos.json 杂散文件，下一轮又被孤儿附件通道搬上云——清单里
    // 没有这个名字就忽略，绝不写文件。
    if (record.path === TODO_SYNC_PATH && !this.virtualPaths.has(record.path)) return;

    // 0.40.24 仓库加密访问：记录内容可能是密文信封（加密仓库 / 关闭加密后的旧密文残留），
    // 也可能是开启加密前的遗留明文。信封 → 用当前 DEK 解密成明文再走既有决策；
    // 没有密钥（未解锁/旧密文残留）→ 跳过并提示一次，不覆盖本地。
    let content = record.content;
    let forcePushBack = false;
    if (!record.deleted) {
      const envelope = parseEnvelope(content);
      if (envelope) {
        const key = this.crypto?.key() ?? null;
        if (!key) {
          // 非加密模式下的旧密文残留（关闭加密后云端尚未覆盖的旧版本）：静默跳过
          if (this.state.encrypted && !this.reportedDecryptFails.has(record.path)) {
            this.reportedDecryptFails.add(record.path);
            this.host.onNotice(
              `云同步：${record.path} 是加密内容，当前未解锁或缺少密钥，已跳过（解锁后会自动拉取）`,
              "error",
            );
          }
          return;
        }
        try {
          content = await this.crypto!.decryptText(record.path, content);
        } catch (e) {
          if (!this.reportedDecryptFails.has(record.path)) {
            this.reportedDecryptFails.add(record.path);
            this.host.onNotice(
              `云同步：解密 ${record.path} 失败（${e instanceof Error ? e.message : String(e)}），已跳过`,
              "error",
            );
          }
          return;
        }
      } else if (this.state.encrypted) {
        // 加密仓库里出现明文（开启加密前推上云的遗留 / 旧客户端）：按明文应用，
        // 并强制加密回推覆盖云端（forceEncryptPaths 让 doFlush 跳过「哈希一致」判断）
        forcePushBack = true;
      }
    }

    if (this.virtualPaths.has(record.path)) {
      if (record.deleted) return;
      if (this.host.mergeVirtualFile(record.path, content) || forcePushBack) {
        if (forcePushBack) this.forceReupload(record.path);
        // 合并改动了本地 → 本轮 doFlush 会把它推回去，让其他设备也拿到合并结果
        this.dirty.set(record.path, "mod");
      }
      return;
    }

    // 墓碑先清掉本地记录的哈希（与插件一致），再按决策处理
    const knownHash = this.state.hashes[record.path];
    const note = await readNoteOptional(this.vault, record.path);
    // 自愈轮的墓碑守卫（0.39.26）：哈希表刚被清空，「本地存在但本机不认识」不再
    // 能证明「本地未改动」，此时跟随删除会误删本地独有的文件——那批内容很可能
    // 正是云端丢了历史、等着重传的。自愈语义一律以本地为准复活（推回云端）。
    if (record.deleted && healing && note !== null) {
      this.dirty.set(record.path, "mod");
      return;
    }
    if (record.deleted) delete this.state.hashes[record.path];

    const remoteHash = record.deleted ? null : await sha256Hex(content);
    const action = decideRecord({
      remoteDeleted: record.deleted,
      remoteHash,
      knownHash,
      local: { exists: note !== null, hash: note?.syncSha256 ?? null },
    });

    switch (action) {
      case "noop-identical":
        if (remoteHash !== null) this.state.hashes[record.path] = remoteHash;
        if (forcePushBack) this.forceReupload(record.path);
        return;
      case "adopt-remote":
      case "create-local": {
        // 采纳远端内容时**保留本地文件原有的 BOM**：BOM 不参与同步哈希，
        // 保留它比抹掉它对本地字节更不具破坏性（新建的文件自然没有 BOM）。
        const hasBom = action === "adopt-remote" ? (note?.hasBom ?? false) : false;
        try {
          await writeNote(this.vault, record.path, content, hasBom);
        } catch (e) {
          // 同路径被目录占用之类：跳过并说明，不要让整轮同步失败
          this.host.onNotice(`云同步：写入 ${record.path} 失败（${e}）`, "error");
          return;
        }
        this.state.hashes[record.path] = remoteHash as string;
        if (forcePushBack) this.forceReupload(record.path);
        return;
      }
      case "delete-local": {
        try {
          await deleteEntry(this.vault, record.path);
        } catch (e) {
          this.host.onNotice(`云同步：删除 ${record.path} 失败（${e}）`, "error");
        }
        return;
      }
      case "push-local":
        // 云端就是自己上次推的版本、本地又改了：不是冲突。扫描排下的推送
        // 队列原样保留，doFlush 照常推（0.39.20：此前这条路径落进 keep-local
        // 被冲突扣住，批量轮第二条速记起永远推不出去）
        if (forcePushBack) this.forceReupload(record.path);
        return;
      case "keep-local":
      case "resurrect-local": {
        this.dirty.delete(record.path); // 本轮扫描可能已排了推送，撤下
        this.enqueueConflict({
          path: record.path,
          kind: "note",
          remoteContent: record.deleted ? null : content,
        });
        return;
      }
      case "push-delete":
        this.dirty.set(record.path, "del");
        return;
    }
  }

  // ------------------------------------------------------------ 附件的推送与补下

  /**
   * 处理附件队列：上传/覆盖、墓碑、以及从云端补下本地缺的。
   *
   * 上传前先刷新"范围内盘上文件"集（M8 目录扫语义，`referenced` 字段名沿用）：
   * 文件事件只能说明"某个二进制文件动了"，它该不该上云由**是否在同步范围内**决定。
   * 不在范围里就从队列丢掉——文件只是被移出了同步范围（如挪出日记目录），排队中的
   * 上传正该作废；留在盘上则下一轮扫描也不会再扫到它，云端版本原样保留。
   *
   * 单条失败不拖垮整轮：记下第一个错误继续处理剩下的，最后再抛出，让状态栏如实报错。
   */
  private async flushAttachments(): Promise<void> {
    if (this.virtualOnly) return; // 纯虚拟模式没有附件
    if (this.dirtyAttachments.size === 0 && this.missingAttachments.size === 0) return;
    const referenced = new Set(
      (await syncScanAttachments(this.vault, this.state.scope, this.host.getFolder()))
        .referenced
        .map((item) => item.path),
    );
    let firstError: Error | null = null;
    // 遍历快照：处理过程中可能有新事件入队，让它们留给下一轮
    for (const [path, op] of [...this.dirtyAttachments]) {
      if (this.disposed) return;
      this.dirtyAttachments.delete(path);
      if (op === "mod" && !referenced.has(path)) continue;
      try {
        if (op === "del") await this.deleteAttachment(path);
        else if (op === "get") await this.fetchAttachment(path);
        else await this.uploadAttachment(path);
      } catch (err) {
        if (firstError === null) firstError = err instanceof Error ? err : new Error(String(err));
      }
    }
    // 再处理"日记引用着、本地根本没有"的那些：拿文件名去云端问（附件拉下来的主通道）
    // 0.40.6：原实现每个缺失附件都调一次 hasLocalFileNamed → 每次 listEntries 把
    // 整个仓库列一遍；下载额度提到 100 个/轮后会放大成 100 次全库扫描。这里按轮
    // 缓存一次本地文件名集合（小写），拉到后把名字补进去。
    const nameCache: { names: Set<string> | null } = { names: null };
    const hasLocalName = async (name: string): Promise<boolean> => {
      if (nameCache.names === null) {
        const entries = await listEntries(this.vault, true);
        nameCache.names = new Set(
          entries.filter((entry) => !entry.isDir).map((entry) => entry.name.toLowerCase()),
        );
      }
      return nameCache.names.has(name.toLowerCase());
    };
    for (const [name, from] of [...this.missingAttachments]) {
      if (this.disposed) return;
      this.missingAttachments.delete(name);
      // 上面几轮操作（拉取流的应用）可能已经把它补下来了，或本地本来就有同名的——
      // 不设这道闸会每个周期重复下载同一个文件
      if (await hasLocalName(name)) continue;
      try {
        // 0.40.28：未落盘成功（写入失败/网络错误）就不把名字从「本地缺」里划掉
        if (await this.fetchAttachmentByName(name, from)) {
          nameCache.names?.add(name.toLowerCase());
        }
      } catch (err) {
        if (err instanceof AttachmentMissingError) continue; // 云端也没有：预期内，静默
        if (firstError === null) firstError = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (firstError !== null) throw firstError;
  }

  /** 从云端补下一个「日记还引用着、本地却没有」的附件。云端没有就是 404，属预期。 */
  private async fetchAttachment(path: string): Promise<void> {
    // 同一轮里 applyAttachment 可能刚把它补下来，别再下一次
    if (await this.pathExists(path)) return;
    const got = await this.downloadAttachment(path);
    if (got) await this.saveAttachmentBytes(path, got.bytes, got.cloudSha);
  }

  /** 上传单个附件。与正文同样的幂等姿势：哈希一致就不发请求。 */
  private async uploadAttachment(path: string): Promise<void> {
    // 0.40.28：等待写入重试的附件不要上传旧本地内容（会把云端更新版本覆盖掉）
    if (this.hasPendingAttachment(path)) return;
    if (!(await this.pathExists(path))) {
      await this.deleteAttachment(path); // 防抖窗口内文件又被删了：转为墓碑
      return;
    }
    const content = await readBinary(this.vault, path);
    if (content.size > MAX_ATTACHMENT_BYTES) {
      // 文件事件通道进来的超限文件：登记 stamp（mtime+size 没变就不再重读重报，
      // 与 scanAttachments 的跳过集同一份），横幅只报第一次
      if (!this.oversizedStamps.has(path)) {
        this.host.onNotice(
          `云同步：附件 ${path} 超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB 上限，不参与同步（文件改动后会重试）`,
          "error",
        );
      }
      this.oversizedStamps.set(path, attachmentStamp(content.modified, content.size));
      return;
    }
    this.state.attachmentStamps[path] = attachmentStamp(content.modified, content.size);
    const forceKey = `att:${path}`;
    const force = this.forceEncryptPaths.has(forceKey);
    if (this.state.attachmentHashes[path] === content.sha256 && !force && !this.state.rescanAll) return;
    if (this.state.encrypted) {
      // 0.40.24：附件先加密成 QNC1 分块密文再上传；attachmentHashes 记本地明文 sha，
      // attachmentCloudHashes 记云端密文 sha（applyAttachmentEncrypted 比云端是否变化用）
      const enc = await this.crypto!.encryptBytes(path, content.base64);
      await this.attachmentRequest("POST", `&path=${encodeURIComponent(path)}`, enc.ct);
      this.state.attachmentHashes[path] = content.sha256;
      this.state.attachmentCloudHashes[path] = enc.sha256;
    } else {
      await this.attachmentRequest("POST", `&path=${encodeURIComponent(path)}`, content.base64);
      this.state.attachmentHashes[path] = content.sha256;
      this.state.attachmentCloudHashes[path] = content.sha256;
    }
    this.forceEncryptPaths.delete(forceKey);
  }

  private async deleteAttachment(path: string): Promise<void> {
    await this.attachmentRequest("DELETE", `&path=${encodeURIComponent(path)}`);
    delete this.state.attachmentHashes[path];
    delete this.state.attachmentCloudHashes[path];
    delete this.state.attachmentStamps[path];
    this.forceEncryptPaths.delete(`att:${path}`);
  }

  // ------------------------------------------------------------ 冲突裁决

  /** 登记一条待裁决冲突（去重），扣住该路径并通知界面与状态落盘。 */
  private enqueueConflict(item: PendingConflict): void {
    if (this.conflictHold.has(item.path)) return; // 已在待裁决清单里，保留先到的
    this.conflictHold.add(item.path);
    this.state.pendingConflicts = [...(this.state.pendingConflicts ?? []), item];
    this.reportConflicts();
    void this.host.persist(this.state).catch(() => {});
  }

  /** 把当前待裁决清单发给界面（新增冲突与裁决后都调用）。 */
  private reportConflicts(): void {
    this.host.onConflicts([...(this.state.pendingConflicts ?? [])], Date.now());
  }

  /**
   * 用户对一条冲突做出选择：
   *
   * - `remote`：用云端覆盖本地。笔记写回远端内容（保留本地 BOM 习惯）并记哈希；
   *   云端已删除的（含附件）删除本地文件并清哈希——下一轮扫描即视为已一致。
   * - `local`：用本地覆盖云端。解除扣住并排入推送队列，立即冲刷一轮。
   */
  async resolveConflict(path: string, choice: "remote" | "local"): Promise<void> {
    const item = (this.state.pendingConflicts ?? []).find((entry) => entry.path === path);
    if (!item) return;
    this.state.pendingConflicts = (this.state.pendingConflicts ?? []).filter(
      (entry) => entry.path !== path,
    );
    this.conflictHold.delete(path);

    if (choice === "remote") {
      if (item.kind === "note") {
        if (item.remoteContent === null) {
          try {
            await deleteEntry(this.vault, path);
          } catch (e) {
            this.host.onNotice(`云同步：删除 ${path} 失败（${e}）`, "error");
          }
          delete this.state.hashes[path];
        } else {
          const note = await readNoteOptional(this.vault, path);
          try {
            await writeNote(this.vault, path, item.remoteContent, note?.hasBom ?? false);
          } catch (e) {
            this.host.onNotice(`云同步：写入 ${path} 失败（${e}）`, "error");
            return;
          }
          this.state.hashes[path] = await sha256Hex(item.remoteContent);
        }
      } else {
        // 附件：云端已删除 -> 删本地；否则重新下载（downloadInto 会记哈希）
        if (item.remoteSha256 === undefined) {
          try {
            await deleteEntry(this.vault, path);
          } catch (e) {
            this.host.onNotice(`云同步：删除附件 ${path} 失败（${e}）`, "error");
          }
          delete this.state.attachmentHashes[path];
          delete this.state.attachmentStamps[path];
        } else {
          await this.downloadInto(path);
        }
      }
    } else {
      if (item.kind === "note") this.dirty.set(path, "mod");
      else this.dirtyAttachments.set(path, "mod");
      // 立即冲刷：用户选了「本地覆盖云端」，别让改动等到下一个周期。
      // 推送失败不能把异常整个抛出去——那会跳过下面的 reportConflicts，横幅
      // 卡在原地不动（0.27 用户反馈"选完了弹窗还在"的一种成因）。改成：报错
      // 提示 + 照常清横幅；文件仍在推送队列里，下个周期会重试，真再撞上云端
      // 新改动会作为新冲突重新弹出——那才是如实反映。
      try {
        await this.doFlush();
      } catch (e) {
        this.host.onNotice(
          `云同步：本地覆盖云端推送 ${path} 失败（${e instanceof Error ? e.message : String(e)}），稍后会自动重试`,
          "error",
        );
      }
    }

    this.reportConflicts();
    await this.host.persist(this.state).catch(() => {});
  }

  /**
   * 应用单条远端附件元数据（冲突进入待裁决清单，与正文同一套交互）。
   *
   * 这是"云端主动告知"的补充路径；主要下载入口是按引用反推（见 scanAttachments）。
   */
  private async applyAttachment(rec: RemoteAttachment): Promise<void> {
    // 0.39.3：库内配置等「不该走附件通道」的路径，云端可能还留着旧版客户端传的
    // 记录——拉取侧同样按判定拦一道，否则历史记录会在下一轮整文件覆盖本地。
    if (!isAttachmentPath(rec.path)) return;
    if (this.state.encrypted) {
      // 0.40.24：加密仓库的附件元数据用密文 sha 判定云端是否变化（见 applyAttachmentEncrypted）
      await this.applyAttachmentEncrypted(rec, await this.pathExists(rec.path));
      return;
    }
    const exists = await this.pathExists(rec.path);
    const knownHash = this.state.attachmentHashes[rec.path];

    if (rec.deleted) {
      delete this.state.attachmentHashes[rec.path];
      delete this.state.attachmentCloudHashes[rec.path];
      delete this.state.attachmentStamps[rec.path];
      if (exists) {
        // 附件没有"内容哈希即本地哈希"的正文式比对机会吗？有——但要读文件。
        // 只有本地确实改过（哈希对不上 knownHash）才保留并重推；不知道就跟随删除。
        let localHash: string | null = null;
        try {
          localHash = (await readBinary(this.vault, rec.path)).sha256;
        } catch {
          localHash = null;
        }
        if (knownHash === undefined || localHash === knownHash) {
          try {
            await deleteEntry(this.vault, rec.path);
          } catch (e) {
            this.host.onNotice(`云同步：删除附件 ${rec.path} 失败（${e}）`, "error");
          }
        } else {
          this.dirtyAttachments.delete(rec.path);
          this.enqueueConflict({ path: rec.path, kind: "attachment", remoteContent: null });
        }
      }
      return;
    }

    if (exists) {
      const local = await readBinary(this.vault, rec.path);
      if (local.sha256 === rec.sha256) {
        this.state.attachmentHashes[rec.path] = rec.sha256; // 已一致
        return;
      }
      if (knownHash === undefined || local.sha256 === knownHash) {
        // 本地自上次同步后未改 -> 云端覆盖
        await this.downloadInto(rec.path);
      } else {
        this.dirtyAttachments.delete(rec.path);
        this.enqueueConflict({
          path: rec.path,
          kind: "attachment",
          remoteContent: null,
          remoteSha256: rec.sha256,
        });
      }
      return;
    }

    if (knownHash !== undefined && knownHash === rec.sha256) {
      // 上次同步的就是这份而本地文件已不在 -> 本地删除未推送，以墓碑同步
      this.dirtyAttachments.set(rec.path, "del");
      return;
    }
    await this.downloadInto(rec.path);
  }

  /**
   * 加密模式下的附件元数据应用（0.40.24）。
   * 云端密文 sha（rec.sha256）与本地明文 sha（attachmentHashes）不可比：AES-GCM 每次
   * 随机 IV，同一明文每次加密的密文都不同。用 attachmentCloudHashes 记「上次同步时的
   * 云端密文 sha」判断云端是否变化；本地是否改动仍看 attachmentHashes（明文 sha）。
   */
  private async applyAttachmentEncrypted(rec: RemoteAttachment, exists: boolean): Promise<void> {
    const path = rec.path;
    const knownPlain = this.state.attachmentHashes[path];
    const cloudKnown = this.state.attachmentCloudHashes[path];
    if (rec.deleted) {
      delete this.state.attachmentHashes[path];
      delete this.state.attachmentCloudHashes[path];
      delete this.state.attachmentStamps[path];
      if (exists) {
        let localHash: string | null = null;
        try {
          localHash = (await readBinary(this.vault, path)).sha256;
        } catch {
          localHash = null;
        }
        if (knownPlain === undefined || localHash === knownPlain) {
          try {
            await deleteEntry(this.vault, path);
          } catch (e) {
            this.host.onNotice(`云同步：删除附件 ${path} 失败（${e}）`, "error");
          }
        } else {
          this.dirtyAttachments.delete(path);
          this.enqueueConflict({ path, kind: "attachment", remoteContent: null });
        }
      }
      return;
    }
    const cloudChanged = cloudKnown !== rec.sha256;
    if (exists) {
      const local = await readBinary(this.vault, path);
      if (!cloudChanged) {
        // 云端内容没变（与上次同步一致）：不下载；本地改动由扫描队列负责上传
        if (knownPlain === undefined) this.state.attachmentHashes[path] = local.sha256;
        return;
      }
      if (knownPlain === undefined || local.sha256 === knownPlain) {
        await this.downloadInto(path);
      } else {
        this.dirtyAttachments.delete(path);
        this.enqueueConflict({
          path,
          kind: "attachment",
          remoteContent: null,
          remoteSha256: rec.sha256,
        });
      }
      return;
    }
    // 本地没有这个附件
    if (knownPlain === undefined && cloudKnown === undefined) {
      await this.downloadInto(path); // 首次遇到的新附件
      return;
    }
    if (!cloudChanged) {
      // 云端没变、上次同步过而本地文件已不在 → 本地删除未推送，以墓碑同步
      this.dirtyAttachments.set(path, "del");
      return;
    }
    await this.downloadInto(path);
  }

  /**
   * 按文件名向云端要一个本地缺的附件，落到**服务端告诉我们的那个路径**上
   * （响应头 X-Attachment-Path）。
   *
   * 为什么要问服务端而不是自己拼路径：日记里写的是 `![[Pasted image x.png]]` 这种
   * 不带目录的名字，它真正在库里的位置只有服务端知道（同目录优先 → 最短路径 → 字典序）。
   * 落错位置的话，下一轮扫描会把同一个文件当成另一个附件重复上传，云端就多出一份。
   */
  private async fetchAttachmentByName(name: string, from: string): Promise<boolean> {
    if (this.downloadBudget.exhausted()) return false;
    const query = `&name=${encodeURIComponent(name)}&from=${encodeURIComponent(from)}`;
    let response: HttpResponse;
    try {
      response = await this.attachmentRequest("GET", query);
    } catch (err) {
      if (err instanceof AttachmentMissingError) return false; // 云端也没有：预期内，静默
      // 其他错误（网络抖动等）只告警：一张图取不到不该让整轮同步失败
      this.host.onNotice(`云同步：按名取附件 ${name} 失败（${String(err)}）`, "error");
      return false;
    }
    // 响应头名的大小写没有保证，必须大小写无关地取
    const rawPath = headerValue(response.headers, "x-attachment-path");
    if (!rawPath) {
      // 没有落盘位置就宁可不下：凭空造一个路径会让云端多出一份重复附件
      this.host.onNotice(`云同步：附件响应缺少落盘路径，已跳过 ${name}`, "error");
      return false;
    }
    const targetPath = decodeURIComponent(rawPath);
    const decoded = await this.decodeAttachmentResponse(targetPath, response);
    return this.saveAttachmentBytes(targetPath, decoded.bytes, decoded.cloudSha);
  }

  /** 把云端附件按路径补到本地（受每轮上限约束）。404 静默跳过，不打断整轮。 */
  private async downloadInto(path: string): Promise<void> {
    if (this.downloadBudget.exhausted()) return;
    const got = await this.downloadAttachment(path);
    if (!got) return;
    await this.saveAttachmentBytes(path, got.bytes, got.cloudSha);
  }

  /**
   * 附件 GET 响应的字节解码（0.40.24 仓库加密访问）：
   * - QNC1 密文（加密仓库的附件，或关闭加密后的旧密文残留）→ 用当前 DEK 解密成明文；
   *   关加密后的旧密文（!encrypted 有旧 key）标记要明文重传覆盖；无 key 抛错（按下载失败提示）；
   * - 加密仓库却拉到明文（开启加密前的遗留附件）→ 应用并标记加密重传覆盖。
   * 同时给出云端密文 sha（ETag；缺失时本地算）供 attachmentCloudHashes 记录。
   */
  private async decodeAttachmentResponse(
    path: string,
    response: HttpResponse,
  ): Promise<{ bytes: Uint8Array; cloudSha: string; wasEncrypted: boolean }> {
    const raw = atobToBytes(response.bodyBase64);
    const etag = (headerValue(response.headers, "etag") ?? "").replace(/"/g, "");
    const cloudSha = etag || (await sha256HexBytes(new Uint8Array(raw)));
    if (isQnc1Bytes(raw)) {
      const key = this.crypto?.key() ?? null;
      if (!key) throw new Error("附件是加密格式，请先解锁仓库");
      const plainB64 = await this.crypto!.decryptBytes(path, response.bodyBase64);
      if (!this.state.encrypted) this.forceEncryptPaths.add(`att:${path}`);
      return { bytes: atobToBytes(plainB64), cloudSha, wasEncrypted: true };
    }
    if (this.state.encrypted) {
      // 加密仓库里拉到明文附件（旧遗留 / 旧客户端上传）：应用但强制重传加密
      this.forceEncryptPaths.add(`att:${path}`);
      this.dirtyAttachments.set(path, "mod");
    }
    return { bytes: raw, cloudSha, wasEncrypted: false };
  }

  /**
   * 带重试的附件 GET（0.39.4 用户反馈「手机上下载附件报 Peer disconnected」）：
   * 蜂窝网络传大附件容易中途断流，整包缓冲的单发 GET 一断就废、只能等下一轮
   * 同步。这里退避重试两次（共 3 发）；404 是语义结果不是网络问题，原样上抛。
   */
  private async attachmentGetWithRetry(query: string): Promise<HttpResponse> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
      try {
        return await this.attachmentRequest("GET", query);
      } catch (err) {
        if (err instanceof AttachmentMissingError) throw err;
        lastErr = err;
      }
    }
    throw lastErr;
  }

  /** 下载附件并解码成明文（0.40.24 加密仓库解 QNC1 密文）。404（云端没有）返回 null；凭证问题照旧上抛。 */
  private async downloadAttachment(path: string): Promise<{ bytes: Uint8Array; cloudSha: string } | null> {
    try {
      const response = await this.attachmentGetWithRetry(`&path=${encodeURIComponent(path)}`);
      const decoded = await this.decodeAttachmentResponse(path, response);
      return { bytes: decoded.bytes, cloudSha: decoded.cloudSha };
    } catch (err) {
      if (err instanceof AttachmentMissingError) return null;
      // 横幅按路径去重：连续多轮失败只报第一次（0.39.4——同一文件每轮刷一条
      // 错误横幅等于骚扰），下载成功即复位
      if (!this.reportedDownloadFails.has(path)) {
        this.reportedDownloadFails.add(path);
        this.host.onNotice(`云同步：附件下载失败 ${path}（${String(err)}）`, "error");
      }
      return null;
    }
  }

  /**
   * 落盘并记下哈希。不记的话下一轮会把它当成"没同步过"而重复下载。
   *
   * 0.40.28：写入本地失败（Windows 上附件被杀软/看图软件/索引器等短暂占用，或
   * 文件带只读属性时都会报「写入附件失败: 拒绝访问。(os error 5)」）不再向外抛错
   * 打断整轮同步——旧实现一失败就整轮中止、游标不推进，一个写不进去的附件会让
   * 整个仓库永远同步不动。现在缓存已下载的字节、提示一次（按路径去重），其余
   * 附件和正文照常同步，下一轮 syncNow 重试写入。
   *
   * @returns 是否成功写入本地
   */
  private async saveAttachmentBytes(
    path: string,
    bytes: Uint8Array,
    cloudSha?: string,
  ): Promise<boolean> {
    let written: Awaited<ReturnType<typeof writeBinary>>;
    try {
      written = await writeBinary(this.vault, path, bytesToBase64(bytes));
    } catch (err) {
      this.pendingAttachmentWrites.set(path, { bytes, cloudSha });
      if (!this.reportedWriteFails.has(path)) {
        this.reportedWriteFails.add(path);
        const message = err instanceof Error ? err.message : String(err);
        this.host.onNotice(
          `云同步：附件 ${path} 写入本地失败（${message}），已跳过，稍后自动重试`,
          "error",
        );
      }
      return false;
    }
    this.pendingAttachmentWrites.delete(path);
    this.reportedWriteFails.delete(path);
    this.state.attachmentHashes[path] = written.sha256;
    if (cloudSha) this.state.attachmentCloudHashes[path] = cloudSha;
    // mtime 已变，别让下一轮命中旧 stamp
    delete this.state.attachmentStamps[path];
    this.reportedDownloadFails.delete(path);
    this.reportedDecryptFails.delete(path);
    this.downloadBudget.record(written.bytes);
    return true;
  }

  /** 0.40.28：该附件是否处于「写入本地失败、等待重试」状态（Windows 路径大小写不敏感）。 */
  private hasPendingAttachment(path: string): boolean {
    if (this.pendingAttachmentWrites.has(path)) return true;
    const lower = path.toLowerCase();
    for (const key of this.pendingAttachmentWrites.keys()) {
      if (key.toLowerCase() === lower) return true;
    }
    return false;
  }

  /** 0.40.28：上轮写入失败（被占用/只读）的附件用缓存字节再试一次落盘。 */
  private async retryPendingAttachmentWrites(): Promise<void> {
    if (this.pendingAttachmentWrites.size === 0) return;
    for (const [path, pending] of [...this.pendingAttachmentWrites]) {
      if (this.disposed) return;
      await this.saveAttachmentBytes(path, pending.bytes, pending.cloudSha);
    }
  }

  /** 路径上有没有文件（目录、不存在都算没有）。 */
  private async pathExists(path: string): Promise<boolean> {
    // readBinary 对目录/缺失路径会报错，用它一次拿两个答案
    try {
      await readBinary(this.vault, path);
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------ HTTP 与鉴权

  /**
   * 调正文同步接口（JSON）：自动带 Bearer accessToken；401（过期/失效）时强制换新令牌后
   * 重试一次，仍 401 才视为账号密码有问题。所有调用都在 syncing 锁内串行，无并发抢号问题。
   */
  private async api<T = unknown>(method: "GET" | "POST", since?: number, body?: unknown): Promise<T> {
    const vault = encodeURIComponent(this.host.getVaultName());
    const url =
      method === "GET"
        ? `${baseUrl(this.state.serverUrl)}/api/v1/sync?vault=${vault}&since=${since ?? 0}&limit=${PULL_LIMIT}`
        : `${baseUrl(this.state.serverUrl)}/api/v1/sync?vault=${vault}`;
    const payload = method === "POST" ? JSON.stringify(body) : undefined;

    let response = await this.send(url, method, await this.ensureAccessToken(), payload);
    if (response.status === 401) {
      response = await this.send(url, method, await this.ensureAccessToken(true), payload);
      if (response.status === 401) throw new SyncAuthError();
    }
    if (response.status !== 200) {
      // 0.39.60（12-14 用户反馈「同步报错」截图只有 HTTP 400）：把服务端
      // ApiResponse 的 message 一并带出——400 的常见原因是路径不合法、单条
      // 正文超过上限、同一批出现重复路径，只显示状态码没法排查。
      const failure = this.parseJson<{ message?: string }>(response);
      const detail = failure?.message ? `：${failure.message}` : "";
      throw new Error(`服务器返回 HTTP ${response.status}${detail}`);
    }

    const json = this.parseJson<{ code?: number; message?: string; data?: T }>(response);
    if (!json || json.code !== 0 || json.data === undefined) {
      throw new Error(json?.message || "响应格式错误");
    }
    return json.data;
  }

  private async send(
    url: string,
    method: "GET" | "POST",
    accessToken: string,
    bodyText: string | undefined,
  ): Promise<HttpResponse> {
    try {
      return await httpRequest({
        method,
        url,
        headers: [
          { name: "Content-Type", value: "application/json" },
          { name: "Authorization", value: `Bearer ${accessToken}` },
        ],
        bodyText,
      });
    } catch (e) {
      // Rust 侧的传输失败消息已经写成"无法连接同步服务器（…）"，不再包一层
      throw new Error(String(e));
    }
  }

  /** 响应体解析：非 JSON（或空体）返回 null，由调用方按"响应格式错误"处理。 */
  private parseJson<T>(response: HttpResponse): T | null {
    if (!response.bodyBase64) return null;
    try {
      return JSON.parse(new TextDecoder().decode(atobToBytes(response.bodyBase64))) as T;
    } catch {
      return null;
    }
  }

  /**
   * 调附件接口（原始字节，与正文同步同一套仓库定位与续期逻辑）。
   *
   * 404 单独抛 {@link AttachmentMissingError}：对下载侧那是预期结果
   * （该附件可能只在别的设备上、或已被删除），要静默跳过，不能当成错误刷提示。
   * 其他非 200 按服务端 message 抛——那句"只同步 png / …"有信息量，别丢了。
   */
  private async attachmentRequest(
    method: "GET" | "POST" | "DELETE",
    query: string,
    bodyBase64?: string,
  ): Promise<HttpResponse> {
    const url = `${baseUrl(this.state.serverUrl)}/api/v1/sync/attachments?vault=${encodeURIComponent(
      this.host.getVaultName(),
    )}${query}`;
    // GET 是拉附件本体（整包缓冲）：蜂窝弱网下 200K/s 传 50MB 要 250s+，默认
    // 120s 全局超时必撞（0.39.4 用户反馈手机上大附件下载失败）——放宽到 300s，
    // 服务端单文件上限 50MB 在此之内。上传/删除仍是默认超时。
    const timeoutMs = method === "GET" ? 300_000 : undefined;
    const sendOnce = async () =>
      httpRequest({
        method,
        url,
        headers: [
          { name: "Content-Type", value: "application/octet-stream" },
          { name: "Authorization", value: `Bearer ${await this.ensureAccessToken()}` },
        ],
        bodyBase64,
        timeoutMs,
      });
    let response = await sendOnce().catch((e) => {
      throw new Error(String(e));
    });
    if (response.status === 401) {
      // 重建请求（新令牌在 headers 里）
      response = await httpRequest({
        method,
        url,
        headers: [
          { name: "Content-Type", value: "application/octet-stream" },
          { name: "Authorization", value: `Bearer ${await this.ensureAccessToken(true)}` },
        ],
        bodyBase64,
        timeoutMs,
      }).catch((e) => {
        throw new Error(String(e));
      });
      if (response.status === 401) throw new SyncAuthError();
    }
    if (response.status === 404) throw new AttachmentMissingError(`附件不在云端: ${query}`);
    if (response.status !== 200) {
      const json = this.parseJson<{ message?: string }>(response);
      throw new Error(`附件同步失败（HTTP ${response.status}）${json?.message ? "：" + json.message : ""}`);
    }
    return response;
  }

  /**
   * 拿可用的 accessToken：
   * 有缓存直接用；`force`（401 后）或无缓存时先试 refreshToken 换新对
   * （服务端一次性轮换，旧 refresh 立即作废），refresh 不可用（过期/作废/网络异常）
   * 一律落到账号密码登录——登录被拒才是真正的凭证问题，抛 SyncAuthError。
   */
  private async ensureAccessToken(force = false): Promise<string> {
    if (!force && this.accessToken) return this.accessToken;
    if (this.state.refreshToken) {
      try {
        const data = await this.tokenRequest("/api/v1/auth/refresh", {
          refreshToken: this.state.refreshToken,
        });
        this.applyTokenPair(data);
        return this.accessToken as string;
      } catch {
        // refresh 已过期/被轮换作废（或暂时连不上——登录请求会给出真实原因）
        this.state.refreshToken = "";
      }
    }
    const data = await this.tokenRequest("/api/v1/auth/login", {
      username: this.state.username.trim(),
      password: this.state.password,
    });
    this.applyTokenPair(data);
    return this.accessToken as string;
  }

  /** 登录/刷新接口：非 200 一律按服务端 message 抛错，401 视为凭证问题。 */
  private async tokenRequest(path: string, payload: unknown): Promise<TokenPairData> {
    let response: HttpResponse;
    try {
      response = await httpRequest({
        method: "POST",
        url: `${baseUrl(this.state.serverUrl)}${path}`,
        headers: [{ name: "Content-Type", value: "application/json" }],
        bodyText: JSON.stringify(payload),
      });
    } catch (e) {
      throw new Error(String(e));
    }
    const json = this.parseJson<{ code?: number; message?: string; data?: TokenPairData }>(response);
    if (response.status === 401 || json?.code === 401) throw new SyncAuthError();
    if (response.status !== 200 || !json || json.code !== 0 || !json.data) {
      throw new Error(json?.message || `登录接口返回 HTTP ${response.status}`);
    }
    return json.data;
  }

  /** 记下新的令牌对。refreshToken 落到状态里，周期结束统一持久化。 */
  private applyTokenPair(data: TokenPairData): void {
    this.accessToken = data.accessToken;
    this.state.refreshToken = data.refreshToken;
    void this.host.persist(this.state).catch(() => {});
  }

  // ------------------------------------------------------------ 状态与提示

  private refreshStatus(): void {
    if (this.configured && this.state.enabled) this.host.onStatus("ok");
    else this.host.onStatus("off");
  }

  /** 错误提示去重：同一错误只提示一次，成功后复位（避免周期重试刷屏）。 */
  private notifyError(err: unknown): void {
    const isAuth = err instanceof SyncAuthError;
    const key = isAuth ? "auth" : err instanceof Error ? err.message : String(err);
    if (key === this.lastErrorNotice) return;
    this.lastErrorNotice = key;
    this.host.onNotice(
      isAuth ? "云同步失败：账号或密码错误，请在设置中更新" : `云同步失败：${key}`,
      "error",
    );
  }
}

/** base64 -> 字节（附件字节的传输格式）。 */
function atobToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 字节 -> base64（writeBinary 的入参格式）。 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
