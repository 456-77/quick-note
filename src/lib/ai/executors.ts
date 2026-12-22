/**
 * 工具执行器（P1，全部在 TS 侧统一入口）。
 *
 * owner="rust" 的工具走现有 Tauri 命令（底层就是 vault.rs 的同一批函数）；
 * owner="ts" 的工具走编辑器回调 / 写盘网关。未来 rig 引擎接进来时，读工具
 * 直接调 Rust 函数，写工具仍回来走这里的同一套语义。
 */

import moment from "moment";
import {
  createNote,
  httpRequest,
  listEntries,
  readBinary,
  readDocxText,
  readNote,
  readNoteOptional,
  runShellCommand,
  searchVault,
  writeAttachment,
  writeNote,
} from "../api";
import { aiRecognizeImage } from "../aiVision";
import { encodeBase64 } from "../formatJson";
import { extractPdfText } from "../pdfText";
import { getSettings } from "../settings";
import {
  appendMemoryEntry,
  removeMemoryEntry,
  resolveMemoryPath,
} from "./memory";
import { readMemoryNote, writeMemoryNote } from "./memoryStore";
import { countTextLines } from "./changes";
import {
  localAbsolutePath,
  resolveResourceRelative,
  resolveWikiRelative,
  type LivePreviewContext,
} from "../paths";
import {
  base64ByteLength,
  extractImageRefs,
  extractRemoteImageUrls,
  imageMimeOf,
  isImagePath,
  isRemoteImageUrl,
  mimeFromContentType,
  mimeFromImageUrl,
  type ImageRef,
} from "./images";
import { clipText, normalizeVaultPath, splitNotePath } from "./paths";
import { describeDomainToolCall, runDomainTool } from "./domainExecutors";
import { readChatAttachment } from "./attachmentStore";
import type { AgentChatAttachment, ToolDef, ToolResult, ToolRuntime } from "./types";
import { buildBingQueries, parseBingRss, type WebSearchHit } from "./webSearch";
import { enqueueVaultWrite, releasePath, tryAcquirePath } from "./writeGateway";

const OWNER = "agent-ts";

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function requireVault(runtime: ToolRuntime): string {
  if (!runtime.vault) throw new Error("当前没有打开的仓库");
  return runtime.vault;
}

function errorResult(summary: string, error: string): ToolResult {
  return { ok: false, summary, error };
}

function okResult(summary: string, data?: string, path?: string): ToolResult {
  return { ok: true, summary, data, path };
}

function charCount(value: unknown): number {
  return typeof value === "string" ? value.length : 0;
}

/** 给确认弹窗/工具卡片用的一行人类可读摘要。 */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "search_notes":
      return `搜索「${String(args.query ?? "")}」`;
    case "read_note":
      return `读取 ${String(args.path ?? "")}`;
    case "list_notes":
      return args.folder ? `列出 ${String(args.folder)} 下的文件` : "列出仓库文件";
    case "get_current_context":
      return "读取当前编辑器上下文";
    case "open_note":
      return `打开 ${String(args.path ?? "")}`;
    case "insert_at_cursor":
      return `插入文本（${charCount(args.text)} 字符）到当前笔记`;
    case "replace_selection":
      return `替换选中文本（${charCount(args.text)} 字符）`;
    case "append_to_note":
      return `追加到 ${String(args.path ?? "")}（${charCount(args.text)} 字符）`;
    case "create_note":
      return `新建 ${String(args.path ?? "")}`;
    case "web_search":
      return `搜索「${String(args.query ?? "")}」`;
    case "run_command":
      return `执行命令：${String(args.command ?? "").slice(0, 200)}`;
    case "list_note_images":
      return `列出 ${String(args.path ?? "")} 里的图片`;
    case "recognize_image": {
      const target = String(args.url ?? args.path ?? "");
      return `识别图片 ${target}`;
    }
    case "read_document":
      return `阅读文档 ${String(args.path ?? "")}`;
    case "remember":
      return `记住：${String(args.text ?? "").slice(0, 120)}`;
    case "forget":
      return `忘记：${String(args.text ?? "").slice(0, 120)}`;
    case "save_attachment": {
      const picked = String(args.attachment ?? "").trim();
      const target = String(args.path ?? "").trim();
      return `保存聊天附件${picked ? `「${picked}」` : ""}${target ? ` 到 ${target}` : "到仓库"}`;
    }
    default:
      return describeDomainToolCall(name, args) ?? name;
  }
}

async function searchNotes(def: ToolDef, args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const query = asString(args.query)?.trim();
  if (!query) return errorResult("搜索失败", "query 不能为空");
  const limit = asInt(args.limit, 8, 1, 30);
  const hits = await searchVault(requireVault(runtime), query, limit);
  if (hits.length === 0) {
    return okResult(`没有找到「${query}」`, `没有找到包含「${query}」的笔记。`);
  }
  const lines = [`搜索「${query}」：命中 ${hits.length} 个文件`, ""];
  for (const hit of hits) {
    lines.push(`- ${hit.path}（${hit.count} 处）`);
    for (const sample of hit.samples) {
      lines.push(`  第 ${sample.line + 1} 行: ${sample.text.trim().slice(0, 240)}`);
    }
  }
  const data = clipText(lines.join("\n"), def.maxOutputChars);
  return okResult(`找到 ${hits.length} 个文件`, data);
}

async function readNoteTool(def: ToolDef, args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const path = normalizeVaultPath(args.path);
  if (!path) return errorResult("读取失败", "path 必须是仓库相对路径");
  const note = await readNote(requireVault(runtime), path);
  const lines = note.content.split(/\r?\n/);
  if (note.content === "") return okResult(`已读取 ${path}（空文件）`, `${path} 是空文件。`, path);
  const offset = asInt(args.offset, 1, 1, Math.max(1, lines.length));
  const limit = asInt(args.limit, 400, 1, 800);
  const start = Math.min(offset, lines.length);
  const end = Math.min(lines.length, start + limit - 1);
  const body = lines.slice(start - 1, end).join("\n");
  const header = `${path}（第 ${start}-${end} 行 / 共 ${lines.length} 行）`;
  const data = clipText(`${header}\n\n${body}`, def.maxOutputChars);
  return okResult(`已读取 ${path}（${start}-${end}/${lines.length} 行）`, data, path);
}

/**
 * read_week_diaries（0.39.46 用户需求「给 agent 添加一个工具调用，专门用来总结
 * 一周的日记，生成一份周记，同时可以让用户选择哪一周，默认当前一周」）：
 * 把一周的日记正文、周记目标路径与现有周记内容一次交给模型，模型据此写周记。
 */
async function readWeekDiaries(def: ToolDef, args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  if (!runtime.weekInfo) return errorResult("读取失败", "周记模块未连接（当前环境没有日记配置）");
  const vault = requireVault(runtime);
  const raw = asString(args.week)?.trim() ?? "";
  const monday = resolveMondayISO(raw);
  if (!monday) {
    return errorResult("读取失败", "week 需要 2026-W45 或 2026-11-03 这样的格式（省略 = 当前周）");
  }
  const info = runtime.weekInfo(monday);
  const parts: string[] = [];
  parts.push(`周标识：${info.weekKey}（周一 ${monday}）`);
  parts.push(`周记文件：${info.weeklyPath}`);
  parts.push(`日记数量：${info.dailyPaths.length}`);
  let total = 0;
  let clipped = false;
  for (const path of info.dailyPaths) {
    try {
      const note = await readNote(vault, path);
      const text = note.content.trim();
      if (!text) continue;
      if (total + text.length > 30000) {
        clipped = true;
        break;
      }
      parts.push(`\n===== ${path} =====\n${text}`);
      total += text.length;
    } catch {
      // 单篇读失败跳过，不影响整周汇总
    }
  }
  if (clipped) parts.push("\n（日记总长超过 30000 字符，后续日记已省略；需要细节可再用 read_note 精读）");
  if (info.dailyPaths.length === 0) parts.push("\n（该周没有日记文件）");
  const existing = await readNoteOptional(vault, info.weeklyPath).catch(() => null);
  if (existing) {
    parts.push(`\n===== 现有周记（${info.weeklyPath}）=====\n${existing.content.trim()}`);
  } else {
    parts.push(`\n（该周还没有周记文件；可用 create_note 或 insert_at_cursor 把总结写到 ${info.weeklyPath}）`);
  }
  return okResult(
    `已汇总 ${info.weekKey} 周记素材（${info.dailyPaths.length} 篇日记）`,
    clipText(parts.join("\n"), def.maxOutputChars),
    info.weeklyPath,
  );
}

/** 把工具参数里的 week 归一成该周周一的 YYYY-MM-DD（空 = 当前周）。 */
function resolveMondayISO(raw: string): string | null {
  if (!raw) return moment().startOf("isoWeek").format("YYYY-MM-DD");
  const weekMatch = /^(\d{4})-w(\d{1,2})$/i.exec(raw);
  if (weekMatch) {
    const parsed = moment(`${weekMatch[1]}-W${weekMatch[2].padStart(2, "0")}`, "GGGG-[W]WW", true);
    return parsed.isValid() ? parsed.startOf("isoWeek").format("YYYY-MM-DD") : null;
  }
  const day = moment(raw, ["YYYY-MM-DD", "YYYY/MM/DD"], true);
  if (!day.isValid()) return null;
  return day.startOf("isoWeek").format("YYYY-MM-DD");
}

async function listNotes(def: ToolDef, args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const folderRaw = asString(args.folder)?.trim();
  const folder = folderRaw ? normalizeVaultPath(folderRaw) : "";
  if (folderRaw && !folder) return errorResult("列出失败", "folder 必须是仓库相对路径");
  const limit = asInt(args.limit, 100, 1, 300);
  const entries = await listEntries(requireVault(runtime));
  const files = entries
    .filter((entry) => !entry.isDir)
    .filter((entry) => (folder ? entry.path === folder || entry.path.startsWith(`${folder}/`) : true))
    .map((entry) => entry.path)
    .sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  if (files.length === 0) {
    return okResult(folder ? `${folder} 下没有文件` : "仓库里没有文件", "没有匹配的文件。");
  }
  const shown = files.slice(0, limit);
  const lines = [...shown];
  if (files.length > shown.length) lines.push(`…还有 ${files.length - shown.length} 个文件未列出`);
  return okResult(`共 ${files.length} 个文件，列出 ${shown.length} 个`, clipText(lines.join("\n"), def.maxOutputChars));
}

function getCurrentContext(def: ToolDef, runtime: ToolRuntime): ToolResult {
  const ctx = runtime.getContext();
  const payload = {
    vaultName: ctx.vaultName,
    currentPath: ctx.currentPath,
    openTabs: ctx.openTabs.slice(0, 40),
    currentTags: ctx.currentTags,
    selection: ctx.selection
      ? { label: ctx.selection.label, text: clipText(ctx.selection.text, 8000) }
      : null,
  };
  const data = clipText(JSON.stringify(payload, null, 2), def.maxOutputChars);
  const summary = ctx.currentPath
    ? `当前笔记：${ctx.currentPath}${ctx.selection ? `；选区：${ctx.selection.label}` : "；无选区"}`
    : "当前没有打开的笔记";
  return okResult(summary, data, ctx.currentPath ?? undefined);
}

async function openNoteTool(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const path = normalizeVaultPath(args.path);
  if (!path) return errorResult("打开失败", "path 必须是仓库相对路径");
  const note = await readNoteOptional(requireVault(runtime), path);
  if (!note) return errorResult("打开失败", `仓库里没有 ${path}`);
  runtime.openNote(path);
  return okResult(`已打开 ${path}`, `已切换到 ${path}。`, path);
}

function insertAtCursor(args: Record<string, unknown>, runtime: ToolRuntime): ToolResult {
  const text = asString(args.text);
  if (text === null || text === "") return errorResult("插入失败", "text 不能为空");
  const result = runtime.editorInsert(text);
  if (!result.ok) return errorResult(result.message, result.message);
  // 0.39.61 变更汇总：插入行数在调用点就能精确统计（不做文件备份）
  return {
    ...okResult(result.message, result.message, result.path ?? undefined),
    fileChanges: result.path
      ? [
          {
            path: result.path,
            kind: "modify",
            added: result.added ?? countTextLines(text),
            removed: result.removed ?? 0,
          },
        ]
      : undefined,
  };
}

function replaceSelection(args: Record<string, unknown>, runtime: ToolRuntime): ToolResult {
  const text = asString(args.text);
  if (text === null) return errorResult("替换失败", "text 必须是字符串");
  const result = runtime.editorReplaceSelection(text);
  if (!result.ok) return errorResult(result.message, result.message);
  return {
    ...okResult(result.message, result.message, result.path ?? undefined),
    fileChanges: result.path
      ? [
          {
            path: result.path,
            kind: "modify",
            added: result.added ?? countTextLines(text),
            removed: result.removed ?? 0,
          },
        ]
      : undefined,
  };
}

async function appendToNote(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const path = normalizeVaultPath(args.path);
  if (!path) return errorResult("追加失败", "path 必须是仓库相对路径");
  const text = asString(args.text);
  if (text === null || text === "") return errorResult("追加失败", "text 不能为空");
  const blankLine = asBool(args.blankLine, true);

  // 打开中的笔记必须走编辑器（buffer 是权威，Rust 直写会被 autosave 覆盖）；
  // 在标签栏但不在当前窗格时让模型/用户先切过去，不要偷偷写盘。
  if (runtime.isOpenPath(path)) {
    const result = runtime.editorAppend(path, text);
    if (result.ok) {
      return {
        ...okResult(result.message, result.message, path),
        fileChanges: [
          {
            path,
            kind: "modify",
            added: result.added ?? countTextLines(text),
            removed: result.removed ?? 0,
          },
        ],
      };
    }
    return errorResult(result.message, `${result.message}；请先切换到该笔记再试`);
  }

  const vault = requireVault(runtime);
  if (!tryAcquirePath(path, OWNER)) return errorResult("追加失败", `${path} 正被另一个任务修改，请稍后重试`);
  try {
    return await enqueueVaultWrite(async () => {
      const note = await readNote(vault, path);
      const eol = note.lineEnding === "crlf" ? "\r\n" : note.lineEnding === "cr" ? "\r" : "\n";
      const body = text.replace(/\r\n?/g, "\n").replace(/\n/g, eol);
      const separator =
        note.content === ""
          ? ""
          : blankLine
            ? note.content.endsWith(eol + eol)
              ? ""
              : note.content.endsWith(eol)
                ? eol
                : eol + eol
            : note.content.endsWith(eol)
              ? ""
              : eol;
      const next = note.content + separator + body + (body.endsWith(eol) ? "" : eol);
      await writeNote(vault, path, next, note.hasBom);
      return {
        ...okResult(`已追加到 ${path}`, `已追加 ${text.length} 字符到 ${path}。`, path),
        fileChanges: [{ path, kind: "modify", added: countTextLines(text), removed: 0 }],
      };
    });
  } finally {
    releasePath(path, OWNER);
  }
}

async function createNoteTool(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  let path = normalizeVaultPath(args.path);
  if (!path) return errorResult("新建失败", "path 必须是仓库相对路径");
  if (!/\.md$/i.test(path)) path += ".md";
  const parts = splitNotePath(path);
  if (!parts) return errorResult("新建失败", "路径不合法");
  const content = asString(args.content) ?? "";
  const vault = requireVault(runtime);
  const created = await enqueueVaultWrite(async () => {
    const actual = await createNote(vault, parts.folder, parts.name);
    if (content !== "") {
      await writeNote(vault, actual, content.endsWith("\n") ? content : `${content}\n`, false);
    }
    return actual;
  });
  return {
    ...okResult(
      `已新建 ${created}${created !== path ? `（原名 ${path} 重名，已自动改名）` : ""}`,
      `已新建 ${created}。`,
      created,
    ),
    fileChanges: [{ path: created, kind: "create", added: countTextLines(content), removed: 0 }],
  };
}

/**
 * save_attachment（0.40.10，12-22 用户需求「给 agent 添加将聊天附件保存成仓库
 * 文件工具」）：把用户在对话里发送的附件（图片/文本/二进制）落成仓库文件。
 * 附件内容来自发送时写入应用配置目录的缓存（attachmentStore.ts）；写盘复用
 * writeAttachment（自动建目录、重名加序号不覆盖、原子写）。
 */
async function saveChatAttachment(
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const vault = requireVault(runtime);
  const list = runtime.chatAttachments ?? [];
  if (list.length === 0) {
    return errorResult(
      "保存附件失败",
      "当前对话没有可保存的聊天附件（请让用户在输入区添加图片/文件并发送后再试）",
    );
  }
  const wanted = asString(args.attachment)?.trim() ?? "";
  let picked: AgentChatAttachment | undefined;
  if (wanted !== "") {
    const ordinal = /^\d+$/.test(wanted) ? Number(wanted) : NaN;
    if (Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= list.length) {
      picked = list[ordinal - 1];
    } else {
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index].name === wanted) {
          picked = list[index];
          break;
        }
      }
      if (!picked) {
        picked = [...list].reverse().find((item) => item.name.toLowerCase() === wanted.toLowerCase());
      }
    }
  } else {
    picked = list[list.length - 1];
  }
  if (!picked) {
    const names = [...new Set(list.map((item) => item.name))].join("、");
    return errorResult(
      "保存附件失败",
      `没有找到附件「${wanted}」。当前对话的附件：${names}（可用附件名或 1-${list.length} 的序号选择）`,
    );
  }
  const stored = await readChatAttachment(picked.ref, picked.kind);
  const dataBase64 =
    picked.kind === "text" ? encodeBase64(stored?.text ?? "") : stored?.base64 ?? "";
  if (!stored || dataBase64 === "") {
    return errorResult(
      "保存附件失败",
      `附件「${picked.name}」没有可用的缓存内容（可能缓存已清理或写入失败），请让用户重新发送这个附件`,
    );
  }
  const rawPath = asString(args.path)?.trim() ?? "";
  const defaultFolder = (runtime.attachmentFolder ?? "attachments")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  let folder = defaultFolder;
  let filename = picked.name;
  if (rawPath !== "") {
    const slashNormalized = rawPath.replace(/\\/g, "/");
    const directoryOnly = slashNormalized.endsWith("/");
    const cleaned = normalizeVaultPath(slashNormalized);
    if (!cleaned) return errorResult("保存附件失败", "path 必须是仓库内的相对路径");
    if (directoryOnly) {
      folder = cleaned;
    } else {
      const slash = cleaned.lastIndexOf("/");
      if (slash >= 0) {
        folder = cleaned.slice(0, slash);
        filename = cleaned.slice(slash + 1);
      } else {
        // 只给文件名：放进默认附件目录（与不传 path 一致）
        filename = cleaned;
      }
    }
  }
  if (!filename) filename = picked.name;
  const saved = await enqueueVaultWrite(() => writeAttachment(vault, folder, filename, dataBase64));
  const requestedPath = folder ? `${folder}/${filename}` : filename;
  const renamed = saved !== requestedPath;
  const bytes = base64ByteLength(dataBase64);
  const data =
    `已把聊天附件「${picked.name}」保存为仓库文件 ${saved}（${bytes} 字节）` +
    (renamed ? `；目标 ${requestedPath} 已存在，自动改名为 ${saved}` : "") +
    "。";
  const lines = picked.kind === "text" ? countTextLines(stored.text ?? "") : undefined;
  return {
    ...okResult(`已保存附件到 ${saved}`, data, saved),
    fileChanges: [
      {
        path: saved,
        kind: "create",
        added: lines ?? 0,
        removed: 0,
        ...(lines === undefined ? { approximate: true } : {}),
      },
    ],
  };
}

function imageBaseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * 把笔记里的图片引用解析成仓库内真实存在的图片路径。
 * 仓库外绝对路径（盘符/UNC/file://）直接拒绝；解析不到返回 null。
 */
function resolveImageRef(
  ref: ImageRef,
  ctx: LivePreviewContext,
  imagePaths: string[],
  imageSet: Set<string>,
): string | null {
  if (localAbsolutePath(ref.raw)) return null;
  const candidate =
    ref.kind === "wiki" ? resolveWikiRelative(ctx, ref.raw) : resolveResourceRelative(ctx, ref.raw);
  if (candidate && imageSet.has(candidate)) return candidate;

  const clean = ref.raw.replace(/\\/g, "/").replace(/^\.?\//, "");
  const exact = imagePaths.find((path) => path === clean);
  if (exact) return exact;
  const bySuffix = imagePaths.filter((path) => path.endsWith("/" + clean));
  if (bySuffix.length > 0) return bySuffix.sort((a, b) => a.length - b.length)[0];
  const base = imageBaseName(clean).toLowerCase();
  const byName = imagePaths.filter((path) => imageBaseName(path).toLowerCase() === base);
  return byName.length > 0 ? byName.sort((a, b) => a.length - b.length)[0] : null;
}

async function listNoteImages(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const vault = requireVault(runtime);
  const notePath = normalizeVaultPath(args.path);
  if (!notePath) return errorResult("列出图片失败", "path 必须是仓库相对路径");
  const note = await readNote(vault, notePath);
  const refs = extractImageRefs(note.content);
  const remoteUrls = extractRemoteImageUrls(note.content);
  if (refs.length === 0 && remoteUrls.length === 0) {
    return okResult("没有找到图片引用", "笔记正文里没有图片引用。", notePath);
  }
  const limit = asInt(args.limit, 10, 1, 20);
  const entries = await listEntries(vault);
  const imagePaths = entries
    .filter((entry) => !entry.isDir && isImagePath(entry.path))
    .map((entry) => entry.path);
  const imageSet = new Set(imagePaths);
  const embedIndex = new Map<string, string>();
  for (const path of imagePaths) {
    const key = imageBaseName(path).toLowerCase();
    const current = embedIndex.get(key);
    if (!current || path.length < current.length) embedIndex.set(key, path);
  }
  const ctx: LivePreviewContext = { vaultPath: vault, notePath, embedIndex, generation: 0 };

  const lines: string[] = [];
  const seen = new Set<string>();
  let missing = 0;
  for (const ref of refs) {
    const resolved = resolveImageRef(ref, ctx, imagePaths, imageSet);
    if (!resolved) {
      missing += 1;
      if (lines.length < limit) lines.push(`- 无法解析：${ref.raw}`);
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    lines.push(`- ${resolved}${ref.alt ? `（${ref.alt}）` : ""}`);
    if (seen.size >= limit) break;
  }
  const remoteLines = remoteUrls.slice(0, limit).map((url) => `- ${url}（远程）`);
  if (seen.size === 0 && remoteLines.length === 0) {
    return okResult("没有可读取的图片", clipText(lines.join("\n"), def.maxOutputChars), notePath);
  }
  const data = clipText(
    [
      `${notePath} 里引用的图片：`,
      ...lines,
      ...(remoteLines.length > 0 ? ["", "远程图片（可直接识别，无需下载到仓库）：", ...remoteLines] : []),
      "",
      "需要看图片内容时调用 recognize_image(path, question)；远程图片用 recognize_image(url, question)。",
    ].join("\n"),
    def.maxOutputChars,
  );
  return okResult(
    `找到 ${seen.size} 张本地图片${remoteLines.length > 0 ? `、${remoteLines.length} 张远程图片` : ""}${
      missing > 0 ? `，${missing} 个引用无法解析` : ""
    }`,
    data,
    notePath,
  );
}

async function recognizeImage(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const question = asString(args.question)?.trim();
  const url = asString(args.url)?.trim();
  if (url) return recognizeRemoteImage(def, url, question);
  const vault = requireVault(runtime);
  const path = normalizeVaultPath(args.path);
  if (!path) return errorResult("识别失败", "path 必须是仓库相对路径（远程图片请用 url）");
  if (!isImagePath(path)) return errorResult("识别失败", `${path} 不是支持的图片格式`);
  const binary = await readBinary(vault, path);
  if (binary.size > 10 * 1024 * 1024) {
    return errorResult("识别失败", `图片太大（${Math.round(binary.size / 1024 / 1024)}MB），上限 10MB`);
  }
  const text = await aiRecognizeImage(binary.base64, imageMimeOf(path), question);
  return okResult(
    `已识别 ${path}（${text.length} 字）`,
    clipText(text, def.maxOutputChars),
    path,
  );
}

function headerValue(headers: { name: string; value: string }[], name: string): string {
  const lower = name.toLowerCase();
  const hit = headers.find((header) => header.name.toLowerCase() === lower);
  return hit?.value ?? "";
}

/**
 * 远程链接图片（0.39.47 用户需求「要支持远程图片……agent 无法自己获取」）：
 * http(s) 直链下载后交给视觉模型。防盗链站点返回 text/html 时明确报「不是
 * 图片」，而不是把登录页当图片塞给模型。
 */
async function recognizeRemoteImage(
  def: ToolDef,
  url: string,
  question: string | undefined,
): Promise<ToolResult> {
  if (!isRemoteImageUrl(url)) {
    return errorResult("识别失败", "url 需要是完整的 http(s) 图片地址（远程图片不能当仓库路径读取）");
  }
  let response: Awaited<ReturnType<typeof httpRequest>>;
  try {
    response = await httpRequest({
      method: "GET",
      url,
      headers: [{ name: "User-Agent", value: SEARCH_USER_AGENT }],
      timeoutMs: 30_000,
      tls: "webpki",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResult(
      "下载图片失败",
      `${message.replace("无法连接同步服务器", "无法连接服务器")}（若站点有防盗链，可能需要 Referer，暂不支持）`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    return errorResult("下载图片失败", `HTTP ${response.status}（地址可能需要登录或已失效）`);
  }
  const contentType = headerValue(response.headers, "content-type");
  const declared = mimeFromContentType(contentType);
  if (contentType.trim() !== "" && declared === null) {
    return errorResult(
      "识别失败",
      `URL 返回的不是图片（content-type: ${contentType.split(";")[0]?.trim() || "未知"}）`,
    );
  }
  const base64 = response.bodyBase64;
  if (!base64) return errorResult("下载图片失败", "响应为空");
  const bytes = base64ByteLength(base64);
  if (bytes > 10 * 1024 * 1024) {
    return errorResult("识别失败", `图片太大（${Math.round(bytes / 1024 / 1024)}MB），上限 10MB`);
  }
  const mime = declared ?? mimeFromImageUrl(url) ?? "image/png";
  const text = await aiRecognizeImage(base64, mime, question);
  return okResult(`已识别远程图片（${text.length} 字）`, clipText(text, def.maxOutputChars), url);
}

/**
 * read_document（0.39.47 用户需求「agent 要支持阅读 pdf/word」）：
 * PDF 走 pdfjs 文本层（扫描件明确提示）、docx 走 Rust zip 解析（纯文本结构）。
 * 50MB 上限与 `read_note` 的截断口径一致，超长内容用 page 继续读。
 */
async function readDocument(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const path = normalizeVaultPath(args.path);
  if (!path) return errorResult("读取失败", "path 必须是仓库相对路径");
  const lower = path.toLowerCase();
  if (lower.endsWith(".doc") && !lower.endsWith(".docx")) {
    return errorResult("读取失败", "旧版 .doc 暂不支持；请先另存为 .docx 或导出 PDF");
  }
  if (!lower.endsWith(".pdf") && !lower.endsWith(".docx")) {
    return errorResult("读取失败", "read_document 只支持 .pdf / .docx（Markdown 笔记用 read_note）");
  }
  const vault = requireVault(runtime);

  if (lower.endsWith(".docx")) {
    const text = await readDocxText(vault, path);
    const body = clipText(text, def.maxOutputChars);
    return okResult(`已读取 ${path}（Word，${text.length} 字）`, `${path}（Word 正文）\n\n${body}`, path);
  }

  const binary = await readBinary(vault, path);
  if (binary.size > 50 * 1024 * 1024) {
    return errorResult("读取失败", `PDF 太大（${Math.round(binary.size / 1024 / 1024)}MB），上限 50MB`);
  }
  const page = asInt(args.page, 1, 1, 100_000);
  const result = await extractPdfText(base64ToBytes(binary.base64), page, def.maxOutputChars);
  if (result.text.trim() === "") {
    return errorResult(
      "没有提取到文本",
      `${path} 里没有可提取的文字（可能是扫描件/纯图片 PDF）。可以先把页面截图，再用 recognize_image 识别。`,
    );
  }
  const header = `${path}（第 ${Math.min(page, result.totalPages)}-${result.lastPage} 页 / 共 ${result.totalPages} 页）`;
  const continueHint =
    result.truncated && result.lastPage < result.totalPages
      ? `\n\n（内容超长已截断；继续读取请传 page=${result.lastPage + 1}）`
      : "";
  const data = clipText(`${header}\n${result.text}${continueHint}`, def.maxOutputChars);
  return okResult(
    `已读取 ${path}（${result.lastPage}/${result.totalPages} 页）`,
    data,
    path,
  );
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * remember（0.39.47 用户需求「agent 添加记忆功能，参考 zcode」）：
 * 把一条短句追加到记忆文件的分节里；完全相同的一行不重复写。
 */
async function remember(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  if (!getSettings().aiMemoryEnabled) {
    return errorResult("记忆已关闭", "agent 记忆在 设置 → AI 里被关闭了；请先开启再让我记住");
  }
  const vault = requireVault(runtime);
  const memoryPath = resolveMemoryPath(getSettings().aiMemoryPath);
  if (runtime.isOpenPath(memoryPath)) {
    return errorResult("记住失败", `${memoryPath} 正在编辑器里打开，请先关闭它再试（避免覆盖未保存的修改）`);
  }
  if (!tryAcquirePath(memoryPath, OWNER)) {
    return errorResult("记住失败", `${memoryPath} 正被另一个任务修改，请稍后重试`);
  }
  try {
    return await enqueueVaultWrite(async () => {
      const existing = await readMemoryNote(vault, memoryPath).catch(() => null);
      let result: ReturnType<typeof appendMemoryEntry>;
      try {
        result = appendMemoryEntry(existing?.content ?? "", asString(args.text) ?? "", asString(args.section));
      } catch (error) {
        return errorResult("记住失败", error instanceof Error ? error.message : String(error));
      }
      if (!result.added) {
        return okResult("这条记忆已经记过了", `记忆里已有：${result.section} · ${cleanEntry(args.text)}`, memoryPath);
      }
      const eol = existing?.lineEnding === "crlf" ? "\r\n" : "\n";
      const body = eol === "\n" ? result.text : result.text.replace(/\n/g, eol);
      await writeMemoryNote(vault, memoryPath, body, existing?.hasBom ?? false);
      return okResult(
        `已记住（${result.section}）`,
        `已写入 ${memoryPath} 的「${result.section}」：${cleanEntry(args.text)}`,
        memoryPath,
      );
    });
  } finally {
    releasePath(memoryPath, OWNER);
  }
}

function cleanEntry(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

/** forget：按精确文本删除一条记忆（0.39.47）。 */
async function forget(args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  const vault = requireVault(runtime);
  const memoryPath = resolveMemoryPath(getSettings().aiMemoryPath);
  if (runtime.isOpenPath(memoryPath)) {
    return errorResult("忘记失败", `${memoryPath} 正在编辑器里打开，请先关闭它再试`);
  }
  const text = asString(args.text) ?? "";
  if (!tryAcquirePath(memoryPath, OWNER)) {
    return errorResult("忘记失败", `${memoryPath} 正被另一个任务修改，请稍后重试`);
  }
  try {
    return await enqueueVaultWrite(async () => {
      const existing = await readMemoryNote(vault, memoryPath).catch(() => null);
      if (!existing) return errorResult("忘记失败", `${memoryPath} 不存在，没有可删除的记忆`);
      const result = removeMemoryEntry(existing.content, text);
      if (!result.removed) {
        return errorResult("没有找到这条记忆", `记忆文件里没有与「${cleanEntry(text)}」完全一致的一行`);
      }
      const eol = existing.lineEnding === "crlf" ? "\r\n" : "\n";
      const body = eol === "\n" ? result.text : result.text.replace(/\n/g, eol);
      await writeMemoryNote(vault, memoryPath, body, existing.hasBom);
      return okResult("已忘记", `已从 ${memoryPath} 删除：${cleanEntry(text)}`, memoryPath);
    });
  } finally {
    releasePath(memoryPath, OWNER);
  }
}

function decodeBase64Utf8(base64: string): string {
  return new TextDecoder().decode(base64ToBytes(base64));
}

const SEARCH_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

/** 联网搜索：Bing RSS（免 key），走现有 Rust http_request（rustls/WebPki）。 */
/** 单次 Bing RSS 查询（HTTP + 解析）。 */
async function fetchBingRss(query: string, limit: number): Promise<WebSearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${limit}`;
  const response = await httpRequest({
    method: "GET",
    url,
    headers: [{ name: "User-Agent", value: SEARCH_USER_AGENT }],
    timeoutMs: 25_000,
    tls: "webpki",
  });
  if (response.status !== 200) throw new Error(`Bing 返回 HTTP ${response.status}`);
  return parseBingRss(decodeBase64Utf8(response.bodyBase64), limit);
}

async function webSearch(def: ToolDef, args: Record<string, unknown>): Promise<ToolResult> {
  const query = asString(args.query)?.trim();
  if (!query) return errorResult("搜索失败", "query 不能为空");
  const limit = asInt(args.limit, 5, 1, 10);
  // 0.39.43 用户反馈「每次只命中第一个关键词」：先完整查询，多词时再用
  // `词1 OR 词2 …` 补一轮，合并去重后截到 limit（详见 buildBingQueries）。
  const hits: WebSearchHit[] = [];
  const seen = new Set<string>();
  let lastError: unknown = null;
  for (const single of buildBingQueries(query)) {
    if (hits.length >= limit) break;
    try {
      for (const hit of await fetchBingRss(single, limit)) {
        if (seen.has(hit.link)) continue;
        seen.add(hit.link);
        hits.push(hit);
        if (hits.length >= limit) break;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (hits.length === 0) {
    if (lastError) {
      const message = (lastError instanceof Error ? lastError.message : String(lastError)).replace(
        "无法连接同步服务器",
        "无法连接服务器",
      );
      return errorResult("搜索失败", message);
    }
    return okResult(`没有搜到「${query}」`, "没有搜到结果，可以换个关键词。");
  }
  const data = hits
    .map((hit, index) => `${index + 1}. ${hit.title}\n   ${hit.link}\n   ${hit.snippet}`)
    .join("\n\n");
  return okResult(`搜索「${query}」得到 ${hits.length} 条结果`, clipText(data, def.maxOutputChars));
}

async function runCommand(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const command = asString(args.command)?.trim();
  if (!command) return errorResult("命令为空", "command 不能为空");
  const vault = requireVault(runtime);
  const timeout = asInt(args.timeout_ms ?? args.timeoutMs, 60_000, 1_000, 120_000);
  const result = await runShellCommand(command, vault, timeout);
  if (result.timedOut) return errorResult("命令超时", `超过 ${timeout}ms，已终止`);
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") || "（无输出）";
  const ok = result.exitCode === 0;
  return {
    ok,
    summary: `命令退出码 ${result.exitCode ?? "未知"}`,
    data: clipText(output, def.maxOutputChars),
    error: ok ? undefined : `退出码 ${result.exitCode ?? "未知"}`,
  };
}

async function runTool(def: ToolDef, args: Record<string, unknown>, runtime: ToolRuntime): Promise<ToolResult> {
  switch (def.name) {
    case "search_notes":
      return searchNotes(def, args, runtime);
    case "read_note":
      return readNoteTool(def, args, runtime);
    case "read_week_diaries":
      return readWeekDiaries(def, args, runtime);
    case "list_notes":
      return listNotes(def, args, runtime);
    case "get_current_context":
      return getCurrentContext(def, runtime);
    case "open_note":
      return openNoteTool(args, runtime);
    case "insert_at_cursor":
      return insertAtCursor(args, runtime);
    case "replace_selection":
      return replaceSelection(args, runtime);
    case "append_to_note":
      return appendToNote(args, runtime);
    case "create_note":
      return createNoteTool(args, runtime);
    case "web_search":
      return webSearch(def, args);
    case "run_command":
      return runCommand(def, args, runtime);
    case "list_note_images":
      return listNoteImages(def, args, runtime);
    case "recognize_image":
      return recognizeImage(def, args, runtime);
    case "read_document":
      return readDocument(def, args, runtime);
    case "remember":
      return remember(args, runtime);
    case "forget":
      return forget(args, runtime);
    case "save_attachment":
      return saveChatAttachment(args, runtime);
    default: {
      // 0.40.9 业务领域工具（语句库 / 工时记录 / 标签 / 单词本 / 待办）
      const domainResult = await runDomainTool(def, args, runtime);
      if (domainResult) return domainResult;
      return errorResult(`未知工具 ${def.name}`, `没有实现工具 ${def.name}`);
    }
  }
}

/** 执行一个工具；内部错误统一转成 ok:false，不向 agent 循环抛异常。 */
export async function executeTool(
  def: ToolDef,
  args: Record<string, unknown>,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  try {
    return await runTool(def, args, runtime);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResult(`${def.name} 执行失败`, message);
  }
}
