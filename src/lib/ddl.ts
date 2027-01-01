/**
 * 建表语句库（0.31 用户反馈）：把 CREATE TABLE 语句集中存进仓库内一篇笔记，
 * 笔记里出现表名时悬浮显示该表的建表语句。
 *
 * ## 收录格式
 *
 * 整篇笔记全文扫描（说明文字里的 ```sql 围栏块、散落的语句都算）：每条
 * `CREATE TABLE [IF NOT EXISTS] \`tbl\` (...)` 按**表名**收录，值是从 CREATE
 * 到语句结束分号的完整文本。同名表以最后一次出现为准（手工编辑不必先删旧的）。
 *
 * ## 多项目（0.34.13 用户反馈「同时开发多个项目，存在表名复用」）
 *
 * 笔记里用 `## 项目名`（h2~h6）起段落，段落里的语句归属该项目；第一个 `##`
 * 标题之前的语句属「未分组」（project = ""，兼容老笔记——老笔记没有段落，
 * 全部语句落在这里，行为与单项目版完全一致）。同名表可以在不同项目里各存
 * 一份（悬浮弹窗里可切换）；同一项目内同名仍以最后一次出现为准。
 *
 * ## 多标签（0.39 用户反馈「将移动归类到某个项目改成设置标签，因为多个项目
 * 可能复用同一个 ddl」）
 *
 * 段落仍负责**物理分组**，语义归属改由语句上方一行的标签注释表达：
 *
 *     -- @tags: 运维, out
 *     CREATE TABLE `t` (...);
 *
 * Java 实体用 `// @tags: …`（解析两种注释都认）。有标签行时它**覆盖**段落名
 * （`-- @tags:` 空值 = 显式无标签），没有标签行时回落到段落名——老笔记/老
 * 收录通道零迁移。一条语句可挂任意多个标签，多个项目复用同一份 DDL 不再需要
 * 复制两份。
 *
 * ## 项目段落退役（0.39.29 用户反馈「我看了ddl，大部分都是用二级标题区分项目，
 * 改成块内代码添加注释的方式」）
 *
 * `## 项目` 标题不再是项目区分的载体：迁移（migrateDdlSectionsToTags /
 * migrateClassSectionsToTags，App 加载库笔记时自动跑一次）把具名段落下的语句
 * 并上项目名标签、删掉标题行，之后整篇笔记只有未分组区域，归属全部由块内
 * 注释表达。解析对 `##` 段落保持兼容（回落路径仍在），但任何写入通道都
 * 不再创建项目段落。
 *
 * ## 纯函数
 *
 * 不碰 DOM、不碰 Tauri，Node 里直接断言（verify-all 的一节）。
 */

/**
 * 表名标识符（单段）：反引号 / 双引号 / 方括号包裹或裸名。
 *
 * 0.39.16 用户反馈「ddl 中，表名存在 xxx.表名，这种情况能够正确识别表名吗」：
 * 旧写法只吃「一个名字」，`CREATE TABLE lg_znxd.tbl` 与 `` `db`.`tbl` `` 只能
 * 捕获到第一段（后者甚至只剩 db），语句库键、悬浮命中、收录替换三者口径全歪。
 * 现在捕获完整的限定名（可多段），键统一归一到**裸表名**（最后一段）。
 */
const IDENT = "(?:`[^`]+`|\"[^\"]+\"|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$#]*)";
const QUALIFIED_NAME = `${IDENT}(?:\\s*\\.\\s*${IDENT})*`;
/**
 * CREATE 语句可选修饰词（0.40.30：支持 CREATE VIEW 收录——用户 01-01 需求
 * 「关于视图也要支持添加」）：`CREATE [OR REPLACE] [FORCE|MATERIALIZED|GLOBAL
 * TEMPORARY|EDITIONABLE|…] TABLE|VIEW <name>`。
 */
const CREATE_MOD =
  "(?:(?:or\\s+(?:replace|alter)|global\\s+temporary|temporary|temp|materialized|force|noforce|editioning|editionable|noneditionable|recursive)\\s+)*";
const CREATE_HEAD = `create\\s+${CREATE_MOD}(?:table|view)\\s+(?:if\\s+not\\s+exists\\s+)?(${QUALIFIED_NAME})`;
const CREATE_RE = new RegExp(CREATE_HEAD, "gi");
/** 非全局版（表名/视图名反查显示名用；CREATE_RE 带 g 有 lastIndex 状态）。 */
const CREATE_ONE = new RegExp(CREATE_HEAD, "i");
/** 仅 CREATE TABLE（结构解析用 CREATE TABLE 的括号体；视图没有列定义括号体）。 */
const CREATE_TABLE_ONE = new RegExp(
  `create\\s+(?:(?:global\\s+temporary|temporary|temp)\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?(${QUALIFIED_NAME})`,
  "i",
);

/** 限定名 → 各段（去包裹符、trim；空段丢弃）。 */
function splitDdlName(raw: string): string[] {
  return raw
    .split(".")
    .map((part) =>
      part
        .trim()
        .replace(/^`+|`+$/g, "")
        .replace(/^"+|"+$/g, "")
        .replace(/^\[+|\]+$/g, ""),
    )
    .filter((part) => part.length > 0);
}

/** 限定名 → 显示名（去包裹符、保留 schema 段与原大小写）。 */
export function cleanTableName(raw: string): string {
  return splitDdlName(raw).join(".");
}

/**
 * 限定名 → 库键（裸表名小写，schema 前缀丢弃）：`lg_znxd.tbl`/`` `db`.`tbl` ``
 * 与 `tbl` 指向同一个库键——悬浮、着色、收录替换、管理面板同口径。
 */
export function baseTableName(raw: string): string {
  const parts = splitDdlName(raw);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/** 库里的一条语句：project "" = 未分组（老笔记兼容）。 */
export interface DdlEntry {
  project: string;
  /** 语句里的完整显示名（可能带 schema 前缀，0.39.16）；老调用方不看这个字段。 */
  name?: string;
  /** 生效的标签集（声明的 `@tags` 行；没有该行时=段落名；都没有=[]）。 */
  tags: string[];
  /** 收录时间（`@time` 行，"YYYY-MM-DD HH:mm"；老语句没有=undefined）。 */
  time?: string;
  ddl: string;
  /**
   * 同名条目在**所在项目段落内**的文档序（0 基；0.39.38）。悬浮卡编辑保存时
   * 用它精确回到「用户正在看的那一份」——同项目同名多份时缺省的「最后一次
   * 出现」会把切到海亮版的编辑保存到中粮版上（用户实锤）。计数与 locateDdlEntry
   * 的 occurrence 同口径（per project），内容完全相同的去重条目也占序号。
   */
  occurrence?: number;
}

/** 表名（小写）→ 该表在各项目里的语句（出现顺序）。 */
export type DdlLibrary = Map<string, DdlEntry[]>;

/** 一个项目段落在文本中的区间 [from, to)（to 是下一个 `##` 标题的起点或文末）。 */
export interface DdlSection {
  project: string;
  from: number;
  to: number;
}

/** `## 项目名`（h2~h6 都算；`# ` 一级标题是文档题头，不算项目段落）。 */
const SECTION_RE = /^#{2,6}[ \t]+(.+?)[ \t]*$/;

/**
 * 把笔记切成项目段落。第一个 `##` 之前的区域是「未分组」（project = ""），
 * 永远存在于返回值里（可能是空区间）。段落区间含标题行本身（合并时要往段落
 * 末尾插入，标题行只是边界参照）。
 *
 * 逐行扫描而不是全文正则：``` 围栏里的行不算标题（MySQL 的 `#` 行注释、
 * SQL 里的 `##` 开头注释不该把段落劈开）；按字符下标扫描，CRLF 也对齐。
 */
export function ddlSections(text: string): DdlSection[] {
  const sections: DdlSection[] = [{ project: "", from: 0, to: text.length }];
  let pos = 0;
  // 0.39.16：闭合围栏只认裸标记（同 outline.ts / CommonMark）——旧版任何
  // ```` ```sql ```` 行都算切换，漏一个闭合就会让之后每段的段落标题状态反相、
  // 语句归到错误项目里。
  let fence: { marker: string; len: number } | null = null;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : text[nl - 1] === "\r" ? nl - 1 : nl;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trim();
    if (fence !== null) {
      let count = 0;
      while (trimmed[count] === fence.marker) count += 1;
      if (count >= fence.len && trimmed.slice(count).trim() === "") fence = null;
    } else {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) fence = { marker: open[1][0], len: open[1].length };
    }
    const head = fence !== null ? null : SECTION_RE.exec(line);
    if (head) {
      const prev = sections[sections.length - 1];
      prev.to = pos;
      sections.push({ project: head[1].trim(), from: pos, to: nl < 0 ? text.length : nl + 1 });
    } else if (sections.length > 0) {
      const prev = sections[sections.length - 1];
      prev.to = nl < 0 ? text.length : nl + 1;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return sections;
}

/** pos 落在哪个段落里（段落按 from 升序；返回最后一个 from ≤ pos 的段落）。 */
export function sectionProjectAt(sections: DdlSection[], pos: number): string {
  let project = "";
  for (const section of sections) {
    if (section.from > pos) break;
    project = section.project;
  }
  return project;
}

/** 文本里出现过的全部项目名（按出现顺序去重；"" = 未分组，有未分组语句才含）。 */
export function ddlProjectNames(text: string): string[] {
  const names: string[] = [];
  for (const section of ddlSections(text)) {
    if (!names.includes(section.project)) names.push(section.project);
  }
  return names;
}

// -------------------------------------------------------- ## 段落 → 块内注释迁移（0.39.29）

/**
 * 把项目名并进 pos 处语句上方的元数据块首标签（迁移与「批量归入项目」共用的
 * 落盘核心）。已有显式 `@tags` 行：项目名不在其中（大小写不敏感）就并到**最前**
 * （首标签 = 项目语义），`@time` 原样保留；已包含则原文返回。没有标签行（无论
 * 有没有 `@time`）：把 `-- @tags: 项目` 行写到元数据块顶 / 语句行首（tags 行在
 * 前、time 行在后，与 applyStatementTags 的块内次序一致）。
 */
export function mergeProjectTagAt(
  text: string,
  at: number,
  project: string,
  lang: "sql" | "java",
): string {
  const meta = metaBlockAbove(text, at);
  if (meta?.hasTags) {
    const key = project.toLowerCase();
    if (meta.tags.some((tag) => tag.toLowerCase() === key)) return text;
    const lines = [tagsLineText(lang, [project, ...meta.tags])];
    if (meta.time) lines.push(timeLineText(lang, meta.time));
    const eol = text.startsWith("\r\n", meta.end) ? "\r\n" : "\n";
    return text.slice(0, meta.start) + lines.join(eol) + text.slice(meta.end);
  }
  const insertAt = meta ? meta.start : lineStartAt(text, at);
  const eol = eolNear(text, at);
  return text.slice(0, insertAt) + tagsLineText(lang, [project]) + eol + text.slice(insertAt);
}

/**
 * 库笔记「`## 项目` 段落 → 块内 `@tags` 注释」一次性迁移（0.39.29 用户反馈
 * 「我看了ddl，大部分都是用二级标题区分项目，改成块内代码添加注释的方式」）。
 *
 * 每个 `## 项目名`（h2~h6）标题下的语句，把项目名并进语句上方元数据块的首个
 * 标签（`statementStarts` 回调给出该区间内的语句锚点——DDL 是 CREATE 头、
 * Java 是类声明行首；两种库各自包装），然后**删掉标题行本身**——物理分组
 * 退役，语义归属全部由块内注释表达（与 0.39 起的收录行为一致）。所有编辑
 * 按原文坐标收集、自底向上应用；没有具名段落的笔记返回 null（无需迁移，
 * 调用方据此跳过写盘——迁移只发生一次，之后这份转换是恒等变换）。
 */
export function migrateSectionsToTagRows(
  text: string,
  lang: "sql" | "java",
  statementStarts: (from: number, to: number) => number[],
): string | null {
  const named = ddlSections(text).filter((section) => section.project !== "");
  if (named.length === 0) return null;
  type Edit = { from: number; to: number; insert: string };
  const edits: Edit[] = [];
  for (const section of named) {
    // 标题行本体（[行首, 行尾含换行)）删除；语句锚点的标签并入
    const nl = text.indexOf("\n", section.from);
    const headTo = nl < 0 ? text.length : nl + 1;
    edits.push({ from: section.from, to: headTo, insert: "" });
    for (const at of statementStarts(section.from, section.to)) {
      const meta = metaBlockAbove(text, at);
      const key = section.project.toLowerCase();
      if (meta?.hasTags) {
        if (meta.tags.some((tag) => tag.toLowerCase() === key)) continue;
        const lines = [tagsLineText(lang, [section.project, ...meta.tags])];
        if (meta.time) lines.push(timeLineText(lang, meta.time));
        const eol = text.startsWith("\r\n", meta.end) ? "\r\n" : "\n";
        edits.push({ from: meta.start, to: meta.end, insert: lines.join(eol) });
      } else {
        const insertAt = meta ? meta.start : lineStartAt(text, at);
        const eol = eolNear(text, at);
        edits.push({
          from: insertAt,
          to: insertAt,
          insert: `${tagsLineText(lang, [section.project])}${eol}`,
        });
      }
    }
  }
  // 自底向上应用：每处编辑只动自己的 [from, to)，靠后的编辑不影响靠前的坐标
  edits.sort((a, b) => b.from - a.from || b.to - a.to);
  let out = text;
  for (const edit of edits) out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  return out;
}

/** DDL 库迁移：语句锚点 = 段内每条 CREATE TABLE 的头部起点（与 parse 同一套切法）。 */
export function migrateDdlSectionsToTags(text: string): string | null {
  return migrateSectionsToTagRows(text, "sql", (from, to) => {
    const starts: number[] = [];
    const span = text.slice(from, to);
    CREATE_RE.lastIndex = 0;
    for (let m = CREATE_RE.exec(span); m !== null; m = CREATE_RE.exec(span)) {
      starts.push(from + m.index);
      // 消费语句体再继续（残段别把下一条的锚点吞了）
      const { advance } = statementSpan(span, m[0].length, baseTableName(m[1]));
      CREATE_RE.lastIndex = m.index + advance;
    }
    return starts;
  });
}

/**
 * 没有显式 `@tags` 行的语句锚点（0.39.29 设置「批量归入项目」用）：给这批
 * 语句写上项目标签行；已有标签行的语句不动（已经自我描述，补标签走面板）。
 * Java 版同构在 javaEntity.ts。返回原文坐标（升序），调用方自底向上应用。
 */
export function untaggedDdlAnchors(text: string): number[] {
  const anchors: number[] = [];
  CREATE_RE.lastIndex = 0;
  for (let m = CREATE_RE.exec(text); m !== null; m = CREATE_RE.exec(text)) {
    const meta = metaBlockAbove(text, m.index);
    if (!meta?.hasTags) anchors.push(m.index);
    const { advance } = statementSpan(text.slice(m.index), m[0].length, baseTableName(m[1]));
    CREATE_RE.lastIndex = m.index + advance;
  }
  return anchors;
}

/**
 * 目标项目的**全部**段落（0.39.17 用户反馈「这个 ddl 为什么无法定位」）：
 * `## 海亮`/`## 中远` 这类项目标题会重复出现（手写、多次收录、旧版本追加都会），
 * 而旧实现用 `find(...)` 只取第一个同名段落——语句若在后面的重复段落里，
 * 定位/改标签/删除/收录替换全部找不到。所有按项目取段落的入口统一走这里，
 * 需要「最后一次出现」时取数组末尾。
 */
export function matchingSections(sections: DdlSection[], project: string): DdlSection[] {
  return sections.filter((section) => section.project === project && section.to > section.from);
}

// -------------------------------------------------------- 多标签 + 收录时间（0.39）

/**
 * 语句元数据行（0.39）：紧贴语句上方的 `-- @tags: A, B` 与 `-- @time:
 * 2026-11-10 14:03`（Java 用 `//`；两种注释都认，避免语句被粘进另一种库时
 * 丢失）。两种行组成一个**元数据块**，存在 `@tags` 时它覆盖段落名（空值 =
 * 显式无标签），`@time` 是收录时间——速记有记录时间，语句库同样要有（0.39
 * 用户反馈「目前 ddl 添加时没有设置时间，类似地给 ddl 也添加时间」）。
 */
const TAGS_LINE_RE = /^[ \t]*(?:--|\/\/)[ \t]*@tags[ \t]*:[ \t]*(.*?)[ \t]*$/;
const TIME_LINE_RE = /^[ \t]*(?:--|\/\/)[ \t]*@time[ \t]*:[ \t]*(.*?)[ \t]*$/;

/** 标签名去重（大小写不敏感，保留第一次出现的写法）+ 清掉换行/分隔符/前缀 #。 */
function dedupeTags(tags: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const name = raw
      .replace(/[\r\n,，、]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^#+\s*/, "")
      .trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** 标签串 → 标签数组（`,` `，` `、` 分隔；去重；空串返回 []）。 */
export function parseTagList(raw: string): string[] {
  return dedupeTags(raw.split(/[,，、]/));
}

/** 写进笔记的标签行（空标签集写成 `-- @tags:` = 显式无标签）。 */
export function tagsLineText(lang: "sql" | "java", tags: string[]): string {
  const prefix = lang === "java" ? "//" : "--";
  return tags.length > 0 ? `${prefix} @tags: ${tags.join(", ")}` : `${prefix} @tags:`;
}

/** 写进笔记的时间行。 */
export function timeLineText(lang: "sql" | "java", time: string): string {
  return `${lang === "java" ? "//" : "--"} @time: ${time}`;
}

/** 本地时间串（"YYYY-MM-DD HH:mm"，收录时间落盘用）。 */
export function nowStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** `@time` 串 → 本地时间戳（毫秒）；解析不了返回 0（老语句无时间）。 */
export function entryTimeOf(time: string | undefined): number {
  if (!time) return 0;
  const hit = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(time.trim());
  if (!hit) return 0;
  const [, year, month, day, hour = "0", minute = "0"] = hit;
  const ts = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  ).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

/** pos 所在行的行首下标。 */
function lineStartAt(text: string, pos: number): number {
  return text.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
}

/** 语句上方元数据块（@tags / @time 行，允许中间夹空行）。 */
export interface StatementMeta {
  /** 块区间 [start, end)（不含行尾换行；重写整块 / 随语句删除用）。 */
  start: number;
  end: number;
  /** 是否有显式 @tags 行（没有 = 回落段落名）。 */
  hasTags: boolean;
  tags: string[];
  /** @time 的值；没有/空值 = null。 */
  time: string | null;
}

/**
 * 语句上方（跳过至多 12 行空白）的元数据块。逐行向上收 `@tags`/`@time`，
 * 碰到第一条其它内容就停——说明文字里偶然出现的 `@tags` 不参与归属。
 */
export function metaBlockAbove(text: string, at: number): StatementMeta | null {
  const found: Array<{ start: number; end: number; kind: "tags" | "time"; value: string }> = [];
  let cursor = lineStartAt(text, at);
  for (let guard = 0; guard < 12; guard += 1) {
    if (cursor <= 0) break;
    const nl = cursor - 1; // 上一行行尾的 \n
    // nl=0 时上一行就是文件第 1 行（可能为空行），不能再用 lastIndexOf 回退
    const prevStart = nl === 0 ? 0 : text.lastIndexOf("\n", nl - 1) + 1;
    const lineEnd = text[nl - 1] === "\r" ? nl - 1 : nl;
    const line = text.slice(prevStart, lineEnd);
    if (line.trim() === "") {
      cursor = prevStart;
      continue;
    }
    const tagsHit = TAGS_LINE_RE.exec(line);
    const timeHit = TIME_LINE_RE.exec(line);
    if (tagsHit) found.push({ start: prevStart, end: lineEnd, kind: "tags", value: tagsHit[1] });
    else if (timeHit) found.push({ start: prevStart, end: lineEnd, kind: "time", value: timeHit[1] });
    else break;
    cursor = prevStart;
  }
  if (found.length === 0) return null;
  const tagsLine = found.find((line) => line.kind === "tags");
  const timeLine = found.find((line) => line.kind === "time");
  return {
    start: Math.min(...found.map((line) => line.start)),
    end: Math.max(...found.map((line) => line.end)),
    hasTags: Boolean(tagsLine),
    tags: tagsLine ? parseTagList(tagsLine.value) : [],
    time: timeLine ? timeLine.value.trim() || null : null,
  };
}

/** 语句所在位置的行尾风格（插入元数据行时跟随文件）。 */
function eolNear(text: string, at: number): string {
  const nl = text.indexOf("\n", at);
  if (nl > 0 && text[nl - 1] === "\r") return "\r\n";
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * 给某条语句写标签（面板「设置标签」的落盘核心）。
 *
 * `mode="set"` 整组覆盖；`mode="add"` 与现有标签取并集（批量添加）。写入位置
 * 是语句上方的元数据块，不碰语句正文；块里已有的 `@time` 原样保留。显式无
 * 标签时：语句在未分组段落里就删掉标签行（保持干净），在具名段落里写空标签
 * 行（覆盖段落名，否则会回落到段落）。调用方传入整篇笔记文本；找不到返回 null。
 */
export function setDdlEntryTags(
  text: string,
  table: string,
  project = "",
  tags: string[],
  options: { mode?: "set" | "add"; lang?: "sql" | "java"; occurrence?: number | null } = {},
): { text: string } | null {
  const hit = locateDdlEntry(text, table, project, options.occurrence);
  if (!hit) return null;
  return {
    text: applyStatementTags(
      text,
      hit.from,
      project,
      tags,
      options.lang ?? "sql",
      options.mode ?? "set",
    ),
  };
}

/**
 * 在语句起点 at 处应用标签编辑（DDL 与 Java 实体共用）。整块重写元数据区：
 * 标签行在前、时间行在后，两次编辑不会互相冲掉。导出给 javaEntity.ts。
 */
export function applyStatementTags(
  text: string,
  at: number,
  project: string,
  tags: string[],
  lang: "sql" | "java",
  mode: "set" | "add" = "set",
): string {
  if (mode === "add" && tags.length === 0) return text;
  const block = metaBlockAbove(text, at);
  const base = block?.hasTags ? block.tags : project ? [project] : [];
  const next = dedupeTags(mode === "add" ? [...base, ...tags] : tags);
  const lines: string[] = [];
  if (next.length > 0) lines.push(tagsLineText(lang, next));
  else if (project !== "") lines.push(tagsLineText(lang, [])); // 具名段落清空 = 显式无标签
  if (block?.time) lines.push(timeLineText(lang, block.time));
  if (block) {
    if (lines.length === 0) {
      // 未分组 + 清空标签 + 无时间行：元数据块没有存在意义，整块连同换行删掉
      let end = block.end;
      if (text.startsWith("\r\n", end)) end += 2;
      else if (text[end] === "\n") end += 1;
      return text.slice(0, block.start) + text.slice(end);
    }
    const eol = text.startsWith("\r\n", block.end) ? "\r\n" : "\n";
    return text.slice(0, block.start) + lines.join(eol) + text.slice(block.end);
  }
  // 没有元数据块：未分组的空标签 = 本来就没有，无需落盘
  if (lines.length === 0) return text;
  const start = lineStartAt(text, at);
  const eol = eolNear(text, at);
  return text.slice(0, start) + lines.join(eol) + eol + text.slice(start);
}

/** 一个库里出现过的全部标签（按出现顺序去重；面板筛选 chips / 收录候选用）。 */
export function collectLibraryTags(lib: DdlLibrary): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entries of lib.values()) {
    for (const entry of entries) {
      for (const tag of entry.tags) {
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
      }
    }
  }
  return out;
}


/**
 * 语句结束分号的位置：跳过 `'...'` 字符串与 `--` 行注释里的分号（COMMENT
 * '备注;尾巴' 这类很常见，按裸分号截会把一条语句劈成两半）。
 */
export function endOfStatement(text: string): number {
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "'") inString = false;
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === ";") return i;
  }
  return -1;
}

/**
 * 从一段 DDL 文本（可以是整篇笔记）里抽出全部建表语句，按项目分段归组。
 *
 * `create table t (` 没有收口分号的（粘贴残段）按「到 120_000 字符」兜底收录——
 * 悬浮预览宁可多给半条，也好过给了表名却悬浮不出来。0.37.2 用户反馈「ddl 语句
 * 内容过长保存时被截断」：兜底此前是 4000，而无分号的完整长语句（几百行的表
 * 轻松过万）正好落进它被拦腰截断、再原样存回库里——兜底的职责是"别让残段吞掉
 * 整篇笔记"，不是限制合法语句的长度，提到远超真实语句的量级。同名表：不同项目
 * 各留一条；同一项目内以最后一次出现为准（手工编辑不必先删旧的）。
 */
export function parseDdlTables(text: string): DdlLibrary {
  const out: DdlLibrary = new Map();
  const sections = ddlSections(text);
  // 0.39.38：per (项目, 表名) 的出现计数——悬浮卡保存要把编辑精确写回下拉选中
  // 的那一份（同项目同名多份时 locateDdlEntry 的 occurrence 就是这个口径）。
  // 内容完全相同被去重的条目也占序号（它在文档里仍占一个位置）
  const seenOccurrence = new Map<string, number>();
  CREATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_RE.exec(text)) !== null) {
    // 0.39.16：match[1] 是完整限定名（可带 schema），键归一到裸表名小写
    const table = baseTableName(match[1]);
    const rest = text.slice(match.index);
    const { cut, advance } = statementSpan(rest, match[0].length, table);
    const ddl = stripFenceLines(rest.slice(0, cut));
    if (table && ddl) {
      const key = table;
      const project = sectionProjectAt(sections, match.index);
      const occKey = `${project}\u0000${key}`;
      const occurrence = seenOccurrence.get(occKey) ?? 0;
      seenOccurrence.set(occKey, occurrence + 1);
      // 0.39：显式 `@tags` 行覆盖段落名；没有该行的老笔记回落到 `## 项目`；
      // `@time` 行带出收录时间
      const meta = metaBlockAbove(text, match.index);
      const tags = meta?.hasTags ? meta.tags : project ? [project] : [];
      // 同项目内同名：0.39.21 起「同名新增」允许同段并存多份（内容不同），必须
      // 全部保留；手工复制段落造成的**内容完全相同**的重复照旧收成一条
      //（旧语义：同项目内同名以最后出现为准）
      const entries = (out.get(key) ?? []).filter(
        (entry) => entry.project !== project || entry.ddl !== ddl,
      );
      entries.push({
        project,
        tags,
        time: meta?.time ?? undefined,
        ddl,
        name: cleanTableName(match[1]),
        occurrence,
      });
      out.set(key, entries);
    }
    // 消费掉语句体再继续扫（advance ≥ 匹配头部长度，游标永远向前）
    CREATE_RE.lastIndex = match.index + advance;
  }
  return out;
}

const CREATE_LINE_RE = new RegExp(`^create\\s+${CREATE_MOD}(?:table|view)\\b`, "i");

/**
 * 语句的「硬边界」：从 from 起找最早的**围栏行**（``` 开头）或**下一条
 * CREATE TABLE 行**的行首（返回绝对下标）。
 *
 * 为什么需要它（0.32 用户反馈「DDL 弹窗有多余的内容」）：粘贴的残段常没有
 * 收口分号，`endOfStatement` 会一路吃到**别人家**语句的分号，把闭合围栏、
 * 说明文字、甚至下一张表的 CREATE 整段吞进悬浮内容。一条建表语句里不可能
 * 再出现一条 CREATE，围栏行也不属于语句体——它们都按语句终点处理。字符串
 * 与 `--` 注释里的围栏/create 不算边界。找不到返回 -1。
 */
export function nextStatementBoundary(text: string, from: number): number {
  let inString = false;
  let atLineStart = true;
  let lead = 0; // 行首已扫过的空白宽度
  for (let i = Math.max(0, from); i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "'") inString = false;
      else if (ch === "\n") {
        atLineStart = true;
        lead = 0;
      }
      continue;
    }
    if (ch === "\n") {
      atLineStart = true;
      lead = 0;
      continue;
    }
    if (atLineStart) {
      if (ch === " " || ch === "\t" || ch === "\r") {
        lead += 1;
        continue;
      }
      if (ch === "`" && text.startsWith("```", i)) return i - lead;
      if (CREATE_LINE_RE.test(text.slice(i, i + 96))) return i - lead;
      // 0.39 元数据行也是硬边界：上一条无分号的残段不能把下一条的 `@tags`/
      // `@time` 吞进自己的语句体（否则悬浮编辑保存会把注释行复制一份）
      if (/^(?:--|\/\/)[ \t]*@(?:tags|time)\b/.test(text.slice(i, i + 32))) return i - lead;
      atLineStart = false;
      lead = 0;
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl - 1; // 下一轮落在 \n 上，行首标记在那里翻
      continue;
    }
  }
  return -1;
}

/** 去掉首尾整行的围栏标记（``` / ```sql）：悬浮预览只展示语句本身。 */
export function stripFenceLines(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && /^\s*```/.test(lines[0])) lines.shift();
  while (lines.length > 0 && /^\s*```/.test(lines[lines.length - 1])) lines.pop();
  return lines.join("\n").trim();
}

/** 读一个 SQL 限定标识符（`"T"` / `` `T` `` / `[T]` / 裸名，可带 schema 前缀）：返回结束下标与各段裸名。 */
function readQualifiedName(text: string, pos: number): { end: number; segments: string[] } | null {
  let i = pos;
  const segments: string[] = [];
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    const ch = text[i];
    let seg = "";
    if (ch === '"' || ch === "`") {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) return null;
      seg = text.slice(i + 1, close);
      i = close + 1;
    } else if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) return null;
      seg = text.slice(i + 1, close);
      i = close + 1;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_$#]*/.exec(text.slice(i, i + 128));
      if (!m) return null;
      seg = m[0];
      i += seg.length;
    }
    segments.push(seg);
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    if (text[j] === ".") {
      i = j + 1;
      continue;
    }
    break;
  }
  return segments.length > 0 ? { end: i, segments } : null;
}

/**
 * 紧跟在 CREATE TABLE 分号之后、仍属于同一张表的附属语句（0.40.21 12-29 用户反馈
 * 「这种形式的 ddl 收录时会被截断」）：Oracle 风格导出把 CREATE INDEX / COMMENT ON /
 * ALTER TABLE 放在建表语句后面，旧实现只取到第一个分号、索引与注释全丢。只认明确
 * 指向同一张表的：
 * - CREATE [UNIQUE|BITMAP|FULLTEXT|SPATIAL|…] INDEX x ON <table> …
 * - COMMENT ON TABLE <table> IS '…' / COMMENT ON COLUMN <table>.<col> IS '…'
 * - ALTER TABLE <table> …
 */
function attachedStatementMatches(text: string, pos: number, table: string): boolean {
  const lower = table.toLowerCase();
  const slice = text.slice(pos, pos + 256);
  if (/^create\b/i.test(slice)) {
    const head = /^create\s+(?:(?:unique|bitmap|or\s+replace|fulltext|spatial|clustered|nonclustered)\s+)*index\s+/i.exec(slice);
    if (!head) return false;
    const indexName = readQualifiedName(text, pos + head[0].length);
    if (!indexName) return false;
    let j = indexName.end;
    while (j < text.length && /\s/.test(text[j])) j += 1;
    const on = /^on\b/i.exec(text.slice(j, j + 8));
    if (!on) return false;
    const tableName = readQualifiedName(text, j + on[0].length);
    if (!tableName) return false;
    return (tableName.segments[tableName.segments.length - 1] ?? "").toLowerCase() === lower;
  }
  if (/^comment\b/i.test(slice)) {
    const head = /^comment\s+on\s+(table|column)\s+/i.exec(slice);
    if (!head) return false;
    const name = readQualifiedName(text, pos + head[0].length);
    if (!name) return false;
    const segs = name.segments;
    const tableSeg = head[1].toLowerCase() === "table" ? segs[segs.length - 1] : segs[segs.length - 2];
    return (tableSeg ?? "").toLowerCase() === lower;
  }
  if (/^alter\b/i.test(slice)) {
    const head = /^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?/i.exec(slice);
    if (!head) return false;
    const name = readQualifiedName(text, pos + head[0].length);
    if (!name) return false;
    return (name.segments[name.segments.length - 1] ?? "").toLowerCase() === lower;
  }
  return false;
}

/** 跳过空白与普通注释；围栏行或 `@tags/@time` 元数据行视为硬边界返回 null。 */
function skipTriviaToStatement(text: string, pos: number): number | null {
  let i = pos;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const lineStart = text.lastIndexOf("\n", i - 1) + 1;
    const atLineHead = /^[ \t]*$/.test(text.slice(lineStart, i));
    if (atLineHead && ch === "`" && text.startsWith("```", i)) return null;
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      const lineEnd = nl < 0 ? text.length : nl;
      if (atLineHead && /^(?:--|\/\/)[ \t]*@(?:tags|time)\b/.test(text.slice(i, lineEnd))) return null;
      if (nl < 0) return null;
      i = nl + 1;
      continue;
    }
    return i;
  }
  return null;
}

/**
 * 从 afterSemi（CREATE TABLE 收口分号之后）起吸收同一张表的附属语句，返回最后一条
 * 附属语句分号之后的下标；没有返回 afterSemi。中间的空行/注释随语句体一并保留，
 * 但不把「非附属语句之前的注释」算进来（截断在最后一条附属语句的分号）。
 */
function attachedStatementsEnd(text: string, table: string, afterSemi: number): number {
  let pos = afterSemi;
  let last = afterSemi;
  for (;;) {
    const next = skipTriviaToStatement(text, pos);
    if (next === null) break;
    if (!attachedStatementMatches(text, next, table)) break;
    const semi = endOfStatement(text.slice(next));
    if (semi < 0) break;
    const cut = next + semi + 1;
    // 不能越过下一条 CREATE TABLE / 围栏 / 元数据行
    const bound = nextStatementBoundary(text, next + 1);
    if (bound >= 0 && bound < cut) break;
    last = cut;
    pos = cut;
  }
  return last;
}

/**
 * 一条 CREATE 语句的取值范围（相对语句起点）：分号收口、硬边界、残段兜底
 * （120_000 字符，0.37.2 前是 4000——会把无分号的长语句拦腰截断，勿回调小）
 * 三者取最早；`end` 带回游标推进量（parse 与 merge 共用同一套切法）。
 * 0.40.21：收口分号后紧跟同一张表的索引/注释/ALTER 语句时一并纳入（Oracle 导出形式）。
 */
function statementSpan(text: string, headEnd: number, table?: string): { cut: number; advance: number } {
  const semi = endOfStatement(text);
  let cut = semi >= 0 ? semi + 1 : Math.min(text.length, 120_000);
  const bound = nextStatementBoundary(text, headEnd);
  if (bound >= 0 && bound < cut) cut = bound;
  if (table && semi >= 0 && cut === semi + 1) cut = attachedStatementsEnd(text, table, cut);
  return { cut, advance: Math.max(cut, headEnd) };
}

/** 一段文本里出现的全部表名（保持出现顺序，去重；小写化便于匹配）。 */
export function extractTableNames(text: string): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  CREATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_RE.exec(text)) !== null) {
    // 限定名（schema.表名）归一到裸表名——收录弹窗的「识别到 N 张表」、
    // 同项目内的替换判定与库键同口径（0.39.16）
    const table = baseTableName(match[1]);
    if (!seen.has(table)) {
      seen.add(table);
      order.push(table);
    }
  }
  return order;
}

/** 表名（裸名/限定名/带包裹符）→ 匹配该表 CREATE 起点的正则（schema 可选）。 */
function tableAt(table: string, flags: string): RegExp {
  const base = baseTableName(table).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wrapped = `(?:\`${base}\`|"${base}"|\\[${base}\\]|${base})`;
  // schema 前缀任意段（每段可独立包裹）——`db.tbl` / `` `db`.`tbl` `` /
  // `cat.db.tbl` 都能匹配到裸名 tbl
  const schema = `(?:${IDENT}\\s*\\.\\s*)*`;
  return new RegExp(
    // 0.39.17 用户反馈「明明已经有标签了却显示无标签」的根因收口：名字后面
    // 必须是边界——旧正则的包裹符可选，`ids_task` 会匹配到 `` `ids_task_itf` ``
    // 的前缀，改标签/定位/删除都落到**另一张表**上（那张表恰好有 @tags 时，
    // 面板回「这条语句已经有这些标签了」，可当前行仍然无标签）。
    `create\\s+${CREATE_MOD}(?:table|view)\\s+(?:if\\s+not\\s+exists\\s+)?${schema}${wrapped}(?![A-Za-z0-9_$#.])`,
    flags,
  );
}

/** 在给定段落集合里找某张表**全部**出现的 CREATE 头（按文档序升序）。 */
function tableMatches(
  text: string,
  sections: DdlSection[],
  table: string,
): Array<{ at: number; headLen: number }> {
  const hits: Array<{ at: number; headLen: number }> = [];
  for (const section of sections) {
    const span = text.slice(section.from, section.to);
    const re = tableAt(table, "gi");
    for (let m = re.exec(span); m !== null; m = re.exec(span)) {
      hits.push({ at: section.from + m.index, headLen: m[0].length });
    }
  }
  return hits.sort((a, b) => a.at - b.at);
}

/** 在给定段落集合里找某张表**最后一次**出现的 CREATE 头（跨重复段落取绝对位置最大）。 */
function lastTableMatch(
  text: string,
  sections: DdlSection[],
  table: string,
): { at: number; headLen: number } | null {
  const hits = tableMatches(text, sections, table);
  return hits.length > 0 ? hits[hits.length - 1] : null;
}

/**
 * 同（项目, 表名）下第 occurrence 份的匹配（0.39.29）。0.39.21 起「同名新增」
 * 允许同段并存多份；项目段落退役后（迁移进块内 @tags 行）同名的多份几乎总是
 * 落在同一区域——(名, 项目) 不再唯一，面板行的 occurrence（解析序=文档序）是
 * 唯一区分键。occurrence=null/缺省 = 最后一次出现（收录替换/悬浮保存的语义）；
 * 越界返回 null（条目已被手动改动）。
 */
function occurrenceTableMatch(
  text: string,
  sections: DdlSection[],
  table: string,
  occurrence: number | null | undefined,
): { at: number; headLen: number } | null {
  const hits = tableMatches(text, sections, table);
  if (hits.length === 0) return null;
  if (occurrence == null) return hits[hits.length - 1];
  return hits[occurrence] ?? null;
}

/**
 * 把新的一批建表语句合进 DDL 笔记的现有文本（弹窗「收录」用）。
 *
 * 策略（0.34.13 多项目）：`project` 对整批语句生效（弹窗里选定的项目）。同名
 * 表的旧段在**目标项目的段落内**整段替换（旧 CREATE 到它的分号，分号定位同样
 * 跳过字符串/注释；多张表从后往前替换，位置不漂移）；段落内没有的追加到该段
 * 落末尾（下一个 `##` 标题之前），项目不存在就在文末新建 `## 项目` 段落；
 * 未分组（project = ""）没有段落时追加到文末——与单项目版行为一致。
 * `opts.time` 给**新追加**的语句写 `@time` 收录时间行（0.39；替换旧语句不动
 * 它原有的元数据块，收录时间保持第一次收录的时刻）。用户自己的说明文字原样
 * 保留。返回新文本；无变化返回原串（调用方据此跳过写盘）。
 */
export function mergeDdlIntoNote(
  existing: string,
  incoming: string,
  project = "",
  opts: { time?: string; tags?: string[]; mode?: "replace" | "append" } = {},
): string {
  const fresh = parseDdlTables(incoming);
  if (fresh.size === 0) return existing;
  // 收录弹窗选定的项目对整批生效；同表多次出现取最后一次（与旧约定一致）
  const batch = new Map<string, string>();
  for (const [table, entries] of fresh) {
    batch.set(table, entries[entries.length - 1].ddl);
  }

  let text = existing;
  const replaced = new Set<string>();
  // 0.39.17：同名项目段落可能重复（用户库笔记里 `## 海亮`/`## 中远` 各有十几段）——
  // 替换要跨**全部**目标段落找最后一次出现，不能只看第一个段落。
  // 0.39.21 用户反馈「虽然同名，但是内容不同呀」：mode=append 时**不走替换**，
  // 同名也作为新条目追加（旧条目原样保留，悬浮卡下拉可切换查看）
  const targets = matchingSections(ddlSections(text), project);
  if (opts.mode !== "append" && targets.length > 0) {
    const hits: Array<{ at: number; headLen: number; table: string; ddl: string }> = [];
    for (const [table, ddl] of batch) {
      const hit = lastTableMatch(text, targets, table);
      if (hit) {
        hits.push({ at: hit.at, headLen: hit.headLen, table, ddl });
        replaced.add(table);
      }
    }
    // 从后往前替换：前面的位置不受后面替换影响
    hits.sort((a, b) => b.at - a.at);
    for (const hit of hits) {
      const { advance } = statementSpan(text.slice(hit.at), hit.headLen, hit.table);
      text = text.slice(0, hit.at) + hit.ddl + text.slice(hit.at + advance);
    }
    // 0.39.20 收录替换补写标签：替换只换语句体（@tags/@time 元数据行在跨度外
    // 原样保留），弹窗里新填的标签此前会被整个丢掉（用户实锤「添加弹窗中设置了
    // 标签为什么还显示无标签」）。替换完成后的新位置按 **add 并集**补 @tags
    // 行——弹窗留空则原标签原样保留（applyStatementTags add 模式空标签直接
    // 返回）；@time 不动，保留旧版本的收录时间。
    if ((opts.tags?.length ?? 0) > 0) {
      const sectionsAfter = matchingSections(ddlSections(text), project);
      for (const [table] of batch) {
        if (!replaced.has(table)) continue;
        const hit = lastTableMatch(text, sectionsAfter, table);
        if (hit) {
          text = applyStatementTags(text, hit.at, project, opts.tags as string[], "sql", "add");
        }
      }
    }
  }

  const pending = [...batch].filter(([table]) => !replaced.has(table)).map(([, ddl]) => ddl);
  if (pending.length === 0) return text;
  // 0.39：新追加的语句带 @time 收录时间行（每条一行，替换旧语句不带——保留原时间）。
  // 0.39.8 收录弹窗支持一次输多个标签；0.39.17 起收录不再有项目段落，**单个
  // 标签也要写** @tags 行（没有段落名可回落了）。标签行在前、时间行在后，与
  // applyStatementTags 的块内次序一致
  const metaHead = [
    opts.tags && opts.tags.length > 0 ? tagsLineText("sql", opts.tags) : null,
    opts.time ? timeLineText("sql", opts.time) : null,
  ]
    .filter(Boolean)
    .join("\n");
  const block = pending
    .map((ddl) => (metaHead ? `${metaHead}\n${ddl}` : ddl))
    .join("\n\n");
  // 追加到**最后一个**同名段落末尾（0.39.17；旧实现追加进第一个，和新内容
  // 分散在重复段落里，用户翻笔记找不到）
  const sectionsNow = matchingSections(ddlSections(text), project);
  const targetNow = sectionsNow.length > 0 ? sectionsNow[sectionsNow.length - 1] : null;
  if (targetNow) {
    // 插到目标段落末尾：段落边界收干净空白，新语句用 ```sql 围栏块垫进去
    const insert = `\n\n\`\`\`sql\n${block}\n\`\`\`\n`;
    const head = text.slice(0, targetNow.to).replace(/\s*$/, "\n");
    const tail = text.slice(targetNow.to).replace(/^\n*/, "");
    return head + insert + tail;
  }
  // 项目还不存在：文末新建段落。未分组（""）也走到这里吗？不会——未分组
  // 段落永远存在（ddlSections 恒含 "" 段），只有具名项目才会新建
  const section = `\n\n## ${project}\n\n\`\`\`sql\n${block}\n\`\`\`\n`;
  return text.replace(/\s*$/, "") + section;
}

/** DDL 笔记的初始内容（第一次收录时创建）。 */
export function ddlNoteIntro(): string {
  return [
    "# 数据库表 DDL",
    "",
    "建表语句集中收录在这里（设置里可改路径、开关悬浮预览）。笔记里光标悬停在已收录的表名上，会浮动显示该表的建表语句；快捷键（默认 Ctrl+Alt+J，可改绑）弹窗可继续收录新的语句。",
    "",
  ].join("\n");
}

// -------------------------------------------------------- 管理面板配套（0.35.1）

/** 从语句文本里反查表名（面板显示用；显示完整限定名，库 Map 的键是裸名小写）。 */
export function ddlEntryName(ddl: string): string {
  return cleanTableName(CREATE_ONE.exec(ddl)?.[1] ?? "");
}

/**
 * 在库笔记里定位某项目下某张表的语句（面板「定位/删除/改标签」用）。
 *
 * 定位口径与收录替换一致：在**全部同名项目段落**里找**最后一次**出现的
 * CREATE 头（0.39.17：`## 海亮` 这类标题会重复出现，旧实现只看第一个段落，
 * 后面的语句定位/删除全部报「找不到」），再按同一套 statementSpan 切出语句体。
 * 返回 span（字符区间）与 line（0 基行号，openNoteAt 的行参数口径）；
 * 段落/表都不存在返回 null。
 */
export function locateDdlEntry(
  text: string,
  table: string,
  project = "",
  occurrence?: number | null,
): { from: number; to: number; line: number } | null {
  const hit = occurrenceTableMatch(text, matchingSections(ddlSections(text), project), table, occurrence);
  if (!hit) return null;
  const { cut } = statementSpan(text.slice(hit.at), hit.headLen, table);
  return { from: hit.at, to: hit.at + cut, line: newlineCount(text, hit.at) };
}

/**
 * 从库笔记里删除某项目下某张表的语句（面板删除用）。
 *
 * 删语句本体 + 行尾换行 + 紧跟的整行空白行（不留双空行）；语句删空导致围栏块
 * 只剩语言标签行时把整块围栏拿掉。返回新文本与语句原所在行（0 基）；
 * 找不到返回 null（调用方提示），原文不动。
 */
export function removeDdlEntry(
  existing: string,
  table: string,
  project = "",
  occurrence?: number | null,
): { text: string; line: number } | null {
  const hit = locateDdlEntry(existing, table, project, occurrence);
  if (!hit) return null;
  // 0.39：语句上方的元数据块（@tags/@time）一并删除（否则留下孤立注释行）
  const meta = metaBlockAbove(existing, hit.from);
  const from = meta ? meta.start : hit.from;
  let end = hit.to;
  // 语句自己的行尾换行
  if (existing.startsWith("\r\n", end)) end += 2;
  else if (existing[end] === "\n") end += 1;
  // 之后的整行空白行一并吞掉（不产生连续空行；内容行/围栏行即停）
  for (;;) {
    const nl = existing.indexOf("\n", end);
    const lineEnd = nl < 0 ? existing.length : nl + 1;
    if (lineEnd === end || existing.slice(end, lineEnd).trim() !== "") break;
    end = lineEnd;
  }
  let text = existing.slice(0, from) + existing.slice(end);
  text = dropEmptyFence(text, from);
  return { text, line: hit.line };
}

/**
 * 删空语句后清理只剩语言标签行的空围栏块（```sql / ```java）。
 * 从 at 往前找最近的围栏开头、往后找闭合，体内只剩空白才动；找不到/还有
 * 内容一律原样返回。
 */
export function dropEmptyFence(text: string, at: number): string {
  const openAt = text.lastIndexOf("```", Math.max(0, at - 1));
  if (openAt < 0) return text;
  const closeAt = text.indexOf("```", at);
  if (closeAt < 0) return text;
  const body = text.slice(openAt + 3, closeAt);
  const nl = body.indexOf("\n");
  if (nl < 0) return text;
  if (!/^[ \t]*(sql|java)?[ \t]*$/.test(body.slice(0, nl))) return text;
  if (!/^\s*$/.test(body.slice(nl + 1))) return text;
  let start = text.lastIndexOf("\n", openAt) + 1;
  // 围栏前若正好留了一个空行，收掉一个避免双空行
  if (text.slice(0, start).endsWith("\n\n")) start -= 1;
  let end = closeAt + 3;
  if (text[end] === "\r") end += 1;
  if (text[end] === "\n") end += 1;
  return text.slice(0, start) + text.slice(end);
}

/** pos 之前的换行数（= 0 基行号；CRLF 也按一个换行算）。 */
function newlineCount(text: string, pos: number): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) count += 1;
  return count;
}

// -------------------------------------------------------- 悬浮配套纯函数
//
// 放在这个纯模块里（而不是 ddlHover.ts）：Node 侧 verify 直接断言，不必拉起
// @codemirror/view。

/**
 * 建表语句的表级 COMMENT（0.38 用户反馈「通常会有 comment 说明表的作用，考虑
 * 在弹窗标题处添加表的 comment」）：取**最后一个右括号**之后（列定义结束后的
 * 表选项区）第一个 COMMENT='…' 的值，'' 转义还原成单引号。列内 COMMENT 不算
 * （都落在末括号之前）；没有表级 COMMENT 返回 null。
 * 0.40.21：Oracle 风格 `COMMENT ON TABLE <表> IS '…'`（收录时会跟 CREATE TABLE
 * 一起进条目）同样认，优先取它。
 */
export function tableCommentOf(ddl: string): string | null {
  const oracle = /COMMENT\s+ON\s+TABLE\s+(?:(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$#]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$#]*))*)\s+IS\s+'((?:[^']|'')*)'/i.exec(
    ddl,
  );
  if (oracle) {
    const text = oracle[1].replace(/''/g, "'").trim();
    if (text) return text;
  }
  const closeAt = ddl.lastIndexOf(")");
  if (closeAt < 0) return null;
  const tail = ddl.slice(closeAt);
  const hit = /COMMENT\s*=\s*'((?:[^']|'')*)'/i.exec(tail);
  if (!hit) return null;
  const text = hit[1].replace(/''/g, "'").trim();
  return text || null;
}

// -------------------------------------------------------- 表结构解析（0.40.23）
//
// 用户需求（12-30 10:19）「这个 ddl 弹窗现在显示的是原始 ddl，增加一个功能能够
// 显示表的结构信息。参考 dbx」：把 CREATE TABLE 的列定义 + 附属 COMMENT ON
// COLUMN 解析成 dbx 表结构页那种行（列名/类型/可空/默认值/注释/主键）。
// 解析放在纯函数模块（Node 侧 verify 直接断言），DOM 装配在 ddlTip.ts。

/** 表结构的一列（0.40.23 结构视图）。 */
export interface DdlColumn {
  /** 列名（去引号/反引号/方括号，保留原大小写）。 */
  name: string;
  /** 类型原文（VARCHAR2(30 BYTE) / TIMESTAMP(6) WITH TIME ZONE 等），空白归一成单空格。 */
  type: string;
  /** 可空（NOT NULL 或主键列为 false——数据库里主键必非空）。 */
  nullable: boolean;
  /** 默认值表达式原文；无默认值（或 DEFAULT NULL）为 null。 */
  defaultValue: string | null;
  /** 列注释（MySQL 内联 COMMENT 或 Oracle COMMENT ON COLUMN）；无则 null。 */
  comment: string | null;
  /** 主键列（列内联 PRIMARY KEY 或表级 PRIMARY KEY 约束）。 */
  primaryKey: boolean;
}

/** 列约束/表选项关键字的起点（列类型与默认值的分界）。 */
const COL_CONSTRAINT_RE =
  /^(?:not\s+null\b|null\b|default\b|primary\s+key\b|unique\b|check\b|references\b|constraint\b|comment\b|enable\b|disable\b|generated\b|auto_increment\b|autoincrement\b|on\s+update\b|collate\b|character\s+set\b|charset\b|visible\b|invisible\b|identity\b|storage\b|encrypt\b)/i;

/** 顶层「约束/索引段」（不是列定义）：CONSTRAINT/PRIMARY KEY/KEY/INDEX… 开头。 */
const KEY_SEGMENT_RE =
  /^(?:constraint|primary\s+key|unique|foreign\s+key|key|index|fulltext|spatial|check|period|like)\b/i;

/** 跳过一段 SQL 单引号字符串（'' 转义），返回闭合引号之后的位置。 */
function skipSqlString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === "'") {
      if (text[j + 1] === "'") {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return text.length;
}

/**
 * 在 text 里从 from 起找第一个「顶层」（不在括号、字符串、引号标识符、方括号内）
 * 且位于词首的 re 匹配；找不到返回 -1。re 必须以 ^ 开头。
 */
function findTopLevel(text: string, from: number, re: RegExp): number {
  let depth = 0;
  let i = from;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "'") {
      i = skipSqlString(text, i);
      continue;
    }
    if (ch === '"' || ch === "`") {
      const close = text.indexOf(ch, i + 1);
      i = close < 0 ? n : close + 1;
      continue;
    }
    if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      i = close < 0 ? n : close + 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      if (i === from || !/[A-Za-z0-9_$#]/.test(text[i - 1])) {
        if (re.exec(text.slice(i, i + 64))) return i;
      }
      while (i < n && /[A-Za-z0-9_$#]/.test(text[i])) i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** 标识符首段（引号/反引号/方括号/裸名）匹配。 */
const IDENT_HEAD_RE = /^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$#]*))/;

/** 裸列名（去包裹符，小写；用于主键列清单/COMMENT 匹配）。 */
function bareColumnKey(raw: string): string {
  const m = IDENT_HEAD_RE.exec(raw.trim());
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4] ?? "").toLowerCase();
}

/** CREATE TABLE 的括号体（括号平衡，跳过字符串/引号标识符/注释）；没有返回 null。 */
function createTableBody(ddl: string): string | null {
  const head = CREATE_TABLE_ONE.exec(ddl);
  if (!head) return null;
  let open = head.index + head[0].length;
  const n = ddl.length;
  while (open < n && ddl[open] !== "(") {
    if (ddl[open] === ";") return null;
    open += 1;
  }
  if (open >= n) return null;
  const start = open + 1;
  let depth = 0;
  let i = open;
  while (i < n) {
    const ch = ddl[i];
    if (ch === "'") {
      i = skipSqlString(ddl, i);
      continue;
    }
    if (ch === '"' || ch === "`") {
      const close = ddl.indexOf(ch, i + 1);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (ch === "[") {
      const close = ddl.indexOf("]", i + 1);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (ch === "-" && ddl[i + 1] === "-") {
      const nl = ddl.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && ddl[i + 1] === "*") {
      const close = ddl.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return ddl.slice(start, i);
      i += 1;
      continue;
    }
    i += 1;
  }
  return null;
}

/** 括号体按顶层逗号切分成列/约束段（注释丢弃但保留一个空格防词粘连）。 */
function splitColumnDefs(body: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let i = 0;
  const n = body.length;
  while (i < n) {
    const ch = body[i];
    if (ch === "'") {
      const end = skipSqlString(body, i);
      cur += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "`") {
      const close = body.indexOf(ch, i + 1);
      const end = close < 0 ? n : close + 1;
      cur += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "[") {
      const close = body.indexOf("]", i + 1);
      const end = close < 0 ? n : close + 1;
      cur += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "-" && body[i + 1] === "-") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      cur += " ";
      continue;
    }
    if (ch === "/" && body[i + 1] === "*") {
      const close = body.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
      cur += " ";
      continue;
    }
    if (ch === "(") {
      depth += 1;
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  if (cur.trim()) out.push(cur);
  return out.map((part) => part.trim()).filter(Boolean);
}

/**
 * 建表语句 → 表结构列清单（0.40.23 结构视图）。
 *
 * 口径：CREATE TABLE 括号体内按顶层逗号切段；约束/索引段只提取 PRIMARY KEY 列清单；
 * 其余段按「列名 + 类型 + 约束」解析——类型截到第一个顶层约束关键字（NOT NULL /
 * DEFAULT / COMMENT / ENABLE…），类型里 `TIMESTAMP (6)` 规范成 `TIMESTAMP(6)` 对齐
 * dbx 显示；默认值取 DEFAULT 后到下一个顶层约束关键字前的原文（DEFAULT NULL 视为
 * 无默认值）；注释先认 MySQL 内联 COMMENT，再看整段文本里的 Oracle 风格
 * `COMMENT ON COLUMN <表>.<列> IS '…'` 覆盖。主键列（内联或表级约束）标记
 * primaryKey 且 nullable=false。
 */
export function parseDdlColumns(ddl: string): DdlColumn[] {
  const body = createTableBody(ddl);
  if (!body) return [];
  const columns: DdlColumn[] = [];
  const pkSet = new Set<string>();
  const segments = splitColumnDefs(body);
  const pending: { name: string; key: string; type: string; notNull: boolean; inlinePk: boolean; defaultValue: string | null; comment: string | null }[] = [];
  for (const seg of segments) {
    if (KEY_SEGMENT_RE.test(seg)) {
      // 表级主键约束：CONSTRAINT "PK" PRIMARY KEY ("ID", "X")
      const pk = /primary\s+key\s*\(([^)]*)\)/i.exec(seg);
      if (pk) {
        for (const part of pk[1].split(",")) {
          const key = bareColumnKey(part);
          if (key) pkSet.add(key);
        }
      }
      continue;
    }
    const head = IDENT_HEAD_RE.exec(seg);
    if (!head) continue;
    const name = head[1] ?? head[2] ?? head[3] ?? head[4] ?? "";
    const rest = seg.slice(head[0].length).trimStart();
    const cut = findTopLevel(rest, 0, COL_CONSTRAINT_RE);
    const type = (cut < 0 ? rest : rest.slice(0, cut)).trim().replace(/\s+/g, " ").replace(/\s+\(/g, "(");
    if (!name || !type) continue;
    const constraints = cut < 0 ? "" : rest.slice(cut);
    const notNull = findTopLevel(constraints, 0, /^not\s+null\b/i) >= 0;
    const inlinePk = findTopLevel(constraints, 0, /^primary\s+key\b/i) >= 0;
    // 默认值：DEFAULT 后到下一个顶层约束关键字（括号内/字符串内关键字不截断）
    let defaultValue: string | null = null;
    const dpos = findTopLevel(constraints, 0, /^default\b/i);
    if (dpos >= 0) {
      let p = dpos + "default".length;
      while (p < constraints.length && /\s/.test(constraints[p])) p += 1;
      const next = findTopLevel(constraints, p, COL_CONSTRAINT_RE);
      const raw = constraints.slice(p, next < 0 ? constraints.length : next).trim();
      if (raw && !/^null$/i.test(raw)) defaultValue = raw;
    }
    // 内联注释：COMMENT '…'（'' 转义还原）
    let comment: string | null = null;
    const cpos = findTopLevel(constraints, 0, /^comment\b/i);
    if (cpos >= 0) {
      let p = cpos + "comment".length;
      while (p < constraints.length && /\s/.test(constraints[p])) p += 1;
      if (constraints[p] === "'") {
        const end = skipSqlString(constraints, p);
        const text = constraints.slice(p + 1, end - 1).replace(/''/g, "'").trim();
        if (text) comment = text;
      }
    }
    pending.push({ name, key: name.toLowerCase(), type, notNull, inlinePk, defaultValue, comment });
  }
  // Oracle 风格 COMMENT ON COLUMN <表>.<列> IS '…'（可带 schema 前缀）
  const byKey = new Map(pending.map((col) => [col.key, col]));
  const commentRe = /comment\s+on\s+column\s+/gi;
  let cm: RegExpExecArray | null;
  while ((cm = commentRe.exec(ddl)) !== null) {
    const name = readQualifiedName(ddl, cm.index + cm[0].length);
    if (!name) continue;
    let j = name.end;
    while (j < ddl.length && /\s/.test(ddl[j])) j += 1;
    if (ddl.slice(j, j + 2).toLowerCase() !== "is") continue;
    let p = j + 2;
    while (p < ddl.length && /\s/.test(ddl[p])) p += 1;
    if (ddl[p] !== "'") continue;
    const end = skipSqlString(ddl, p);
    const colKey = (name.segments[name.segments.length - 1] ?? "").toLowerCase();
    const text = ddl.slice(p + 1, end - 1).replace(/''/g, "'").trim();
    const col = byKey.get(colKey);
    if (col && text) col.comment = text;
  }
  for (const col of pending) {
    const primaryKey = col.inlinePk || pkSet.has(col.key);
    columns.push({
      name: col.name,
      type: col.type,
      nullable: primaryKey ? false : !col.notNull,
      defaultValue: col.defaultValue,
      comment: col.comment,
      primaryKey,
    });
  }
  return columns;
}

/** 文本里第一个已收录的表名：单元格内容可能是「ids_task、ids_task_itf」这类
 * 复合文本，逐词试库；找不到返回 null。 */
export function tableWordInText(text: string, tables: DdlLibrary): string | null {
  for (const rawToken of text.toLowerCase().split(/[^a-z0-9_$.]+/)) {
    // 0.39.40 用户反馈「表名或者实体名后面紧跟一个 . 无法出现 ddl 弹窗」：
    // 分割保留点（schema.表名 前缀），句尾点会留在 token 尾部（`tbl.`）——
    // 整串和最后一段都查不到，剥掉尾点再查。
    const token = rawToken.replace(/\.+$/, "");
    if (!token) continue;
    if (tables.has(token)) return token;
    // 0.39.16：文本里是 `schema.表名`、库里键是裸表名（或反过来）——按最后
    // 一段再查一次；返回库键（弹窗标题与保存目标都按它）
    // 0.39.40 用户反馈「表名或者实体名后面紧跟一个 . 无法出现 ddl 弹窗」：
    // `表名.字段` 也要命中表名——按点拆段从**最后一段往前**依次试库（schema
    // 前缀与字段后缀两个方向都覆盖，最近的裸名优先）。
    const parts = token.split(".").filter((part) => part.length > 0);
    if (parts.length > 1) {
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (tables.has(parts[i])) return parts[i];
      }
    }
  }
  return null;
}

/** SQL 着色的 token（0.32）：kw 关键字 / str 字符串 / id 反引号标识符 / num 数字 / cmt 行注释。 */
export interface SqlToken {
  /** token 起点在原文中的下标（渲染按它穿插未着色的普通文本）。 */
  from: number;
  text: string;
  cls: "kw" | "str" | "id" | "num" | "cmt";
}

const SQL_KEYWORDS = new Set([
  // 语句与约束
  "create", "table", "if", "not", "exists", "primary", "key", "unique", "foreign",
  "references", "constraint", "default", "null", "comment", "engine", "using",
  "auto_increment", "charset", "collate", "on", "delete", "update", "cascade",
  "restrict", "index", "fulltext", "partition", "by", "begin", "end",
  // 类型
  "int", "integer", "tinyint", "smallint", "mediumint", "bigint", "decimal",
  "numeric", "float", "double", "bit", "char", "varchar", "text", "tinytext",
  "mediumtext", "longtext", "blob", "tinyblob", "mediumblob", "longblob",
  "date", "datetime", "timestamp", "time", "year", "boolean", "bool", "enum",
  "json", "serial", "real",
  // 常见表选项值
  "btree", "hash", "innodb", "myisam", "memory", "current_timestamp",
  "unsigned", "zerofill", "generated", "always", "virtual", "stored", "as",
]);

/**
 * DDL 文本 → 着色 token 序列（纯函数）。规则刻意简单：`--` 行注释、'...'
 * 字符串、\`...\` 标识符、数字、关键字（词边界 + 大小写不敏感）；未分类的
 * 片段不出现在结果里（DOM 渲染时按原文顺序穿插普通文本节点）。
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const out: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      let end = sql.indexOf("\n", i);
      if (end < 0) end = sql.length;
      out.push({ from: i, text: sql.slice(i, end), cls: "cmt" });
      i = end;
      continue;
    }
    if (ch === "'" || ch === "`") {
      let end = sql.indexOf(ch, i + 1);
      while (end >= 0 && sql[end - 1] === "\\") end = sql.indexOf(ch, end + 1);
      const stop = end < 0 ? sql.length : end + 1;
      const slice = sql.slice(i, stop);
      const nl = slice.indexOf("\n");
      if (nl >= 0) {
        // 落单引号（没有同行收口）：按普通文本走
        i += nl;
        continue;
      }
      out.push({ from: i, text: slice, cls: ch === "'" ? "str" : "id" });
      i = stop;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[0-9a-fA-Fx.]/.test(sql[end])) end += 1;
      out.push({ from: i, text: sql.slice(i, end), cls: "num" });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
      const word = sql.slice(i, end);
      if (SQL_KEYWORDS.has(word.toLowerCase())) {
        out.push({ from: i, text: word, cls: "kw" });
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * Java 实体库查词（0.39.46 从 ddlHover 迁到纯函数模块，供悬浮与批测共用）：
 * 先原名精确命中，再退到大小写不敏感匹配（0.35.3「手打的 hocrTaskItf 与库里的
 * HocrTaskItf 大小写不同」——着色层 ddlMark 不区分大小写，悬浮查库必须同口径）；
 * 都失败时按点拆段**从右往左逐段试**：`pkg.Foo`（前缀限定）、`Foo.`（句尾点）、
 * `Foo.field`（类名.字段名，12-03 17:19 用户实锤）三种形态都能命中。
 *
 * 12-16 用户反馈「报错」：命中回退词（`Foo.class` / 小写词）后弹窗的 title/保存
 * 校验仍用原始词 → 保存时 `parseClassLibrary(edited).get(raw)` 查不到类名、
 * 报「没有识别到这个类的定义」。查词彻底拆出 {@link javaClassNameFor} 返回
 * **库里的真实类名**，悬浮弹窗的 word 用它（不是 raw）。
 */
export function javaClassNameFor(
  classes: Map<string, DdlEntry[]> | undefined,
  raw: string,
): string | undefined {
  if (!classes) return undefined;
  const lookup = (name: string): string | undefined => {
    if (classes.has(name)) return name;
    const lower = name.toLowerCase();
    for (const key of classes.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    return undefined;
  };
  const direct = lookup(raw);
  if (direct) return direct;
  const segments = raw.split(".");
  if (segments.length < 2) return undefined;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const candidate = segments[i].trim();
    if (!candidate || candidate === raw.trim()) continue;
    const hit = lookup(candidate);
    if (hit) return hit;
  }
  return undefined;
}

export function javaEntriesFor(
  classes: Map<string, DdlEntry[]> | undefined,
  raw: string,
): DdlEntry[] | undefined {
  const name = javaClassNameFor(classes, raw);
  return name ? classes?.get(name) : undefined;
}
