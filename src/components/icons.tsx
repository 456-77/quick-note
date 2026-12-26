/**
 * 内联 SVG 图标（lucide 风格：24 viewBox、stroke=currentColor、1.8 线宽）。
 *
 * 刻意不引图标库：整套界面只用到十几个图标，内联 SVG 零依赖、跟随主题色
 * （currentColor）、也不会给包体添上几十 KB。用 `size` 控制像素边长。
 */

interface IconProps {
  size?: number;
  className?: string;
}

function base(size: number | undefined, className: string | undefined) {
  return {
    width: size ?? 16,
    height: size ?? 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
    "aria-hidden": true,
  };
}

export const IconChevronRight = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m9 18 6-6-6-6" /></svg>
);

/* 0.33.0 停点3：移动端二级页返回（习惯的 ‹ 形箭头） */
export const IconChevronLeft = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m15 18-6-6 6-6" /></svg>
);

export const IconChevronDown = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m6 9 6 6 6-6" /></svg>
);

export const IconFolder = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </svg>
);

export const IconFileText = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    <path d="M10 9H8" /><path d="M16 13H8" /><path d="M16 17H8" />
  </svg>
);

export const IconFile = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
  </svg>
);

export const IconSearch = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
  </svg>
);

export const IconPlus = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="M5 12h14" /><path d="M12 5v14" /></svg>
);

export const IconFolderPlus = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    <path d="M12 10v6" /><path d="M9 13h6" />
  </svg>
);

export const IconCalendarPlus = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M8 2v4" /><path d="M16 2v4" />
    <rect width="18" height="18" x="3" y="4" rx="2" />
    <path d="M3 10h18" /><path d="M12 13v5" /><path d="M9.5 15.5h5" />
  </svg>
);

export const IconSettings = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

export const IconSave = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
    <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
    <path d="M7 3v4a1 1 0 0 0 1 1h7" />
  </svg>
);

export const IconPanelLeft = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" />
  </svg>
);

export const IconPanelRight = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect width="18" height="18" x="3" y="3" rx="2" /><path d="M15 3v18" />
  </svg>
);

/* 0.33.1 主页重构：顶栏仓库名 pill 在移动端换成主页图标 */
export const IconHome = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M3 10.5 12 3l9 7.5" />
    <path d="M5 9.5V21h5v-6h4v6h5V9.5" />
  </svg>
);

export const IconCalendar = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M8 2v4" /><path d="M16 2v4" />
    <rect width="18" height="18" x="3" y="4" rx="2" /><path d="M3 10h18" />
  </svg>
);

export const IconListTree = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M3 6h8" /><path d="M3 12h5" /><path d="M3 18h5" />
    <path d="M13 6h8" /><path d="M13 12h8" /><path d="M13 18h8" />
  </svg>
);

export const IconChart = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M3 3v16a2 2 0 0 0 2 2h16" /><path d="M7 16v-5" /><path d="M12 16V8" /><path d="M17 16v-8" />
  </svg>
);

export const IconRefresh = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M3 12a9 9 0 0 1 15.36-6.36L21 8" /><path d="M21 3v5h-5" />
    <path d="M21 12a9 9 0 0 1-15.36 6.36L3 16" /><path d="M3 21v-5h5" />
  </svg>
);

export const IconSparkles = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
  </svg>
);

export const IconTerminal = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="m4 17 6-6-6-6" />
    <path d="M12 19h8" />
  </svg>
);

/* 0.40.19（12-25 反馈「单词本的图标为什么和知识库的图标一致」）：合上的笔记本 + 字母 A
   （单词本/词典），与知识库 IconLibrary（建筑立柱）区分。 */
export const IconNotebook = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M5 4.5h11.5a2 2 0 0 1 2 2V19.5H7a2 2 0 0 1-2-2Z" />
    <path d="M5 17.5a2 2 0 0 1 2-2h11.5" />
    <path d="M9.3 14.5 11.1 10l1.8 4.5" />
    <path d="M10 13.1h2.2" />
  </svg>
);

/* 0.40.19（12-25 反馈「定位文件图标和右边栏的目录图标一致了」）：准星（定位当前文件）。 */
export const IconLocate = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="6.5" />
    <path d="M12 2.5V6" /><path d="M12 18v3.5" /><path d="M2.5 12H6" /><path d="M18 12h3.5" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

/* 0.40.19（12-25 反馈「ai图标换一个，让用户一看就知道这是ai功能」）：方框里的 AI 字标。 */
export const IconAi = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="4.5" />
    <path d="M7 15.6 9.7 8.4l2.7 7.2" />
    <path d="M8.1 13.2h3.2" />
    <path d="M16.5 8.4v7.2" />
  </svg>
);

export const IconX = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
);

export const IconCheck = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="M20 6 9 17l-5-5" /></svg>
);

export const IconEye = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

/** 隐藏明文 / 带斜线的眼睛（0.40.13：API Key 明文切换图标）。 */
export const IconEyeOff = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
    <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
    <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
    <path d="m2 2 20 20" />
  </svg>
);

export const IconCode = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></svg>
);

/* 0.33.0 批C：移动端顶栏「编辑」入口（阅读/编辑分离模型） */
export const IconPenLine = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M12 20h9" />
    <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
  </svg>
);

export const IconMinus = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="M5 12h14" /></svg>
);

export const IconSquare = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><rect width="13" height="13" x="5.5" y="5.5" rx="1.5" /></svg>
);

export const IconCopy = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect width="12" height="12" x="8.5" y="8.5" rx="1.5" />
    <path d="M5 15.5A1.5 1.5 0 0 1 3.5 14V5A1.5 1.5 0 0 1 5 3.5h9A1.5 1.5 0 0 1 15.5 5" />
  </svg>
);

export const IconStar = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M11.53 3.05a.53.53 0 0 1 .94 0l2.31 4.68a.53.53 0 0 0 .4.29l5.16.75a.53.53 0 0 1 .3.9l-3.74 3.65a.53.53 0 0 0-.15.46l.88 5.14a.53.53 0 0 1-.76.56l-4.62-2.43a.53.53 0 0 0-.5 0l-4.62 2.43a.53.53 0 0 1-.76-.56l.88-5.14a.53.53 0 0 0-.15-.46L3.36 9.67a.53.53 0 0 1 .3-.9l5.16-.75a.53.53 0 0 0 .4-.29Z" />
  </svg>
);

export const IconClock = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
);

/** 工作文件（0.39.31 用户反馈：左侧新增「工作文件」视图）。 */
export const IconBriefcase = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect width="20" height="14" x="2" y="7" rx="2" />
    <path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2" />
    <path d="M2 13h20" />
  </svg>
);

export const IconLibrary = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M4 20h16" /><path d="M6 20V9" /><path d="M11 20V9" /><path d="M16 20V9" />
    <path d="m4 9 8-5.5L20 9Z" />
  </svg>
);

export const IconDatabase = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <ellipse cx="12" cy="5" rx="8" ry="3" />
    <path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
    <path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
  </svg>
);

export const IconCloud = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M17.5 19a4.5 4.5 0 0 0 .42-8.98 7 7 0 0 0-13.36 2.2A4 4 0 0 0 6 19Z" />
  </svg>
);

export const IconFocus = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect width="18" height="18" x="3" y="3" rx="3" />
    <path d="M9 3v4" /><path d="M15 3v4" /><path d="M9 17v4" /><path d="M15 17v4" />
    <path d="M3 9h4" /><path d="M3 15h4" /><path d="M17 9h4" /><path d="M17 15h4" />
  </svg>
);

export const IconPin = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
  </svg>
);

export const IconTag = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
    <circle cx="7.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconFilter = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
  </svg>
);

// 0.34.0 移动端 Obsidian 化壳层：⋮ 纵向三点（右上菜单钮）
export const IconDots = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
    <circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none" />
  </svg>
);

// ☰ 三横线（底栏动作菜单钮）
export const IconMenu = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="M4 6h16" /><path d="M4 12h16" /><path d="M4 18h16" /></svg>
);

// ‹ ›（底栏导航历史）
export const IconArrowLeft = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m15 18-6-6 6-6" /></svg>
);

export const IconArrowRight = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m9 18 6-6-6-6" /></svg>
);

/** ↑（AI 对话发送按钮，0.39.37） */
export const IconArrowUp = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><path d="m6 15 6-6 6 6" /></svg>
);

/** ■ 停止生成（AI agent 流式输出，0.39.38） */
export const IconStop = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
);

/** 扳手（AI 工具调用卡片，0.39.38） */
export const IconWrench = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.4 2.4-2.6-.6-.6-2.6 2.6-2.2Z" />
  </svg>
);

/** 图片附件（AI 输入区卡片） */
export const IconImage = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="m21 15-4.5-4.5L7 20" />
  </svg>
);

/** 回形针（附件/二进件卡片） */
export const IconPaperclip = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

/** 盾牌（AI 权限模式） */
export const IconShield = ({ size, className }: IconProps) => (
  <svg {...base(size, className)}>
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
  </svg>
);
