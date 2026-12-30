/**
 * 云同步在界面侧的状态与生命周期。
 *
 * ## 为什么同步状态存在**应用配置目录的文件**里，而不是 localStorage
 *
 * 游标与各文件哈希是"这台设备看到过什么"的记录。localStorage 会被 WebView 的数据目录
 * 清理（换 identifier、清缓存、重装）一起抹掉；那时每篇笔记都会被判成"本地改过"，
 * 与云端撞成一片冲突。放成一个文件更经得起折腾，用户也能直接看、直接备份。
 *
 * 还有一条更硬的理由：**服务端密码与 refreshToken 在里面**。它们只能留在设备本地，
 * 绝不能进仓库（那会被同步出去，也能被别的设备覆盖）。
 *
 * ## 配置与状态同源
 *
 * 服务端地址、账号、开关、范围、仓库名与游标/哈希放在**同一份状态**里（与插件的
 * data.json 一致）。分成两处就得处理"配置改了但状态没跟上"这类同步问题，
 * 而它们本来就是一起读写的。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { httpRequest, syncStateLoad, syncStateLoadFor, syncStateSave, syncStateSaveFor } from "./api.ts";
import {
  DEFAULT_SYNC_STATE,
  adaptStateToVault,
  defaultVaultName,
  effectiveVaultName,
  isPathLikeVaultName,
  normalizeSyncState,
  normalizeVaultKey,
  sameVaultPath,
  vaultStateKey,
  type PendingConflict,
  type SyncDeviceState,
  type SyncStatusKind,
} from "./sync.ts";
import { SyncEngine, type SyncCrypto, type SyncHost } from "./syncEngine.ts";
import { TODO_SYNC_PATH } from "./todos.ts";
import { VOCAB_SYNC_VAULT } from "./vocabSync.ts";
import {
  createKeyBlob,
  createRecoveryKeyBlob,
  decryptAttachmentB64,
  decryptTextEnvelope,
  encryptAttachmentB64,
  encryptTextEnvelope,
  fetchVaultKey,
  generateRecoveryCode,
  newVaultDek,
  putVaultKey,
  unwrapKeyBlob,
  unwrapRecoveryKeyBlob,
  vaultCryptoLock,
  vaultCryptoRelease,
  vaultCryptoSetKey,
  vaultDecryptLocal,
  vaultEncryptLocal,
  type CloudCreds,
} from "./vaultEnc.ts";

/** 提示消息的类型（与编辑器的提示通道对齐）。 */
type Notice = (message: string, kind?: "info" | "error") => void;

export interface SyncController {
  /** 同步状态已从磁盘读出（或按默认值兜底）。 */
  ready: boolean;
  /** 用户可改的部分（服务端地址、账号、开关、范围、仓库名）。 */
  config: SyncConfig;
  /** 生效的云端仓库名（config.vaultName 为空时取仓库文件夹名）。 */
  vaultName: string;
  status: SyncStatusKind;
  /** 状态栏用的错因（账号密码错误、网络失败等）。 */
  error: string | null;
  /** 上次成功同步的时间（ms），0 表示从未。 */
  lastSyncAt: number;
  /** 待用户裁决的冲突清单（本地与云端都改过，选云端覆盖或本地覆盖）。 */
  conflicts: PendingConflict[];
  /** 对一条冲突做出选择：remote = 用云端覆盖本地，local = 用本地覆盖云端。 */
  resolveConflict: (path: string, choice: "remote" | "local") => void;
  /** 读到状态文件失败时的原因（此时按默认值走，改动不会写回）。 */
  stateError: string | null;
  /** 状态**落盘**失败的原因（只警告，同步继续）。 */
  saveError: string | null;
  /** 关掉落盘失败的警告。 */
  dismissSaveError: () => void;
  updateConfig: (patch: Partial<SyncConfig>) => void;
  /** 批量同步一轮：为指定仓库临时建独立引擎跑一轮（不切 UI，per-vault 状态）。 */
  syncVaultOnce: (vaultPath: string, onConflicts?: (paths: string[]) => void) => Promise<void>;
  /** 指定仓库是否开着自动同步（当前仓库看生效开关；其余先看按仓库记忆，再读它的 per-vault 状态文件）。 */
  enabledForVault: (vaultPath: string) => Promise<boolean>;
  /** 列出云端当前用户的全部仓库（引导/列表页枚举用）。 */
  listCloudVaults: () => Promise<Array<{ name: string; version: number }>>;
  /** 立即同步一次（设置里改完、或用户点状态栏）。 */
  syncNow: () => void;
  /** 重置游标并全量拉取（自愈入口）。 */
  resetCursorAndSync: () => void;
  /**
   * 丢弃本机同步状态重新开始（游标归零、哈希清空）。
   * 状态文件损坏时用它——那是唯一的出路，详见实现处的说明。
   */
  resetState: () => void;
  /** 从磁盘重读同步状态（读取失败多半是暂时的，不该逼用户清空状态）。 */
  reloadState: () => void;
  /** 关掉冲突横幅（本地版本已经推上去了，这条只是告知）。 */
  dismissConflicts: () => void;
  /** 文件变化通知（App 收到 `vault-changed` 时转发）。 */
  handleVaultChange: (paths: string[]) => void;
  /** 待办发生变化后通知（待办不落盘，没有文件事件）。 */
  touchVirtual: () => void;
  // ---- 0.40.24 仓库加密访问（端到端加密同步 + 锁定/解锁） ----
  /** 当前仓库是否已开启云端加密。 */
  encrypted: boolean;
  /** 加密仓库尚未解锁：主界面应显示解锁界面，同步暂停。 */
  locked: boolean;
  /** 输入仓库密码解锁（密码错误会抛错，message 可直接展示）。 */
  unlockVault: (password: string) => Promise<void>;
  /** 立即锁定：清掉内存里的 DEK、停引擎（超时/系统锁屏/手动共用）。 */
  lockVault: () => void;
  /**
   * 开启加密访问（0.40.28：本地+云端都加密）：生成 DEK / 密钥包 / 离线恢复密钥，
   * 有云同步账号时上传云端，然后把本地文件全部加密成 QNL1 密文。
   * 返回一次性显示的离线恢复密钥（明文只此刻返回，之后只有包裹）。
   */
  enableVaultEncryption: (password: string) => Promise<{ recoveryKey: string }>;
  /** 修改仓库密码（校验旧密码，重新包裹同一把 DEK）。 */
  changeVaultPassword: (oldPassword: string, newPassword: string) => Promise<void>;
  /** 关闭加密访问（校验密码）：云端清密钥包、本地文件解回明文、按明文全量重传。 */
  disableVaultEncryption: (password: string) => Promise<void>;
  /** 邮箱托管恢复拿到 DEK 后重设新密码并解锁。 */
  applyRecoveredDek: (dekB64: string, newPassword: string) => Promise<void>;
  /** 离线恢复密钥包裹（本地缓存；空串=未生成）。用于设置页显示状态。 */
  recoveryKeyBlob: string;
  /** 校验仓库密码后重新生成离线恢复密钥（旧的失效），返回一次性显示的恢复密钥。 */
  regenerateRecoveryKey: (password: string) => Promise<string>;
  /** 用离线恢复密钥解出 DEK → 设置新密码并解锁（无需联网/邮箱）。 */
  applyRecoveryKey: (recoveryCode: string, newPassword: string) => Promise<void>;
}

/** 用户可见的同步配置。 */
export interface SyncConfig {
  serverUrl: string;
  username: string;
  password: string;
  enabled: boolean;
  scope: "folder" | "vault";
  /** 云端仓库名；留空即用仓库文件夹名（与 Obsidian 的 `vault.getName()` 一致）。 */
  vaultName: string;
}

/** 云端安全接口的账号凭据（0.40.24 仓库加密访问）。 */
function credsOf(st: SyncDeviceState): CloudCreds {
  return { serverUrl: st.serverUrl, username: st.username, password: st.password };
}

export function useSync(options: {
  vault: string | null;
  /** 日记目录（`scope=folder` 时的推送前缀）。 */
  folder: string;
  /** 待办的云端快照（内容稳定，见 `useDaily.todoSnapshot`）。 */
  todoSnapshot: () => string;
  /** 把云端快照并进本地待办；返回是否有改动。 */
  mergeTodoSnapshot: (content: string) => boolean;
  /** 不参与同步的文件（仓库相对路径）。背景图这类纯观感文件由此排除。 */
  excludedSyncPaths?: () => string[];
  notice: Notice;
}): SyncController {
  const { vault, folder, todoSnapshot, mergeTodoSnapshot, excludedSyncPaths, notice } = options;

  const excludedPathsRef = useRef(excludedSyncPaths ?? (() => []));
  useEffect(() => {
    excludedPathsRef.current = excludedSyncPaths ?? (() => []);
  }, [excludedSyncPaths]);

  const [state, setState] = useState<SyncDeviceState>(() => ({ ...DEFAULT_SYNC_STATE }));
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<SyncStatusKind>("off");
  const [error, setError] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState(0);
  const [conflicts, setConflicts] = useState<PendingConflict[]>([]);
  const [stateError, setStateError] = useState<string | null>(null);
  /** 状态**落盘**失败（盘满、权限）。它只警告，不停同步——状态还在内存里，同步照跑。 */
  const [saveError, setSaveError] = useState<string | null>(null);
  /**
   * 两个计数器，职责必须分开：
   *
   * - `reloadToken`：**从磁盘重读**状态（状态文件损坏被修好后重试）。
   * - `engineToken`：只**重建引擎**，不动内存里的状态（改配置、重置状态）。
   *
   * 早先把它们合成一个，结果是：改一个配置项 → 重读磁盘 → 而那时改动还在 300ms 的
   * 落盘防抖窗口里 → 把刚填的地址与账号又读回成空。表现为"点上开关没反应，
   * 点立即同步说请先填写服务端地址"，查起来像界面没接上。
   */
  const [reloadToken, setReloadToken] = useState(0);
  const [engineToken, setEngineToken] = useState(0);
  /** 「重置同步状态」后交给重建引擎的墓碑守卫标记（0.39.27，见 engine effect）。 */
  const pendingHealRef = useRef(false);

  /** 引擎与各项回调都要读到最新值，又不想到处重订阅，所以用 ref 镜像。 */
  const stateRef = useRef<SyncDeviceState>(state);
  const engineRef = useRef<SyncEngine | null>(null);
  /** 0.40.17（12-25 用户反馈「切换了仓库然后切回来，手动点击同步报错请先选择
   *  仓库」）：仓库已选但引擎还在异步重建（切仓库后状态还在读盘 / 改配置重建 /
   *  重置）时点了「立即同步」的挂起请求——引擎建好后补跑一轮；超时（如状态文件
   *  损坏被暂停）再给出真实原因。 */
  const pendingSyncTimerRef = useRef<number | null>(null);
  /** 挂起中的动作（引擎建好后补跑）：manual = 立即同步；reset = 重置并全量对账。 */
  const pendingSyncActionRef = useRef<"manual" | "reset" | null>(null);
  const stateErrorRef = useRef<string | null>(null);
  /**
   * 0.40.24 仓库加密访问：
   * - decryptKeyRef：解锁后的 DEK（base64，**只在内存**，锁定/切仓库即清空）；
   * - unlocked / keyEpoch：驱动锁屏渲染与引擎重建（锁定=不建引擎=停同步）；
   * - immediateSyncRef：开启/关闭加密后重建引擎时立刻同步一轮（不等 5 秒启动延迟）。
   */
  const decryptKeyRef = useRef<string | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [keyEpoch, setKeyEpoch] = useState(0);
  const immediateSyncRef = useRef(false);
  stateErrorRef.current = stateError;
  const vaultRef = useRef<string | null>(null);
  const folderRef = useRef(folder);
  const todoSnapshotRef = useRef(todoSnapshot);
  const mergeRef = useRef(mergeTodoSnapshot);
  const noticeRef = useRef(notice);
  /**
   * 待落盘的状态快照（按仓库键分桶）。条目在调度时就绑定好仓库键与序列化文本，
   * 到点永远写自己那份 `sync-state-<key>.json`。
   *
   * 0.40.5 切仓库串台修复：此前是单个 300ms 防抖定时器 + 定时器里现读
   * `stateRef.current` / `vaultRef.current`。切换仓库的瞬间，旧仓库引擎的同步轮
   * 收尾（finally persist）或卸载 flush 会把**旧仓库的状态**写进**新仓库**的
   * 状态文件、并把旧状态灌回内存——新仓库随后带着旧仓库的云端仓库名/游标/哈希/
   * 待裁决冲突去同步，表现为「切换仓库后自动同步了原来仓库的内容」。
   */
  const pendingStateSavesRef = useRef(
    new Map<string, { timer: number; text: string; vaultPath: string }>(),
  );
  /** 账号级共享薄配置的待落盘快照（只由当前仓库/无仓库时的状态触发）。 */
  const pendingSharedRef = useRef<{ timer: number | null; state: SyncDeviceState | null }>({
    timer: null,
    state: null,
  });

  useEffect(() => {
    folderRef.current = folder;
  }, [folder]);
  useEffect(() => {
    todoSnapshotRef.current = todoSnapshot;
  }, [todoSnapshot]);
  useEffect(() => {
    mergeRef.current = mergeTodoSnapshot;
  }, [mergeTodoSnapshot]);
  useEffect(() => {
    noticeRef.current = notice;
  }, [notice]);

  /**
   * 账号级配置（服务端/账号/refreshToken/各仓库开关）写共享薄文件
   * `sync-state.json`：读旧合并再写（别的窗口记下的仓库开关不丢），失败只影响
   * 其他窗口/仓库继承配置，不值得一提。
   */
  const writeSharedConfig = useCallback((snapshot: SyncDeviceState) => {
    void (async () => {
      try {
        let shared: Partial<SyncDeviceState> = {};
        const current = await syncStateLoad();
        if (current) {
          try {
            shared = JSON.parse(current) as Partial<SyncDeviceState>;
          } catch {
            shared = {};
          }
        }
        await syncStateSave(
          JSON.stringify(
            {
              vault: snapshot.vault,
              serverUrl: snapshot.serverUrl,
              username: snapshot.username,
              password: snapshot.password,
              scope: snapshot.scope,
              // 0.33.1：vaultName 不进共享配置——它按仓库走各自的状态文件
              refreshToken: snapshot.refreshToken,
              enabledByVault: { ...(shared.enabledByVault ?? {}), ...snapshot.enabledByVault },
            },
            null,
            2,
          ),
        );
      } catch {
        // 配置薄文件写不进去：各仓库自己的状态文件仍然完整
      }
    })();
  }, []);

  /** 立即落盘所有待写的状态文件与共享配置（切换/重读仓库前调用）。 */
  const flushPendingSaves = useCallback(() => {
    for (const [key, pending] of [...pendingStateSavesRef.current]) {
      window.clearTimeout(pending.timer);
      pendingStateSavesRef.current.delete(key);
      const vaultPath = pending.vaultPath;
      void syncStateSaveFor(key, pending.text).then(
        () => {
          if (sameVaultPath(vaultPath, vaultRef.current ?? "")) setSaveError(null);
        },
        (e) => {
          if (sameVaultPath(vaultPath, vaultRef.current ?? "")) {
            setSaveError(`保存同步状态失败：${e}`);
          }
        },
      );
    }
    const shared = pendingSharedRef.current;
    if (shared.timer !== null) {
      window.clearTimeout(shared.timer);
      pendingSharedRef.current = { timer: null, state: null };
      if (shared.state) writeSharedConfig(shared.state);
    }
  }, [writeSharedConfig]);

  /**
   * 状态落盘（按仓库分流）。合并 300ms 内的连续改动——同步一轮可能更新几十个
   * 文件的哈希。
   *
   * 0.27 起按仓库拆成 `sync-state-<key>.json`（多窗口=多进程，此前共用一份
   * `sync-state.json` 互相覆写，游标回退导致全量重拉、冲突横幅反复出现）；
   * 账号级配置另写一份**共享薄文件**到原来的 `sync-state.json` 位置。
   *
   * 0.40.5：只有 `vaultPath` 仍是当前仓库时才更新内存镜像、UI 状态与共享配置；
   * 切走后旧引擎迟到的 persist 只写它自己的状态文件，绝不染指新仓库。快照在调用
   * 此刻序列化并绑定仓库键——切换后防抖到点也不会写错文件。
   */
  const persistFor = useCallback(
    (vaultPath: string, next: SyncDeviceState) => {
      const currentVault = vaultRef.current;
      const isCurrent =
        vaultPath !== "" && currentVault !== null && sameVaultPath(vaultPath, currentVault);
      const isActiveState = isCurrent || (currentVault === null && vaultPath === "");
      if (isActiveState) {
        stateRef.current = next;
        setState({ ...next });
        setLastSyncAt(next.lastSyncAt);
      }
      if (vaultPath !== "") {
        const key = vaultStateKey(vaultPath);
        const text = JSON.stringify(next, null, 2);
        const previous = pendingStateSavesRef.current.get(key);
        if (previous) window.clearTimeout(previous.timer);
        const timer = window.setTimeout(() => {
          const entry = pendingStateSavesRef.current.get(key);
          if (!entry) return;
          pendingStateSavesRef.current.delete(key);
          void syncStateSaveFor(key, entry.text).then(
            () => {
              if (sameVaultPath(entry.vaultPath, vaultRef.current ?? "")) setSaveError(null);
            },
            // 只警告，**不停同步**（engineToken 与 stateError 都不动）：
            // 游标与哈希还在内存里，这一轮同步是有效的，只是重启后会退回上次落盘的状态
            // ——那是"多拉一次"的代价，比"写到一半就不同步了"轻得多。
            (e) => {
              if (sameVaultPath(entry.vaultPath, vaultRef.current ?? "")) {
                setSaveError(`保存同步状态失败：${e}`);
              }
            },
          );
        }, 300);
        pendingStateSavesRef.current.set(key, { timer, text, vaultPath });
      }
      // 账号级共享薄配置只反映当前仓库（或无仓库的引导页）的状态：切走后旧仓库
      // 迟到的 persist 不能把旧账号/旧开关写回共享文件覆盖新仓库的改动。
      if (isActiveState) {
        const shared = pendingSharedRef.current;
        if (shared.timer !== null) window.clearTimeout(shared.timer);
        const timer = window.setTimeout(() => {
          const snapshot = pendingSharedRef.current.state;
          pendingSharedRef.current = { timer: null, state: null };
          if (snapshot) writeSharedConfig(snapshot);
        }, 300);
        pendingSharedRef.current = { timer, state: next };
      }
    },
    [writeSharedConfig],
  );

  /**
   * 0.40.24 仓库加密访问：引擎拉取发现云端记录是密文信封、而本机 state.encrypted
   * 还是 false（典型：另一台设备刚开启了加密）→ 去云端核对 vault-key；确认已加密
   * 就写回本地状态（此时没有 DEK → locked → 界面显示解锁、引擎停摆等密码）。
   */
  const ensureEncryptionState = useCallback(async () => {
    const st = stateRef.current;
    const vaultPath = vaultRef.current;
    if (!vaultPath || st.encrypted) return;
    if (!st.serverUrl || !st.username || !st.password) return;
    const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
    try {
      const info = await fetchVaultKey(
        { serverUrl: st.serverUrl, username: st.username, password: st.password },
        vaultName,
      );
      if (!info.encrypted) return;
      const next = { ...stateRef.current, encrypted: true, vaultKeyBlob: info.keyBlob ?? "" };
      persistFor(vaultPath, next);
      setEngineToken((v) => v + 1);
      noticeRef.current("云同步：该仓库已开启加密访问，请输入仓库密码解锁", "error");
    } catch {
      // 网络失败：本轮放弃，下次同步触发时再试
    }
  }, [persistFor]);

  // ------------------------------------------------------------------ 读状态

  useEffect(() => {
    // 切换/重读前把上一仓库的待落盘状态按各自键落干净（防抖窗口里的最后一次
    // 落盘不能丢，也不能等切换后写错仓库）。
    flushPendingSaves();
    // 0.40.17：切走/重读时上一仓库挂起的「立即同步 / 重置对账」请求作废（意图属于
    // 旧仓库，不能落到新仓库的引擎上）。
    if (pendingSyncTimerRef.current !== null) {
      window.clearTimeout(pendingSyncTimerRef.current);
      pendingSyncTimerRef.current = null;
      pendingSyncActionRef.current = null;
    }
    const previousVault = vaultRef.current;
    vaultRef.current = vault;
    // 0.40.24：切换仓库必须重新验证密码——清掉上一仓库内存里的 DEK（「打开/切换
    // 仓库时验证」）。
    decryptKeyRef.current = null;
    setUnlocked(false);
    // 0.40.28：切走/关闭仓库时把 Rust 里该仓库的本地密钥释放掉并唤醒等待中的读取
    //（同仓库重载状态不释放，否则会把正在使用的密钥清掉）。
    if (previousVault && !sameVaultPath(previousVault, vault ?? "")) {
      void vaultCryptoRelease(previousVault).catch(() => {});
    }
    engineRef.current?.destroy();
    engineRef.current = null;
    setReady(false);
    setStatus("off");
    setError(null);
    setConflicts([]);
    setLastSyncAt(0);
    setStateError(null);
    if (!vault) return;

    let cancelled = false;
    const key = vaultStateKey(vault);
    Promise.all([syncStateLoadFor(key), syncStateLoad()])
      .then(([perVaultText, sharedText]) => {
        if (cancelled) return;
        let next = { ...DEFAULT_SYNC_STATE };
        if (perVaultText) {
          try {
            // 每仓库文件只装着这个仓库的游标与哈希；换仓库的"丢弃"语义用不上了
            //（文件本来就按仓库分开），但归一化仍要做（补齐缺省字段）。
            next = normalizeSyncState(JSON.parse(perVaultText) as Partial<SyncDeviceState>);
          } catch (e) {
            // 状态文件坏了不能静默按默认值继续：那样游标归零会被当成"全新设备"，
            // 把库里的文件当成本地新增全推一遍。宁可停下来让用户决定。
            setStateError(`同步状态文件无法解析（${e}）。已暂停同步，可点「重置同步状态」重新开始。`);
            stateRef.current = next;
            setState(next);
            setReady(true);
            return;
          }
        } else if (sharedText) {
          // 迁移：按仓库的文件还没有（升级后首次打开），旧的单份状态正好就是
          // 这个仓库的 → 收编为它的 per-vault 状态（游标/哈希原样保留）。
          try {
            const legacy = normalizeSyncState(JSON.parse(sharedText) as Partial<SyncDeviceState>);
            if (sameVaultPath(legacy.vault, vault)) next = legacy;
          } catch {
            // 旧文件坏了按默认值走（per-vault 文件本来就不存在）
          }
        }
        // 共享配置（旧的单份状态或新的薄配置文件）里的账号级字段优先：
        // 配置在任何窗口改都要全局生效，不能被某个仓库的旧文件盖回去。
        // 0.33.1：vaultName **不再**在此列——云端仓库名本就每仓库一个
        // （用户反馈「切换仓库显示的都是测试」：共享值把所有仓库都强推成
        // 同一个云端仓库，还造成多仓库同步进同一个云端库的数据混淆）。
        if (sharedText) {
          try {
            const shared = normalizeSyncState(JSON.parse(sharedText) as Partial<SyncDeviceState>);
            if (shared.serverUrl !== "") next.serverUrl = shared.serverUrl;
            if (shared.username !== "") next.username = shared.username;
            if (shared.password !== "") next.password = shared.password;
            next.scope = shared.scope;
            if (next.refreshToken === "" && shared.refreshToken !== "") {
              next.refreshToken = shared.refreshToken;
            }
            next.enabledByVault = { ...shared.enabledByVault, ...next.enabledByVault };
          } catch {
            // 共享配置解析失败：保留 per-vault（或默认）状态即可
          }
          // 一次性清洗：旧版本把共享 vaultName 强推进了每个仓库的状态文件
          //（典型残留：测试时设的「测试」）。每仓库首次加载时清空，回落到
          // 仓库文件夹名；之后各仓库在设置里各自设置云端仓库名
          const migrateKey = `quicknote.sync.vaultNameMigrated.${normalizeVaultKey(vault)}`;
          if (!window.localStorage.getItem(migrateKey)) {
            next.vaultName = "";
            try {
              window.localStorage.setItem(migrateKey, "1");
            } catch {
              // localStorage 不可用就每次加载都清洗（结果一致）
            }
          }
        }
        if (!sameVaultPath(next.vault, vault)) {
          // 全新仓库（或迁移来源不是它）：丢游标与哈希，保留账号级配置
          next = adaptStateToVault(next, vault);
        } else {
          next.vault = vault;
        }
        // 0.39.22 防护（2026-11-18 双设备「都显示已同步但内容不互通」事故）：
        // 历史残留把云端仓库名存成了整条本地路径（如 `D:\study\inbox`），该设备
        // 会同步到一个名为该路径的另一个云端仓库。加载时清空坏值回落文件夹名并
        // 提示，同时落盘修掉状态文件（不修的话设置页里还会一直显示它）。
        if (isPathLikeVaultName(next.vaultName)) {
          const bad = next.vaultName.trim();
          next.vaultName = "";
          noticeRef.current(
            `云端仓库名「${bad}」像本地路径（历史残留），已回落为「${defaultVaultName(vault)}」——否则会同步到另一个云端仓库`,
            "error",
          );
          void persistFor(vault, next);
        }
        stateRef.current = next;
        setState(next);
        setLastSyncAt(next.lastSyncAt);
        setReady(true);
      })
      .catch((e) => {
        if (cancelled) return;
        setStateError(`读取同步状态失败：${e}`);
        setReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, [vault, reloadToken, flushPendingSaves, persistFor]);

  // ------------------------------------------------------------------ 引擎

  useEffect(() => {
    const target = vault;
    if (!target || !ready || stateError) return;
    // 切换仓库的瞬间 `ready` 可能还是上一仓库的 true（stateRef 里也还是上一仓库
    // 的状态，per-vault 状态还在异步加载）：不能拿旧仓库的状态给新仓库建引擎。
    if (!sameVaultPath(stateRef.current.vault, target)) return;
    // 0.40.24 仓库加密访问：加密仓库未解锁不建引擎（锁定 = 停同步；解锁时
    // keyEpoch 变化触发重建），也不暴露任何云端明文。
    if (stateRef.current.encrypted && !decryptKeyRef.current) return;

    // 引擎生命周期内的配置/回调都要与它所属仓库绑定：切换仓库后旧引擎可能还在
    // 收尾（同步轮 finally / destroy 的 flushPushes），此时这些 ref 已被新仓库
    // 覆盖——不绑定的话它的请求会带着新仓库的云端仓库名/目录/待办去推旧仓库
    // 的内容（0.40.5「切换仓库后同步了原来仓库内容」）。
    const engineVault = target;
    const isActive = () =>
      sameVaultPath(stateRef.current.vault, engineVault) &&
      sameVaultPath(vaultRef.current ?? "", engineVault);
    const folderAtCreate = folderRef.current;
    const excludedAtCreate = excludedPathsRef.current();
    const virtualAtCreate = { [TODO_SYNC_PATH]: todoSnapshotRef.current() };
    const vaultNameAtCreate = effectiveVaultName(
      stateRef.current.vaultName,
      defaultVaultName(engineVault),
    );

    const host: SyncHost = {
      getFolder: () => (isActive() ? folderRef.current : folderAtCreate),
      // 0.39.22 防护：配置名像本地路径时回落文件夹名（见 sync.ts isPathLikeVaultName）
      getVaultName: () =>
        isActive()
          ? effectiveVaultName(stateRef.current.vaultName, defaultVaultName(engineVault))
          : vaultNameAtCreate,
      excludedSyncPaths: () => (isActive() ? excludedPathsRef.current() : excludedAtCreate),
      getVirtualFiles: () =>
        isActive() ? { [TODO_SYNC_PATH]: todoSnapshotRef.current() } : virtualAtCreate,
      mergeVirtualFile: (_path, content) => (isActive() ? mergeRef.current(content) : false),
      onStatus: (kind, detail) => {
        if (!isActive()) return;
        setStatus(kind);
        setError(detail ?? null);
      },
      onNotice: (message, kind) => {
        if (isActive()) noticeRef.current(message, kind);
      },
      onConflicts: (items) => {
        if (isActive()) setConflicts(items);
      },
      persist: async (next) => {
        const current = engineRef.current;
        const sameVaultNow =
          sameVaultPath(stateRef.current.vault, engineVault) &&
          sameVaultPath(vaultRef.current ?? "", engineVault);
        // 当前引擎 → 正常更新内存 + 写盘。
        // 已切到别的仓库的旧引擎 → 只写旧仓库自己的状态文件，不碰当前仓库。
        // 同仓库但已被新引擎替换（设置改动 / 重置重建）→ 丢弃：它的旧状态会盖掉
        // 刚改的配置（同仓库磁盘文件也是同一份）。
        if (current === engine || !sameVaultNow) persistFor(engineVault, next);
      },
      // 0.40.24：拉取发现云端记录是密文信封而本机不知道仓库已加密 → 去云端核对
      onEncryptionRequired: () => {
        void ensureEncryptionState();
      },
    };

    // 0.40.24 仓库加密访问：加解密钩子（DEK 只在解锁后存在于内存；锁定为 null）
    const crypto: SyncCrypto = {
      key: () => decryptKeyRef.current,
      encryptText: (path, plain) => {
        const key = decryptKeyRef.current;
        if (!key) return Promise.reject(new Error("仓库未解锁"));
        return encryptTextEnvelope(key, host.getVaultName(), path, plain);
      },
      decryptText: (path, envelope) => {
        const key = decryptKeyRef.current;
        if (!key) return Promise.reject(new Error("仓库未解锁"));
        return decryptTextEnvelope(key, host.getVaultName(), path, envelope);
      },
      encryptBytes: (path, plainBase64) => {
        const key = decryptKeyRef.current;
        if (!key) return Promise.reject(new Error("仓库未解锁"));
        return encryptAttachmentB64(key, host.getVaultName(), path, plainBase64);
      },
      decryptBytes: (path, cipherBase64) => {
        const key = decryptKeyRef.current;
        if (!key) return Promise.reject(new Error("仓库未解锁"));
        return decryptAttachmentB64(key, host.getVaultName(), path, cipherBase64);
      },
    };

    const engine = new SyncEngine(target, stateRef.current, host, { crypto });
    if (pendingHealRef.current) {
      // 0.39.27「重置同步状态」重建的引擎：哈希已清空，首轮拉取带墓碑守卫+
      // 当轮补扫（与 resetCursorAndSync 同一套自愈语义）
      engine.armHeal();
      pendingHealRef.current = false;
    }
    engineRef.current = engine;
    engine.start();
    if (immediateSyncRef.current) {
      // 0.40.24：开启/关闭加密后重建的引擎立刻同步一轮（全量加密/明文重传覆盖）
      immediateSyncRef.current = false;
      void engine.syncNow("manual");
    } else {
      engine.beginStartupSync();
    }
    // 0.40.17：加载/重建期间用户点过「立即同步 / 重置对账」→ 引擎就绪后立刻补跑
    if (pendingSyncTimerRef.current !== null) {
      window.clearTimeout(pendingSyncTimerRef.current);
      pendingSyncTimerRef.current = null;
      const action = pendingSyncActionRef.current;
      pendingSyncActionRef.current = null;
      if (action === "reset") engine.resetCursorAndSync();
      else void engine.syncNow("manual");
    }

    return () => {
      engine.destroy();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [vault, ready, stateError, engineToken, persistFor, ensureEncryptionState, keyEpoch]);

  // ------------------------------------------------------------------ 对外

  const updateConfig = useCallback(
    (patch: Partial<SyncConfig>) => {
      const target = vaultRef.current;
      if (target !== null && !sameVaultPath(stateRef.current.vault, target)) {
        // 切换仓库后它的同步状态还在异步加载（stateRef 还是上一仓库的）：
        // 此刻叠改动会拿旧仓库状态覆盖新仓库的状态文件，直接忽略。
        return;
      }
      // 状态对象在这里被整个换掉，所以引擎必须跟着重建——它还攥着旧对象，
      // 而它写回的游标与哈希要落在同一个对象上，否则会被下一次 persist 覆盖掉。
      const next = { ...stateRef.current, ...patch };
      // 开关是按仓库记的（切仓库时由 adaptStateToVault 恢复各仓库自己的选择）
      if (typeof patch.enabled === "boolean" && target) {
        next.enabledByVault = {
          ...stateRef.current.enabledByVault,
          [normalizeVaultKey(target)]: patch.enabled,
        };
      }
      persistFor(target ?? "", next);
      setEngineToken((value) => value + 1);
    },
    [persistFor],
  );

  /**
   * 批量同步一轮：为指定仓库临时建一个独立引擎跑「拉取+推送」，**不切 UI、
   * 不动全局状态**。状态持久化到 per-vault 文件（sync-state-<仓库名>.json），
   * 与当前 UI 仓库的 sync-state.json 互不干扰。folder/待办快照不参与批量轮
   * （各仓库库内配置不同，v1 按整库推送；打开仓库后的常规同步仍完整）。
   * 冲突由引擎的 conflictHold 扣住（哈希不更新，打开仓库的常规同步会再次
   * 弹出裁决），`onConflicts` 把本轮撞上的文件报给调用方做提示（0.24：速记
   * 归档触发的自动轮用它提醒用户打开仓库手动处理）。
   *
   * 0.39.20 三处修正：
   * 1. **失败要如实上抛**。syncNow 内部自吞错误（对周期轮那是对的），promise
   *    永不 reject，调用方的成功提示成了谎言——现在轮次结束后读引擎记录的
   *    lastRoundError，有错就 reject，handleArchiveSync 才能把失败亮出来。
   * 2. **per-vault 文件读不到时不再落盘**。base 回落到当前仓库状态（adapt 后
   *    cursor=0、hashes 空、开关取记忆表）只是临时推断，把它 persist 会把
   *    仓库自己的真实状态（游标/哈希/开关）整个覆盖掉——临时轮宁可不落盘，
   *    下轮重新推断。
   * 3. 云端仓库名按该仓库配置的 vaultName（之前硬取文件夹名，改过名的仓库
   *    批量轮会推到另一个云端仓库）。
   */
  const syncVaultOnce = useCallback(
    (vaultPath: string, onConflicts?: (paths: string[]) => void): Promise<void> => {
      // 0.39.26 根因修复（2026-11-19「D:\study\inbox」假仓库事故，用户实锤
      // 最新版仍复现）：旧写法 `split(/[\/]/)` 只认正斜杠——Windows 原生反斜杠
      // 路径（D:\study\inbox）切不开，fallback 仓库名直接成了整条路径。速记
      // 触发的临时轮在状态文件 vaultName 为空（0.39.22 清洗后）或像路径时
      // 经 effectiveVaultName 回落到这个坏 fallback，把 vault=<整条路径> 发给
      // 服务端，自动建出假仓库，速记全进错仓。手动开仓的常驻引擎一直用
      // defaultVaultName（正反斜杠都认）所以没事——「手动同步好、速记同步坏」
      // 的差异就这一行。统一改走 defaultVaultName。
      const name = defaultVaultName(vaultPath);
      const configuredBase = stateRef.current;
      return syncStateLoadFor(vaultStateKey(vaultPath))
        .then((saved) => {
          const base = saved ? (normalizeSyncState(JSON.parse(saved)) as SyncDeviceState) : configuredBase;
          const adapted = adaptStateToVault(base, vaultPath);
          // 0.39.22 的 vaultName 清洗只挂在「打开仓库为当前仓」的加载通道；
          // 临时轮读的是原始状态文件，残留的路径状 vaultName 在这里就地清空
          // （引擎的 effectiveVaultName 随后回落到正确的 basename）。读得到
          // 文件才落盘修正；读不到时 adapted 只是临时推断，落盘会 clobber
          // 真实状态（0.39.20 口径，维持不落盘）。
          if (saved && isPathLikeVaultName(adapted.vaultName)) {
            adapted.vaultName = "";
            void syncStateSaveFor(vaultStateKey(vaultPath), JSON.stringify(adapted, null, 2)).then(
              () => {},
              () => {},
            );
          }
          // 0.40.24 仓库加密访问：加密仓库的批量轮需要该仓库已解锁（DEK 只在解锁后的
          // 内存里）；拿不到就如实拒绝，速记归档的提示能看到原因。
          const sameAsCurrent = vaultRef.current !== null && sameVaultPath(vaultPath, vaultRef.current);
          const dek = sameAsCurrent ? decryptKeyRef.current : null;
          if (adapted.encrypted && !dek) {
            throw new Error("仓库已开启加密访问，请打开该仓库并解锁后再同步");
          }
          const tempVaultName = effectiveVaultName(adapted.vaultName, name);
          const tempCrypto: SyncCrypto = {
            key: () => dek,
            encryptText: (path, plain) =>
              dek
                ? encryptTextEnvelope(dek, tempVaultName, path, plain)
                : Promise.reject(new Error("仓库未解锁")),
            decryptText: (path, envelope) =>
              dek
                ? decryptTextEnvelope(dek, tempVaultName, path, envelope)
                : Promise.reject(new Error("仓库未解锁")),
            encryptBytes: (path, b64) =>
              dek
                ? encryptAttachmentB64(dek, tempVaultName, path, b64)
                : Promise.reject(new Error("仓库未解锁")),
            decryptBytes: (path, ct) =>
              dek
                ? decryptAttachmentB64(dek, tempVaultName, path, ct)
                : Promise.reject(new Error("仓库未解锁")),
          };
          const engine = new SyncEngine(
            vaultPath,
            adapted,
            {
              getFolder: () => "",
              getVaultName: () => tempVaultName,
              excludedSyncPaths: () => [],
              getVirtualFiles: () => ({}),
              mergeVirtualFile: () => false,
              onStatus: () => {},
              onNotice: (message, kind) => noticeRef.current(message, kind),
              onConflicts: (items) => {
                if (onConflicts && items.length > 0) onConflicts(items.map((item) => item.path));
              },
              persist: saved
                ? (next) =>
                    syncStateSaveFor(vaultStateKey(vaultPath), JSON.stringify(next, null, 2)).then(
                      () => {},
                      (e) => noticeRef.current(`保存同步状态失败：${e}`, "error"),
                    )
                : () => Promise.resolve(),
            },
            { crypto: tempCrypto },
          );
          return engine
            .syncNow("manual")
            .finally(() => engine.destroy())
            .then(() => {
              const error = engine.lastRoundError;
              if (error !== null) throw new Error(error);
            });
        });
    },
    [],
  );

  /**
   * 指定仓库是否开着自动同步（0.24：速记归档触发同步用）。当前仓库以生效
   * 开关为准；其他仓库以**该仓库自己的 per-vault 状态文件为权威**（那是仓库
   * 窗口的引擎亲自落盘的）。
   *
   * 0.39.20 修正：此前先查「按仓库记忆」表（enabledByVault）且**显式 false 也
   * 直接短路**，不再读文件——记忆表是跨仓库的缓存，会被「切走仓库时记录开关」
   * （adaptStateToVault）等通道写进历史值；多窗口下一旦表里是 false，速记触发
   * 的自动同步轮就永远静默跳过，哪怕收件仓库自己的状态文件里 enabled=true
   * （0.39.19 用户实锤：速记后收件仓库从不自动同步，直到手动打开它）。现在
   * 只有记忆为 true 才短路，false/缺失都回落文件，读不到文件按未开启处理。
   */
  const enabledForVault = useCallback(async (vaultPath: string): Promise<boolean> => {
    const key = normalizeVaultKey(vaultPath);
    if (
      vaultRef.current &&
      normalizeVaultKey(vaultRef.current) === key &&
      sameVaultPath(stateRef.current.vault, vaultRef.current)
    ) {
      return stateRef.current.enabled;
    }
    if (stateRef.current.enabledByVault[key] === true) return true;
    try {
      const saved = await syncStateLoadFor(vaultStateKey(vaultPath));
      if (!saved) return false;
      return adaptStateToVault(normalizeSyncState(JSON.parse(saved) as Partial<SyncDeviceState>), vaultPath).enabled;
    } catch {
      return false;
    }
  }, []);

  /**
   * 列出云端当前用户的全部仓库（GET /api/v1/vaults，JWT）。
   * 独立于引擎：用本机存储的账号直接登录换令牌——列表页/仓库引导在
   * 未打开任何仓库时也要能枚举云端。返回 [{name, version}]。
   * 单词本的专用云端仓（quick-note-vocab）不是笔记仓库，不进列表——
   * 否则仓库页会把它当成可拉取的库。
   */
  /** base64 → UTF-8 字符串（atob 只做 Latin-1 字节串，中文必须重解码）。 */
function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const listCloudVaults = useCallback(async (): Promise<Array<{ name: string; version: number }>> => {
    const state = stateRef.current;
    if (!state.serverUrl || !state.username || !state.password) {
      throw new Error("未配置同步账号");
    }
    const base = state.serverUrl.replace(/\/+$/, "");
    const login = await httpRequest({
      method: "POST",
      url: `${base}/api/v1/auth/login`,
      headers: [{ name: "Content-Type", value: "application/json" }],
      bodyText: JSON.stringify({ username: state.username.trim(), password: state.password }),
    });
    if (login.status !== 200) {
      throw new Error(`登录失败（HTTP ${login.status}），请检查账号密码`);
    }
    const token = (JSON.parse(decodeBase64Utf8(login.bodyBase64)).data?.accessToken) as string;
    const res = await httpRequest({
      method: "GET",
      url: `${base}/api/v1/vaults`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    });
    if (res.status !== 200) {
      throw new Error(`获取云端仓库列表失败（HTTP ${res.status}）`);
    }
    // atob 得到的是“每字符一字节”的 Latin-1 串：中文仓库名会变成 mojibake，
    // 必须按 UTF-8 字节重新解码（0.32.2 修——云端中文仓库名在下拉里全是乱码）
    const parsed = JSON.parse(decodeBase64Utf8(res.bodyBase64));
    return ((parsed.data ?? []) as Array<{ name: string; version: number }>).filter(
      (item) => item.name !== VOCAB_SYNC_VAULT,
    );
  }, []);

  /** 0.40.17（12-25 用户反馈「切换了仓库然后切回来，手动点击同步报错请先选择
   *  仓库」）：「立即同步 / 重置并全量对账」的统一入口。仓库已选、引擎还在异步
   *  重建（切换仓库后同步状态还在读盘 / 改配置重建 / 刚重置）时不能误报「没选
   *  仓库」——挂起这次请求，引擎建好后由引擎 effect 补跑一轮；超时仍没就绪
   *  （例如状态文件损坏被暂停）再给出真实原因。 */
  const requestSyncWhenReady = useCallback((action: "manual" | "reset") => {
    const engine = engineRef.current;
    if (engine) {
      if (action === "reset") engine.resetCursorAndSync();
      else void engine.syncNow("manual");
      return;
    }
    if (vaultRef.current === null) {
      noticeRef.current("云同步：请先选择仓库", "error");
      return;
    }
    pendingSyncActionRef.current = action;
    if (pendingSyncTimerRef.current !== null) return; // 已有挂起请求，不重复计时
    pendingSyncTimerRef.current = window.setTimeout(() => {
      pendingSyncTimerRef.current = null;
      const pending = pendingSyncActionRef.current;
      pendingSyncActionRef.current = null;
      const fresh = engineRef.current;
      if (fresh) {
        if (pending === "reset") fresh.resetCursorAndSync();
        else void fresh.syncNow("manual");
        return;
      }
      noticeRef.current(
        stateErrorRef.current
          ? `云同步：${stateErrorRef.current}`
          : "云同步：当前仓库的同步状态尚未加载完成，请稍候再试",
        "error",
      );
    }, 2500);
  }, []);

  const syncNow = useCallback(() => requestSyncWhenReady("manual"), [requestSyncWhenReady]);

  const resetCursorAndSync = useCallback(
    () => requestSyncWhenReady("reset"),
    [requestSyncWhenReady],
  );

  /**
   * 丢弃本机同步状态，从头再来（游标归零、哈希清空）。
   *
   * 状态文件损坏时唯一的出路，所以必须给出来：损坏时我们**不**默默按默认值继续
   * ——游标归零会被服务端当成"全新设备"，把本地文件当新增全推一遍，那是把一次读取
   * 失败放大成一次全库覆盖。用户确认后手动重置，才是知情的选择。
   */
  const resetState = useCallback(() => {
    setStateError(null);
    setSaveError(null);
    // 记下当前仓库：游标与哈希本来就是空的，vault 必须写上，否则下次启动会被当成"换了仓库"
    const target = vaultRef.current ?? "";
    persistFor(target, adaptStateToVault({ ...DEFAULT_SYNC_STATE }, target));
    // 0.39.27：重建的引擎带墓碑守卫——哈希清空后「云端已删而本地还在」不能误删
    pendingHealRef.current = true;
    // 不走 reloadToken：内存里这一份就是全新的默认状态，再去读一遍磁盘只会读到
    // 那份坏文件（落盘还在防抖窗口里）
    setEngineToken((value) => value + 1);
  }, [persistFor]);

  /** 从磁盘重读状态（读取失败是暂时的——文件被锁、盘刚挂上——就不该逼用户清空状态）。 */
  const reloadState = useCallback(() => setReloadToken((value) => value + 1), []);

  const dismissConflicts = useCallback(() => setConflicts([]), []);

  const resolveConflict = useCallback((path: string, choice: "remote" | "local") => {
    void engineRef.current?.resolveConflict(path, choice);
  }, []);
  const dismissSaveError = useCallback(() => setSaveError(null), []);

  const handleVaultChange = useCallback((paths: string[]) => {
    engineRef.current?.touchPaths(paths);
  }, []);

  const touchVirtual = useCallback(() => {
    engineRef.current?.touchVirtual();
  }, []);

  const vaultName = useMemo(
    () =>
      effectiveVaultName(
        // 切换仓库的瞬间 state 还是上一仓库的加载结果：它不属于当前仓库，
        // 不能拿它的云端仓库名当占位（加载完成后才是当前仓库自己的配置）
        vault && sameVaultPath(state.vault, vault) ? state.vaultName : "",
        defaultVaultName(vault ?? ""),
      ),
    [state.vaultName, state.vault, vault],
  );

  const config = useMemo<SyncConfig>(
    () => ({
      serverUrl: state.serverUrl,
      username: state.username,
      password: state.password,
      enabled: state.enabled,
      scope: state.scope,
      vaultName: state.vaultName,
    }),
    [state],
  );

  /**
   * 对外暴露的 ready 必须确认「已加载的状态就是当前仓库的状态」：切换仓库的那一
   * 次渲染里 `ready` 还是上一仓库的 true（重新加载的 effect 在提交后才把它置
   * false），不拦的话调用方（开启同步 effect、设置页）会拿上一仓库的状态去操作
   * 新仓库。stateError 时保持 true（让设置页显示错误并允许点重置）。
   */
  const effectiveReady =
    ready &&
    (stateError !== null ||
      (vault !== null && sameVaultPath(stateRef.current.vault, vault)));

  // ------------------------------------------------------------ 仓库加密访问（0.40.24 / 0.40.28 本地加密）

  const hasCloudCreds = (st: SyncDeviceState) =>
    !!(st.serverUrl && st.username && st.password);

  /** 立即落盘加密状态（迁移前必须先持久化 pending 标记，崩溃/断电后可续）。 */
  const persistStateNow = useCallback(
    async (vaultPath: string, next: SyncDeviceState) => {
      persistFor(vaultPath, next);
      try {
        await syncStateSaveFor(vaultStateKey(vaultPath), JSON.stringify(next, null, 2));
      } catch (e) {
        throw new Error(`保存仓库加密状态失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [persistFor],
  );

  /** 把本地文件加密迁移补完（开启加密 / 升级旧仓库 / 崩溃续跑共用，幂等）。 */
  const finishLocalEncrypt = useCallback(
    async (vaultPath: string, next: SyncDeviceState): Promise<number> => {
      if (next.localPending !== "encrypt") {
        await persistStateNow(vaultPath, { ...next, localPending: "encrypt" });
      }
      const count = await vaultEncryptLocal(vaultPath);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return count;
      await persistStateNow(vaultPath, {
        ...stateRef.current,
        localEncrypted: true,
        localPending: "",
      });
      return count;
    },
    [persistStateNow],
  );

  /** 拿到 DEK 后的统一解锁动作：送 Rust 密钥 → 解锁状态 → 补完本地加密迁移。 */
  const unlockWithDek = useCallback(
    async (vaultPath: string, dek: string, patch: Partial<SyncDeviceState>) => {
      await vaultCryptoSetKey(vaultPath, dek);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      decryptKeyRef.current = dek;
      const next: SyncDeviceState = {
        ...stateRef.current,
        encrypted: true,
        ...patch,
      };
      persistFor(vaultPath, next);
      flushPendingSaves();
      // 旧版（0.40.24~0.40.27）encrypted=true 的仓库本地还是明文；或迁移中途崩溃：
      // 先把本地文件加密迁移补完（幂等）再解除锁屏——避免迁移写盘期间就放开界面
      // 导致用户编辑与迁移竞争同一个文件。
      if (next.localPending === "encrypt" || (next.encrypted && !next.localEncrypted)) {
        const count = await finishLocalEncrypt(vaultPath, next);
        if (count > 0) {
          noticeRef.current(`云同步：已把本地 ${count} 个文件加密存储（仅解锁后可见）`);
        }
      }
      setUnlocked(true);
      setKeyEpoch((v) => v + 1);
    },
    [persistFor, flushPendingSaves, finishLocalEncrypt],
  );

  /** 崩溃在「关闭加密」的本地解密中途：补完解密并落回未加密状态。 */
  const finishLocalDecryptDisable = useCallback(
    async (vaultPath: string) => {
      await vaultDecryptLocal(vaultPath);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      void vaultCryptoRelease(vaultPath).catch(() => {});
      decryptKeyRef.current = null;
      setUnlocked(false);
      await persistStateNow(vaultPath, {
        ...stateRef.current,
        encrypted: false,
        vaultKeyBlob: "",
        recoveryKeyBlob: "",
        localEncrypted: false,
        localPending: "",
        rescanAll: true,
        pendingConflicts: [],
      });
      flushPendingSaves();
      immediateSyncRef.current = true;
      setKeyEpoch((v) => v + 1);
      noticeRef.current("云同步：已关闭加密访问（本地文件已恢复明文）");
    },
    [persistStateNow, flushPendingSaves],
  );

  const lockVault = useCallback(() => {
    decryptKeyRef.current = null;
    setUnlocked(false);
    setKeyEpoch((v) => v + 1);
    const vaultPath = vaultRef.current;
    // 0.40.28：锁定时清掉 Rust 内存密钥（锁屏期间相关读取挂起等解锁，不报错）
    if (vaultPath) void vaultCryptoLock(vaultPath).catch(() => {});
  }, []);

  /** 输入仓库密码解锁：解密钥包得 DEK（本地缓存包丢了就向云端补拉）。 */
  const unlockVault = useCallback(
    async (password: string) => {
      const st = stateRef.current;
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      let keyBlob = st.vaultKeyBlob;
      let recoveryKeyBlob = st.recoveryKeyBlob;
      if (!keyBlob || !recoveryKeyBlob) {
        try {
          const info = await fetchVaultKey(credsOf(st), vaultName);
          if (!keyBlob && info.keyBlob) keyBlob = info.keyBlob;
          if (!recoveryKeyBlob && info.recoveryKeyBlob) recoveryKeyBlob = info.recoveryKeyBlob;
        } catch (e) {
          if (!keyBlob) throw e;
        }
      }
      if (!keyBlob) throw new Error("云端仓库未开启加密或读取不到密钥包");
      const dek = await unwrapKeyBlob(keyBlob, password, vaultName);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      // 崩溃恢复：关闭加密的本地解密中途被中断 → 密码正确就把解密补完并落回未加密态。
      if (stateRef.current.localPending === "decrypt") {
        await vaultCryptoSetKey(vaultPath, dek);
        await finishLocalDecryptDisable(vaultPath);
        return;
      }
      await unlockWithDek(vaultPath, dek, {
        encrypted: true,
        vaultKeyBlob: keyBlob,
        recoveryKeyBlob,
      });
    },
    [finishLocalDecryptDisable, unlockWithDek],
  );

  /** 开启仓库加密访问（本地 + 云端）：生成 DEK / 密钥包 / 离线恢复密钥，加密本地全部文件。 */
  const enableVaultEncryption = useCallback(
    async (password: string): Promise<{ recoveryKey: string }> => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      if (!sameVaultPath(st.vault, vaultPath)) throw new Error("同步状态尚未加载完成，请稍候再试");
      if (st.encrypted) throw new Error("当前仓库已开启加密访问");
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      const dek = newVaultDek();
      const keyBlob = await createKeyBlob(password, dek, vaultName);
      const recoveryKey = generateRecoveryCode();
      const recoveryKeyBlob = await createRecoveryKeyBlob(recoveryKey, dek, vaultName);
      const cloud = hasCloudCreds(st);
      if (cloud) {
        await putVaultKey(credsOf(st), vaultName, {
          encrypted: true,
          keyBlob,
          recoveryDek: dek,
          recoveryKeyBlob,
        });
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return { recoveryKey };
      await vaultCryptoSetKey(vaultPath, dek);
      decryptKeyRef.current = dek;
      setUnlocked(true);
      const next: SyncDeviceState = {
        ...stateRef.current,
        encrypted: true,
        vaultKeyBlob: keyBlob,
        recoveryKeyBlob,
        // 拉取游标归零：云端旧明文/旧附件也会被拉到并按「遗留明文」加密回推覆盖。
        // 哈希表**保留**（清空会把「本地改过还没推」的文件误判成冲突）；rescanAll 让
        // 扫描与推送无视哈希把全部内容加密重传一遍，一轮成功后自动清除。
        cursor: 0,
        attachmentCloudHashes: {
          ...stateRef.current.attachmentCloudHashes,
          ...stateRef.current.attachmentHashes,
        },
        rescanAll: true,
        pendingConflicts: [],
        localEncrypted: false,
        localPending: "encrypt",
      };
      // 先落盘 pending 标记再迁移本地文件（崩溃/断电后重启解锁可幂等补完）
      await persistStateNow(vaultPath, next);
      const count = await vaultEncryptLocal(vaultPath);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return { recoveryKey };
      await persistStateNow(vaultPath, {
        ...stateRef.current,
        localEncrypted: true,
        localPending: "",
      });
      flushPendingSaves();
      immediateSyncRef.current = true;
      setKeyEpoch((v) => v + 1);
      noticeRef.current(
        cloud
          ? `云同步：已开启加密访问（本地 ${count} 个文件已加密存储），正在把内容加密上传（首次需要一点时间）`
          : `已开启加密访问：本地 ${count} 个文件已加密存储（仅解锁后在软件内可见）`,
      );
      return { recoveryKey };
    },
    [persistStateNow, flushPendingSaves],
  );

  /** 修改仓库密码：校验旧密码，用同一把 DEK 生成新密钥包上传。 */
  const changeVaultPassword = useCallback(
    async (oldPassword: string, newPassword: string) => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      if (!st.encrypted) throw new Error("当前仓库未开启加密访问");
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      let keyBlob = st.vaultKeyBlob;
      if (!keyBlob && hasCloudCreds(st)) {
        const info = await fetchVaultKey(credsOf(st), vaultName);
        keyBlob = info.keyBlob ?? "";
      }
      if (!keyBlob) throw new Error("读取不到密钥包");
      const dek = await unwrapKeyBlob(keyBlob, oldPassword, vaultName);
      const newBlob = await createKeyBlob(newPassword, dek, vaultName);
      if (hasCloudCreds(st)) {
        await putVaultKey(credsOf(st), vaultName, {
          encrypted: true,
          keyBlob: newBlob,
          recoveryDek: dek,
          recoveryKeyBlob: st.recoveryKeyBlob || undefined,
        });
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      decryptKeyRef.current = dek;
      setUnlocked(true);
      persistFor(vaultPath, { ...stateRef.current, encrypted: true, vaultKeyBlob: newBlob });
      flushPendingSaves();
      noticeRef.current("云同步：仓库密码已修改");
    },
    [persistFor, flushPendingSaves],
  );

  /** 重新生成离线恢复密钥：先验证仓库密码，再用同一把 DEK 生成新的恢复密钥包裹。 */
  const regenerateRecoveryKey = useCallback(
    async (password: string): Promise<string> => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      if (!st.encrypted) throw new Error("当前仓库未开启加密访问");
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      let keyBlob = st.vaultKeyBlob;
      if (!keyBlob && hasCloudCreds(st)) {
        const info = await fetchVaultKey(credsOf(st), vaultName);
        keyBlob = info.keyBlob ?? "";
      }
      if (!keyBlob) throw new Error("读取不到密钥包");
      const dek = await unwrapKeyBlob(keyBlob, password, vaultName);
      const recoveryKey = generateRecoveryCode();
      const recoveryKeyBlob = await createRecoveryKeyBlob(recoveryKey, dek, vaultName);
      if (hasCloudCreds(st)) {
        await putVaultKey(credsOf(st), vaultName, { encrypted: true, keyBlob, recoveryKeyBlob });
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return recoveryKey;
      persistFor(vaultPath, { ...stateRef.current, recoveryKeyBlob });
      flushPendingSaves();
      noticeRef.current("已生成新的离线恢复密钥（旧恢复密钥已失效，请妥善保存新密钥）");
      return recoveryKey;
    },
    [persistFor, flushPendingSaves],
  );

  /** 关闭加密访问（密码校验）：云端清密钥包、本地密文解回明文、按明文全量重传。 */
  const disableVaultEncryption = useCallback(
    async (password: string) => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      if (!st.encrypted) return;
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      let keyBlob = st.vaultKeyBlob;
      if (!keyBlob && hasCloudCreds(st)) {
        const info = await fetchVaultKey(credsOf(st), vaultName);
        keyBlob = info.keyBlob ?? "";
      }
      if (!keyBlob) throw new Error("读取不到密钥包");
      await unwrapKeyBlob(keyBlob, password, vaultName); // 校验密码（错会抛）
      if (hasCloudCreds(st)) {
        await putVaultKey(credsOf(st), vaultName, { encrypted: false });
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      const dek = await unwrapKeyBlob(keyBlob, password, vaultName);
      await vaultCryptoSetKey(vaultPath, dek);
      // 崩溃安全：先落盘「本地解密中」标记再动文件；中途被打断重启解锁时会补完
      await persistStateNow(vaultPath, { ...stateRef.current, localPending: "decrypt" });
      await vaultDecryptLocal(vaultPath);
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      void vaultCryptoRelease(vaultPath).catch(() => {});
      decryptKeyRef.current = null;
      setUnlocked(false);
      await persistStateNow(vaultPath, {
        ...stateRef.current,
        encrypted: false,
        vaultKeyBlob: "",
        recoveryKeyBlob: "",
        localEncrypted: false,
        localPending: "",
        // 不重置游标（旧密文记录/附件不必再拉一遍；本地全部内容按明文重传覆盖
        // 同 path 的云端密文即可），哈希保留 + rescanAll 强制全量重传
        rescanAll: true,
        pendingConflicts: [],
      });
      flushPendingSaves();
      immediateSyncRef.current = true;
      setKeyEpoch((v) => v + 1);
      noticeRef.current("云同步：已关闭加密访问，本地文件已恢复明文并重新上传");
    },
    [persistStateNow, flushPendingSaves],
  );

  /** 邮箱托管恢复拿到 DEK 后重设新密码并解锁（DEK 不变，云端密文无需重传）。 */
  const applyRecoveredDek = useCallback(
    async (dekB64: string, newPassword: string) => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      const keyBlob = await createKeyBlob(newPassword, dekB64, vaultName);
      if (hasCloudCreds(st)) {
        await putVaultKey(credsOf(st), vaultName, {
          encrypted: true,
          keyBlob,
          recoveryDek: dekB64,
          recoveryKeyBlob: st.recoveryKeyBlob || undefined,
        });
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      await unlockWithDek(vaultPath, dekB64, { vaultKeyBlob: keyBlob });
      noticeRef.current("云同步：仓库密码已重置并解锁");
    },
    [unlockWithDek],
  );

  /** 离线恢复密钥：本机/云端取出恢复密钥包裹 → 解出 DEK → 用新密码重包并解锁。 */
  const applyRecoveryKey = useCallback(
    async (recoveryCode: string, newPassword: string) => {
      const vaultPath = vaultRef.current;
      if (!vaultPath) throw new Error("请先选择仓库");
      const st = stateRef.current;
      const vaultName = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
      let blob = st.recoveryKeyBlob;
      if (!blob && hasCloudCreds(st)) {
        try {
          const info = await fetchVaultKey(credsOf(st), vaultName);
          blob = info.recoveryKeyBlob ?? "";
        } catch {
          // 离线时读不到云端：继续用本地缓存（为空则在下面报错）
        }
      }
      if (!blob) throw new Error("该仓库尚未生成离线恢复密钥，请先用邮箱找回或在设置中生成");
      const dek = await unwrapRecoveryKeyBlob(blob, recoveryCode, vaultName);
      const keyBlob = await createKeyBlob(newPassword, dek, vaultName);
      let cloudWarning = "";
      if (hasCloudCreds(st)) {
        try {
          await putVaultKey(credsOf(st), vaultName, {
            encrypted: true,
            keyBlob,
            recoveryDek: dek,
            recoveryKeyBlob: blob,
          });
        } catch (e) {
          cloudWarning = e instanceof Error ? e.message : String(e);
        }
      }
      if (!sameVaultPath(stateRef.current.vault, vaultPath)) return;
      await unlockWithDek(vaultPath, dek, { vaultKeyBlob: keyBlob, recoveryKeyBlob: blob });
      noticeRef.current(
        cloudWarning
          ? `本地密码已用恢复密钥重置并解锁；云端更新失败（${cloudWarning}），联网后可在设置里修改一次密码同步`
          : "已用恢复密钥重置仓库密码并解锁",
      );
    },
    [unlockWithDek],
  );

  // 0.40.28：本地单独开启加密后（或无云端密钥记录的旧仓库）首次接上云同步时，把密钥包
  // / 恢复密钥包裹 / 托管恢复包裹补传到云端（仅当云端仓库还没标记加密时）。
  const cloudKeySyncRef = useRef("");
  useEffect(() => {
    cloudKeySyncRef.current = "";
  }, [vault]);
  useEffect(() => {
    if (!effectiveReady || stateError) return;
    if (!state.encrypted || !unlocked) return;
    if (!vault || !sameVaultPath(state.vault, vault)) return;
    if (!state.serverUrl || !state.username || !state.password) return;
    const guard = `${vaultStateKey(vault)}|${state.vaultKeyBlob}|${state.vaultName}`;
    if (cloudKeySyncRef.current === guard) return;
    cloudKeySyncRef.current = guard;
    const st = stateRef.current;
    const vaultPath = vault;
    void (async () => {
      try {
        const name = effectiveVaultName(st.vaultName, defaultVaultName(vaultPath));
        const info = await fetchVaultKey(credsOf(st), name);
        if (!info.encrypted && st.vaultKeyBlob && decryptKeyRef.current) {
          await putVaultKey(credsOf(st), name, {
            encrypted: true,
            keyBlob: st.vaultKeyBlob,
            recoveryDek: decryptKeyRef.current,
            recoveryKeyBlob: st.recoveryKeyBlob || null,
          });
        } else if (info.encrypted && st.recoveryKeyBlob && !info.recoveryKeyBlob) {
          await putVaultKey(credsOf(st), name, {
            encrypted: true,
            keyBlob: info.keyBlob ?? st.vaultKeyBlob,
            recoveryKeyBlob: st.recoveryKeyBlob,
          });
        }
      } catch {
        cloudKeySyncRef.current = "";
      }
    })();
  }, [
    effectiveReady,
    stateError,
    state.encrypted,
    unlocked,
    state.vault,
    state.vaultKeyBlob,
    state.recoveryKeyBlob,
    state.vaultName,
    state.serverUrl,
    state.username,
    state.password,
    vault,
  ]);

  const encrypted = state.encrypted === true;
  const locked = encrypted && !unlocked;

  return {
    ready: effectiveReady,
    config,
    vaultName,
    status,
    error,
    lastSyncAt,
    conflicts,
    resolveConflict,
    stateError,
    saveError,
    updateConfig,
    syncVaultOnce,
    enabledForVault,
    listCloudVaults,
    syncNow,
    resetCursorAndSync,
    resetState,
    reloadState,
    dismissConflicts,
    dismissSaveError,
    handleVaultChange,
    touchVirtual,
    encrypted,
    locked,
    unlockVault,
    lockVault,
    enableVaultEncryption,
    changeVaultPassword,
    disableVaultEncryption,
    applyRecoveredDek,
    recoveryKeyBlob: state.recoveryKeyBlob,
    regenerateRecoveryKey,
    applyRecoveryKey,
  };
}

// ---------------------------------------------------------------- 门户免登录（M9）

/**
 * 用本机保存的账号密码向服务器换一张一次性门户票据（2 分钟有效）。
 * 拿到票据后拼进门户页地址的 #fragment 交给系统浏览器即可免登录——
 * fragment 不会进服务器访问日志，门户页 JS 会拿票据换正式令牌对。
 * 独立于同步引擎：设置页「打开云端网页端」直接调它，失败即提示。
 */
export async function issuePortalTicket(
  serverUrl: string,
  username: string,
  password: string,
): Promise<string> {
  const base = serverUrl.replace(/\/+$/, "");
  const res = await httpRequest({
    method: "POST",
    url: `${base}/api/v1/auth/portal-ticket`,
    headers: [{ name: "Content-Type", value: "application/json" }],
    bodyText: JSON.stringify({ username: username.trim(), password }),
  });
  if (res.status !== 200) {
    throw new Error(res.status === 401 ? "账号或密码错误" : `签发登录票据失败（HTTP ${res.status}）`);
  }
  // base64 → UTF-8（atob 只给 Latin-1 串，中文名会乱码；与 hook 内
  // decodeBase64Utf8 同一套换法——那份在 hook 作用域里，这里独立一份）
  const binary = atob(res.bodyBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const ticket = JSON.parse(new TextDecoder().decode(bytes)).data as string;
  if (!ticket) throw new Error("服务器未返回登录票据");
  return ticket;
}
