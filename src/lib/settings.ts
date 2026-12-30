/**
 * 应用设置，存在 localStorage。
 *
 * 为什么用「模块级可变对象 + 订阅」而不是纯 React 状态：粘贴处理发生在 CodeMirror 的
 * 事件回调里，拿不到 React 的 props，它需要一个"总是读到最新值"的入口。
 */

import { isMobile } from "./platform.ts";
import type { ThemeMode } from "./theme.ts";
import {
  DEFAULT_AI_MEMORY_PATH,
  DEFAULT_DDL_PATH,
  DEFAULT_JAVA_ENTITY_PATH,
  upgradedFunctionalPath,
} from "./functionalFiles.ts";

/** 一个模型的配置（0.39.47 用户需求「用户可以修改一些模型设置，比如是否视觉模型，上下文大小」）。 */
export interface AiModelInfo {
  id: string;
  /** 显示名（可选，默认用 id）。 */
  name?: string;
  /** 是否视觉模型：关闭后发图片附件会被拦下。 */
  vision: boolean;
  /** 上下文窗口（tokens，0 = 未知）。 */
  contextWindow: number;
}

/** 一个模型供应商（0.39.47 用户需求「支持配置多个模型厂商，以及厂商各自的模型」）。 */
export interface AiProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  /** 附加请求头（每行 `Key: Value`，与旧 aiExtraHeaders 同语义）。 */
  extraHeaders: string;
  /** 该供应商下已配置的模型（/models 自动获取后落在这里，可手工改 vision/contextWindow）。 */
  models: AiModelInfo[];
}

/** 当前激活的供应商 + 模型。 */
export interface AiActiveRef {
  providerId: string;
  modelId: string;
}

export interface Settings {
  /**
   * 附件保存目录（仓库内相对路径）。
   *
   * **已废弃**：M3 起它统一到库内配置的 `pastedImageFolder`（与 Obsidian 插件共用同一个
   * 键、同一份文件），两边换用不用设两次，同步一开多台设备自动一致。字段保留只为让
   * 旧 localStorage 里已有的自定义值能被一次性迁移（见 {@link migrateLegacyFolder}），
   * 迁移后不再读取。
   */
  attachmentFolder?: string;
  /** 插入链接的写法。 */
  linkFormat: "wiki" | "markdown";
  /** 粘贴图片/文件时是否保存为附件。 */
  savePastedAttachments: boolean;
  /** 界面主题。默认跟随系统。 */
  theme: ThemeMode;
  /**
   * 从文件树/搜索打开一篇**未打开过**的笔记时的行为：
   * - `replace`（默认，Obsidian 同款）：替换当前标签的内容，标签数不增长；
   * - `newTab`：每次都新开一个标签（多标签并存）。
   * 已打开过的笔记永远切回已有标签，两种模式一致。
   */
  openNoteMode: "replace" | "newTab";
  /** 编辑器是否显示行号数字（默认关：笔记不是代码）。 */
  showLineNumbers: boolean;
  /**
   * 新建笔记时写入 `# 文件名` 一级标题；重命名笔记/日记时把正文
   * **第一个一级标题**同步改成新名字。重命名只改已存在的 `# 标题` 行，不会凭空补标题。
   */
  syncRenameHeading: boolean;
  /**
   * 快速笔记（收件箱）：不切换仓库的速记落点。
   * vault 为绝对路径，空串 = 未配置（快捷键会提示先去设置里选）。
   * file 是收件仓库内的相对路径，支持 `{{date}}` 占位（按日记文件名一样落一天一篇）。
   */
  quickCaptureVault: string;
  quickCaptureFile: string;
  /**
   * 速记自动归档（0.39.54，12-08 用户需求「超过设置时间自动归档」）：
   * 打开速记管理面板时，超过这么多天仍未归档的速记自动打上 `^archived`
   * 标记（不删除、可撤销；不追加到归档目标笔记）。0 = 关闭。
   */
  captureAutoArchiveDays: number;
  /** 新建笔记时自动打上的标签（标签仪表盘里集中整理）；空串 = 不打。 */
  autoTagNewNote: boolean;
  autoTagName: string;
  /**
   * 标签索引只扫描文件顶部这么多行（0.39.51，12-08 用户需求）：全文扫描会把
   * 密码里的 `@#67`、表格编号之类当成标签；0 = 全文。
   */
  tagScanHeadLines: number;
  /**
   * 全局截图快捷键（OS 级，应用不在前台也响应；0.20 用户需求）。
   * 格式 `Ctrl+Alt+G` 这类；空串 = 关闭。截图后在弹窗里框选区域、识别文字或存进笔记。
   * 默认避开 Ctrl+Alt+A/Q（微信/QQ 截图的常见占用）。
   */
  screenshotHotkey: string;
  /**
   * Markdown 渲染风格：
   * - `default`：内置的深色高级观感；
   * - `blueTopaz`：Blue Topaz 同源的渲染观感（彩色标题、tint 表头、重 callout）。
   */
  renderStyle: "default" | "blueTopaz";
  /**
   * 导出落点（仓库内相对路径）：导出 PDF / mermaid 图片默认保存到这个目录，
   * 保存对话框也会预填它。空串 = 仓库根。
   */
  exportFolder: string;
  /**
   * 打开其他仓库（含点击最近仓库列表）时的行为：
   * - `ask`（默认）：每次弹窗问「当前窗口打开还是新窗口」；
   * - `current`：总是当前窗口替换（Obsidian 式）；
   * - `newWindow`：总是另起一个应用窗口打开新仓库。
   * 选择弹窗里勾「记住选择」即写入这里；设置页可随时改回。
   */
  vaultOpenMode: "ask" | "current" | "newWindow";
  /**
   * 全局搜索（Ctrl+K）的内容结果悬停时显示笔记上下文预览卡（0.21 用户反馈，
   * 可关）。跳转定位的关键词高亮不受此开关影响。
   */
  searchHoverPreview: boolean;
  /**
   * 命令面板「内容」结果一次显示的文件数（0.34.3 用户需求：上限可在设置里
   * 调、滚到底部自动追加下一批）。面板每次按键都重渲染且未做虚拟滚动，上限
   * 仍然存在，只是默认从 60 变成可调（20–300）。
   */
  paletteContentLimit: number;
  /**
   * 搜索命中高亮的颜色（0.26 用户反馈"高亮颜色可以在设置中进行设置"）。
   * #RRGGBB；文件内搜索面板（cm-searchMatch）、渲染表格内的命中、全局搜索
   * 跳转高亮都从 CSS 变量 --qn-hit 取色。默认红（0.23 用户指定的醒目红）。
   */
  searchHitColor: string;
  // ---- 全局背景 ----
  // 归属演变（0.26 用户反馈"不同仓库为什么公用同一套背景图"）：背景图改为
  // **每仓库一份**（键是仓库绝对路径），仍存本机、不进仓库、不随同步走——
  // 图是从当前仓库里选的，换仓库连图带参数一起换才符合直觉。
  // 下面的扁平 bg* 字段是 0.25 及以前的旧存储：不再直接读写，作为还没有
  // per-vault 条目的仓库的**种子值**（升级后各仓库仍显示原来的背景，改哪篇
  // 哪篇开始分叉），某个仓库第一次调整背景时即落下自己的条目。

  /** 启用全局背景图片。 */
  bgEnabled: boolean;
  /** 背景图片路径（仓库内相对路径）。 */
  bgImagePath: string;
  /** 不透明度 0–1。 */
  bgOpacity: number;
  /** 模糊半径（px）。 */
  bgBlur: number;
  /**
   * 清晰度/锐化（0–100，0.28 用户反馈"背景图发虚"）。
   *
   * 用户选的图只有 850×478，铺到 1920 宽的窗口是 2.3 倍放大，浏览器双线性
   * 插值必然发软；锐化用 SVG feConvolveMatrix 把边缘重新拉回来，比单纯
   * 提对比度更接近"变清晰"的观感。默认 40：升级后不用调就能看到改善。
   */
  bgSharpen: number;
  /** 亮度（%）。 */
  bgBrightness: number;
  /** 对比度（%）。 */
  bgContrast: number;
  /** 水平位置（%）。 */
  bgPosX: number;
  /** 垂直位置（%）。 */
  bgPosY: number;
  /** 缩放（%，100 = 原始大小，配合 cover/contain 使用）。 */
  bgScale: number;
  /** 适配方式：cover = 铺满裁剪，contain = 完整显示，custom = 自定义裁剪
   * （完整显示基底 + 缩放/位置滑杆自由裁，0.38.7 用户反馈）。 */
  bgFit: "cover" | "contain" | "custom";
  /**
   * 界面浓度（0–100，0.29 用户反馈"背景图片就是很淡"）。
   *
   * 背景透出来的程度不只由图层不透明度决定：顶栏/侧栏/编辑器卡片这些**表面**
   * 压在背景上面，各有一层半透明底色（编辑器 80% 最厚）。这层底色此前写死在
   * CSS 里——用户把图层不透明度拉到 100% 背景依然很淡，因为盖在上面的表面底
   * 没得调。这个滑杆就是表面底色的浓度：80 = 维持 0.28 及以前的默认观感，
   * 调低表面更透、背景更明显（正文可读性随之下降，由用户权衡）。
   */
  bgSurface: number;
  /**
   * 壁纸轮换开关（0.32 用户需求「选定壁纸图片目录，定时自动轮换」）。开启后
   * 背景图不再来自仓库内的 bgImagePath，而是 bgRotateDir 目录里的图片按
   * bgRotateMode（随机/顺序）每 bgRotateMinutes 分钟换一张。
   */
  bgRotateEnabled: boolean;
  /** 壁纸图片目录（绝对路径；任意目录，不限于仓库内）。 */
  bgRotateDir: string;
  /** 轮换间隔（分钟，1–1440）。 */
  bgRotateMinutes: number;
  /** 轮换方式：随机挑一张（不与当前重复）或按文件名顺序下一张。 */
  bgRotateMode: "random" | "sequential";
  /**
   * 轮换当前显示的图片（绝对路径）。空 = 轮换还没启动过。存在 BgSettings 里
   * 而不是运行时内存：重启后接着上次的图继续，顺序轮换的位置也不丢。
   */
  bgImageAbsPath: string;
  /** per-vault 背景设置（键：仓库绝对路径）。没有条目的仓库用扁平字段的旧值兜底。 */
  bgPerVault?: Record<string, BgSettings>;
  /**
   * 建表语句悬浮预览（0.31）：笔记里光标悬停在已收录的表名上，浮动显示该表的
   * CREATE TABLE 语句。表名库来自仓库内的 DDL 笔记（ddlFilePath），快捷键
   * Ctrl+Alt+T 弹窗可粘贴建表语句收录。默认开。
   */
  ddlHover: boolean;
  /**
   * 建表语句库的笔记路径（仓库内相对路径）。整篇笔记里所有 ```sql 围栏块都会
   * 被扫描：块里的每条 CREATE TABLE 按表名收录，悬浮时显示该条完整语句。
   */
  ddlFilePath: string;
  /**
   * Java 实体库的笔记路径（0.34.13 用户反馈「对于 java 中的实体也类似处理」，
   * 仓库内相对路径）。```java 围栏块里的 class/interface/enum/record 按类名
   * 收录，悬浮显示类源码；`## 项目名` 段落区分同名类（多项目复用）。
   */
  javaEntityFilePath: string;
  /**
   * 工时记录笔记的仓库内路径（0.40.8 用户需求「添加工时记录页面」）。留空 =
   * 自动在当前仓库查找名为 `工时记录.md` 的笔记（如 工作文件/工作记录/工时记录.md）。
   */
  worklogFilePath: string;
  /**
   * AI 识图的模型供应商（0.39.23 用户反馈「逐步添加 ai 功能，现在先添加 ai 识别
   * 功能」）：OpenAI 兼容的 chat/completions 接口。Base URL 例：
   * `https://open.bigmodel.cn/api/paas/v4`；模型填支持图片输入的型号。
   */
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  /**
   * 供应商 /models 自动拉到的模型列表（0.39.40 用户需求「用户只需要输入 base
   * url 和 api key 就行，剩下的有程序自动获取，并能够生成支持的模型列表，同时
   * 在对话框用户可以手动切换模型」）。设置页与 AI 对话面板共用这份缓存。
   */
  aiModelList: string[];
  /**
   * 联网搜索方式（0.39.43 用户需求「有些模型是自己支持 websearch」）：
   * - tool：注入 Bing `web_search` 工具（默认，任何模型可用）；
   * - native：模型自带联网搜索——不注入工具，系统提示引导它直接联网；
   * - off：不提供联网能力（不注入工具，提示词要求不编造最新信息）。
   */
  aiWebMode: "tool" | "native" | "off";
  /**
   * agent 单轮对话的工具调用上限（0.40.13，12-23 反馈「agent 单轮对话工具调用
   * 30 上限还是太少了，不限置或者在 AI 设置中自定义上限」）：0 = 不限制（默认），
   * 正整数 = 超过该步数后停下并提示回复「继续」（每一步 = 一次模型响应，可含多个工具调用）。
   */
  aiAgentMaxSteps: number;
  /** 附加请求头（0.39.24：部分网关要求自定义头，如 opencode 的
   *  `x-opencode-session: <任意会话串>`）。每行一条 `Key: Value`。 */
  aiExtraHeaders: string;
  /**
   * 多供应商配置（0.39.47 用户需求「agent 设置面板对于支持配置多个模型厂商，
   * 以及模型厂商各自的模型」）。旧 aiBaseUrl/aiApiKey/aiModel 保留一版：
   * 升级时自动迁移成一张供应商卡片（见 migrateSettings），之后只读这里。
   */
  aiProviders: AiProvider[];
  /** 当前激活的供应商 + 模型（null = 未选择，回退旧字段）。 */
  aiActive: AiActiveRef | null;
  /**
   * agent 长期记忆（0.39.47 用户需求「agent 添加记忆功能，参考 zcode」）：
   * 开启后每次运行前把记忆文件的正文注入系统提示词；agent 用 remember 工具
   * 把用户偏好/项目约定写进该文件（仓库内普通 Markdown，随仓库同步）。
   */
  aiMemoryEnabled: boolean;
  /** 记忆文件的仓库相对路径（空 = 默认 `AI 记忆.md`）。 */
  aiMemoryPath: string;
  /**
   * AI 识图的系统提示词（0.39.32 用户需求「对于 ai 识别文本功能，添加系统提示词
   * 设置」）：作为 system 消息发给模型，可规定输出格式（如「只输出表格」）。
   * 留空 = 用 aiVision.ts 里的内置默认提示词。
   */
  aiVisionSystemPrompt: string;
  /**
   * 加密仓库的自动锁定（0.40.24 仓库加密访问）：在加密仓库里无操作超过这么多分钟
   * 就自动锁定（清掉内存里的解码密钥，回到解锁界面）。默认 10 分钟；0 = 关闭无操作自动锁。
   * 系统锁屏/休眠始终会锁定（不受此设置影响）。
   */
  vaultLockTimeoutMin: number;
  /**
   * 代码块自动换行（0.39.32 用户需求「对于代码块，添加一个选项切换自动换行，
   * 默认是自动换行；当不是自动换行时，底部有滑杆直接左右滑动展示内容」）。
   * true=折行（历史行为）；false=不折行，代码块超宽时横向滚动。
   */
  codeBlockWrap: boolean;
  /**
   * Markdown 正文字号（px，0.39.44 用户需求「添加设置，可以设置 md 正文字体
   * 大小」）：实时/阅读模式的正文与标题按它排；源码模式保持等宽小字号。
   */
  markdownFontSize: number;
  /**
   * 代码块字号（px，0.39.44 用户需求「代码块中字体大小」）：实时模式里围栏
   * 代码块的绝对字号（旧观感是正文的 0.85 倍 ≈ 13.6px）。
   */
  codeBlockFontSize: number;
  /**
   * 最近文件是否包含其他仓库（0.39.23 用户反馈「最近的文件为什么会显示别的仓库
   * 文件」）：默认只显示当前仓库；开启后「最近打开」模式下追加其他仓库的条目
   * （带仓库名标识，回车会切换到那个仓库打开）。
   */
  recentsShowOtherVaults: boolean;
  /**
   * 收录时遇到同名表/类的默认动作（0.39.21 用户反馈「虽然同名，但是内容不同呀」）：
   * - `append`（默认）：**新增一份**——同名不同内容都保留，悬浮卡下拉可切换查看；
   * - `replace`：替换原条目（旧行为）。
   * 收录弹窗里可以按次临时切换，这里只决定初始值。
   */
  ddlCaptureMode: "append" | "replace";
  /**
   * 编辑器字号缩放（0.33.0 批C）：仅移动端消费（桌面 CSS 变量恒 1），
   * 0.85~1.3，写入 html 的 --qn-edit-scale，正文/标题/行高等 em 系全部跟随。
   */
  mobileFontScale: number;
  /**
   * 更新通道（M9 门户配套）：`stable` 走 GitHub Releases（现状），
   * `beta` 走 daily-sync 服务器上的测试包目录（检查更新与安装都指向
   * 同步设置里的 serverUrl）。测试包随传随测，稳定通道完全不受影响。
   */
  updateChannel: "stable" | "beta";
}

/** 背景图的全部可调参数（扁平 bg* 字段与 per-vault 条目共用同一形状）。 */
export type BgSettings = Pick<
  Settings,
  | "bgEnabled"
  | "bgImagePath"
  | "bgOpacity"
  | "bgBlur"
  | "bgSharpen"
  | "bgBrightness"
  | "bgContrast"
  | "bgPosX"
  | "bgPosY"
  | "bgScale"
  | "bgFit"
  | "bgSurface"
  | "bgRotateEnabled"
  | "bgRotateDir"
  | "bgRotateMinutes"
  | "bgRotateMode"
  | "bgImageAbsPath"
>;

const STORAGE_KEY = "quicknote.settings";

export const DEFAULTS: Settings = {
  // 默认 wiki：Obsidian 开启 wikilink 时（默认）粘贴图片写的就是 ![[图.png]]
  linkFormat: "wiki",
  savePastedAttachments: true,
  // 默认深色：这套界面按"深色高级"设计（浅色仍可在设置里切换/跟随系统）
  theme: "dark",
  // 默认新开标签（0.39.12 用户反馈「后面打开的文件的标签头都应该出现在所在
  // 分屏侧的标签栏最右侧」——replace 是 0.32.2 的旧默认，存量配置经下面的
  // 一次性迁移翻成 newTab；要替换行为在设置里改回即可）
  openNoteMode: "newTab",
  showLineNumbers: false,
  syncRenameHeading: true,
  quickCaptureVault: "",
  quickCaptureFile: "Inbox.md",
  // 默认关闭：升级后不能替用户批量归档存量速记；在设置里填天数后生效
  captureAutoArchiveDays: 0,
  autoTagNewNote: true,
  autoTagName: "待整理",
  // 标签行约定在第 3 行；给足 10 行容错（frontmatter/天气等），0 = 全文
  tagScanHeadLines: 10,
  screenshotHotkey: "Ctrl+Alt+G",
  renderStyle: "default",
  exportFolder: "导出",
  vaultOpenMode: "ask",
  searchHoverPreview: true,
  paletteContentLimit: 60,
  searchHitColor: "#ff5252",
  bgEnabled: false,
  bgImagePath: "",
  bgOpacity: 0.35,
  bgBlur: 0,
  bgSharpen: 40,
  bgBrightness: 100,
  bgContrast: 100,
  bgPosX: 50,
  bgPosY: 50,
  bgScale: 100,
  bgFit: "cover",
  bgSurface: 80,
  bgRotateEnabled: false,
  bgRotateDir: "",
  bgRotateMinutes: 30,
  bgRotateMode: "random",
  bgImageAbsPath: "",
  ddlHover: true,
  // 0.39.53（12-08 用户需求）：功能/设置文件统一收进 `.quicknote/`（文件树隐藏，
  // 读写/搜索/同步/监听放行；打开仓库时自动从仓库根迁移）
  ddlFilePath: DEFAULT_DDL_PATH,
  javaEntityFilePath: DEFAULT_JAVA_ENTITY_PATH,
  worklogFilePath: "",
  ddlCaptureMode: "append",
  recentsShowOtherVaults: false,
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "",
  aiModelList: [],
  aiWebMode: "tool",
  aiAgentMaxSteps: 0,
  aiExtraHeaders: "",
  aiProviders: [],
  aiActive: null,
  aiMemoryEnabled: true,
  aiMemoryPath: DEFAULT_AI_MEMORY_PATH,
  aiVisionSystemPrompt: "",
  codeBlockWrap: true,
  markdownFontSize: 16,
  codeBlockFontSize: 14,
  mobileFontScale: 1,
  updateChannel: "stable",
  vaultLockTimeoutMin: 10,
};

function load(): Settings {
  // 单测环境没有 localStorage，直接给默认值
  if (typeof localStorage === "undefined") return { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      // 0.40.12（12-23 反馈「打开笔记时=替换当前标签设置没有生效」）：首次启动
      // localStorage 里还没有设置时也要跑一遍迁移——否则 openNoteModeMigrated
      // 标记一直没落盘，用户之后把它改成 replace，下次启动 migrateOpenNoteMode
      // 会把他当成 0.39.12 之前的老机器，默默翻回 newTab。
      return migrateSettings({ ...DEFAULTS });
    }
    return migrateSettings({ ...DEFAULTS, ...(JSON.parse(raw) as Partial<Settings>) });
  } catch {
    return { ...DEFAULTS };
  }
}

/**
 * 一次性设置迁移（0.39.12）：打开方式旧默认「replace 替换当前标签」翻转为
 * 「newTab 新开标签」（用户口径：后面打开的文件的标签应落在所在分屏侧标签栏
 * 最右侧）。迁移过的机器落标记，用户之后再手动改回 replace 不会被翻走。
 * 迁移结果要**写回存储**——只改内存的话，下次启动标记已在、旧值原样读回，
 * 迁移等于没发生。
 */
function migrateSettings(merged: Settings): Settings {
  const value = Number(merged.tagScanHeadLines);
  const headLines = Number.isFinite(value) ? Math.min(500, Math.max(0, Math.trunc(value))) : 10;
  const rawArchive = Number(merged.captureAutoArchiveDays);
  const archiveDays = Number.isFinite(rawArchive)
    ? Math.min(3650, Math.max(0, Math.trunc(rawArchive)))
    : 0;
  const rawSteps = Number(merged.aiAgentMaxSteps);
  const maxSteps = Number.isFinite(rawSteps) ? Math.min(10000, Math.max(0, Math.trunc(rawSteps))) : 0;
  const rawLockMin = Number(merged.vaultLockTimeoutMin);
  const lockMin = Number.isFinite(rawLockMin)
    ? Math.min(1440, Math.max(0, Math.trunc(rawLockMin)))
    : 10;
  const normalized =
    headLines === merged.tagScanHeadLines &&
    archiveDays === merged.captureAutoArchiveDays &&
    maxSteps === merged.aiAgentMaxSteps &&
    lockMin === merged.vaultLockTimeoutMin
      ? merged
      : {
          ...merged,
          tagScanHeadLines: headLines,
          captureAutoArchiveDays: archiveDays,
          aiAgentMaxSteps: maxSteps,
          vaultLockTimeoutMin: lockMin,
        };
  return migrateQuicknoteDir(migrateAiProviderLegacy(migrateOpenNoteMode(normalized)));
}

/**
 * 0.39.53：把「恰好是旧默认值」的功能文件路径升级到 `.quicknote/`。
 * 自定义路径不动；一次性标记防止用户手动改回旧路径后又被搬走。
 */
function migrateQuicknoteDir(merged: Settings): Settings {
  const FLAG = "quicknote.settings.quicknoteDirMigrated.v1";
  if (localStorage.getItem(FLAG)) return merged;
  try {
    localStorage.setItem(FLAG, "1");
  } catch {
    return merged;
  }
  const ddl = upgradedFunctionalPath(merged.ddlFilePath);
  const java = upgradedFunctionalPath(merged.javaEntityFilePath);
  const memory = upgradedFunctionalPath(merged.aiMemoryPath);
  if (ddl === merged.ddlFilePath && java === merged.javaEntityFilePath && memory === merged.aiMemoryPath) {
    return merged;
  }
  const next: Settings = {
    ...merged,
    ddlFilePath: ddl,
    javaEntityFilePath: java,
    aiMemoryPath: memory,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 写不回只影响下次启动，本次会话照常生效
  }
  return next;
}

function migrateOpenNoteMode(merged: Settings): Settings {
  const FLAG = "quicknote.settings.openNoteModeMigrated.v1";
  if (localStorage.getItem(FLAG)) return merged;
  try {
    localStorage.setItem(FLAG, "1");
  } catch {
    return merged; // 存不进标记就没法保证一次性，宁可不迁
  }
  if (merged.openNoteMode !== "replace") return merged;
  const next = { ...merged, openNoteMode: "newTab" as const };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 写不回只影响下次启动，本次会话照常生效
  }
  return next;
}

/**
 * 0.39.47：旧单供应商字段（aiBaseUrl/aiApiKey/aiModel/aiModelList/aiExtraHeaders）
 * 迁移成一张供应商卡片。旧字段保留（回退用），迁移标记保证用户之后删光供应商
 * 不会被「复活」。
 */
function migrateAiProviderLegacy(merged: Settings): Settings {
  const FLAG = "quicknote.settings.aiProvidersMigrated.v1";
  if (localStorage.getItem(FLAG)) return merged;
  try {
    localStorage.setItem(FLAG, "1");
  } catch {
    return merged;
  }
  if ((merged.aiProviders ?? []).length > 0) return merged;
  const baseUrl = (merged.aiBaseUrl ?? "").trim();
  const apiKey = (merged.aiApiKey ?? "").trim();
  const model = (merged.aiModel ?? "").trim();
  if (baseUrl === "" && apiKey === "" && model === "") return merged;
  let name = "默认供应商";
  try {
    name = new URL(baseUrl).hostname || name;
  } catch {
    // baseUrl 不是完整 URL 时用默认名
  }
  const ids: string[] = [];
  for (const id of [...(merged.aiModelList ?? []), model]) {
    const clean = typeof id === "string" ? id.trim() : "";
    if (clean !== "" && !ids.includes(clean)) ids.push(clean);
  }
  const provider: AiProvider = {
    id: "legacy",
    name,
    baseUrl,
    apiKey,
    extraHeaders: merged.aiExtraHeaders ?? "",
    models: ids.map((id) => ({ id, vision: true, contextWindow: 0 })),
  };
  const activeModel = model !== "" ? model : (provider.models[0]?.id ?? "");
  const next: Settings = {
    ...merged,
    aiProviders: [provider],
    aiActive: activeModel === "" ? null : { providerId: provider.id, modelId: activeModel },
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 写不回只影响下次启动
  }
  return next;
}

let current: Settings = load();
const listeners = new Set<(settings: Settings) => void>();

export function getSettings(): Settings {
  return current;
}

/**
 * 取出旧版存在本机的附件目录（若有），供打开仓库时一次性迁入库内配置。
 *
 * 迁移的条件是"用户真的改过"（不是默认值 `attachments`）：默认值没必要写盘——
 * 库内配置读不出这个键时就按同一个默认值走。迁移是**只读**的：写入库内由
 * useDaily 的正常设置通道完成，这里不碰仓库。
 */
export function takeLegacyAttachmentFolder(): string | null {
  const value = current.attachmentFolder;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "attachments") return null;
  return trimmed;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  current = { ...current, ...patch };
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  }
  for (const listener of listeners) listener(current);
  return current;
}

export function onSettingsChange(listener: (settings: Settings) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 背景参数的默认值（扁平 DEFAULTS 里 bg* 部分的同源副本）。 */
export function defaultBgSettings(): BgSettings {
  const {
    bgEnabled,
    bgImagePath,
    bgOpacity,
    bgBlur,
    bgSharpen,
    bgBrightness,
    bgContrast,
    bgPosX,
    bgPosY,
    bgScale,
    bgFit,
    bgSurface,
    bgRotateEnabled,
    bgRotateDir,
    bgRotateMinutes,
    bgRotateMode,
    bgImageAbsPath,
  } = DEFAULTS;
  return {
    bgEnabled,
    bgImagePath,
    /* 0.33.0 批F（需求 §十）：移动端新仓库的默认不透明度降到 15%——手机屏
       窄、内容贴脸，35% 的桌面默认观感会抢正文（已存过 per-vault 记录的
       仓库不受影响，走的还是自己的值） */
    bgOpacity: isMobile() ? 0.15 : bgOpacity,
    bgBlur,
    bgSharpen,
    bgBrightness,
    bgContrast,
    bgPosX,
    bgPosY,
    bgScale,
    bgFit,
    bgSurface,
    bgRotateEnabled,
    bgRotateDir,
    bgRotateMinutes,
    bgRotateMode,
    bgImageAbsPath,
  };
}

/**
 * 当前生效的背景参数：优先取该仓库自己的 per-vault 条目；没有条目的仓库
 * 用旧扁平字段兜底（升级无感，见 bgPerVault 注释），连旧值都没有（全新安装）
 * 就是纯默认。仓库没开时给默认值——背景图本来就是仓库内图片，没仓库必然没有。
 */
export function bgSettingsFor(vault: string | null, settings: Settings = current): BgSettings {
  const defaults = defaultBgSettings();
  // per-vault 条目是旧版本写下的快照，可能缺后来新增的字段（如 0.28 的
  // bgSharpen）——先铺默认值再盖条目。不能用普通展开：条目里若是显式的
  // `undefined`（旧 JSON 的写法），展开会把默认值又覆盖成 undefined。
  const stored = vault ? settings.bgPerVault?.[vault] : undefined;
  if (stored) {
    const merged = { ...defaults } as Record<string, unknown>;
    for (const [key, value] of Object.entries(stored)) {
      if (value !== undefined) merged[key] = value;
    }
    return merged as unknown as BgSettings;
  }
  const legacy: BgSettings = {
    bgEnabled: settings.bgEnabled,
    bgImagePath: settings.bgImagePath,
    /* 0.33.0 批F：扁平不透明度仍是出厂默认（用户从未动过滑杆）时，落到
       defaultBgSettings 的平台默认——移动端 15%、桌面 35%；用户调过的值
       （≠默认）原样保留。副作用：故意设成 0.35 的移动端用户会被当成
       未动过，可接受（滑杆再拖一下就写 per-vault 了） */
    bgOpacity:
      settings.bgOpacity === DEFAULTS.bgOpacity ? defaults.bgOpacity : settings.bgOpacity,
    bgBlur: settings.bgBlur,
    bgSharpen: settings.bgSharpen ?? defaults.bgSharpen,
    bgBrightness: settings.bgBrightness,
    bgContrast: settings.bgContrast,
    bgPosX: settings.bgPosX,
    bgPosY: settings.bgPosY,
    bgScale: settings.bgScale,
    bgFit: settings.bgFit,
    bgSurface: settings.bgSurface ?? defaults.bgSurface,
    bgRotateEnabled: settings.bgRotateEnabled ?? defaults.bgRotateEnabled,
    bgRotateDir: settings.bgRotateDir ?? defaults.bgRotateDir,
    bgRotateMinutes: settings.bgRotateMinutes ?? defaults.bgRotateMinutes,
    bgRotateMode: settings.bgRotateMode ?? defaults.bgRotateMode,
    bgImageAbsPath: settings.bgImageAbsPath ?? defaults.bgImageAbsPath,
  };
  // 全新安装（旧字段全是默认值且没图）与旧值无差别，统一走旧值兜底即可
  return legacy;
}

/** 把一批改动落进指定仓库的 per-vault 条目（以生效值为基底合并）。返回新 Settings。 */
export function updateBgSettings(vault: string | null, patch: Partial<BgSettings>): Settings {
  if (!vault) return current;
  const merged: BgSettings = { ...bgSettingsFor(vault), ...patch };
  return updateSettings({
    bgPerVault: { ...(current.bgPerVault ?? {}), [vault]: merged },
  });
}

// 跨窗口热加载（0.23 用户反馈）：每个仓库窗口是独立进程，另一窗口改设置只写了
// localStorage，本窗口的内存副本不会自己变——截图快捷键因此出现"两个窗口各持
// 一个组合"的冲突。storage 事件只在**别的**窗口触发，正好用来把新值拉进来。
// 同一窗口自己的写入不触发 storage 事件，不会形成回环。
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const previous = JSON.stringify(current);
    current = load();
    if (JSON.stringify(current) === previous) return;
    for (const listener of listeners) listener(current);
  });
}
