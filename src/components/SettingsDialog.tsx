/**
 * 设置面板：左侧分类导航 + 右侧配置区，顶部搜索框实时过滤设置项。
 *
 * 结构上的硬约束来自 GUI 验收脚本（它们按 DOM 契约驱动面板）：
 *   - 根节点类名必须是 `.settings-panel`（开合判断）；
 *   - 所有设置行都是 `.settings-row` 且第一个 span 是标签文本（按标签找控件）；
 *   - 「粘贴时保存附件」的复选框必须是面板里**第一个** checkbox（DOM 顺序：
 *     通用 → 外观 → 日记与附件 → 云同步 → 快捷键 → 关于）；
 *   - 分区先后与行标签文案保持稳定（脚本按 `[data-sec] .settings-row` + 标签
 *     文本定位控件），改版只动布局与说明文案的呈现方式。
 * 非激活分区**渲染但隐藏**：脚本是程序化赋值，隐藏元素照样能触发 onChange。
 *
 * 0.26 按用户 13 节规范重排 UI（不改任何设置项与含义）：
 *   - 分组标题 + 一行说明 + 右侧控件的统一行结构（长说明收进 title tooltip）；
 *   - 主题改为浅色/深色/跟随系统分段选项卡；背景区带实时预览，参数**每仓库一份**；
 *   - 日记与附件按 附件/日记/提醒/天气 分组；存储页补数据统计与缓存清理；
 *   - 关于页给 Logo、版本、更新与资源入口；设置搜索命中可点击跳转。
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { assetSrc } from "../lib/assetSrc.ts";
import { bgFilterCss } from "../lib/background";
import { DAILY_CONFIG_FILE } from "../lib/daily";
import { clearWebviewCache, pickDirectory, listSubdirs, listVaults, webviewCacheStat, openLocalPath, autostartIsEnabled, autostartEnable, autostartDisable, type AppDataPaths, type DirStat } from "../lib/api";
import { bgSettingsFor, getSettings, DEFAULTS, type AiModelInfo, type AiProvider, type BgSettings, type Settings } from "../lib/settings";
import { aiConfig, aiTestConnection, fetchAiModels } from "../lib/aiVision";
import { mergeModelInfos, newProvider, providerNameFromBaseUrl, removeProvider, resolveActiveAi } from "../lib/ai/providers";
import { resolveMemoryPath } from "../lib/ai/memory";
import type { DailyController } from "../lib/useDaily";
import { issuePortalTicket, type SyncController } from "../lib/useSync";
import {
  getSmtpSettings,
  putSmtpSettings,
  sendEmailBindCode,
  testSmtpSettings,
  verifyEmailBind,
  type SmtpSettingsView,
} from "../lib/vaultEnc";
import { openExternal } from "../lib/markdownExtras";
import { isMobile } from "../lib/platform";
import { DEFAULT_AI_MEMORY_PATH, DEFAULT_DDL_PATH, DEFAULT_JAVA_ENTITY_PATH } from "../lib/functionalFiles";
import { setCapturing } from "../lib/hotkeys";
import HotkeysPane from "./HotkeysPane";
import {
  IconCalendarPlus,
  IconCheck,
  IconChevronDown,
  IconEye,
  IconEyeOff,
  IconLibrary,
  IconListTree,
  IconChevronLeft,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSparkles,
} from "./icons";

export type SettingsSectionId = "general" | "appearance" | "daily" | "sync" | "ai" | "storage" | "shortcuts" | "about";
type SectionId = SettingsSectionId;

const SECTIONS: { id: SectionId; label: string; icon: ReactNode }[] = [
  { id: "general", label: "通用", icon: <IconSettings size={14} /> },
  { id: "appearance", label: "外观", icon: <IconSparkles size={14} /> },
  { id: "daily", label: "日记与附件", icon: <IconCalendarPlus size={14} /> },
  { id: "sync", label: "云同步", icon: <IconRefresh size={14} /> },
  { id: "ai", label: "AI", icon: <IconSparkles size={14} /> },
  { id: "storage", label: "存储", icon: <IconLibrary size={14} /> },
  { id: "shortcuts", label: "快捷键", icon: <IconListTree size={14} /> },
  { id: "about", label: "关于", icon: <span className="settings-nav-logo">i</span> },
];

/** 搜索高亮颜色的预设（0.26 用户反馈"高亮颜色可以在设置中设置"）。 */
const HIT_COLOR_PRESETS = ["#ff5252", "#ffb300", "#4caf50", "#2196f3", "#ba68c8"];

interface Props {
  open: boolean;
  onClose: () => void;
  settings: Settings;
  applySettings: (patch: Partial<Settings>) => void;
  /** 当前仓库（背景图按仓库取参数；null = 未开仓库，背景区不可用）。 */
  vault: string | null;
  /** 仓库内的图片路径（背景图下拉框的候选）。 */
  imagePaths: string[];
  daily: DailyController;
  sync: SyncController;
  /** 应用数据目录信息（「存储」分区展示与操作）。 */
  dataPaths: AppDataPaths | null;
  onPickDataDir: () => void;
  onClearDataDir: () => void;
  /** 移动端仓库基础目录（null = 未设置/桌面端）；onOpenVaultPage 弹出仓库列表页。 */
  vaultHome: string | null;
  onOpenVaultPage: () => void;
  /** 0.33.1 用户反馈：主页打开的设置**只提供全局设置**——按仓库的分区
      （日记与附件）与区块（外观的全局背景、云同步的按仓库字段）整体隐藏，
      而不是渲染成禁用/提示态。 */
  globalOnly?: boolean;
  customCssDraft: string;
  onCustomCssChange: (value: string) => void;
  appVersion: string;
  updateCheck: {
    state: "idle" | "checking" | "done" | "error" | "downloading" | "installing";
    message: string;
    url?: string;
    /** 插件检查发现可用更新：出现「立即更新」按钮（应用内下载安装重启）。 */
    available?: boolean;
  };
  checkUpdate: () => void;
  installUpdate: () => void;
  openReleasePage: (url?: string) => void;
  /** 仓库里的笔记数量（存储页统计；null = 还没统计出来）。 */
  noteCount: number | null;
  /** 仓库附件目录里的文件数量。 */
  attachmentCount: number | null;
  /** 批量归组（0.34.13 多项目）：把 DDL 库现有未分组语句归到指定项目。 */
  onDdlAssignProject?: (name: string) => Promise<string>;
  /** Android 系统返回消费（0.34.6 用户反馈：二级详情页按返回应回到分类列表，
      而不是直接退出设置）——二级页时消费返回 true，一级页返回 false 让外层关面板。 */
  backConsumerRef?: MutableRefObject<(() => boolean) | null>;
  /** 打开时直接落到的分类（0.39.46 AI 面板齿轮按钮 → AI 设置）。 */
  initialSection?: SettingsSectionId | null;
  /** 打开仓库内一篇笔记（0.39.47 记忆文件「打开/编辑」按钮；无仓库时不传）。 */
  onOpenNote?: (path: string) => void;
}

/** 设置行：标签 + 一句话说明 + 右侧控件；完整说明放 title tooltip。
 * 第一个 span 恒为标签文本——GUI 验收按 `row.querySelector("span").textContent` 找行。 */
function Row({
  label,
  desc,
  tip,
  keywords,
  children,
}: {
  label: string;
  /** 一句话说明（标签下方弱化展示；控件说明压缩到此为止）。 */
  desc?: string;
  /** 完整规则（title tooltip；不占版面）。 */
  tip?: string;
  /** 设置搜索的补充关键词（如 不透明度 → "背景 淡"）。 */
  keywords?: string;
  children: ReactNode;
}) {
  return (
    <label className="settings-row" data-keywords={keywords} title={tip ?? desc}>
      <span>{label}</span>
      {desc && <span className="settings-row-desc">{desc}</span>}
      {children}
    </label>
  );
}

/**
 * 设置里的下拉框：触发器 + 自绘菜单（0.28 用户反馈"下拉框改现代些"）。
 *
 * 原生 `<select>` 的弹出层由系统绘制，CSS 完全管不到——截图里那种白底高亮、
 * 直角边框的旧式列表就是它。这里按钮与菜单都用界面自己的 token 绘制；同时
 * **保留一个视觉隐藏的原生 select**（display 不设 none，保持可程序化赋值）：
 * 键盘读屏与 GUI 验收脚本都还按 select 找控件、写 value、派发 change。
 * 菜单用 portal + fixed：设置区是可滚动容器，绝对定位的菜单会被裁掉。
 */
/**
 * 滑杆（0.34.13 用户反馈「设置页面感觉卡卡的」）：拖动时本地即时显值，落库
 * 节流 120ms 尾随 + 松手立即冲刷。
 *
 * 为什么要节流：每次 applySettings/saveBg 都会触发**整个 App**（单体组件）的
 * 重渲，滑杆逐档 onChange 提交等于拖一下重渲几十次——实测 8 档连拨 311ms
 * 长任务（真实仓库更大），分区切换与开关点击都没有长任务，滑杆是设置页
 * 卡顿的主因。缩略图走本地 state 所以手感不受影响；旁边的数值标签最多
 * 慢 120ms。收尾在 pointerup/keyup/blur 立即提交，弹窗关掉也不丢值
 * （卸载时冲刷未落库的尾值）。
 */
function DeferredSlider({
  min,
  max,
  step,
  value,
  onCommit,
  disabled = false,
  title,
  ariaLabel,
}: {
  min?: number;
  max?: number;
  step?: number;
  value: number;
  onCommit: (value: number) => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const latest = useRef(value);
  const timer = useRef<number | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const flush = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    onCommitRef.current(latest.current);
  }, []);

  // 卸载冲刷：拖完直接关弹窗/切分区，最后一档还没到节流点就丢了
  useEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
        onCommitRef.current(latest.current);
      }
    },
    [],
  );

  // 0.38.8 用户反馈（二轮）「滑杆还是误触：手势起点落在轨道上原生就跳值」：
  // touch-action:pan-y 只放行纵向滚动，拦不住原生 pointerdown 的「点轨道即跳」。
  // 手机端把原生触摸整个接管——盖一层手势板：横向意图才进拖动（按横轴比例算
  // 值），纵向意图不拦（页面照常滚），轻点不改值。桌面原生交互不动。
  const [mobile] = useState(() => /android|iphone|ipad|ipod/i.test(navigator.userAgent));
  const trackRef = useRef<HTMLInputElement | null>(null);
  const gesture = useRef<{ x0: number; y0: number; engaged: boolean; v0: number } | null>(null);

  const setFromClientX = (clientX: number) => {
    const input = trackRef.current;
    if (!input) return;
    const rect = input.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    const lo = min ?? 0;
    const hi = max ?? 100;
    const st = step ?? 1;
    const raw = lo + ratio * (hi - lo);
    const next = Math.min(hi, Math.max(lo, Math.round(raw / st) * st));
    latest.current = next;
    setDrag(next);
    if (timer.current === null) {
      timer.current = window.setTimeout(() => {
        timer.current = null;
        onCommitRef.current(latest.current);
      }, 120);
    }
  };

  const input = (
    <input
      ref={trackRef}
      type="range"
      min={min}
      max={max}
      step={step}
      value={drag ?? value}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      onChange={(event) => {
        const next = Number(event.target.value);
        latest.current = next;
        setDrag(next);
        // 尾随节流：窗口内只排一次定时器，到点提交最新值
        if (timer.current === null) {
          timer.current = window.setTimeout(() => {
            timer.current = null;
            onCommitRef.current(latest.current);
          }, 120);
        }
      }}
      onPointerUp={flush}
      onKeyUp={flush}
      onBlur={() => {
        if (drag !== null) {
          setDrag(null);
          flush();
        }
      }}
    />
  );

  if (!mobile || disabled) return input;
  return (
    <span
      className="settings-slider-touch"
      onTouchStart={(event) => {
        const t = event.touches[0];
        gesture.current = { x0: t.clientX, y0: t.clientY, engaged: false, v0: 0 };
      }}
      onTouchMove={(event) => {
        const g = gesture.current;
        if (!g) return;
        const t = event.touches[0];
        const dx = t.clientX - g.x0;
        const dy = t.clientY - g.y0;
        if (!g.engaged) {
          // 意图判定：横向才接管（preventDefault 掐掉页面滚动），纵向放行滚屏
          if (Math.abs(dx) > Math.abs(dy) + 4 && Math.abs(dx) > 10) {
            g.engaged = true;
            g.v0 = 0;
          } else if (Math.abs(dy) > 12) {
            gesture.current = null; // 纵向滚动：交还页面
            return;
          } else {
            return;
          }
        }
        event.preventDefault();
        setFromClientX(t.clientX);
      }}
      onTouchEnd={() => {
        if (gesture.current?.engaged) flush();
        gesture.current = null;
      }}
    >
      {/* pointer-events:none——原生触摸不再参与，调值全走上面的手势板 */}
      <span className="settings-slider-touch-disable" aria-hidden="true" />
      {input}
    </span>
  );
}

function SettingsSelect<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  className = "",
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const current = options.find((option) => option.value === value) ?? options[0];

  const place = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    // 菜单与触发器**右缘对齐**（left = rect.right - width）。宽度必须算死：
    // 此前只给 minWidth，长选项（背景图的 attachments/Pasted image … 路径）
    // 会把菜单往右撑出窗口，列表被整个裁掉（0.29 用户反馈"下拉框截断"）。
    // 上限 440 保证长路径靠省略号收住，hover 有 title 看全文。
    const width = Math.max(200, Math.min(Math.max(rect.width, 200), 440, rect.right - 8));
    const menuHeight = Math.min(280, options.length * 34 + 10);
    let left = rect.right - width;
    if (left < 8) left = 8;
    if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8);
    // 空间不够就翻到触发器上方，避免菜单被窗口底边截断
    const below = rect.bottom + 6;
    const top = below + menuHeight > window.innerHeight - 8 ? Math.max(8, rect.top - menuHeight - 6) : below;
    setAnchor({ left, top, width });
  }, [options.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onScroll = (event: Event) => {
      // 拖动设置区滚动条时菜单会与触发器脱节，直接收起最干净
      if (menuRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const choose = (next: T) => {
    setOpen(false);
    onChange(next);
    triggerRef.current?.focus({ preventScroll: true });
  };

  return (
    <span className={`settings-select${className ? ` ${className}` : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        className={`settings-select-trigger${open ? " is-open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          place();
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            place();
            setOpen(true);
          }
        }}
      >
        <span className="settings-select-label">{current?.label ?? ""}</span>
        <IconChevronDown size={12} />
      </button>
      {/* 原生 select（视觉隐藏）：GUI 验收与读屏仍按 select 操作 */}
      <select
        className="settings-select-native"
        value={value}
        disabled={disabled}
        tabIndex={-1}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {open &&
        anchor &&
        createPortal(
          <div
            ref={menuRef}
            className="settings-select-menu"
            role="listbox"
            aria-label={ariaLabel}
            style={{ left: anchor.left, top: anchor.top, width: anchor.width }}
          >
            {options.map((option) => (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`settings-select-option${option.value === value ? " is-on" : ""}`}
                title={option.label}
                onClick={() => choose(option.value)}
              >
                <span>{option.label}</span>
                {option.value === value && <IconCheck size={12} />}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}

/**
 * 云同步的两个动作 + 旁边的实时状态（0.28 用户反馈：点同步后旁边要显示状态，
 * 未完成时不能重复点）。
 *
 * 状态直接取 useSync 的 status：引擎在真正开工前先 onStatus("syncing")，所以
 * 点下去立刻变「同步中…」并禁用两个按钮；完成/失败再切回。状态条同时给了
 * 上次成功时间与错因，不用再低头看状态栏。
 */
function SyncActions({ sync }: { sync: SyncController }) {
  const syncing = sync.status === "syncing";
  const time = (() => {
    if (!sync.lastSyncAt) return "";
    const when = new Date(sync.lastSyncAt);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(when.getHours())}:${pad(when.getMinutes())}`;
  })();
  const statusText = syncing
    ? "同步中…"
    : sync.status === "error"
      ? `同步失败：${sync.error ?? "未知原因"}`
      : sync.status === "ok"
        ? time
          ? `已同步 ${time}`
          : "已同步"
        : sync.config.enabled
          ? "等待同步"
          : "自动同步已关闭";
  return (
    <div className="settings-actions settings-sync-actions">
      <button
        type="button"
        className={`btn btn-primary${syncing ? " is-busy" : ""}`}
        disabled={syncing}
        onClick={() => sync.syncNow()}
      >
        {syncing ? "同步中…" : "立即同步"}
      </button>
      <button
        type="button"
        className="btn"
        disabled={syncing}
        onClick={() => sync.resetCursorAndSync()}
        title="游标与哈希一起清空，全量对账一轮：本地有云端没有的内容重新上传，云端有本地没有的重新下载（本地文件不受影响）。怀疑丢过内容/传丢过附件时用它"
      >
        重置并全量对账
      </button>
      <span
        className={`settings-sync-status is-${sync.status}${syncing ? " is-busy" : ""}`}
        data-sync-status={sync.status}
        title={sync.status === "error" ? sync.error ?? "" : statusText}
        role="status"
        aria-live="polite"
      >
        <span className="settings-sync-dot" aria-hidden />
        {statusText}
      </span>
    </div>
  );
}

/** 分组标题：小号强调字 + 分隔线（规范：分组标题 ────────────）。 */
function Group({ children }: { children: ReactNode }) {
  return <div className="settings-group">{children}</div>;
}

/**
 * 把按键事件归一成 OS 全局快捷键串（`Ctrl+Alt+G`，与 Rust 端解析同一格式）。
 * 只收 字母/数字/F1–F12 做主键；主键是字母/数字时必须带至少一个修饰键
 * （裸键会被系统快捷键吞掉，也不符合全局热键惯例）。不合法返回 null。
 */
function osHotkeyOf(event: KeyboardEvent): string | null {
  const key = event.key;
  let main: string | null = null;
  if (/^[a-zA-Z]$/.test(key)) main = key.toUpperCase();
  else if (/^F\d{1,2}$/.test(key)) main = key;
  else if (/^[0-9]$/.test(key)) main = key;
  if (!main) return null;
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  if (parts.length === 0 && !main.startsWith("F")) return null;
  return [...parts, main].join("+");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 供应商卡片里的「手动添加模型名」（0.39.47：不支持 /models 的网关也能用）。 */
function AiModelAdder({ onAdd }: { onAdd: (id: string) => void }) {
  const [value, setValue] = useState("");
  const submit = () => {
    const id = value.trim();
    if (id === "") return;
    onAdd(id);
    setValue("");
  };
  return (
    <span className="ai-model-adder">
      <input
        type="text"
        className="settings-text"
        value={value}
        placeholder="手动添加模型名"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      />
      <button type="button" className="btn btn-mini" disabled={value.trim() === ""} onClick={submit}>
        添加
      </button>
    </span>
  );
}

export default function SettingsDialog({
  open,
  onClose,
  settings,
  applySettings,
  vault,
  imagePaths,
  daily,
  sync,
  dataPaths,
  onPickDataDir,
  onClearDataDir,
  vaultHome,
  onOpenVaultPage,
  globalOnly = false,
  customCssDraft,
  onCustomCssChange,
  appVersion,
  updateCheck,
  checkUpdate,
  installUpdate,
  openReleasePage,
  noteCount,
  attachmentCount,
  onDdlAssignProject,
  backConsumerRef,
  initialSection,
  onOpenNote,
}: Props) {
  const [active, setActive] = useState<SectionId>("general");
  /** AI 测试连接的状态（0.39.24 用户需求「ai 添加测试连接功能」）。 */
  const [aiTest, setAiTest] = useState<{ busy: boolean; ok: boolean | null; text: string } | null>(null);
  /**
   * 多供应商卡片（0.39.47 用户需求「支持配置多个模型厂商，以及厂商各自的模型」）：
   * 每张卡片独立「获取模型列表」的状态与结果提示。
   */
  const [aiProviderBusy, setAiProviderBusy] = useState<Record<string, boolean>>({});
  const [aiProviderMsg, setAiProviderMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  /** API Key 明文显示开关（0.40.13，12-23 需求「添加一个换明文显示的图标，这样就能够复制 apikey 了」）。 */
  const [aiKeyVisible, setAiKeyVisible] = useState<Record<string, boolean>>({});
  const aiProviderFingerprintRef = useRef<Record<string, string>>({});
  /**
   * 移动端二级结构：true = 分类列表页，false = 分类详情页。
   * 打开面板时回到列表；点分类进详情；详情页头部「‹」返回。
   * 桌面端此状态无效（CSS 只在移动断点消费 is-detail）。
   */
  const [mobileDetail, setMobileDetail] = useState(false);
  // Android 系统返回：二级详情页先回分类列表（消费这次返回），一级页交给外层
  // 关掉整个设置面板（0.34.6 用户反馈「二级页面按返回直接退出了软件」）
  useEffect(() => {
    if (!backConsumerRef) return;
    backConsumerRef.current = () => {
      if (mobileDetail) {
        setMobileDetail(false);
        return true;
      }
      return false;
    };
    return () => {
      backConsumerRef.current = null;
    };
  }, [backConsumerRef, mobileDetail]);
  /** 移动端收件仓库候选（基础目录下发现的仓库）。 */
  const [inboxVaultOptions, setInboxVaultOptions] = useState<Array<{ path: string; name: string }> | null>(null);
  const [query, setQuery] = useState("");
  /** 改动落盘后的轻反馈：「已保存」闪现 1.6s */
  const [savedFlash, setSavedFlash] = useState(false);
  /** 开机自启（0.38 用户反馈，桌面专用）：状态在插件里（注册表 Run 键），这里
      只镜像一份驱动开关；挂载时读一次真值。 */
  const [autostartOn, setAutostartOn] = useState(false);
  /** M9 门户：签发票据进行中的占位（按钮防连点）与结果反馈（写进行 desc）。 */
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalMsg, setPortalMsg] = useState<string | null>(null);
  useEffect(() => {
    if (isMobile()) return;
    void autostartIsEnabled().then(setAutostartOn).catch(() => {});
  }, []);

  /** M9 门户：向服务器签发一次性票据后用系统浏览器打开网页端（免登录）。
      票据拼在 URL 的 #fragment 里交给浏览器（不进服务器日志，2 分钟过期、
      一次性）；失败时兜底直接开门户页，浏览器里手动登录。 */
  const openCloudPortal = useCallback(async () => {
    if (portalBusy) return;
    const serverUrl = sync.config.serverUrl.trim();
    const username = sync.config.username.trim();
    const password = sync.config.password;
    if (!serverUrl || !username || !password) {
      setPortalMsg("请先填好服务端地址与账号密码");
      return;
    }
    setPortalBusy(true);
    setPortalMsg("正在签发登录票据…");
    try {
      const ticket = await issuePortalTicket(serverUrl, username, password);
      await openExternal(`${serverUrl}/#ticket=${ticket}`);
      setPortalMsg("已在浏览器打开，正在自动登录…");
    } catch (e) {
      setPortalMsg(`免登录打开失败：${e instanceof Error ? e.message : String(e)}，已改为直接打开网页端`);
      await openExternal(`${serverUrl}/`).catch(() => {});
    } finally {
      setPortalBusy(false);
    }
  }, [portalBusy, sync.config.serverUrl, sync.config.username, sync.config.password]);

  // ---- 0.40.24 仓库加密访问（设置 → 云同步）------------------------------------
  const [encPass, setEncPass] = useState("");
  const [encPass2, setEncPass2] = useState("");
  const [encBusy, setEncBusy] = useState(false);
  const [encMsg, setEncMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [encOldPass, setEncOldPass] = useState("");
  const [encNewPass, setEncNewPass] = useState("");
  const [encDisablePass, setEncDisablePass] = useState("");
  const [encEmail, setEncEmail] = useState("");
  const [encEmailCode, setEncEmailCode] = useState("");
  const [encEmailBusy, setEncEmailBusy] = useState(false);
  const [encEmailMsg, setEncEmailMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // 0.40.28 离线恢复密钥
  const [encRecoveryPass, setEncRecoveryPass] = useState("");
  const [encRecoveryBusy, setEncRecoveryBusy] = useState(false);
  const [encRecoveryMsg, setEncRecoveryMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [encRecoveryKey, setEncRecoveryKey] = useState<string | null>(null);
  const encErrText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const encCreds = () => ({
    serverUrl: sync.config.serverUrl,
    username: sync.config.username,
    password: sync.config.password,
  });
  const encEnable = async () => {
    if (encPass.length < 6) {
      setEncMsg({ ok: false, text: "仓库密码至少 6 位" });
      return;
    }
    if (encPass !== encPass2) {
      setEncMsg({ ok: false, text: "两次输入的密码不一致" });
      return;
    }
    setEncBusy(true);
    setEncMsg(null);
    try {
      const { recoveryKey } = await sync.enableVaultEncryption(encPass);
      setEncPass("");
      setEncPass2("");
      setEncRecoveryKey(recoveryKey);
      setEncRecoveryMsg({ ok: true, text: "已生成离线恢复密钥，请立刻保存（只显示这一次）" });
      const hasCloud = !!(sync.config.serverUrl && sync.config.username && sync.config.password);
      setEncMsg({
        ok: true,
        text: hasCloud
          ? "已开启加密访问：本地文件已加密存储，正在把内容加密上传…"
          : "已开启加密访问：本地文件已加密存储（仅解锁后可见，未配置云同步不上传）",
      });
    } catch (e) {
      setEncMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncBusy(false);
    }
  };
  const encRegenerateRecoveryKey = async () => {
    if (!encRecoveryPass) {
      setEncRecoveryMsg({ ok: false, text: "请输入当前仓库密码" });
      return;
    }
    setEncRecoveryBusy(true);
    setEncRecoveryMsg(null);
    try {
      const code = await sync.regenerateRecoveryKey(encRecoveryPass);
      setEncRecoveryPass("");
      setEncRecoveryKey(code);
      setEncRecoveryMsg({ ok: true, text: "已生成新的离线恢复密钥（旧恢复密钥已失效），请妥善保存" });
    } catch (e) {
      setEncRecoveryMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncRecoveryBusy(false);
    }
  };
  const encCopyRecoveryKey = async () => {
    if (!encRecoveryKey) return;
    try {
      await navigator.clipboard.writeText(encRecoveryKey);
      setEncRecoveryMsg({ ok: true, text: "已复制恢复密钥" });
    } catch {
      setEncRecoveryMsg({ ok: false, text: "复制失败，请手动抄写恢复密钥" });
    }
  };
  const encDownloadRecoveryKey = () => {
    if (!encRecoveryKey) return;
    try {
      const text = `Quick Note 仓库「${sync.vaultName || "当前仓库"}」离线恢复密钥\n\n${encRecoveryKey}\n\n请离线妥善保存。忘记仓库密码且收不到邮箱验证码时，在解锁界面点「使用恢复密钥」输入本密钥重设密码。\n生成时间：${new Date().toLocaleString()}\n`;
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `quick-note-recovery-key-${sync.vaultName || "vault"}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (e) {
      setEncRecoveryMsg({ ok: false, text: encErrText(e) });
    }
  };
  const encChange = async () => {
    if (encNewPass.length < 6) {
      setEncMsg({ ok: false, text: "新密码至少 6 位" });
      return;
    }
    setEncBusy(true);
    setEncMsg(null);
    try {
      await sync.changeVaultPassword(encOldPass, encNewPass);
      setEncOldPass("");
      setEncNewPass("");
      setEncMsg({ ok: true, text: "仓库密码已修改" });
    } catch (e) {
      setEncMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncBusy(false);
    }
  };
  const encDisable = async () => {
    setEncBusy(true);
    setEncMsg(null);
    try {
      await sync.disableVaultEncryption(encDisablePass);
      setEncDisablePass("");
      setEncMsg({ ok: true, text: "已关闭加密访问，正在把本地内容按明文重新上传" });
    } catch (e) {
      setEncMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncBusy(false);
    }
  };
  const encSendEmailCode = async () => {
    const target = encEmail.trim();
    if (!target || !target.includes("@")) {
      setEncEmailMsg({ ok: false, text: "请输入正确的邮箱地址" });
      return;
    }
    setEncEmailBusy(true);
    setEncEmailMsg(null);
    try {
      await sendEmailBindCode(encCreds(), target);
      setEncEmailMsg({ ok: true, text: `验证码已发送到 ${target}，请查收后填写并绑定` });
    } catch (e) {
      setEncEmailMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncEmailBusy(false);
    }
  };
  const encVerifyEmailCode = async () => {
    const target = encEmail.trim();
    if (!encEmailCode.trim()) {
      setEncEmailMsg({ ok: false, text: "请输入邮箱收到的 6 位验证码" });
      return;
    }
    setEncEmailBusy(true);
    setEncEmailMsg(null);
    try {
      await verifyEmailBind(encCreds(), target, encEmailCode.trim());
      setEncEmailCode("");
      setEncEmailMsg({ ok: true, text: `恢复邮箱 ${target} 已绑定并验证` });
    } catch (e) {
      setEncEmailMsg({ ok: false, text: encErrText(e) });
    } finally {
      setEncEmailBusy(false);
    }
  };

  // ---- 0.40.25 服务端邮件发送（SMTP，管理员；邮箱恢复验证码用）--------------------
  const [smtpLoaded, setSmtpLoaded] = useState(false);
  const [smtpLoadedFor, setSmtpLoadedFor] = useState("");
  const [smtpBusy, setSmtpBusy] = useState(false);
  const [smtpMsg, setSmtpMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [smtpView, setSmtpView] = useState<SmtpSettingsView | null>(null);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("465");
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPass, setSmtpPass] = useState("");
  const [smtpFrom, setSmtpFrom] = useState("");
  const [smtpSsl, setSmtpSsl] = useState(true);
  const [smtpStarttls, setSmtpStarttls] = useState(false);
  const [smtpTestTo, setSmtpTestTo] = useState("");
  const applySmtpView = (view: SmtpSettingsView) => {
    setSmtpView(view);
    setSmtpHost(view.configured ? view.host : "");
    setSmtpPort(String(view.port || 465));
    setSmtpUser(view.username ?? "");
    setSmtpFrom(view.from ?? "");
    setSmtpSsl(view.ssl);
    setSmtpStarttls(view.starttls);
    setSmtpPass("");
  };
  const smtpCredKey = `${sync.config.serverUrl}|${sync.config.username}|${sync.config.password}`;
  useEffect(() => {
    if (!open || active !== "sync") return;
    if (!sync.config.serverUrl || !sync.config.username || !sync.config.password) return;
    if (smtpLoadedFor === smtpCredKey) return;
    setSmtpLoadedFor(smtpCredKey);
    void getSmtpSettings({
      serverUrl: sync.config.serverUrl,
      username: sync.config.username,
      password: sync.config.password,
    })
      .then((view) => {
        setSmtpLoaded(true);
        applySmtpView(view);
        setSmtpMsg(null);
      })
      .catch((e) => {
        setSmtpLoaded(true);
        setSmtpView(null);
        setSmtpMsg({ ok: false, text: `读取服务端 SMTP 配置失败：${encErrText(e)}` });
      });
  }, [
    open,
    active,
    smtpCredKey,
    smtpLoadedFor,
    sync.config.serverUrl,
    sync.config.username,
    sync.config.password,
  ]);
  const smtpCreds = () => ({
    serverUrl: sync.config.serverUrl,
    username: sync.config.username,
    password: sync.config.password,
  });
  const smtpSave = async () => {
    setSmtpBusy(true);
    setSmtpMsg(null);
    try {
      const portNum = Number(smtpPort) || 465;
      const view = await putSmtpSettings(smtpCreds(), {
        host: smtpHost.trim(),
        port: portNum,
        username: smtpUser.trim(),
        password: smtpPass,
        from: smtpFrom.trim(),
        ssl: smtpSsl,
        starttls: smtpStarttls,
      });
      applySmtpView(view);
      setSmtpMsg({
        ok: true,
        text: view.configured
          ? `SMTP 配置已保存（${view.host}:${view.port}）并立即生效`
          : "已清除软件内 SMTP 配置（回落服务器环境变量/未配置）",
      });
    } catch (e) {
      setSmtpMsg({ ok: false, text: encErrText(e) });
    } finally {
      setSmtpBusy(false);
    }
  };
  const smtpTest = async () => {
    setSmtpBusy(true);
    setSmtpMsg(null);
    try {
      const res = await testSmtpSettings(smtpCreds(), smtpTestTo.trim());
      setSmtpMsg({ ok: true, text: `测试邮件已发送到 ${res?.to ?? smtpTestTo.trim()}，请查收` });
    } catch (e) {
      setSmtpMsg({ ok: false, text: encErrText(e) });
    } finally {
      setSmtpBusy(false);
    }
  };
  /**
   * 截图快捷键的按键录入态（0.21 用户反馈：不该手填文本）。录入期间挂起全局
   * 快捷键（同 HotkeysPane 的捕获），Enter 确认 / Esc 取消；null = 还没捕获到
   * 合法组合，"" = 按了个不合法的键（提示语由渲染层给出）。
   */
  const [shotRecording, setShotRecording] = useState(false);
  const [shotPending, setShotPending] = useState<string | null>(null);
  /** 搜索结果点击后的跳转目标：落位后滚到那一行并闪一次（规范：点击直接跳转）。 */
  const [jumpTarget, setJumpTarget] = useState<{ sec: SectionId; label: string } | null>(null);
  /** WebView 缓存体积（存储页统计；进入 storage 分区时取一次）。 */
  const [cacheStat, setCacheStat] = useState<DirStat | null>(null);
  /** 清理缓存的进行中/结果提示。 */
  const [cacheBusy, setCacheBusy] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 0.34.6 相册选壁纸：qnAndroid.pickBackgroundImage 发起后等原生回调
  // __qnBgPickDone(ok, relPathOrError)。bgPicking 驱动按钮「等待相册…」；
  // bgBridgeReady 探测桥是否存在（桌面/未注入时按钮禁用）。
  const [bgPicking, setBgPicking] = useState(false);
  const [bgBridgeReady] = useState(
    () => typeof (window as unknown as Record<string, unknown>).qnAndroid === "object",
  );
  /** 相册选壁纸的结果提示（与 savedFlash 同位展示，1.6s 后消失）。 */
  const [bgNotice, setBgNotice] = useState("");
  const bgNoticeTimer = useRef<number | null>(null);
  const bgPickTimer = useRef<number | null>(null);
  /**
   * 应用内目录浏览器（0.34.6 用户反馈「选择目录没有反应」）：安卓上
   * tauri-plugin-dialog 根本没实现目录选择（Kotlin 侧 TODO），pickDirectory
   * 点了静默返回。移动端换这里：Rust list_subdirs 逐级列出真实子目录，配合
   * 「所有文件访问」直接选路径。target 记录确认后写哪个设置。
   */
  const [dirPicker, setDirPicker] = useState<{
    current: string;
    parent: string | null;
    entries: string[];
    error: string;
    target: "wallpaper" | "export";
  } | null>(null);
  const openDirAt = useCallback(async (path: string, target: "wallpaper" | "export") => {
    try {
      const entries = await listSubdirs(path);
      const clean = path.replace(/[\\/]+$/, "");
      const parent = clean.includes("/") ? clean.slice(0, clean.lastIndexOf("/")) || null : null;
      setDirPicker({ current: path, parent, entries, error: "", target });
    } catch (e) {
      // 根目录都不可读时也给出可用反馈：显示错误，列表空
      setDirPicker((prev) => ({
        current: path,
        parent: prev?.parent ?? null,
        entries: [],
        error: e instanceof Error ? e.message : String(e),
        target: prev?.target ?? target,
      }));
    }
  }, []);

  /** applySettings 的包装：闪一次「已保存」。所有设置改动都走这里。 */
  const saveWithFlash: typeof applySettings = useCallback(
    (patch) => {
      applySettings(patch);
      setSavedFlash(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setSavedFlash(false), 1600);
    },
    [applySettings],
  );

  // ---- 多供应商卡片（0.39.47） ----
  const aiProviders = settings.aiProviders ?? [];
  const resolvedAi = resolveActiveAi(settings);
  const activeProvider = resolvedAi?.provider ?? null;
  const activeModelId = resolvedAi?.model.id ?? "";

  const updateProvider = useCallback(
    (id: string, patch: Partial<AiProvider>) => {
      saveWithFlash({
        aiProviders: (settings.aiProviders ?? []).map((provider) =>
          provider.id === id ? { ...provider, ...patch } : provider,
        ),
      });
    },
    [settings.aiProviders, saveWithFlash],
  );

  const updateProviderModels = useCallback(
    (id: string, updater: (models: AiModelInfo[]) => AiModelInfo[]) => {
      saveWithFlash({
        aiProviders: (settings.aiProviders ?? []).map((provider) =>
          provider.id === id ? { ...provider, models: updater(provider.models) } : provider,
        ),
      });
    },
    [settings.aiProviders, saveWithFlash],
  );

  const addAiProvider = () => {
    const provider = newProvider();
    saveWithFlash({
      aiProviders: [...(settings.aiProviders ?? []), provider],
      aiActive: settings.aiActive ?? null,
    });
  };

  const deleteAiProvider = (id: string) => {
    const providers = removeProvider(settings.aiProviders ?? [], id);
    let aiActive = settings.aiActive;
    if (aiActive?.providerId === id) {
      const fallback = providers.find((provider) => provider.models.length > 0);
      aiActive = fallback ? { providerId: fallback.id, modelId: fallback.models[0].id } : null;
    }
    saveWithFlash({ aiProviders: providers, aiActive });
  };

  const selectAiModel = (providerId: string, modelId: string) => {
    saveWithFlash({ aiActive: { providerId, modelId }, aiModel: modelId });
  };

  /** 拉取某张卡片的模型列表（/models），合并进卡片（保留视觉/上下文配置）。 */
  const fetchProviderModels = useCallback(
    async (provider: AiProvider) => {
      if (provider.baseUrl.trim() === "" || provider.apiKey.trim() === "") {
        setAiProviderMsg((prev) => ({
          ...prev,
          [provider.id]: { ok: false, text: "先填写 Base URL 和 API Key" },
        }));
        return;
      }
      setAiProviderBusy((prev) => ({ ...prev, [provider.id]: true }));
      setAiProviderMsg((prev) => ({ ...prev, [provider.id]: { ok: false, text: "" } }));
      try {
        const list = await fetchAiModels({
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          model: "",
          extraHeaders: provider.extraHeaders,
        });
        saveWithFlash({
          aiProviders: (settings.aiProviders ?? []).map((item) =>
            item.id === provider.id
              ? { ...item, models: mergeModelInfos(item.models, list) }
              : item,
          ),
        });
        setAiProviderMsg((prev) => ({
          ...prev,
          [provider.id]: { ok: true, text: `已获取 ${list.length} 个模型` },
        }));
      } catch (e) {
        setAiProviderMsg((prev) => ({
          ...prev,
          [provider.id]: { ok: false, text: e instanceof Error ? e.message : String(e) },
        }));
      } finally {
        setAiProviderBusy((prev) => ({ ...prev, [provider.id]: false }));
      }
    },
    [settings.aiProviders, saveWithFlash],
  );

  // 打开 AI 分类时，当前供应商还没有模型就自动拉一次（指纹=地址+密钥+请求头，
  // 输 key 时 600ms 防抖；同一次打开不重复请求）。
  useEffect(() => {
    if (active !== "ai") return;
    const provider = resolveActiveAi(settings)?.provider;
    if (!provider || provider.models.length > 0) return;
    const base = provider.baseUrl.trim();
    const key = provider.apiKey.trim();
    if (base === "" || key === "") return;
    const fingerprint = `${base}\u0000${key}\u0000${provider.extraHeaders}`;
    if (aiProviderFingerprintRef.current[provider.id] === fingerprint) return;
    const timer = window.setTimeout(() => {
      if (aiProviderFingerprintRef.current[provider.id] === fingerprint) return;
      aiProviderFingerprintRef.current[provider.id] = fingerprint;
      void fetchProviderModels(provider);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [active, settings.aiProviders, fetchProviderModels, settings]);

  /** 批量归组（0.34.13 多项目）：结果/错误走「已保存」闪现通道。 */
  const [ddlAssignBusy, setDdlAssignBusy] = useState(false);
  const runDdlAssign = useCallback(
    async (name: string) => {
      if (!onDdlAssignProject || !name.trim() || ddlAssignBusy) return;
      setDdlAssignBusy(true);
      try {
        const ok = await onDdlAssignProject(name);
        setBgNotice(ok);
      } catch (e) {
        setBgNotice(e instanceof Error ? e.message : String(e));
      } finally {
        setDdlAssignBusy(false);
      }
    },
    [onDdlAssignProject, ddlAssignBusy],
  );

  /** 背景参数（当前仓库生效值）；没开仓库时给默认值，控件渲染为禁用。 */
  const bg = bgSettingsFor(vault, settings);
  /** 把一批背景改动写进当前仓库的 per-vault 条目。 */
  // 背景参数合并提交时**读实时设置**而不是渲染闭包里的快照：DeferredSlider 的
  // 尾随节流让两次提交可能相隔几十毫秒（批测背靠背设两个滑杆即触发），第二个
  // 若基于旧快照合并会把第一个刚写入的字段抹掉（0.35.0 门禁实测踩中）。
  const saveBg = useCallback(
    (patch: Partial<BgSettings>) => {
      if (!vault) return;
      const cur = getSettings();
      saveWithFlash({
        bgPerVault: {
          ...(cur.bgPerVault ?? {}),
          [vault]: { ...bgSettingsFor(vault, cur), ...patch },
        },
      });
    },
    [vault, saveWithFlash],
  );

  // 0.38.8 用户反馈「自定义裁剪不应该是点击之后编辑图片吗」：适配方式=custom
  // 时，预览图直接可编辑——单指拖动=平移焦点（posX/posY），双指捏合=缩放
  // （bgScale）；手势过程直接改样式即时反馈，松手一次性 saveBg 落盘。
  // 全屏取景编辑器草稿（custom 模式）：取景框=整个屏幕，图在框下拖/缩，
  // 确定才 saveBg，取消即弃
  const [cropDraft, setCropDraft] = useState<{ posX: number; posY: number; scale: number } | null>(null);
  const cropStaged = useRef<{ posX: number; posY: number; scale: number } | null>(null);
  const cropGesture = useRef<{ dist: number; scale: number; lastX: number; lastY: number; boxW: number; boxH: number } | null>(null);
  // 原生非被动 touchmove 兜底：部分内核把 React 的 touchmove 注册成被动，
  // preventDefault 无效 → 浏览器双指缩放抢走取景手势（0.38.10 真机实锤
  // 「自定义裁剪无法缩放图片」）。这里在捕获阶段无条件掐掉页面手势。
  const cropStageRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!cropDraft) return;
    const stage = cropStageRef.current;
    if (!stage) return;
    const swallow = (event: TouchEvent) => event.preventDefault();
    stage.addEventListener("touchmove", swallow, { passive: false });
    return () => stage.removeEventListener("touchmove", swallow);
  }, [cropDraft]);
  const bgCropImgRef = useRef<HTMLDivElement | null>(null);
  const bgCropApply = () => {
    const img = bgCropImgRef.current;
    const st = cropStaged.current;
    if (!img || !st) return;
    img.style.backgroundPosition = `${st.posX}% ${st.posY}%`;
    img.style.transform = st.scale !== 100 ? `scale(${st.scale / 100})` : "";
    img.style.transformOrigin = `${st.posX}% ${st.posY}%`;
  };

  // 0.34.6 相册选壁纸的原生回调：挂 __qnBgPickDone（桥在 MainActivity 注入）。
  // 必须在 saveBg 之后注册——成功回调里要写 bgImagePath + 启用背景
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__qnBgPickDone = (ok: boolean, result: string) => {
      if (bgPickTimer.current !== null) {
        window.clearTimeout(bgPickTimer.current);
        bgPickTimer.current = null;
      }
      setBgPicking(false);
      if (bgNoticeTimer.current !== null) window.clearTimeout(bgNoticeTimer.current);
      setBgNotice(ok ? `已拷入 ${result} 并设为背景` : result ? `壁纸保存失败：${result}` : "");
      if (ok || result) bgNoticeTimer.current = window.setTimeout(() => setBgNotice(""), 2600);
      if (ok) saveBg({ bgImagePath: result, bgEnabled: true });
    };
    return () => {
      delete (window as unknown as Record<string, unknown>).__qnBgPickDone;
      if (bgPickTimer.current !== null) window.clearTimeout(bgPickTimer.current);
      if (bgNoticeTimer.current !== null) window.clearTimeout(bgNoticeTimer.current);
    };
  }, [saveBg]);

  // 面板打开时 Ctrl/Cmd+F 聚焦「搜索设置」（拦掉浏览器默认页内搜索）
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // 截图快捷键的按键录入：实时回显，Enter 确认 / Esc 取消（同 HotkeysPane 手感）
  useEffect(() => {
    if (!shotRecording) return;
    setCapturing(true);
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setShotRecording(false);
        setShotPending(null);
        return;
      }
      if (event.key === "Enter") {
        if (shotPending) saveWithFlash({ screenshotHotkey: shotPending });
        setShotRecording(false);
        setShotPending(null);
        return;
      }
      if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) {
        setShotPending(null);
        return;
      }
      setShotPending(osHotkeyOf(event));
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      setCapturing(false);
    };
  }, [shotRecording, shotPending, saveWithFlash]);

  // 面板关掉时录入态一并收场（避免全局快捷键被一直挂起）
  useEffect(() => {
    if (!open && shotRecording) {
      setShotRecording(false);
      setShotPending(null);
    }
  }, [open, shotRecording]);

  // 打开时重置到第一页并清空搜索（快捷键分区的录入态随其组件卸载自动结束）。
  // 0.39.46 用户需求「右上角最右边添加设置，直接跳转到 AI 设置」：带 initialSection
  // 打开时直接落到该分类（必须与「重置到 general」合并——两个 effect 一起跑时
  // 后声明的会赢，拆开会永远停在通用页）。
  useEffect(() => {
    if (open) {
      setActive(initialSection ?? "general");
      setQuery("");
      setJumpTarget(null);
    }
  }, [open, initialSection]);

  // 进入存储分区时取一次缓存体积（递归扫描有成本，不随面板常驻跑）
  useEffect(() => {
    if (!open || active !== "storage") return;
    webviewCacheStat()
      .then(setCacheStat)
      .catch(() => setCacheStat(null));
  }, [open, active]);

  /** 清理 WebView 缓存：完成后刷新统计并提示释放量。 */
  const clearCacheNow = useCallback(async () => {
    setCacheBusy(true);
    try {
      const freed = await clearWebviewCache();
      setCacheStat(await webviewCacheStat().catch(() => null));
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1600);
      window.alert(`已释放 ${formatBytes(freed)} 缓存空间`);
    } catch {
      window.alert("清理缓存失败：部分文件可能被占用，稍后再试");
    } finally {
      setCacheBusy(false);
    }
  }, []);

  // 搜索过滤：匹配行标签、一句话说明、补充关键词与分组标题；命中行显示在
  // 全部分区里（分区标题随命中行显隐），点击命中行跳转到所在分区并定位。
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    const q = query.trim().toLowerCase();
    if (!q) {
      // 还原：行全部显示，分区只显示激活的那个（由下面的 render 分支控制）
      root.querySelectorAll<HTMLElement>(".settings-sec").forEach((sec) => {
        sec
          .querySelectorAll<HTMLElement>(".settings-row, .settings-hint, .settings-actions, .settings-group, .settings-block, .settings-stat")
          .forEach((row) => {
            row.style.display = "";
          });
      });
      return;
    }
    root.querySelectorAll<HTMLElement>(".settings-sec").forEach((sec) => {
      let visibleRows = 0;
      sec
        .querySelectorAll<HTMLElement>(".settings-row, .settings-hint, .settings-actions, .settings-group, .settings-block, .settings-stat")
        .forEach((row) => {
          const label = row.classList.contains("settings-group")
            ? (row.textContent ?? "")
            : (row.querySelector("span")?.textContent ?? row.textContent ?? "");
          const extra = `${row.dataset.keywords ?? ""} ${row.textContent ?? ""}`.toLowerCase();
          const hit = label.toLowerCase().includes(q) || extra.includes(q);
          row.style.display = hit ? "" : "none";
          if (hit && row.classList.contains("settings-row")) visibleRows += 1;
        });
      sec.style.display = visibleRows > 0 ? "" : "none";
    });
  }, [query, active, open]);

  // 搜索结果点击跳转：切到目标分区、清掉搜索词，然后把那一行滚进视口并闪一次
  useEffect(() => {
    if (!jumpTarget) return;
    const { sec, label } = jumpTarget;
    if (active !== sec || query.trim() !== "") return;
    const frame = requestAnimationFrame(() => {
      const root = bodyRef.current;
      const secEl = root?.querySelector<HTMLElement>(`.settings-sec[data-sec="${sec}"]`);
      const row = [...(secEl?.querySelectorAll<HTMLElement>(".settings-row") ?? [])].find(
        (candidate) => candidate.querySelector("span")?.textContent === label,
      );
      if (row) {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("is-flash");
        window.setTimeout(() => row.classList.remove("is-flash"), 1500);
      }
      setJumpTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpTarget, active, query]);

  /** 搜索模式下点命中行：跳到所在分区（控件自身的点击行为照常发生）。 */
  const onBodyClick = useCallback(
    (event: ReactMouseEvent) => {
      if (query.trim() === "") return;
      const row = (event.target as HTMLElement).closest<HTMLElement>(".settings-row");
      if (!row) return;
      const sec = row.closest<HTMLElement>(".settings-sec")?.dataset.sec as SectionId | undefined;
      const label = row.querySelector("span")?.textContent ?? "";
      if (!sec || !label) return;
      if (sec !== active) {
        setActive(sec);
        setMobileDetail(true);
      }
      setQuery("");
      setJumpTarget({ sec, label });
    },
    [query, active],
  );

  // 移动端（触屏）：目录选择器不可用，收件仓库等改用列表选择。
  const mobilePick = isMobile();
  useEffect(() => {
    if (!open) setMobileDetail(false);
  }, [open]);

  // 移动端打开面板时取收件仓库候选（Android 目录选择器不可用）
  useEffect(() => {
    if (!open || !mobilePick) return;
    void listVaults()
      .then((list) => setInboxVaultOptions(list.map((v) => ({ path: v.path, name: v.name }))))
      .catch(() => setInboxVaultOptions([]));
  }, [open, mobilePick]);

  if (!open) return null;

  const searching = query.trim() !== "";

  return (
    <div className={`settings-panel${mobileDetail ? " is-detail" : ""}`} role="dialog" aria-label="设置">
      <div className="settings-nav">
        <div className="settings-nav-head settings-page-head">
          {/* 0.34.1 用户反馈：一级标题去掉「/xx」后缀——分类名由下面的导航列表
              呈现，一级页头只保留「设置」（桌面与移动端同步生效）。
              0.36.1 用户反馈「一级/二级标题头样式不一致」：两级头统一挂
              .settings-page-head 模板类（移动端 CSS 里同款 56px 头 + 40dp
              主题色 ‹ + 16px 标题），桌面样式不受影响 */}
          <span className="settings-nav-title settings-page-title">设置</span>
          {savedFlash && <span className="settings-saved">已保存</span>}
          {/* 0.33.0 停点3：关闭入口也用 ‹（移动端习惯），不用 × */}
          <button
            type="button"
            className="icon-btn settings-close settings-page-back"
            onClick={onClose}
            title="关闭设置（Esc）"
            aria-label="关闭设置"
          >
            <IconChevronLeft size={15} />
          </button>
        </div>
        <div className="settings-search">
          <IconSearch size={13} />
          {/* type=search：GUI 验收按「面板里第一个 input[type=text] = 附件目录」定位控件 */}
          <input
            ref={searchInputRef}
            type="search"
            placeholder="搜索设置…（Ctrl+F）"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onClose();
            }}
          />
        </div>
        {SECTIONS.filter((section) => !(globalOnly && section.id === "daily")).map((section) => (
          <button
            key={section.id}
            type="button"
            data-sec-nav={section.id}
            className={`settings-nav-item${!searching && active === section.id ? " is-on" : ""}${
              section.id === "about" ? " is-about" : ""
            }`}
            onClick={() => {
              setActive(section.id);
              setMobileDetail(true);
              setQuery("");
            }}
          >
            {section.icon}
            <span>{section.label}</span>
          </button>
        ))}
      </div>

      <div className="settings-body" ref={bodyRef} onClick={onBodyClick}>
        {/* 移动端详情页头：返回分类列表 + 关闭（桌面 CSS 隐藏）。
            0.36.1：与一级头共用 .settings-page-head 模板 */}
        <div className="settings-mobile-head settings-page-head">
          {/* 0.33.0 停点3 反馈：返回用 ‹ 图标（移动端习惯），纯图标不叠文字；
              关闭设置的 × 只留在一级页头部——二级页出现两个叉/箭头会混淆
              返回与关闭 */}
          <button type="button" className="settings-back settings-page-back" onClick={() => setMobileDetail(false)} aria-label="返回设置目录">
            <IconChevronLeft size={20} />
          </button>
          <span className="settings-mobile-title settings-page-title">{SECTIONS.find((sec) => sec.id === active)?.label}</span>
        </div>
        {/* 顺序即 DOM 顺序：gui 验收依赖「第一个 checkbox 是粘贴开关」，不要调整分区先后。 */}
        <section className="settings-sec" data-sec="general" style={{ display: searching || active === "general" ? undefined : "none" }}>
          <Group>链接与附件</Group>
          <Row label="插入链接写法" desc="粘贴图片/文件时插入的链接格式。">
            <SettingsSelect
              ariaLabel="插入链接写法"
              value={settings.linkFormat}
              options={[
                { value: "wiki", label: "Wiki：![[图.png]]" },
                { value: "markdown", label: "Markdown：![](/attachments/图.png)" },
              ]}
              onChange={(value) => saveWithFlash({ linkFormat: value })}
            />
          </Row>
          <Row
            label="粘贴时保存附件"
            desc="粘贴图片/文件自动存进附件目录并在光标处插入链接。"
            tip="重名自动加序号，不覆盖已有文件。附件目录在「日记与附件」分组里设置，与 Obsidian 插件共用；同步开启后贴的图会自动上传。"
          >
            <input
              type="checkbox"
              checked={settings.savePastedAttachments}
              onChange={(event) =>
                saveWithFlash({ savePastedAttachments: event.target.checked })
              }
            />
          </Row>
          <Row
            label="粘贴代码自动识别语言"
            desc="粘贴代码时自动识别语言并包成围栏代码块。"
            tip="支持 30+ 种语言；已带围栏的代码、代码块内部的粘贴不会被改写。开关存在库内配置里（与 Obsidian 插件共用）。"
          >
            <input
              type="checkbox"
              checked={daily.settings.autoDetectCodeLang}
              onChange={(event) =>
                daily.updateSettings({ autoDetectCodeLang: event.target.checked })
              }
            />
          </Row>

          <Group>编辑</Group>
          <Row
            label="代码块自动换行"
            desc="代码块默认折行显示；关闭后每个代码块内部按原样单行排布，块底部有横向滑杆（只滑动该代码块，页面本身不横移）。"
            tip="0.39.32/0.39.34 用户需求：这里是全局默认值；每个代码块头部还有单独的「自动换行」开关，可只改当前块。关闭折行后横向滑动发生在代码块内部（底部滑杆 / 横向滚轮 / Shift+滚轮），整页和正文永不横移；光标点进代码块时会恢复正常折行方便编辑。"
            keywords="代码块 换行 自动换行 wrap 滑杆 横向滚动"
          >
            <input
              type="checkbox"
              checked={settings.codeBlockWrap}
              onChange={(event) =>
                saveWithFlash({ codeBlockWrap: event.target.checked })
              }
            />
          </Row>
          {/* 0.39.58 12-14 用户需求「不要在设置中单独设置标题等级，而是参考规范化
              选中文本的标题等级搞一个弹窗供用户选择」：Ctrl+N 改为粘贴后弹窗选级，
              设置项已移除。 */}
          {/* 0.39.44 用户需求「添加设置，可以设置 md 正文字体大小，代码块中字体
              大小」：实时/阅读模式的正文与代码块字号 */}
          <Row
            label="正文字号"
            desc="Markdown 正文（实时/阅读模式）的字号，标题按比例跟随。"
            tip="0.39.44 用户需求。13～22px；源码模式保持等宽小字号不受影响。"
            keywords="字体 字号 正文 大小 font size"
          >
            <span className="settings-slider">
              <DeferredSlider
                min={13}
                max={22}
                step={1}
                value={settings.markdownFontSize || 16}
                onCommit={(value) => saveWithFlash({ markdownFontSize: value })}
              />
              <span className="settings-slider-value">{settings.markdownFontSize || 16}px</span>
            </span>
          </Row>
          <Row
            label="代码块字号"
            desc="围栏代码块的绝对字号（行内代码仍按正文比例缩放）。"
            tip="0.39.44 用户需求。11～20px；默认 14px 接近旧观感（正文的 0.85 倍）。"
            keywords="代码块 字号 字体 大小 font code"
          >
            <span className="settings-slider">
              <DeferredSlider
                min={11}
                max={20}
                step={1}
                value={settings.codeBlockFontSize || 14}
                onCommit={(value) => saveWithFlash({ codeBlockFontSize: value })}
              />
              <span className="settings-slider-value">{settings.codeBlockFontSize || 14}px</span>
            </span>
          </Row>

          <Group>导出</Group>
          <Row
            label="导出目录"
            desc="导出 PDF / mermaid 图表的默认保存位置。"
            tip="仓库内相对路径，默认「导出」= 仓库根的导出文件夹。保存对话框会预填这个目录；手动选过一次位置后以手动选择优先。"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.exportFolder}
                placeholder="导出"
                onChange={(event) => saveWithFlash({ exportFolder: event.target.value })}
              />
              <button
                type="button"
                className="btn btn-mini"
                title="在仓库里选一个目录作为导出目录（取所选目录名）"
                onClick={async () => {
                  // 0.34.6：安卓 plugin-dialog 没实现目录选择——手机走应用内
                  // 目录浏览器（确认后取目录名，与桌面同语义）
                  if (isMobile()) {
                    void openDirAt("/storage/emulated/0", "export");
                    return;
                  }
                  const picked = await pickDirectory("选择导出目录");
                  if (picked) {
                    const folder = picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
                    saveWithFlash({ exportFolder: folder });
                  }
                }}
              >
                选择…
              </button>
              <button
                type="button"
                className="btn btn-mini"
                title="恢复默认（仓库根的「导出」）"
                onClick={() => saveWithFlash({ exportFolder: "导出" })}
              >
                重置
              </button>
            </span>
          </Row>

          <Group>打开行为</Group>
          <Row
            label="全局截图快捷键"
            desc="OS 级全局热键，应用在后台也响应。"
            tip="点「录入」后直接按组合键（Enter 确认、Esc 取消），不再手填。按下后抓取整个屏幕：可拖动框选、识别文字（Windows OCR）或存进当前笔记。留空 = 关闭；提示“被其他程序占用”说明该组合已被微信/QQ 等占用，换一个即可。多个 Quick Note 窗口同时开时由最先打开的窗口响应。"
            keywords="截图 ocr 屏幕捕捉"
          >
            <span className="settings-inline shot-hotkey-row">
              {shotRecording ? (
                <span className="shot-hotkey-capture" title="Enter 确认 · Esc 取消">
                  {shotPending === null
                    ? "按下组合键…"
                    : shotPending === ""
                      ? "需含 Ctrl/Alt/Shift/Win + 字母、数字或功能键"
                      : shotPending}
                </span>
              ) : (
                <kbd className="shot-hotkey-display" title="点击「录入」重新捕获">
                  {settings.screenshotHotkey || "未启用"}
                </kbd>
              )}
              <button
                type="button"
                className="btn btn-mini"
                onClick={() => {
                  setShotPending(null);
                  setShotRecording((value) => !value);
                }}
              >
                {shotRecording ? "取消" : "录入"}
              </button>
              <button
                type="button"
                className="btn btn-mini"
                title="清空 = 关闭全局快捷键（命令面板仍可截图）"
                onClick={() => saveWithFlash({ screenshotHotkey: "" })}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn btn-mini"
                title="恢复默认 Ctrl+Alt+G"
                onClick={() => saveWithFlash({ screenshotHotkey: "Ctrl+Alt+G" })}
              >
                重置
              </button>
            </span>
          </Row>
          <Row
            label="打开其他仓库时"
            desc="点最近仓库/选择其他仓库时在当前窗口还是新窗口打开。"
            tip="「每次询问」在切换仓库时弹窗让你选；勾过「记住我的选择」后会跳过询问，在这里改回「每次询问」即可恢复。目标仓库已在别的窗口开着时会直接把那个窗口切到前台。"
          >
            <SettingsSelect
              ariaLabel="打开其他仓库时"
              value={settings.vaultOpenMode}
              options={[
                { value: "ask", label: "每次询问（在新窗口或当前窗口打开）" },
                { value: "current", label: "总是当前窗口" },
                { value: "newWindow", label: "总是新窗口" },
              ]}
              onChange={(value) => saveWithFlash({ vaultOpenMode: value })}
            />
          </Row>
          <Row
            label="打开笔记时"
            desc="打开**没打开过**的笔记时替换当前标签还是新开标签。"
            tip="替换当前标签（Obsidian 式）标签数不增长，点文件树就像翻页；已打开过的笔记永远切回原有标签，两种模式一致。标签多时可以在标签栏上用滚轮左右滑动。"
          >
            <SettingsSelect
              ariaLabel="打开笔记时"
              value={settings.openNoteMode}
              options={[
                { value: "replace", label: "替换当前标签（Obsidian 式）" },
                { value: "newTab", label: "新开一个标签页" },
              ]}
              onChange={(value) => saveWithFlash({ openNoteMode: value })}
            />
          </Row>
          <Row
            label="新建/重命名时同步一级标题"
            desc="新建或重命名笔记时，同步更新正文中的一级标题。"
            tip="新建笔记时自动写入 `# 文件名` 一级标题；重命名笔记或日记后，把正文**第一个** `# 一级标题` 行同步改成新名字（不会凭空补标题；标题里有时间时也会跟着日期一起变）。重命名只影响设置后的改动。"
          >
            <input
              type="checkbox"
              checked={settings.syncRenameHeading}
              onChange={(event) =>
                saveWithFlash({ syncRenameHeading: event.target.checked })
              }
            />
          </Row>

          {/* 0.38 用户反馈「添加开机自启功能设置」：桌面专用（移动端没有这个概念）。
              状态在 autostart 插件里（Windows 注册表 Run 键），结果/错误走 bgNotice 通道 */}
          {!isMobile() && (
            <Row
              label="开机自启"
              desc="登录系统后自动启动 Quick Note。"
              tip="Windows 上写入当前用户的注册表 Run 键，关闭开关即清除；以当前 exe 的路径为准，换安装目录后重新开关一次即可。"
            >
              <input
                type="checkbox"
                checked={autostartOn}
                onChange={async (event) => {
                  const want = event.target.checked;
                  try {
                    if (want) await autostartEnable();
                    else await autostartDisable();
                    setAutostartOn(want);
                    setSavedFlash(true);
                    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
                    savedTimerRef.current = window.setTimeout(() => setSavedFlash(false), 1600);
                  } catch (e) {
                    setBgNotice(`开机自启设置失败：${e instanceof Error ? e.message : String(e)}`);
                  }
                }}
              />
            </Row>
          )}

          <Group>搜索</Group>
          <Row
            label="全局搜索悬停预览"
            desc="在搜索结果中显示当前笔记的上下文预览。"
            tip="命令面板（Ctrl+K）里鼠标悬停「内容」搜索结果时，侧边显示该笔记命中行前后的上下文预览（0.21 新增，可在此关闭）。点开笔记后还会自动高亮所有命中的关键词。"
          >
            <input
              type="checkbox"
              checked={settings.searchHoverPreview}
              onChange={(event) =>
                saveWithFlash({ searchHoverPreview: event.target.checked })
              }
            />
          </Row>
          {/* 0.39.28：「最近文件包含其他仓库」开关已被弹窗头部的仓库下拉取代
              （当前仓库/全部仓库/指定仓库 + 其他仓库条目新窗口打开），删除此行 */}
          <Row
            label="内容结果展示上限"
            desc="全局搜索的内容结果一次显示的文件数，滚到底部自动追加下一批。"
            keywords="搜索 数量 上限 分页 滚动"
          >
            <span className="settings-slider">
              <DeferredSlider
                min={20} max={300} step={10}
                value={settings.paletteContentLimit}
                onCommit={(value) => saveWithFlash({ paletteContentLimit: value })}
              />
              <span className="settings-slider-value">{settings.paletteContentLimit} 个文件</span>
            </span>
          </Row>
          <Row
            label="搜索高亮颜色"
            desc="文件内搜索与全局搜索命中高亮的颜色。"
            keywords="颜色 红色 高亮 background"
          >
            <span className="settings-inline">
              <input
                type="color"
                className="settings-color"
                value={/^#[0-9a-fA-F]{6}$/.test(settings.searchHitColor) ? settings.searchHitColor : "#ff5252"}
                onChange={(event) => saveWithFlash({ searchHitColor: event.target.value })}
                title="自定义命中高亮颜色"
              />
              {HIT_COLOR_PRESETS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={`settings-swatch${settings.searchHitColor === color ? " is-on" : ""}`}
                  style={{ background: color }}
                  title={color}
                  aria-label={`使用 ${color} 作为高亮颜色`}
                  onClick={() => saveWithFlash({ searchHitColor: color })}
                />
              ))}
            </span>
          </Row>

          <Group>建表语句悬浮（0.31 新增）</Group>
          <Row
            label="表名悬浮预览"
            desc="光标悬停在已收录的表名上，浮动显示该表的建表语句。"
            tip="先把建表语句收进仓库内的 DDL 笔记（默认「.quicknote/数据库表DDL.md」）：快捷键（默认 Ctrl+Alt+J）弹窗粘贴 CREATE TABLE 自动识别表名，或直接在那篇笔记里手写。之后笔记里悬停表名（如 ids_check_scenario）约 0.3 秒，会弹出该表的完整建表语句，类似数据库 IDE。"
            keywords="DDL 建表 表名 悬浮 数据库"
          >
            <input
              type="checkbox"
              checked={settings.ddlHover}
              onChange={(event) => saveWithFlash({ ddlHover: event.target.checked })}
            />
          </Row>
          <Row
            label="DDL 笔记路径"
            desc="收录建表语句的仓库内笔记路径。"
            tip="仓库内相对路径。整篇笔记里的 CREATE TABLE 语句都会被扫描（说明文字随意写）；`## 项目名` 段落归组多项目的同名表，未分组的语句属「默认」。改路径后悬浮库在下次仓库刷新/收录时切换到新文件。"
            keywords="DDL 建表 路径"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.ddlFilePath}
                placeholder={DEFAULT_DDL_PATH}
                onChange={(event) => saveWithFlash({ ddlFilePath: event.target.value })}
              />
              <button
                type="button"
                className="btn btn-mini"
                title="恢复默认路径"
                onClick={() => saveWithFlash({ ddlFilePath: DEFAULT_DDL_PATH })}
              >
                重置
              </button>
            </span>
          </Row>
          <Row
            label="收录同名时"
            desc="收录弹窗粘贴的内容与库里已有表/类同名时的默认动作。"
            tip="0.39.21 用户反馈「虽然同名，但是内容不同呀」：默认「新增一份」——同名不同内容的两份都保留，笔记里悬停表名/类名的下拉可切换查看；选「替换原条目」则用新粘贴的内容覆盖旧的。收录弹窗里还可以按次临时切换。"
            keywords="收录 同名 新增 替换 重复 DDL 实体"
          >
            <span className="settings-segmented" role="tablist" aria-label="收录同名时">
              {(
                [
                  ["append", "新增一份"],
                  ["replace", "替换原条目"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={settings.ddlCaptureMode === value}
                  className={`settings-segment${settings.ddlCaptureMode === value ? " is-on" : ""}`}
                  onClick={() => saveWithFlash({ ddlCaptureMode: value })}
                >
                  {label}
                </button>
              ))}
            </span>
          </Row>
          <Row
            label="批量归入项目"
            desc="给库里还没有标签的语句/类批量写上 `@tags: 项目名` 行（0.39.29 起项目区分 = 块内注释，不再插 ## 段落标题）。"
            tip="0.34.13 多项目：已经收录了很多语句、它们都属同一个项目时，在这里填项目名点一次。0.39.29 起 `## 项目` 段落退役（加载时已自动迁移成块内注释），归组 = 给没有标签行的语句写 `-- @tags: 项目名`（Java 实体写 `// @tags: …`）；已有标签行的语句不动，补标签在管理面板里操作。"
            keywords="DDL 项目 归组 批量 多项目 标签"
          >
            <span className="settings-inline">
              <input
                type="text"
                id="ddl-assign-project"
                className="settings-text"
                style={{ maxWidth: 140 }}
                placeholder="项目名…"
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void runDdlAssign((event.target as HTMLInputElement).value);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-mini"
                disabled={ddlAssignBusy}
                onClick={() => {
                  const input = document.getElementById("ddl-assign-project") as HTMLInputElement | null;
                  void runDdlAssign(input?.value ?? "");
                }}
              >
                {ddlAssignBusy ? "整理中…" : "归组"}
              </button>
            </span>
          </Row>
          <Row
            label="Java 实体笔记路径"
            desc="收录实体类源码的仓库内笔记路径（悬浮类名显示类源码）。"
            tip="0.34.13：与 DDL 库同一套交互——收录弹窗粘贴 class/interface/enum/record 自动识别类名；笔记里悬停类名浮出源码；归属由类声明上方的 `// @tags:` 注释行表达（0.39.29 起 ## 项目段落已迁移成块内注释）。留空关闭实体库。"
            keywords="Java 实体 类 路径 悬浮"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.javaEntityFilePath}
                placeholder={DEFAULT_JAVA_ENTITY_PATH}
                onChange={(event) => saveWithFlash({ javaEntityFilePath: event.target.value })}
              />
              <button
                type="button"
                className="btn btn-mini"
                title="恢复默认路径"
                onClick={() => saveWithFlash({ javaEntityFilePath: DEFAULT_JAVA_ENTITY_PATH })}
              >
                重置
              </button>
            </span>
          </Row>

          <Group>工时记录（0.40.8）</Group>
          <Row
            label="工时记录笔记路径"
            desc="工时记录页面读写哪篇笔记（仓库内相对路径）。"
            tip="留空自动在当前仓库查找名为「工时记录.md」的笔记（如 工作文件/工作记录/工时记录.md）。也可在设置里指定固定路径；页面里的新增/编辑/删除只替换笔记里的表格块，表格之外的标题、标签与其它内容保持不变。"
            keywords="工时 工时记录 页面 路径 工作记录"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.worklogFilePath}
                placeholder="留空自动查找 工时记录.md"
                onChange={(event) => saveWithFlash({ worklogFilePath: event.target.value })}
              />
              <button
                type="button"
                className="btn btn-mini"
                title="清空为自动查找"
                onClick={() => saveWithFlash({ worklogFilePath: "" })}
              >
                自动
              </button>
            </span>
          </Row>

          <Group>新建与整理</Group>
          <Row
            label="新笔记自动打标签"
            desc="新建笔记时自动添加指定标签。"
            tip="标签在左侧栏「标签」仪表盘里集中整理——写的时候不用先想分类，回头在仪表盘把标签一键清掉即可。"
          >
            <input
              type="checkbox"
              checked={settings.autoTagNewNote}
              onChange={(event) => saveWithFlash({ autoTagNewNote: event.target.checked })}
            />
          </Row>
          <Row
            label="自动标签名"
            desc="自动追加的标签名；留空或不合法（含空格等）不打。"
          >
            <input
              type="text"
              className="settings-text"
              value={settings.autoTagName}
              placeholder="待整理"
              onChange={(event) => saveWithFlash({ autoTagName: event.target.value })}
            />
          </Row>
          <Row
            label="标签扫描行数"
            desc="标签面板只扫文件顶部这些行；0 = 全文（默认 10）。"
            tip="全文扫描会把密码里的 @#67、表格编号等误当成标签；标签按约定写在第 3 行，10 行足够覆盖标题/天气/frontmatter。"
            keywords="标签 扫描 行数 frontmatter 误报"
          >
            <input
              type="number"
              min={0}
              max={500}
              step={1}
              value={settings.tagScanHeadLines}
              onChange={(event) =>
                saveWithFlash({
                  tagScanHeadLines: Math.min(500, Math.max(0, Math.trunc(Number(event.target.value) || 0))),
                })
              }
            />
          </Row>

          <Group>快速笔记（收件箱）</Group>
          <Row
            label="收件仓库"
            desc="速记的落点仓库，不随当前窗口切换。"
            keywords="快速笔记 速记 收件箱"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.quickCaptureVault}
                placeholder="未选择"
                readOnly
                title={settings.quickCaptureVault || "尚未选择收件仓库"}
              />
              {mobilePick ? (
                /* Android 没有可用的目录选择器：从基础目录发现的仓库里选 */
                <select
                  className="btn btn-mini"
                  value=""
                  onChange={async (event) => {
                    const picked = event.target.value;
                    if (picked) saveWithFlash({ quickCaptureVault: picked });
                  }}
                >
                  <option value="">选择仓库…</option>
                  {(inboxVaultOptions ?? []).map((v) => (
                    <option key={v.path} value={v.path}>
                      {v.name}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  className="btn btn-mini"
                  onClick={async () => {
                    const picked = await pickDirectory("选择快速笔记的收件仓库");
                    if (picked) saveWithFlash({ quickCaptureVault: picked });
                  }}
                >
                  选择…
                </button>
              )}
              <button
                type="button"
                className="btn btn-mini btn-danger-soft"
                title="清除收件仓库（快速笔记将不可用）"
                onClick={() => saveWithFlash({ quickCaptureVault: "" })}
              >
                清除
              </button>
            </span>
          </Row>
          <Row
            label="落点文件"
            desc="速记追加进这个文件，{{date}} 展开为当天日期。"
            tip="如 {{date}}.md = 一天一篇；每条速记带「日期 时间」前缀逐行追加。快捷键默认 Ctrl+Alt+N（设置 → 快捷键 可改），写完继续干活，不用切换仓库。"
          >
            <input
              type="text"
              className="settings-text"
              value={settings.quickCaptureFile}
              placeholder="Inbox.md"
              onChange={(event) => saveWithFlash({ quickCaptureFile: event.target.value })}
            />
          </Row>
          <Row
            label="自动归档天数"
            desc="打开速记管理时，超过这些天仍未整理的速记自动归档（行尾打 ^archived，可撤销）。0 = 不自动归档。"
            tip="只给带「日期 时间」的速记计时；手写条目没有时间语义，不会被自动归档。自动归档不移动正文，内容仍在收件文件里（切「已归档」可查看）。"
            keywords="速记 自动 归档 inbox 超期 天数"
          >
            <input
              type="number"
              min={0}
              max={3650}
              step={1}
              value={settings.captureAutoArchiveDays}
              onChange={(event) =>
                saveWithFlash({
                  captureAutoArchiveDays: Math.min(
                    3650,
                    Math.max(0, Math.trunc(Number(event.target.value) || 0)),
                  ),
                })
              }
            />
          </Row>
        </section>

        <section className="settings-sec" data-sec="appearance" style={{ display: searching || active === "appearance" ? undefined : "none" }}>
          <Group>外观</Group>
          <Row
            label="主题"
            desc="深色是默认主题；「跟随系统」随系统明暗自动切换。"
            keywords="浅色 深色 dark light"
          >
            <span className="settings-segmented" role="tablist" aria-label="主题">
              {(
                [
                  ["light", "浅色"],
                  ["dark", "深色"],
                  ["system", "跟随系统"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={settings.theme === value}
                  className={`settings-segment${settings.theme === value ? " is-on" : ""}`}
                  onClick={() => saveWithFlash({ theme: value })}
                >
                  {label}
                </button>
              ))}
            </span>
          </Row>
          <Row
            label="Markdown 渲染风格"
            desc="正文渲染观感：默认 / Blue Topaz 风。"
            tip="Blue Topaz 风仿照 Obsidian 社区主题 Blue Topaz 的正文观感：彩色标题层级、蓝色标题下划线、着色表头与加重的 callout / 引用块。只影响渲染样式，不改任何文件内容；与「自定义样式」叠加生效（自定义的优先级更高）。"
          >
            <SettingsSelect
              ariaLabel="Markdown 渲染风格"
              value={settings.renderStyle}
              options={[
                { value: "default", label: "默认" },
                { value: "blueTopaz", label: "Blue Topaz 风" },
              ]}
              onChange={(value) => saveWithFlash({ renderStyle: value })}
            />
          </Row>
          <Row
            label="显示行号数字"
            desc="打开后编辑区左缘显示行号，与当前行高亮联动。默认关闭（笔记不是代码）。"
          >
            <input
              type="checkbox"
              checked={settings.showLineNumbers}
              onChange={(event) => saveWithFlash({ showLineNumbers: event.target.checked })}
            />
          </Row>
          {/* 0.33.0 批C：移动端字号缩放（阅读/编辑分离配套）。仅手机端渲染——
              桌面 --qn-edit-scale 恒缺省 1，本行不出现 */}
          {mobilePick && (
            <Row
              label="字体大小"
              desc="编辑器正文与标题整体缩放，仅手机端生效（85%～130%）。"
              keywords="字号 缩放 正文大小"
            >
              <span className="settings-slider">
                <DeferredSlider
                  min={0.85}
                  max={1.3}
                  step={0.05}
                  value={settings.mobileFontScale || 1}
                  onCommit={(value) => saveWithFlash({ mobileFontScale: value })}
                />
                <span className="settings-slider-value">{Math.round((settings.mobileFontScale || 1) * 100)}%</span>
              </span>
            </Row>
          )}

          {/* 0.33.1：globalOnly 下隐藏按仓库的区块（全局背景每仓库一份）与
              按仓库的行（云端仓库名、同步动作操作当前仓库） */}
          {!globalOnly && (
          <>
          <Group>全局背景（每仓库一份，存本机）</Group>
          {!vault && <p className="settings-hint">打开仓库后才能选择与预览背景图片（图片来自仓库内部）。</p>}
          {bgNotice && <p className="settings-hint">{bgNotice}</p>}
          <Row
            label="启用背景图片"
            desc="把仓库里的一张图垫在界面最底层营造氛围。"
            tip="开启后顶栏、侧栏与编辑器卡片会变为半透明让背景透出。支持静态图片；刻意不支持视频动态壁纸（常驻解码是内存杀手，与「轻量」目标相反）。背景参数按仓库各存一份（存本机，不进仓库）。"
            keywords="背景 壁纸 图片 不透明度 模糊"
          >
            <input
              type="checkbox"
              checked={bg.bgEnabled}
              disabled={!vault}
              onChange={(event) => saveBg({ bgEnabled: event.target.checked })}
            />
          </Row>
          <Row
            label="背景图片"
            desc="从当前仓库的图片里选；想用新图先拷进仓库附件目录。"
            keywords="背景 壁纸"
          >
            <SettingsSelect
              ariaLabel="背景图片"
              value={bg.bgImagePath}
              disabled={!vault}
              options={[
                { value: "", label: "（无背景图）" },
                ...(bg.bgImagePath && !imagePaths.includes(bg.bgImagePath)
                  ? [{ value: bg.bgImagePath, label: `${bg.bgImagePath}（文件不在仓库里）` }]
                  : []),
                ...imagePaths.map((path) => ({ value: path, label: path })),
              ]}
              onChange={(value) =>
                saveBg({
                  bgImagePath: value,
                  // 选了图顺手启用；选回「无」就一并关掉，避免开着背景却没图的悬空状态
                  bgEnabled: value ? true : false,
                })
              }
            />
          </Row>
          {isMobile() && (
            <Row
              label="从相册选择壁纸"
              desc="调系统相册选一张图，自动拷入当前仓库的附件目录并设为背景。"
              tip="应用暂不支持在库内直接添加图片，这里从系统相册选取：选中的原图会拷贝到 仓库/attachments/background.<扩展名>，随后自动设为背景图片（0.34.6 用户反馈）。"
              keywords="相册 壁纸 背景 图片 添加"
            >
              <button
                type="button"
                className="btn"
                disabled={!vault || !bgBridgeReady || bgPicking}
                onClick={() => {
                  if (!vault) return;
                  setBgPicking(true);
                  const bridge = (window as unknown as Record<string, unknown>).qnAndroid as
                    | { pickBackgroundImage?: (dir: string) => void }
                    | undefined;
                  if (!bridge?.pickBackgroundImage) {
                    setBgPicking(false);
                    return;
                  }
                  bgPickTimer.current = window.setTimeout(() => {
                    setBgPicking(false);
                  }, 120000);
                  bridge.pickBackgroundImage(vault.replace(/[\\/]+$/, ""));
                }}
              >
                {bgPicking ? "等待相册…" : "从相册选择"}
              </button>
            </Row>
          )}
          {/* 壁纸轮换（0.32 用户需求）：目录里的图定时换，随机或按文件名顺序。
              开启后背景图来自该目录（绝对路径），上面的「背景图片」选择暂时让位；
              关掉轮换自动落回仓库内选的图。 */}
          <Row
            label="壁纸轮换"
            desc="从选定的目录定时换背景图，可随机也可按文件名顺序。"
            tip="目录可以是电脑上的任意文件夹（不必在仓库里）。开启后背景图由轮换接管；界面浓度、模糊等参数照常生效。"
            keywords="背景 壁纸 轮换 换图 随机 顺序"
          >
            <input
              type="checkbox"
              checked={bg.bgRotateEnabled}
              disabled={!vault || !bg.bgRotateDir}
              onChange={(event) => saveBg({ bgRotateEnabled: event.target.checked })}
            />
          </Row>
          <Row
            label="壁纸目录"
            desc={bg.bgRotateDir ? bg.bgRotateDir : "选择一个放壁纸图片的文件夹（png/jpg/webp/gif/bmp）。"}
            keywords="背景 壁纸 目录 文件夹"
          >
            <span className="settings-inline">
              <button
                type="button"
                className="btn"
                disabled={!vault}
                onClick={async () => {
                  // 0.34.6 用户反馈「点击选择目录没有反应」：安卓 plugin-dialog
                  // 未实现目录选择（Kotlin 侧 TODO）——手机走应用内目录浏览器
                  if (isMobile()) {
                    // 0.36.1 用户反馈「选择壁纸目录时默认应该定位到当前仓库根目录」：
                    // 起点从写死的存储根换成当前仓库根（按钮在 !vault 时本就禁用，
                    // 兜底回存储根防万一）
                    void openDirAt(vault || "/storage/emulated/0", "wallpaper");
                    return;
                  }
                  const picked = await pickDirectory("选择壁纸图片目录");
                  if (!picked) return;
                  // 换目录后清掉当前图：轮换立即从头选一张新目录里的图
                  saveBg({ bgRotateDir: picked, bgImageAbsPath: "" });
                }}
              >
                选择目录…
              </button>
              {bg.bgRotateDir && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => saveBg({ bgRotateDir: "", bgRotateEnabled: false, bgImageAbsPath: "" })}
                >
                  清除
                </button>
              )}
            </span>
          </Row>
          <Row label="轮换间隔" desc="每隔多少分钟换一张（1–1440）。" keywords="背景 轮换 间隔 时间 分钟">
            <input
              type="number"
              min={1}
              max={1440}
              step={1}
              value={bg.bgRotateMinutes}
              disabled={!vault || !bg.bgRotateDir}
              onChange={(event) => saveBg({ bgRotateMinutes: Number(event.target.value) || 30 })}
              onBlur={(event) => {
                const raw = Number(event.target.value);
                if (raw < 1 || raw > 1440 || !Number.isFinite(raw)) saveBg({ bgRotateMinutes: 30 });
              }}
              style={{ width: "72px" }}
            />
            <span style={{ marginLeft: 6, color: "var(--text-faint)" }}>分钟</span>
          </Row>
          <Row label="轮换方式" desc="随机挑一张（不与当前重复）或按文件名顺序下一张。" keywords="背景 轮换 随机 顺序">
            <SettingsSelect
              ariaLabel="轮换方式"
              value={bg.bgRotateMode}
              disabled={!vault || !bg.bgRotateDir}
              options={[
                { value: "random", label: "随机" },
                { value: "sequential", label: "按文件名顺序" },
              ]}
              onChange={(value) => saveBg({ bgRotateMode: value })}
            />
          </Row>
          {/* 背景预览：按当前参数实时渲染（0.26 规范五），开仓库且有图时出现。
              0.28 修：棋盘格此前是 z-index:-1 的 ::before，父级一加 filter 形成
              层叠上下文后，负层级子元素反而画在父级背景图之上，整块预览只剩
              棋盘格（用户反馈"预览失效"）。现在棋盘格是容器底色、图片是独立
              子层，层级写死不靠负 z-index。 */}
          {vault && (bg.bgRotateEnabled ? bg.bgImageAbsPath : bg.bgImagePath) && (
            <div className="settings-block bg-preview-block" data-keywords="背景 预览">
              <div className="bg-preview">
                {/* 0.38.8 用户反馈「预览显示的范围和实际背景展示的范围不一致」：
                    预览盒固定 9/16，真实背景层是全屏——宽高比不同 cover 的裁剪
                    区域就不同。改为按**真实视口宽高比**等比缩小的「迷你屏幕」，
                    背景参数原样映射，所见即所得；两侧棋盘格是舞台底 */}
                <div
                  className={`bg-preview-screen${bg.bgFit === "custom" ? " is-editing" : ""}`}
                  style={{ aspectRatio: `${window.innerWidth} / ${window.innerHeight}` }}
                  onClick={() => {
                    // 0.38.8 用户反馈「自定义裁剪应该点击后编辑图片，参考系统
                    // 壁纸的取景框」：点击预览 → 全屏取景编辑器（取景框=屏幕，
                    // 图在框下拖动/捏合，框里所见即最终壁纸）
                    if (bg.bgFit !== "custom") return;
                    const draft = { posX: bg.bgPosX, posY: bg.bgPosY, scale: bg.bgScale };
                    cropStaged.current = { ...draft };
                    setCropDraft(draft);
                  }}
                >
                  <div
                    className="bg-preview-img"
                    style={{
                      // 轮换开着预览轮换当前图（绝对路径），否则仓库内选图——与
                      // background.ts 的取图优先级同口径
                      backgroundImage: `url("${assetSrc(
                        bg.bgRotateEnabled && bg.bgImageAbsPath
                          ? bg.bgImageAbsPath.trim()
                          : `${vault.replace(/[\\/]+$/, "")}/${bg.bgImagePath.trim().replace(/\\/g, "/")}`,
                      )}")`,
                      // custom（自定义裁剪）与 contain 同为完整显示基底（缩放/
                      // 位置滑杆自由裁）——与 background.ts 渲染口径一致
                      backgroundSize: bg.bgFit === "cover" ? "cover" : "contain",
                      backgroundPosition: `${bg.bgPosX}% ${bg.bgPosY}%`,
                      opacity: bg.bgOpacity,
                      // 与 background.ts 同口径（含 0.28 的锐化）
                      filter: bgFilterCss(bg),
                      transform: bg.bgScale !== 100 ? `scale(${bg.bgScale / 100})` : undefined,
                      transformOrigin: `${bg.bgPosX}% ${bg.bgPosY}%`,
                    }}
                  />
                  {/* 0.38.9 用户反馈「预览与实际背景可见度不一致」：真实背景上盖着
                      界面表面层（编辑区面纱，移动端基准 94%），实际可见度被压低——
                      预览此前显示原始图。叠同款面纱（随界面浓度滑杆联动）才是
                      用户真正看到的样子。 */}
                  <div
                    className="bg-preview-veil"
                    style={{
                      background: "var(--surface)",
                      opacity: Math.min(100, (isMobile() ? 94 : 80) * Math.min(1.25, Math.max(0, (bg.bgSurface ?? 80) / 80))) / 100,
                    }}
                  />
                </div>
                <span className="bg-preview-hint">背景预览（实际观感以界面为准）</span>
              </div>
            </div>
          )}
          {/* 0.38.8 用户反馈「先有取景框，图在框下放大缩小/上下左右移动，
              取到框里的就行」：全屏取景编辑器——取景框=屏幕本身 */}
          {cropDraft && vault && (
            <div className="bg-crop-editor">
              <div
                ref={cropStageRef}
                className="bg-crop-stage"
                onTouchStart={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  const st = cropStaged.current ?? { posX: cropDraft.posX, posY: cropDraft.posY, scale: cropDraft.scale };
                  cropStaged.current = st;
                  if (event.touches.length === 1) {
                    const t = event.touches[0];
                    cropGesture.current = { dist: 0, scale: st.scale, lastX: t.clientX, lastY: t.clientY, boxW: Math.max(1, box.width), boxH: Math.max(1, box.height) };
                  } else if (event.touches.length === 2) {
                    const [a, b] = [event.touches[0], event.touches[1]];
                    cropGesture.current = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale: st.scale, lastX: 0, lastY: 0, boxW: Math.max(1, box.width), boxH: Math.max(1, box.height) };
                  }
                }}
                onTouchMove={(event) => {
                  const g = cropGesture.current;
                  const st = cropStaged.current;
                  if (!g || !st) return;
                  event.preventDefault();
                  if (event.touches.length === 1 && g.dist === 0) {
                    const t = event.touches[0];
                    // 拖图方向与焦点相反：往右拖=看更左边的内容
                    st.posX = Math.min(100, Math.max(0, st.posX - ((t.clientX - g.lastX) / g.boxW) * 100));
                    st.posY = Math.min(100, Math.max(0, st.posY - ((t.clientY - g.lastY) / g.boxH) * 100));
                    g.lastX = t.clientX;
                    g.lastY = t.clientY;
                    bgCropApply();
                    return;
                  }
                  if (event.touches.length === 2) {
                    const [a, b] = [event.touches[0], event.touches[1]];
                    const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                    if (g.dist > 0 && dist > 0) {
                      // 缩放下限 100：再小真实背景层就缩出屏幕（四周露底色）
                      st.scale = Math.min(200, Math.max(100, Math.round((g.scale * dist) / g.dist)));
                      bgCropApply();
                    }
                    g.dist = dist;
                  }
                }}
                onTouchEnd={(event) => {
                  if (event.touches.length === 0) {
                    cropGesture.current = null;
                    // 松手才同步 state（确定按钮读它）；手势期间零重渲不抖
                    const st = cropStaged.current;
                    if (st) setCropDraft({ ...st });
                  }
                }}
              >
                <div
                  ref={bgCropImgRef}
                  className="bg-crop-img"
                  style={{
                    backgroundImage: `url("${assetSrc(
                      bg.bgRotateEnabled && bg.bgImageAbsPath
                        ? bg.bgImageAbsPath.trim()
                        : `${vault.replace(/[\\/]+$/, "")}/${bg.bgImagePath.trim().replace(/\\/g, "/")}`,
                    )}")`,
                    // 与真实层同基底：cover 走 cover（否则编辑器看到的是
                    // contain 裁剪、确定后却是 cover——所见非所得）
                    backgroundSize: bg.bgFit === "cover" ? "cover" : "contain",
                    backgroundPosition: `${cropDraft.posX}% ${cropDraft.posY}%`,
                    filter: bgFilterCss(bg),
                    transform: cropDraft.scale !== 100 ? `scale(${cropDraft.scale / 100})` : undefined,
                    transformOrigin: `${cropDraft.posX}% ${cropDraft.posY}%`,
                  }}
                />
              </div>
              <div className="bg-crop-hint">取景框=屏幕 · 拖动平移 · 双指缩放</div>
              <div className="bg-crop-actions">
                <button
                  type="button"
                  className="bg-crop-btn"
                  onClick={() => setCropDraft(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="bg-crop-btn is-done"
                  onClick={() => {
                    saveBg({ bgPosX: Math.round(cropDraft.posX), bgPosY: Math.round(cropDraft.posY), bgScale: cropDraft.scale });
                    setCropDraft(null);
                  }}
                >
                  确定
                </button>
              </div>
            </div>
          )}
          <Row label="适配方式" desc="铺满裁剪（cover）/ 完整显示（contain）/ 自定义裁剪（点预览图进全屏取景框，拖动/捏合取景）。" keywords="背景 适配 裁剪">
            <SettingsSelect
              ariaLabel="适配方式"
              value={bg.bgFit}
              disabled={!vault}
              options={[
                { value: "cover", label: "铺满裁剪（cover）" },
                { value: "contain", label: "完整显示（contain）" },
                { value: "custom", label: "自定义裁剪（custom）" },
              ]}
              onChange={(value) => saveBg({ bgFit: value as BgSettings["bgFit"] })}
            />
          </Row>
          {/* 0.38.7 用户反馈「背景调节添加重置和保存选项」：重置=调参类背景字段
              全部回默认（图片/开关/轮换不动）；保存=当前值立即落盘（滑杆本就
              自动保存，这里是给确认动作+保存闪光反馈） */}
          <Row label="重置 / 保存" desc="重置：下方调节参数全部恢复默认；保存：立即落盘当前设置。" keywords="背景 重置 保存 默认">
            <span className="settings-inline bg-reset-row">
              <button
                type="button"
                className="settings-btn"
                disabled={!vault}
                onClick={() =>
                  saveBg({
                    bgFit: DEFAULTS.bgFit,
                    bgOpacity: DEFAULTS.bgOpacity,
                    bgBlur: DEFAULTS.bgBlur,
                    bgSharpen: DEFAULTS.bgSharpen,
                    bgBrightness: DEFAULTS.bgBrightness,
                    bgContrast: DEFAULTS.bgContrast,
                    bgPosX: DEFAULTS.bgPosX,
                    bgPosY: DEFAULTS.bgPosY,
                    bgScale: DEFAULTS.bgScale,
                    bgSurface: DEFAULTS.bgSurface,
                  })
                }
              >
                重置
              </button>
              <button
                type="button"
                className="settings-btn is-primary"
                disabled={!vault}
                onClick={() => saveBg({})}
              >
                保存
              </button>
            </span>
          </Row>
          <Row label="不透明度" desc="背景图整体的可见程度。" keywords="背景 淡 透明">
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={100} step={5}
                value={Math.round(bg.bgOpacity * 100)}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgOpacity: value / 100 })}
              />
              <span className="settings-slider-value">{Math.round(bg.bgOpacity * 100)}%</span>
            </span>
          </Row>
          <Row label="模糊" desc="背景图的高斯模糊半径。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={30} step={1}
                value={bg.bgBlur}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgBlur: value })}
              />
              <span className="settings-slider-value">{bg.bgBlur}px</span>
            </span>
          </Row>
          <Row
            label="清晰度"
            desc="锐化边缘，抵消低分辨率图片放大后的发虚。"
            keywords="背景 清晰 锐化"
            tip="背景图被 cover 放大到窗口尺寸后，浏览器插值会让边缘发软。这里用 3×3 卷积做锐化（不是单纯提对比度）；滑杆越大边缘越硬，拉满会有轻微白边。若整体仍觉得雾蒙蒙，多半是被界面浓度盖住了——把下面的「界面浓度」调低更直接。"
          >
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={100} step={5}
                value={bg.bgSharpen}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgSharpen: value })}
              />
              <span className="settings-slider-value">{bg.bgSharpen}%</span>
            </span>
          </Row>
          <Row label="亮度" desc="背景图的明暗。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={30} max={150} step={5}
                value={bg.bgBrightness}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgBrightness: value })}
              />
              <span className="settings-slider-value">{bg.bgBrightness}%</span>
            </span>
          </Row>
          <Row label="对比度" desc="背景图的浓淡对比。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={30} max={150} step={5}
                value={bg.bgContrast}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgContrast: value })}
              />
              <span className="settings-slider-value">{bg.bgContrast}%</span>
            </span>
          </Row>
          <Row label="水平位置" desc="图片的横向焦点。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={100} step={5}
                value={bg.bgPosX}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgPosX: value })}
              />
              <span className="settings-slider-value">{bg.bgPosX}%</span>
            </span>
          </Row>
          <Row label="垂直位置" desc="图片的纵向焦点。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={100} step={5}
                value={bg.bgPosY}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgPosY: value })}
              />
              <span className="settings-slider-value">{bg.bgPosY}%</span>
            </span>
          </Row>
          <Row label="缩放" desc="在适配基础上再放大/缩小。" keywords="背景">
            <span className="settings-slider">
              <DeferredSlider
                min={50} max={200} step={5}
                value={bg.bgScale}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgScale: value })}
              />
              <span className="settings-slider-value">{bg.bgScale}%</span>
            </span>
          </Row>
          <Row
            label="界面浓度"
            desc="顶栏/侧栏/编辑器表面底色的浓度，调低背景更透出来。"
            keywords="背景 淡 透明 遮罩 看不见"
            tip="背景图上盖着一层半透明的界面底色保证正文可读——「不透明度」拉满背景还是淡，就是被它盖住了（0.29 用户反馈）。80 是默认观感；调低各表面更透、背景更明显，正文可读性随之下降，按自己眼睛的舒适度取值。"
          >
            <span className="settings-slider">
              <DeferredSlider
                min={0} max={100} step={5}
                value={bg.bgSurface ?? 80}
                disabled={!vault}
                onCommit={(value) => saveBg({ bgSurface: value })}
              />
              <span className="settings-slider-value">{bg.bgSurface ?? 80}%</span>
            </span>
          </Row>
          </>
          )}
          <Group>自定义样式</Group>
          <div className="settings-block">
            <textarea
              className="custom-css-input"
              rows={6}
              spellCheck={false}
              value={customCssDraft}
              placeholder={"/* 覆盖 Markdown 渲染样式，例如： */\n.cm-lp-heading { font-weight: 500; }\n.cm-lp-table { font-size: 12px; }"}
              onChange={(event) => onCustomCssChange(event.target.value)}
            />
            <p className="settings-hint">
              即时注入并保存在本机（不进仓库），微调 Markdown 渲染。常用选择器：
              <code>.cm-content</code> 正文、<code>.cm-lp-heading</code> 标题、
              <code>.cm-lp-table</code> 表格、<code>.cm-lp-mermaid</code> 图。清空即恢复默认。
            </p>
          </div>
        </section>

        {/* 0.33.1：globalOnly（主页入口）下整个分区隐藏——日记目录/模板/提醒
            全是按仓库的设置 */}
        {!globalOnly && (
        <section className="settings-sec" data-sec="daily" style={{ display: searching || active === "daily" ? undefined : "none" }}>
          <Group>附件</Group>
          <Row
            label="附件保存目录"
            desc="粘贴图片/文件的保存目录（仓库内相对路径，留空即仓库根）。"
            tip="存在库内配置里（键名与插件相同：pastedImageFolder），两边换用不用设两次；同步开启后多台设备自动一致。改这里会写入库内文件。"
          >
            <input
              type="text"
              value={daily.settings.pastedImageFolder}
              placeholder="attachments（留空即仓库根目录）"
              onChange={(event) => daily.updateSettings({ pastedImageFolder: event.target.value })}
            />
          </Row>

          <Group>日记</Group>
          <Row label="日记目录" desc="日记按日期落在这个目录（仓库内相对路径）。">
            <input
              type="text"
              value={daily.settings.folder}
              placeholder="日记（留空即仓库根目录）"
              onChange={(event) => daily.updateSettings({ folder: event.target.value })}
            />
          </Row>
          {/* 0.39.46 用户需求「添加一个设置，用来设置周记的存放位置，日历栏或者
              用快捷键创建的周记文件自动存放到那个目录中」 */}
          <Row
            label="周记目录"
            desc="周记（2026-Wxx 周记.md）落在这个目录；留空 = 与日记同目录。"
            keywords="周记 目录 weekly review folder"
          >
            <input
              type="text"
              value={daily.settings.weeklyFolder}
              placeholder="留空 = 与日记同目录"
              onChange={(event) => daily.updateSettings({ weeklyFolder: event.target.value })}
            />
          </Row>
          <Row
            label="日期格式"
            desc="moment 语法，同时决定日记文件名与待办分桶。"
            tip="与插件同一套 moment 语法。模板支持 {{title}}、{{date}}、{{date:格式}}、{{week}}、{{time}}；未知占位符原样保留。日记与模板相关配置与插件共用一份，改动会写到库内文件。"
          >
            <input
              type="text"
              value={daily.settings.dateFormat}
              placeholder="YYYY-MM-DD"
              onChange={(event) => daily.updateSettings({ dateFormat: event.target.value })}
            />
          </Row>
          <Row label="启用日记模板" desc="新建日记时按模板初始化内容。">
            <input
              type="checkbox"
              checked={daily.settings.dailyTemplateEnabled}
              onChange={(event) =>
                daily.updateSettings({ dailyTemplateEnabled: event.target.checked })
              }
            />
          </Row>
          <Row label="日记模板文件" desc="模板路径（仓库内相对路径）。">
            <input
              type="text"
              value={daily.settings.dailyTemplatePath}
              placeholder="模板/日记模板.md"
              onChange={(event) => daily.updateSettings({ dailyTemplatePath: event.target.value })}
            />
          </Row>
          <Row label="启用周记模板" desc="新建周记时按模板初始化内容。">
            <input
              type="checkbox"
              checked={daily.settings.weeklyTemplateEnabled}
              onChange={(event) =>
                daily.updateSettings({ weeklyTemplateEnabled: event.target.checked })
              }
            />
          </Row>
          <Row label="周记模板文件" desc="模板路径（仓库内相对路径）。">
            <input
              type="text"
              value={daily.settings.weeklyTemplatePath}
              placeholder="模板/周记模板.md"
              onChange={(event) => daily.updateSettings({ weeklyTemplatePath: event.target.value })}
            />
          </Row>

          <Group>提醒</Group>
          <Row label="每天提醒添加待办" desc="到点用系统通知提醒记当日待办。">
            <input
              type="checkbox"
              checked={daily.settings.todoReminderEnabled}
              onChange={(event) =>
                daily.updateSettings({ todoReminderEnabled: event.target.checked })
              }
            />
          </Row>
          <Row label="提醒时间" desc="每日提醒的触发时刻（HH:mm）。">
            <input
              type="text"
              value={daily.settings.todoReminderTime}
              placeholder="08:00"
              onChange={(event) => daily.updateSettings({ todoReminderTime: event.target.value })}
            />
          </Row>
          <Row label="到点检查未完成待办" desc="只在当日确有未完成待办时触发。">
            <input
              type="checkbox"
              checked={daily.settings.checkReminderEnabled}
              onChange={(event) =>
                daily.updateSettings({ checkReminderEnabled: event.target.checked })
              }
            />
          </Row>
          <Row
            label="检查时间"
            desc="检查未完成待办的触发时刻（HH:mm）。"
            tip="两条提醒都以系统通知 + 界面提示的形式出现。启用时如果当天时间点已过，当天不再补提醒（从次日生效）。"
          >
            <input
              type="text"
              value={daily.settings.checkReminderTime}
              placeholder="21:00"
              onChange={(event) => daily.updateSettings({ checkReminderTime: event.target.value })}
            />
          </Row>

          <Group>天气</Group>
          <Row
            label="新建日记时写入天气"
            desc="以引用行（> ☀️ 晴 25°C）插在 frontmatter 之后。"
            tip="数据来自 Open-Meteo（免费、无需 API key）。新建日记时抓取一次；抓取失败会静默跳过，绝不阻塞日记创建。"
          >
            <input
              type="checkbox"
              checked={daily.settings.weatherEnabled}
              onChange={(event) => daily.updateSettings({ weatherEnabled: event.target.checked })}
            />
          </Row>
          <Row label="城市" desc="天气查询的城市名。">
            <input
              type="text"
              value={daily.settings.weatherCity}
              placeholder="北京"
              onChange={(event) => daily.updateSettings({ weatherCity: event.target.value })}
            />
          </Row>
          <p className="settings-hint">
            附件、日记与提醒配置写入库内 {DAILY_CONFIG_FILE}，与 Obsidian 插件共用。
          </p>
        </section>
        )}

        <section className="settings-sec" data-sec="sync" style={{ display: searching || active === "sync" ? undefined : "none" }}>
          <Group>云同步（本机设置，不会写进仓库）</Group>
          <Row label="启用自动同步" desc="与 Obsidian 插件共用同一个云端仓库。">
            <input
              type="checkbox"
              checked={sync.config.enabled}
              onChange={(event) => sync.updateConfig({ enabled: event.target.checked })}
            />
          </Row>
          <Row label="服务端地址" desc="自建同步服务的地址（http(s)://host:port）。">
            <input
              type="text"
              value={sync.config.serverUrl}
              placeholder="http://your-server:8080"
              onChange={(event) => sync.updateConfig({ serverUrl: event.target.value })}
            />
          </Row>
          <Row label="账号" desc="登录同步服务的账号。">
            <input
              type="text"
              value={sync.config.username}
              autoComplete="off"
              onChange={(event) => sync.updateConfig({ username: event.target.value })}
            />
          </Row>
          <Row label="密码" desc="登录同步服务的密码（只存本机）。">
            <input
              type="password"
              value={sync.config.password}
              autoComplete="off"
              onChange={(event) => sync.updateConfig({ password: event.target.value })}
            />
          </Row>
          <Row label="推送范围" desc="仅日记目录或整个仓库。">
            <SettingsSelect
              ariaLabel="推送范围"
              value={sync.config.scope}
              options={[
                { value: "folder", label: "仅日记目录" },
                { value: "vault", label: "整个仓库" },
              ]}
              onChange={(value) => sync.updateConfig({ scope: value })}
            />
          </Row>
          {/* 0.33.1：globalOnly 下隐藏——云端仓库名是按仓库的字段、同步动作
              操作当前仓库（主页视角没有当前仓库） */}
          {!globalOnly && (
          <>
          <Row
            label="云端仓库名"
            desc="留空即用仓库文件夹名。"
            tip="仓库名要与插件所在库的名字一致，否则会同步到另一个云端仓库（表现为「同步成功但数据没过来」）。正文（.md）按范围同步，范围内其余文件（任意类型）也会全量同步；本地缺的被引用文件会从云端按名补下。服务端地址、账号与密码只存在本机，不会写进仓库。"
          >
            <input
              type="text"
              value={sync.config.vaultName}
              placeholder={`留空即用仓库文件夹名：${sync.vaultName}`}
              onChange={(event) => sync.updateConfig({ vaultName: event.target.value })}
            />
          </Row>
          <SyncActions sync={sync} />
          {/* 0.40.24/0.40.28 仓库加密访问：本地磁盘 + 云端同步都加密，按仓库开启 */}
          <Group>仓库加密访问（本地 + 云端加密）</Group>
          {!sync.encrypted ? (
            <>
              <p className="settings-hint">
                开启后本仓库的本地文件（笔记与附件）都会加密存储——只有解锁后在软件内能看到内容，其他软件直接打开是密文；有云同步时同步到云端的内容同样端到端加密，服务器与网页端都看不到明文。开启时会生成一串离线恢复密钥（只显示一次，请务必保存）。文件名不加密。
              </p>
              <Row label="仓库密码" desc="至少 6 位。忘记密码时通过恢复邮箱验证重置。">
                <input
                  type="password"
                  className="vault-enc-pass"
                  autoComplete="new-password"
                  value={encPass}
                  onChange={(event) => setEncPass(event.target.value)}
                />
              </Row>
              <Row label="确认密码" desc="再输入一次仓库密码。">
                <input
                  type="password"
                  className="vault-enc-pass2"
                  autoComplete="new-password"
                  value={encPass2}
                  onChange={(event) => setEncPass2(event.target.value)}
                />
              </Row>
              <Row
                label="自动锁定（分钟）"
                desc="在加密仓库里无操作超过该时长自动锁定（清掉内存里的密钥）；0 = 关闭（系统锁屏/休眠仍会锁定）。"
              >
                <input
                  type="number"
                  min={0}
                  max={1440}
                  className="vault-enc-timeout"
                  value={settings.vaultLockTimeoutMin}
                  onChange={(event) =>
                    applySettings({ vaultLockTimeoutMin: Number(event.target.value) || 0 })
                  }
                />
              </Row>
              <Row
                label="开启加密访问"
                desc="会把本地全部文件加密存储，并把内容加密重新上传覆盖云端（首次需要一点时间）；同时生成离线恢复密钥。"
              >
                <span className="settings-inline vault-enc-inline">
                  <button
                    type="button"
                    className="btn vault-enc-enable"
                    disabled={encBusy}
                    onClick={() => void encEnable()}
                  >
                    {encBusy ? "加密中…" : "开启加密访问"}
                  </button>
                </span>
              </Row>
              {encMsg && (
                <p className={`settings-hint vault-enc-msg${encMsg.ok ? "" : " is-error"}`}>
                  {encMsg.text}
                </p>
              )}
            </>
          ) : (
            <>
              <p className="settings-hint vault-enc-on">
                当前仓库已开启加密访问{sync.locked ? "（已锁定，解锁后恢复同步）" : ""}。本地文件与云端同步内容均为密文：本地文件只有解锁后在软件内可见，其他软件直接打开是密文；网页端不支持查看。
              </p>
              <Row
                label="自动锁定（分钟）"
                desc="在加密仓库里无操作超过该时长自动锁定（清掉内存里的密钥）；0 = 关闭（系统锁屏/休眠仍会锁定）。"
              >
                <input
                  type="number"
                  min={0}
                  max={1440}
                  className="vault-enc-timeout"
                  value={settings.vaultLockTimeoutMin}
                  onChange={(event) =>
                    applySettings({ vaultLockTimeoutMin: Number(event.target.value) || 0 })
                  }
                />
              </Row>
              <Row label="修改仓库密码" desc="校验当前密码后重新包裹密钥（云端密文无需重传）。">
                <span className="settings-inline vault-enc-inline">
                  <input
                    type="password"
                    className="vault-enc-old-pass"
                    placeholder="当前密码"
                    autoComplete="off"
                    value={encOldPass}
                    onChange={(event) => setEncOldPass(event.target.value)}
                  />
                  <input
                    type="password"
                    className="vault-enc-new-pass"
                    placeholder="新密码（至少 6 位）"
                    autoComplete="new-password"
                    value={encNewPass}
                    onChange={(event) => setEncNewPass(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn vault-enc-change"
                    disabled={encBusy}
                    onClick={() => void encChange()}
                  >
                    修改密码
                  </button>
                </span>
              </Row>
              {encMsg && (
                <p className={`settings-hint vault-enc-msg${encMsg.ok ? "" : " is-error"}`}>
                  {encMsg.text}
                </p>
              )}
              {encRecoveryKey && (
                <div className="vault-recoverykey-panel">
                  <p className="settings-hint">
                    请立刻抄写或下载保存以下离线恢复密钥（只显示这一次）。忘记仓库密码且收不到邮箱验证码时，在锁屏点「使用恢复密钥」输入它重设密码。
                  </p>
                  <code className="vault-recoverykey-code">{encRecoveryKey}</code>
                  <span className="settings-inline vault-enc-inline">
                    <button
                      type="button"
                      className="btn vault-recoverykey-copy"
                      onClick={() => void encCopyRecoveryKey()}
                    >
                      复制
                    </button>
                    <button
                      type="button"
                      className="btn vault-recoverykey-download"
                      onClick={encDownloadRecoveryKey}
                    >
                      下载为 txt
                    </button>
                    <button
                      type="button"
                      className="btn vault-recoverykey-dismiss"
                      onClick={() => setEncRecoveryKey(null)}
                    >
                      我已保存，关闭
                    </button>
                  </span>
                </div>
              )}
              <Row
                label="离线恢复密钥"
                desc={
                  sync.recoveryKeyBlob
                    ? "已生成。忘记仓库密码且收不到邮箱验证码时，用离线保存的恢复密钥重置密码（无需联网）。"
                    : "尚未生成。可在此生成一串恢复密钥（需输入当前密码），请离线保存。"
                }
              >
                <span className="settings-inline vault-enc-inline">
                  <input
                    type="password"
                    className="vault-enc-recovery-pass"
                    placeholder="当前密码"
                    autoComplete="off"
                    value={encRecoveryPass}
                    onChange={(event) => setEncRecoveryPass(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn vault-enc-recovery-gen"
                    disabled={encRecoveryBusy}
                    onClick={() => void encRegenerateRecoveryKey()}
                  >
                    {encRecoveryBusy
                      ? "生成中…"
                      : sync.recoveryKeyBlob
                        ? "重新生成恢复密钥"
                        : "生成恢复密钥"}
                  </button>
                </span>
              </Row>
              {encRecoveryMsg && (
                <p className={`settings-hint vault-enc-msg${encRecoveryMsg.ok ? "" : " is-error"}`}>
                  {encRecoveryMsg.text}
                </p>
              )}
              <Row
                label="恢复邮箱"
                desc="绑定并验证后，忘记仓库密码可通过邮箱验证码重置（服务端托管恢复）。"
              >
                <span className="settings-inline vault-enc-inline">
                  <input
                    type="email"
                    className="vault-enc-email"
                    placeholder="恢复邮箱地址"
                    autoComplete="off"
                    value={encEmail}
                    onChange={(event) => setEncEmail(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn vault-enc-send-code"
                    disabled={encEmailBusy}
                    onClick={() => void encSendEmailCode()}
                  >
                    {encEmailBusy ? "发送中…" : "发送验证码"}
                  </button>
                </span>
              </Row>
              <Row label="邮箱验证码" desc="填写邮箱收到的 6 位验证码后点「绑定邮箱」。">
                <span className="settings-inline vault-enc-inline">
                  <input
                    type="text"
                    inputMode="numeric"
                    className="vault-enc-email-code"
                    placeholder="6 位验证码"
                    autoComplete="off"
                    value={encEmailCode}
                    onChange={(event) => setEncEmailCode(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn vault-enc-bind-email"
                    disabled={encEmailBusy}
                    onClick={() => void encVerifyEmailCode()}
                  >
                    绑定邮箱
                  </button>
                </span>
              </Row>
              {encEmailMsg && (
                <p className={`settings-hint vault-enc-msg${encEmailMsg.ok ? "" : " is-error"}`}>
                  {encEmailMsg.text}
                </p>
              )}
              <Row
                label="关闭加密访问"
                desc="需要当前仓库密码；关闭后本地文件会解密恢复为明文，并按明文重新上传覆盖云端。"
              >
                <span className="settings-inline vault-enc-inline">
                  <input
                    type="password"
                    className="vault-enc-disable-pass"
                    placeholder="当前密码"
                    autoComplete="off"
                    value={encDisablePass}
                    onChange={(event) => setEncDisablePass(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn vault-enc-disable"
                    disabled={encBusy}
                    onClick={() => void encDisable()}
                  >
                    关闭加密
                  </button>
                </span>
              </Row>
            </>
          )}
          </>
          )}
          {/* M9 门户：票据免登录打开网页端。不放进 globalOnly 分支——票据只依赖
              账号配置，与当前仓库无关 */}
          <Row
            label="云端网页端"
            desc={portalMsg ?? "在系统浏览器打开，用当前账号自动登录。"}
          >
            <span className="settings-inline vault-enc-inline">
              <button
                type="button"
                className="btn"
                disabled={portalBusy}
                onClick={() => void openCloudPortal()}
              >
                {portalBusy ? "签发票据中…" : "打开网页端"}
              </button>
            </span>
          </Row>
          {/* 0.40.25 服务端邮件发送（SMTP）：管理员在软件内配置（存服务端，即时生效） */}
          <Group>服务端邮件发送（SMTP · 恢复邮箱验证码用）</Group>
          <p className="settings-hint vault-smtp-status">
            {smtpView
              ? smtpView.configured
                ? `当前已配置：${smtpView.host}:${smtpView.port}（来源：${smtpView.source === "db" ? "软件内设置" : "服务器环境变量"}）`
                : "当前未配置：配置后「绑定恢复邮箱 / 忘记仓库密码」的验证码才能发出"
              : smtpLoaded
                ? "未读取到服务端 SMTP 配置（需要管理员账号）"
                : "读取服务端 SMTP 配置中…"}
          </p>
          <Row label="SMTP 服务器" desc="如 smtp.qq.com / smtp.163.com；端口与加密方式匹配（465=SSL，587=STARTTLS）。">
            <span className="settings-inline vault-enc-inline">
              <input
                type="text"
                className="vault-smtp-host"
                placeholder="smtp.qq.com"
                autoComplete="off"
                value={smtpHost}
                onChange={(event) => setSmtpHost(event.target.value)}
              />
              <input
                type="number"
                className="vault-smtp-port"
                placeholder="465"
                min={1}
                max={65535}
                value={smtpPort}
                onChange={(event) => setSmtpPort(event.target.value)}
              />
            </span>
          </Row>
          <Row label="SMTP 账号" desc="发信邮箱账号（如 you@qq.com）。">
            <span className="settings-inline vault-enc-inline">
              <input
                type="text"
                className="vault-smtp-user"
                placeholder="you@qq.com"
                autoComplete="off"
                value={smtpUser}
                onChange={(event) => setSmtpUser(event.target.value)}
              />
            </span>
          </Row>
          <Row
            label="SMTP 密码 / 授权码"
            desc="QQ / 163 等邮箱填「授权码」；留空表示沿用已保存的密码（不回显）。"
          >
            <span className="settings-inline vault-enc-inline">
              <input
                type="password"
                className="vault-smtp-pass"
                placeholder={smtpView?.hasPassword ? "已保存（留空不修改）" : "授权码"}
                autoComplete="new-password"
                value={smtpPass}
                onChange={(event) => setSmtpPass(event.target.value)}
              />
            </span>
          </Row>
          <Row label="发件人地址" desc="留空默认使用 SMTP 账号。">
            <span className="settings-inline vault-enc-inline">
              <input
                type="email"
                className="vault-smtp-from"
                placeholder="留空默认用 SMTP 账号"
                autoComplete="off"
                value={smtpFrom}
                onChange={(event) => setSmtpFrom(event.target.value)}
              />
            </span>
          </Row>
          <Row label="加密方式" desc="465 端口用 SSL；587 端口用 STARTTLS（二选一，SSL 优先）。">
            <span className="settings-inline vault-enc-inline">
              <label className="vault-smtp-check">
                <input
                  type="checkbox"
                  className="vault-smtp-ssl"
                  checked={smtpSsl}
                  onChange={(event) => {
                    setSmtpSsl(event.target.checked);
                    if (event.target.checked) setSmtpStarttls(false);
                  }}
                />
                SSL
              </label>
              <label className="vault-smtp-check">
                <input
                  type="checkbox"
                  className="vault-smtp-starttls"
                  checked={smtpStarttls}
                  onChange={(event) => {
                    setSmtpStarttls(event.target.checked);
                    if (event.target.checked) setSmtpSsl(false);
                  }}
                />
                STARTTLS
              </label>
            </span>
          </Row>
          <Row label="保存 SMTP 配置" desc="保存到服务端并立即生效（无需重启）；服务器地址留空保存 = 清除软件内配置（回落服务器环境变量）。">
            <span className="settings-inline vault-enc-inline">
              <button
                type="button"
                className="btn vault-smtp-save"
                disabled={smtpBusy}
                onClick={() => void smtpSave()}
              >
                {smtpBusy ? "保存中…" : "保存配置"}
              </button>
            </span>
          </Row>
          <Row label="测试发送" desc="用当前配置发一封测试邮件到收件邮箱（留空则用账号绑定的邮箱）。">
            <span className="settings-inline vault-enc-inline">
              <input
                type="email"
                className="vault-smtp-test-to"
                placeholder="收件邮箱（默认账号邮箱）"
                autoComplete="off"
                value={smtpTestTo}
                onChange={(event) => setSmtpTestTo(event.target.value)}
              />
              <button
                type="button"
                className="btn vault-smtp-test"
                disabled={smtpBusy}
                onClick={() => void smtpTest()}
              >
                发送测试
              </button>
            </span>
          </Row>
          {smtpMsg && (
            <p className={`settings-hint vault-smtp-msg${smtpMsg.ok ? "" : " is-error"}`}>
              {smtpMsg.text}
            </p>
          )}
        </section>

        <section className="settings-sec" data-sec="ai" style={{ display: searching || active === "ai" ? undefined : "none" }}>
          <Group>AI 模型供应商（可配置多个厂商；本机设置，不会写进仓库）</Group>
          <p className="settings-hint">
            每张卡片是一个 OpenAI 兼容供应商（Base URL + API Key），模型列表从
            <code>/models</code> 自动获取；点模型行设为当前使用。AI 对话 / 识图 / agent
            都用「当前使用」的卡片与模型（0.39.47 用户需求：多厂商 + 模型卡片）。
          </p>
          {aiProviders.length === 0 && (
            <div className="ai-provider-empty">
              还没有供应商。点下方「新增供应商」开始配置；升级前填过的单供应商会在首次启动时自动迁移成一张卡片。
            </div>
          )}
          {aiProviders.map((provider) => {
            const isActiveProvider = activeProvider?.id === provider.id;
            const busy = aiProviderBusy[provider.id] === true;
            const msg = aiProviderMsg[provider.id];
            return (
              <div
                key={provider.id}
                className={`ai-provider-card${isActiveProvider ? " is-active" : ""}`}
                data-provider-id={provider.id}
              >
                <div className="ai-provider-head">
                  <span className="ai-provider-name" title={provider.baseUrl}>
                    {provider.name.trim() || providerNameFromBaseUrl(provider.baseUrl)}
                  </span>
                  {isActiveProvider && <span className="ai-provider-badge">当前使用</span>}
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn-mini"
                    title="删除这个供应商（只删本机配置）"
                    onClick={() => deleteAiProvider(provider.id)}
                  >
                    删除
                  </button>
                </div>
                <div className="ai-provider-fields">
                  <label className="ai-provider-field">
                    <span>名称</span>
                    <input
                      type="text"
                      className="settings-text"
                      value={provider.name}
                      placeholder="例如 DeepSeek"
                      onChange={(event) => updateProvider(provider.id, { name: event.target.value })}
                    />
                  </label>
                  <label className="ai-provider-field">
                    <span>Base URL</span>
                    <input
                      type="text"
                      className="settings-text"
                      value={provider.baseUrl}
                      placeholder="https://api.deepseek.com/v1"
                      onChange={(event) => updateProvider(provider.id, { baseUrl: event.target.value })}
                    />
                  </label>
                  <label className="ai-provider-field">
                    <span>API Key</span>
                    <span className="ai-provider-key-wrap">
                      <input
                        type={aiKeyVisible[provider.id] ? "text" : "password"}
                        className="settings-text"
                        value={provider.apiKey}
                        placeholder="粘贴 API Key（只存本机）"
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => updateProvider(provider.id, { apiKey: event.target.value })}
                      />
                      <button
                        type="button"
                        className="ai-key-eye"
                        title={aiKeyVisible[provider.id] ? "隐藏 API Key" : "显示明文 API Key"}
                        aria-label={aiKeyVisible[provider.id] ? "隐藏 API Key" : "显示明文 API Key"}
                        aria-pressed={aiKeyVisible[provider.id] === true}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() =>
                          setAiKeyVisible((prev) => ({
                            ...prev,
                            [provider.id]: !(prev[provider.id] ?? false),
                          }))
                        }
                      >
                        {aiKeyVisible[provider.id] ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                      </button>
                    </span>
                  </label>
                  <label className="ai-provider-field">
                    <span>附加请求头</span>
                    <textarea
                      className="settings-text"
                      style={{ minHeight: 44 }}
                      value={provider.extraHeaders}
                      placeholder={"每行一条 Key: Value（可留空）"}
                      spellCheck={false}
                      onChange={(event) => updateProvider(provider.id, { extraHeaders: event.target.value })}
                    />
                  </label>
                </div>
                <div className="ai-provider-models-head">
                  <span>模型（{provider.models.length}）</span>
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={busy}
                    title="从该供应商的 /models 接口获取模型列表"
                    onClick={() => void fetchProviderModels(provider)}
                  >
                    {busy ? "获取中…" : "获取模型列表"}
                  </button>
                  <AiModelAdder
                    onAdd={(id) => updateProviderModels(provider.id, (models) => mergeModelInfos(models, [id]))}
                  />
                </div>
                {msg && msg.text !== "" && (
                  <div className={`ai-test-result${msg.ok ? " is-ok" : " is-error"}`}>{msg.text}</div>
                )}
                <div className="ai-provider-models">
                  {provider.models.length === 0 && (
                    <div className="ai-provider-hint">
                      还没有模型：填好 Base URL / API Key 后点「获取模型列表」，或手动添加模型名。
                    </div>
                  )}
                  {provider.models.map((model) => {
                    const active = isActiveProvider && activeModelId === model.id;
                    return (
                      <div
                        key={model.id}
                        className={`ai-model-card${active ? " is-active" : ""}`}
                        data-model-id={model.id}
                      >
                        <button
                          type="button"
                          className="ai-model-select"
                          title={active ? "当前使用中的模型" : "设为当前模型"}
                          onClick={() => selectAiModel(provider.id, model.id)}
                        >
                          <span className="ai-model-card-name">{model.id}</span>
                          {active && <IconCheck size={12} />}
                        </button>
                        <label className="ai-model-vision" title="关闭后发送图片附件会被拦下">
                          <input
                            type="checkbox"
                            checked={model.vision}
                            onChange={(event) =>
                              updateProviderModels(provider.id, (models) =>
                                models.map((item) =>
                                  item.id === model.id ? { ...item, vision: event.target.checked } : item,
                                ),
                              )
                            }
                          />
                          视觉
                        </label>
                        <label className="ai-model-context" title="上下文窗口（tokens；0 = 未知）">
                          ctx
                          <input
                            type="number"
                            min={0}
                            step={1000}
                            value={model.contextWindow}
                            onChange={(event) => {
                              const value = Math.max(0, Math.trunc(Number(event.target.value) || 0));
                              updateProviderModels(provider.id, (models) =>
                                models.map((item) =>
                                  item.id === model.id ? { ...item, contextWindow: value } : item,
                                ),
                              );
                            }}
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="settings-actions">
            <button type="button" className="btn" onClick={addAiProvider}>
              ＋ 新增供应商
            </button>
          </div>
          <Row
            label="联网搜索"
            desc="Bing 工具：任何模型都能用（RSS 搜索）；模型自带：模型支持联网时优先直接联网，不支持时自动回退 Bing 工具；关闭：本次会话不联网。"
            keywords="AI 联网 搜索 web search websearch 工具 native"
          >
            <span className="settings-segmented" role="tablist" aria-label="联网搜索方式">
              {(
                [
                  ["tool", "Bing 工具"],
                  ["native", "模型自带"],
                  ["off", "关闭"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={(settings.aiWebMode ?? "tool") === value}
                  className={`settings-segment${(settings.aiWebMode ?? "tool") === value ? " is-on" : ""}`}
                  onClick={() => saveWithFlash({ aiWebMode: value })}
                >
                  {label}
                </button>
              ))}
            </span>
          </Row>
          <Row
            label="单轮工具调用上限"
            desc="一轮对话中最多执行多少步工具调用；0 = 不限制（默认）。超过上限时会先停下并提示你回复「继续」。"
            tip="0.40.13（12-23 反馈「agent 单轮对话工具调用 30 上限还是太少了」）：旧版固定 30 步，现改为可配置、默认不限制。每一步 = 一次模型响应，可包含多个工具调用。"
            keywords="agent 工具 调用 步数 上限 轮数 循环 不限制 max steps"
          >
            <input
              type="number"
              min={0}
              max={10000}
              step={1}
              value={settings.aiAgentMaxSteps ?? 0}
              onChange={(event) =>
                saveWithFlash({
                  aiAgentMaxSteps: Math.min(
                    10000,
                    Math.max(0, Math.trunc(Number(event.target.value) || 0)),
                  ),
                })
              }
            />
          </Row>
          <Row
            label="识图系统提示词"
            desc="「AI 识别」发给模型的 system 消息，可规定输出格式（如只输出表格）。留空用内置默认。"
            tip="0.39.32 用户需求：设置后图片仍按框选范围识别，用户消息只保留一句中性任务描述。"
            keywords="AI 识别 系统提示词 system prompt OCR 识图"
          >
            <textarea
              className="settings-text"
              style={{ minHeight: 64 }}
              value={settings.aiVisionSystemPrompt}
              placeholder="留空 = 内置默认（逐字转录可见文字，看不清不臆测）"
              spellCheck={false}
              onChange={(event) => saveWithFlash({ aiVisionSystemPrompt: event.target.value })}
            />
          </Row>
          <Row
            label="附加请求头"
            desc="部分网关要求的自定义头，每行一条 Key: Value（可留空）。"
            tip="0.39.24：例如 opencode 网关要求 x-opencode-session: <任意会话串>——缺了会报 MissingSessionID。普通 OpenAI 兼容服务留空即可。"
            keywords="AI 请求头 header opencode session"
          >
            <textarea
              className="settings-text"
              style={{ minHeight: 56 }}
              value={settings.aiExtraHeaders}
              placeholder={"x-opencode-session: quick-note"}
              spellCheck={false}
              onChange={(event) => saveWithFlash({ aiExtraHeaders: event.target.value })}
            />
          </Row>
          <Group>agent 记忆（跨会话生效，随仓库同步）</Group>
          <Row
            label="启用记忆"
            desc="每轮对话前把记忆文件注入系统提示词；agent 可用 remember 记住长期偏好/项目约定。"
            tip="0.39.47 用户需求「agent 添加记忆功能，参考 zcode」。记忆存成仓库内一篇普通 Markdown（默认 .quicknote/AI 记忆.md），跟仓库同步、换设备也在。"
            keywords="记忆 memory zcode 记住 remember 偏好 约定"
          >
            <input
              type="checkbox"
              checked={settings.aiMemoryEnabled}
              onChange={(event) => saveWithFlash({ aiMemoryEnabled: event.target.checked })}
            />
          </Row>
          <Row
            label="记忆文件"
            desc="仓库内 Markdown 路径（相对路径，空 = 默认 .quicknote/AI 记忆.md）。"
            keywords="记忆 文件 路径 memory path"
          >
            <span className="settings-inline">
              <input
                type="text"
                className="settings-text"
                value={settings.aiMemoryPath}
                placeholder={DEFAULT_AI_MEMORY_PATH}
                onChange={(event) => saveWithFlash({ aiMemoryPath: event.target.value })}
              />
              {onOpenNote && (
                <button
                  type="button"
                  className="btn btn-mini"
                  title="打开记忆文件（不存在时会新建）"
                  onClick={() => onOpenNote(resolveMemoryPath(settings.aiMemoryPath))}
                >
                  打开/编辑
                </button>
              )}
            </span>
          </Row>
          <Row
            label="测试连接"
            desc={`发一个最小请求验证当前供应商（${activeProvider?.name || "未选择"} / ${activeModelId || "未选择模型"}）。`}
            keywords="AI 测试 连接 test"
          >
            <span className="settings-inline">
              <button
                type="button"
                className="btn btn-mini"
                disabled={aiTest?.busy ?? false}
                onClick={() => {
                  if (aiTest?.busy) return;
                  setAiTest({ busy: true, ok: null, text: "测试中…" });
                  void aiTestConnection(aiConfig())
                    .then((reply) => {
                      setAiTest({
                        busy: false,
                        ok: true,
                        text: `连接成功${reply ? `：${reply.slice(0, 80)}` : ""}`,
                      });
                    })
                    .catch((e: unknown) => {
                      setAiTest({
                        busy: false,
                        ok: false,
                        text: e instanceof Error ? e.message : String(e),
                      });
                    });
                }}
              >
                {aiTest?.busy ? "测试中…" : "测试连接"}
              </button>
              {aiTest && (
                <span className={`ai-test-result${aiTest.ok === true ? " is-ok" : aiTest.ok === false ? " is-error" : ""}`}>
                  {aiTest.text}
                </span>
              )}
            </span>
          </Row>
        </section>

        <section className="settings-sec" data-sec="storage" style={{ display: searching || active === "storage" ? undefined : "none" }}>
          {vaultHome !== null && (
            <>
              <Group>仓库基础目录</Group>
              <div className="settings-row storage-row">
                <span>仓库基础目录</span>
                <span className="settings-value storage-path">{vaultHome}</span>
              </div>
              <div className="settings-actions">
                <button type="button" className="btn" onClick={onOpenVaultPage}>
                  打开仓库列表…
                </button>
              </div>
              <p className="settings-hint">
                它里面的每个子文件夹都是一个独立仓库，与电脑端共用同一份文件。
                换基础目录在仓库列表页的「更改基础目录」里操作。
              </p>
            </>
          )}
          <Group>数据目录</Group>
          <div className="settings-row storage-row" data-keywords="数据目录 配置目录 路径">
            <span>当前数据目录</span>
            <span className="settings-value storage-path">{dataPaths?.webview_data_dir ?? "…"}</span>
          </div>
          <div className="settings-row storage-row" data-keywords="数据目录 自定义">
            <span>自定义数据目录</span>
            <span className="settings-value storage-path">
              {dataPaths?.custom_data_dir ?? "（未设置，使用默认位置）"}
            </span>
          </div>
          <div className="settings-row storage-row" data-keywords="配置目录 同步状态">
            <span>配置目录</span>
            <span className="settings-value storage-path">{dataPaths?.config_dir ?? "…"}</span>
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="btn"
              title="在系统资源管理器中打开数据目录"
              onClick={() => {
                const dir = dataPaths?.webview_data_dir;
                if (dir) void openLocalPath(dir);
              }}
            >
              打开目录
            </button>
            <button type="button" className="btn" onClick={onPickDataDir}>
              选择目录…
            </button>
            <button
              type="button"
              className="btn"
              onClick={onClearDataDir}
              disabled={!dataPaths?.custom_data_dir}
            >
              恢复默认
            </button>
          </div>
          <p className="settings-hint">
            应用设置、快捷键、收藏、最近打开与缓存都在「数据目录」里。选定自定义位置后
            <b>重启应用生效</b>，启用时会自动把现有数据搬过去；「恢复默认」同样重启后回原位。
            笔记永远保存在仓库目录里，不受这个设置影响。
          </p>
          <Group>数据统计</Group>
          <div className="settings-row storage-row" data-keywords="统计 笔记 数量">
            <span>笔记数量</span>
            <span className="settings-value">{noteCount ?? "…"}</span>
          </div>
          <div className="settings-row storage-row" data-keywords="统计 附件 数量">
            <span>附件数量</span>
            <span className="settings-value">{attachmentCount ?? "…"}</span>
          </div>
          <div className="settings-row storage-row" data-keywords="缓存 大小 清理">
            <span>缓存大小</span>
            <span className="settings-value">
              {cacheStat ? `${formatBytes(cacheStat.bytes)}（${cacheStat.files} 个文件）` : "…"}
            </span>
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="btn"
              disabled={cacheBusy || !cacheStat}
              onClick={() => void clearCacheNow()}
              title="清理 WebView 的 HTTP/代码/GPU 缓存（登录态与本地数据不受影响）"
            >
              {cacheBusy ? "清理中…" : "清理缓存"}
            </button>
          </div>
        </section>

                {active === "shortcuts" && (
          <section className="settings-sec" data-sec="shortcuts">
            <HotkeysPane />
          </section>
        )}

        <section className="settings-sec" data-sec="about" style={{ display: searching || active === "about" ? undefined : "none" }}>
          <div className="settings-block about-hero" data-keywords="版本 logo 简介">
            <img src="/qn-icon.png" alt="" className="about-logo" aria-hidden />
            <div className="about-hero-text">
              <span className="about-name">Quick Note</span>
              <span className="about-version">v{appVersion || "…"}</span>
              <span className="about-tagline">一个本地优先的个人知识管理系统</span>
            </div>
          </div>
          <Group>软件更新</Group>
          <div className="settings-row storage-row" data-keywords="更新 版本 检查">
            <span>当前版本</span>
            <span className="settings-value">v{appVersion || "…"}</span>
          </div>
          {/* M9：测试通道的检查与安装都指向云同步服务器上的测试包目录（本地构建
              后 scp 上传）；稳定通道照旧走 GitHub Releases。serverUrl 未配置时
              检查更新会给提示 */}
          <Row label="更新通道" desc="测试版来自云同步服务器（尝鲜测试用）；日常使用选稳定版。">
            <SettingsSelect
              ariaLabel="更新通道"
              value={settings.updateChannel}
              options={[
                { value: "stable", label: "稳定版" },
                { value: "beta", label: "测试版" },
              ]}
              onChange={(value) => saveWithFlash({ updateChannel: value })}
            />
          </Row>
          <div className="settings-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={updateCheck.state === "checking" || updateCheck.state === "downloading"}
              onClick={() => void checkUpdate()}
            >
              {updateCheck.state === "checking" ? "检查中…" : "检查更新"}
            </button>
            {updateCheck.available && (
              <button
                type="button"
                className="btn btn-primary"
                // checking（重取更新源）期间也禁用：0.35.3 用户反馈「网卡的时候
                // 用户点击后没反应会一直点击」——每个瞬态都要有反馈且不可连点
                disabled={updateCheck.state === "downloading" || updateCheck.state === "checking"}
                onClick={() => void installUpdate()}
              >
                {updateCheck.state === "downloading"
                  ? "下载中…"
                  : updateCheck.state === "checking"
                    ? "连接中…"
                    : updateCheck.state === "error"
                      ? "重试更新"
                      : "立即更新"}
              </button>
            )}
          </div>
          {updateCheck.state !== "idle" && (
            <p className={`settings-hint${updateCheck.state === "error" ? " hint-error" : ""}`}>
              {updateCheck.message}
            </p>
          )}
          <Group>资源</Group>
          <div className="settings-actions about-links" data-keywords="github 文档 反馈 许可 license">
            <button type="button" className="btn" onClick={() => void openReleasePage("https://github.com/456-77/quick-note")}>
              GitHub
            </button>
            <button type="button" className="btn" onClick={() => void openReleasePage()}>
              发布页
            </button>
            <button type="button" className="btn" onClick={() => void openReleasePage("https://github.com/456-77/quick-note#readme")}>
              使用文档
            </button>
            <button type="button" className="btn" onClick={() => void openReleasePage("https://github.com/456-77/quick-note/issues")}>
              问题反馈
            </button>
            <button
              type="button"
              className="btn"
              title="查看完整的开源协议文本"
              onClick={() => void openReleasePage("https://github.com/456-77/quick-note/blob/main/LICENSE")}
            >
              开源协议 MIT
            </button>
          </div>
          <p className="settings-hint">
            Quick Note — 本地优先的个人知识管理系统。文件保持纯 Markdown，
            可与 Obsidian 及 quick-daily-note 插件共用同一个仓库并同步。
          </p>
        </section>
      </div>

      {/* 0.34.6 应用内目录浏览器（仅移动端入口会打开）：安卓 plugin-dialog 未
          实现目录选择，这里用 list_subdirs 逐级翻真实目录，确认取当前路径 */}
      {dirPicker && (
        <div
          className="mobile-dir-picker"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDirPicker(null);
          }}
        >
          <div className="mobile-dir-sheet" role="dialog" aria-label="选择文件夹">
            <div className="mobile-dir-head">
              <span className="mobile-dir-title">选择文件夹</span>
              <button type="button" className="vocab-detail-close" title="关闭" onClick={() => setDirPicker(null)}>
                ×
              </button>
            </div>
            <div className="mobile-dir-path" title={dirPicker.current}>
              {dirPicker.current}
            </div>
            <div className="mobile-dir-list">
              {dirPicker.error && <div className="mobile-dir-empty">{dirPicker.error}</div>}
              {!dirPicker.error && dirPicker.parent && (
                <button
                  type="button"
                  className="mobile-dir-item is-up"
                  onClick={() => void openDirAt(dirPicker.parent!, dirPicker.target)}
                >
                  ↩ 上一级
                </button>
              )}
              {!dirPicker.error && dirPicker.entries.length === 0 && (
                <div className="mobile-dir-empty">没有子文件夹（可直接选当前目录）</div>
              )}
              {dirPicker.entries.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="mobile-dir-item"
                  onClick={() => void openDirAt(`${dirPicker.current.replace(/[\\/]+$/, "")}/${name}`, dirPicker.target)}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="mobile-dir-actions">
              <button type="button" className="btn" onClick={() => setDirPicker(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const picked = dirPicker.current.replace(/[\\/]+$/, "");
                  setDirPicker(null);
                  if (dirPicker.target === "wallpaper") {
                    // 换目录后清掉当前图：轮换立即从头选一张新目录里的图
                    saveBg({ bgRotateDir: picked, bgImageAbsPath: "" });
                  } else {
                    saveWithFlash({
                      exportFolder: picked.split(/[\\/]/).pop() ?? "",
                    });
                  }
                }}
              >
                选这个目录
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
