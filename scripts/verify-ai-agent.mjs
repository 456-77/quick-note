// 0.39.38 AI agent P1：工具契约 / 路径校验 / 事件映射（纯逻辑断言）
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { clipText, normalizeVaultPath, splitNotePath } from "../src/lib/ai/paths.ts";
import { mapXsaiEvent } from "../src/lib/ai/events.ts";
import { extractImageRefs } from "../src/lib/ai/images.ts";
import {
  base64ByteLength,
  extractRemoteImageUrls,
  isRemoteImageUrl,
  mimeFromContentType,
  mimeFromImageUrl,
} from "../src/lib/ai/images.ts";
import { buildBingQueries, parseBingRss } from "../src/lib/ai/webSearch.ts";
import { agentStopWhen, normalizeAgentMaxSteps } from "../src/lib/ai/agentLimits.ts";
import {
  AGENT_MODE_LABEL,
  AGENT_MODE_OPTIONS,
  DEFAULT_AGENT_MODE,
  normalizeAgentMode,
} from "../src/lib/ai/agentMode.ts";
import {
  activeModelContextWindow,
  activeModelVision,
  filterModelGroups,
  mergeModelInfos,
  providerGroups,
  providerNameFromBaseUrl,
  resolveActiveAi,
} from "../src/lib/ai/providers.ts";
import { contentText, estimateTokens, formatTokens } from "../src/lib/ai/tokens.ts";
import { AI_PROVIDER_PRESETS, presetById } from "../src/lib/ai/providerPresets.ts";
import {
  appendMemoryEntry,
  countMemoryEntries,
  memoryForPrompt,
  normalizeMemorySection,
  removeMemoryEntry,
  resolveMemoryPath,
} from "../src/lib/ai/memory.ts";
import { collectModelIds, modelsUrlOf } from "../src/lib/ai/models.ts";

import {
  attachmentPromptBlock,
  attachmentTypeLabel,
  formatBytes,
  guessMime,
  isProbablyText,
} from "../src/lib/ai/attachments.ts";

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    failed += 1;
  }
};

// ---- 路径归一化：agent 只能碰仓库内部 ----
assert(normalizeVaultPath("a/b.md") === "a/b.md", "普通相对路径");
assert(normalizeVaultPath("a\\b.md") === "a/b.md", "反斜杠归一");
assert(normalizeVaultPath("./a/./b.md") === "a/b.md", "去掉 . 段");
assert(normalizeVaultPath("..\\x.md") === null, "拒绝 .. 段");
assert(normalizeVaultPath("a/../../x.md") === null, "拒绝嵌套 ..");
assert(normalizeVaultPath("/etc/passwd") === null, "拒绝绝对路径");
assert(normalizeVaultPath("C:\\x.md") === null, "拒绝盘符路径");
assert(normalizeVaultPath("   ") === null, "拒绝空白");
assert(normalizeVaultPath("a\u0000b.md") === null, "拒绝 NUL");

const split = splitNotePath("dir/sub/a.md");
assert(split && split.folder === "dir/sub" && split.name === "a.md", "拆分目录/文件名");
const flat = splitNotePath("a.md");
assert(flat && flat.folder === "" && flat.name === "a.md", "根目录文件");

// ---- 截断：结果不超过上限，且带说明 ----
const clipped = clipText("x".repeat(50), 20);
assert(clipped.length <= 20, "截断后长度不超过上限");
assert(clipped.includes("已截断"), "截断说明");
assert(clipText("short", 20) === "short", "未超限原样返回");

// ---- xsAI 事件映射 ----
let state = { activeToolId: null };
let events = mapXsaiEvent({ type: "text.delta", delta: "你好" }, state);
assert(events.length === 1 && events[0].type === "text.delta" && events[0].delta === "你好", "text.delta 透传");

events = mapXsaiEvent({ type: "tool-call.start", toolCallId: "t1", toolName: "read_note" }, state);
assert(events[0].type === "tool.start" && events[0].id === "t1", "tool-call.start");

events = mapXsaiEvent({ type: "tool-call.delta", delta: '{"pa' }, state);
assert(events[0].type === "tool.args" && events[0].id === "t1", "tool-call.delta 关联当前工具");

events = mapXsaiEvent(
  { type: "tool-call.done", toolCallId: "t1", toolCallType: "function", toolName: "read_note", args: '{"path":"a.md"}' },
  state,
);
assert(events[0].type === "tool.call" && events[0].args === '{"path":"a.md"}', "tool-call.done");

events = mapXsaiEvent(
  {
    type: "tool-result.done",
    toolCallId: "t1",
    toolName: "read_note",
    args: {},
    result: JSON.stringify({ ok: true, summary: "已读取", data: "正文" }),
  },
  state,
);
assert(events[0].type === "tool.result" && events[0].ok === true && events[0].result.includes("已读取"), "成功工具结果");

events = mapXsaiEvent(
  {
    type: "tool-result.done",
    toolCallId: "t2",
    toolName: "insert_at_cursor",
    args: {},
    result: JSON.stringify({ ok: false, summary: "拒绝", error: "用户拒绝执行该操作" }),
  },
  state,
);
assert(events[0].type === "tool.result" && events[0].ok === false, "失败工具结果");

events = mapXsaiEvent({ type: "error", message: "boom" }, state);
assert(events[0].type === "error" && events[0].message === "boom", "error 事件");

// ---- 图片引用提取：三种写法 / 远程过滤 / 去重 ----
const images = extractImageRefs(
  [
    "![截图](images/流程 图.png)",
    '![带标题](<assets/a b.png> "悬停标题")',
    "![[wiki.png|架构图]]",
    '<img src="html/x.jpg" />',
    "![远程](https://example.com/a.png)",
    "![内联](data:image/png;base64,AAA)",
    "![重复](images/流程 图.png)",
  ].join("\n"),
);
assert(images.length === 4, `图片引用数量（实际 ${images.length}）`);
assert(images[0].kind === "markdown" && images[0].raw === "images/流程 图.png", "Markdown 含空格路径");
assert(images[1].raw === "assets/a b.png" && images[1].kind === "markdown", "尖括号与标题剥离");
assert(images[2].kind === "wiki" && images[2].raw === "wiki.png" && images[2].alt === "架构图", "wiki 图片与 alt");
assert(images[3].kind === "html" && images[3].raw === "html/x.jpg", "HTML img");
const htmlImage = extractImageRefs('<img src="html/x.jpg" />');
assert(htmlImage.length === 1 && htmlImage[0].kind === "html" && htmlImage[0].raw === "html/x.jpg", "HTML img 单独提取");

// ---- Bing RSS 解析 ----
const rss = `<?xml version="1.0"?><rss><channel><item>
<title>A &amp; B</title><link>https://example.com/a</link>
<description><![CDATA[<b>hello</b> &amp; bye]]></description>
</item><item><title>Second</title><link>https://example.com/b</link><description>plain</description></item></channel></rss>`;
const hits = parseBingRss(rss, 5);
assert(hits.length === 2, `RSS 两条结果（实际 ${hits.length}）`);
assert(hits[0].title === "A & B" && hits[0].link === "https://example.com/a", "RSS 标题/链接解码");
assert(hits[0].snippet === "hello & bye", "RSS 摘要去 HTML/解码");
assert(parseBingRss(rss, 1).length === 1, "RSS limit");

// ---- 附件：mime 猜测 / 文本判定 / 展示标签 / 提示块 ----
assert(guessMime("a.png") === "image/png", "附件 mime：png");
assert(guessMime("a.md") === "text/markdown", "附件 mime：md");
assert(guessMime("a.cargo-artifact-lock") === "application/octet-stream", "附件 mime：未知扩展名");
assert(guessMime("a.unknown", "text/plain") === "text/plain", "附件 mime：声明类型兜底");
assert(attachmentTypeLabel("image/png") === "IMAGE/PNG", "附件标签：图片");
assert(attachmentTypeLabel("application/octet-stream") === "OCTET-STREAM", "附件标签：二进制");
assert(formatBytes(1536) === "1.5KB", "附件大小格式");

const textBytes = new TextEncoder().encode("hello\n世界");
assert(isProbablyText(textBytes), "UTF-8 文本判定");
assert(!isProbablyText(new Uint8Array([0xff, 0xfe, 0x00, 0x01])), "二进制判定");
const promptBlock = attachmentPromptBlock([
  { id: 1, name: "a.md", mime: "text/markdown", size: 10, kind: "text", text: "# hi" },
  { id: 2, name: "b.png", mime: "image/png", size: 20, kind: "image", base64: "AAA" },
  { id: 3, name: "c.bin", mime: "application/octet-stream", size: 30, kind: "binary" },
]);
assert(promptBlock.includes("<<<附件：a.md") && promptBlock.includes("# hi"), "文本附件内联");
assert(promptBlock.includes("[图片附件：b.png"), "图片附件提示");
assert(promptBlock.includes("[二进制附件：c.bin"), "二进制附件提示");

// ---- 工具契约：唯一名字 / 合法策略 / JSON Schema 自洽 ----
const catalogPath = fileURLToPath(new URL("../src/lib/ai/tools.json", import.meta.url));
const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
assert(catalog.version === 1, "契约版本为 1");
assert(Array.isArray(catalog.tools) && catalog.tools.length >= 6, "工具数量");

const names = new Set();
for (const tool of catalog.tools) {
  assert(typeof tool.name === "string" && tool.name !== "", `工具有名字: ${tool.name}`);
  assert(!names.has(tool.name), `工具名唯一: ${tool.name}`);
  names.add(tool.name);
  assert(typeof tool.description === "string" && tool.description.length > 8, `${tool.name} 有描述`);
  assert(tool.owner === "rust" || tool.owner === "ts", `${tool.name} owner 合法`);
  assert(
    tool.sideEffect === "read" || tool.sideEffect === "write" || tool.sideEffect === "navigate",
    `${tool.name} sideEffect 合法`,
  );
  assert(
    tool.confirm === "never" || tool.confirm === "always" || tool.confirm === "session",
    `${tool.name} confirm 合法`,
  );
  assert(tool.maxOutputChars > 0 && tool.timeoutMs > 0, `${tool.name} 预算为正数`);
  assert(tool.parameters && tool.parameters.type === "object", `${tool.name} parameters 是 object`);
  assert(
    tool.parameters.properties && typeof tool.parameters.properties === "object",
    `${tool.name} parameters 有 properties`,
  );
  if (Array.isArray(tool.parameters.required)) {
    for (const key of tool.parameters.required) {
      assert(key in tool.parameters.properties, `${tool.name} required 字段 ${key} 已定义`);
    }
    assert(tool.parameters.additionalProperties === false, `${tool.name} required 时关闭 additionalProperties`);
  }
  if (tool.sideEffect === "write") {
    assert(tool.confirm === "always", `${tool.name} 写工具必须确认`);
  }
  if (tool.sideEffect === "read") {
    assert(tool.confirm === "never", `${tool.name} 读工具不弹确认`);
  }
}

// ---- 远程图片（0.39.47：agent 无法读取远程链接图片） ----
assert(
  isRemoteImageUrl("https://file.open.hand-china.com/hsop-doc/doc_classify/0/x@image.png"),
  "远程图片 URL 识别",
);
assert(isRemoteImageUrl(" http://example.com/a.png?x=1 "), "http + 查询串也算远程图片");
assert(!isRemoteImageUrl("images/a.png"), "仓库相对路径不是远程 URL");
assert(!isRemoteImageUrl("file:///C:/a.png"), "file 协议不算远程图片");
assert(!isRemoteImageUrl("https://"), "空 hostname 拒绝");
assert(mimeFromImageUrl("https://x.test/a/b/c.PNG?raw=1") === "image/png", "URL 扩展名推断 mime（忽略查询串）");
assert(mimeFromImageUrl("https://x.test/a.jpeg") === "image/jpeg", "jpeg → image/jpeg");
assert(mimeFromImageUrl("https://x.test/a") === null, "无扩展名返回 null");
assert(mimeFromContentType("image/png; charset=binary") === "image/png", "Content-Type 去参数");
assert(mimeFromContentType("IMAGE/WEBP") === "image/webp", "Content-Type 小写归一");
assert(mimeFromContentType("text/html; charset=utf-8") === null, "HTML 不是图片");
assert(mimeFromContentType("") === null, "空 Content-Type 返回 null");
assert(base64ByteLength("YWJj") === 3, "base64 长度换算（无 padding）");
assert(base64ByteLength("YQ==") === 1, "base64 长度换算（==）");
assert(base64ByteLength("YWI=") === 2, "base64 长度换算（=）");
assert(base64ByteLength("  ") === 0, "空 base64 为 0");
const remoteUrls = extractRemoteImageUrls(
  [
    "![remote](https://x.test/a.png)",
    '<img src="https://x.test/b.jpg" />',
    "![local](images/c.png)",
    "![dup](https://x.test/a.png)",
  ].join("\n"),
);
assert(remoteUrls.length === 2, `远程图片去重（实际 ${remoteUrls.length}）`);
assert(remoteUrls[0] === "https://x.test/a.png" && remoteUrls[1] === "https://x.test/b.jpg", "远程图片顺序");

// ---- 0.39.47 文档阅读工具契约 ----
{
  const docTool = catalog.tools.find((tool) => tool.name === "read_document");
  assert(docTool, "工具包含 read_document");
  assert(docTool.parameters.properties.path, "read_document 需要 path");
  assert(docTool.parameters.properties.page, "read_document 支持 page 续读");
  const imageTool = catalog.tools.find((tool) => tool.name === "recognize_image");
  assert(imageTool.parameters.properties.url, "recognize_image 支持远程 url");
  assert(!(imageTool.parameters.required ?? []).includes("path"), "recognize_image 的 path 改为可选（与 url 二选一）");
}

// ---- 供应商模型列表（0.39.40：只填 Base URL / API Key，程序自动获取模型） ----
assert(modelsUrlOf("https://open.bigmodel.cn/api/paas/v4") === "https://open.bigmodel.cn/api/paas/v4/models", "Base URL 拼 /models");
assert(modelsUrlOf("https://x.test/v1/chat/completions") === "https://x.test/v1/models", "填到 chat/completions 也能归一");
assert(modelsUrlOf(" https://x.test/v1/// ") === "https://x.test/v1/models", "去尾斜杠与空白");
assert(modelsUrlOf("  ") === "", "空 Base URL 返回空串");
const openAiModels = collectModelIds({ object: "list", data: [{ id: "glm-4v-flash" }, { id: "deepseek-v4.1-flash" }] });
assert(openAiModels.length === 2 && openAiModels[0] === "glm-4v-flash", "标准 {data:[{id}]} 解析");
assert(collectModelIds({ models: [{ name: "qwen" }, { model: "kimi" }] })[1] === "kimi", "兼容 {models:[{name|model}]}");
assert(collectModelIds(["a", "a", " b "])[1] === "b" && collectModelIds(["a", "a", " b "]).length === 2, "字符串数组去重去空白");
assert(collectModelIds({ data: [42, null, { id: "" }, { id: "ok" }] }).join(",") === "ok", "垃圾项跳过");
assert(collectModelIds({}).length === 0, "无列表返回空");

// ---- web_search 多关键词（0.39.43：避免 Bing 只命中第一个词） ----
assert(
  JSON.stringify(buildBingQueries("分屏 滚动 修复")) === JSON.stringify(["分屏 滚动 修复", "分屏 OR 滚动 OR 修复"]),
  "多词：完整查询 + OR 补充查询",
);
assert(JSON.stringify(buildBingQueries("quick-note")) === JSON.stringify(["quick-note"]), "单词：只有完整查询");
assert(buildBingQueries("  a   b  ")[0] === "a b", "查询词空白归一");
assert(buildBingQueries("a a b")[1] === "a OR b", "重复词去重");
assert(buildBingQueries("").length === 0, "空查询返回空序列");
assert(buildBingQueries("一 二 三 四 五 六 七 八 九 十")[1].split(" OR ").length === 8, "OR 查询最多 8 个词");

// ---- 多供应商/多模型（0.39.47） ----
assert(providerNameFromBaseUrl("https://api.deepseek.com/v1") === "api.deepseek.com", "供应商名取 hostname");
assert(providerNameFromBaseUrl("not a url") === "新供应商", "非法 URL 回落默认名");
const providerA = {
  id: "a",
  name: "DeepSeek",
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "k",
  extraHeaders: "",
  models: [
    { id: "deepseek-chat", vision: false, contextWindow: 128000 },
    { id: "deepseek-vl", vision: true, contextWindow: 64000 },
  ],
};
assert(resolveActiveAi({ aiProviders: [], aiActive: null }) === null, "无供应商时无激活项");
const resolvedA = resolveActiveAi({
  aiProviders: [providerA],
  aiActive: { providerId: "a", modelId: "deepseek-vl" },
});
assert(resolvedA?.model.id === "deepseek-vl" && resolvedA.model.contextWindow === 64000, "按 aiActive 解析模型");
const fallbackAi = resolveActiveAi({ aiProviders: [providerA], aiActive: { providerId: "gone", modelId: "x" } });
assert(fallbackAi?.provider.id === "a" && fallbackAi.model.id === "deepseek-chat", "激活项失效回落第一张卡片");
assert(activeModelVision({ aiProviders: [providerA], aiActive: { providerId: "a", modelId: "deepseek-chat" } }) === false, "视觉开关读取");
assert(activeModelContextWindow({ aiProviders: [providerA], aiActive: { providerId: "a", modelId: "deepseek-chat" } }) === 128000, "上下文窗口读取");
const groups = providerGroups({ aiProviders: [providerA], aiModelList: [] });
assert(groups.length === 1 && groups[0].name === "DeepSeek" && groups[0].models.length === 2, "模型下拉分组");
const legacyGroups = providerGroups({ aiProviders: [], aiModelList: ["x", "x", "y"] });
assert(legacyGroups.length === 1 && legacyGroups[0].id === "" && legacyGroups[0].models.join(",") === "x,y", "旧单供应商兜底分组");
const merged = mergeModelInfos(
  [{ id: "m1", vision: false, contextWindow: 32000 }],
  ["m1", "m2", "m2"],
);
assert(merged.length === 2, "模型合并去重");
assert(merged[0].vision === false && merged[0].contextWindow === 32000, "已有模型配置保留");
assert(merged[1].vision === true && merged[1].contextWindow === 0, "新模型默认配置");
const keptOld = mergeModelInfos([{ id: "old", vision: true, contextWindow: 8000 }], ["new"]);
assert(keptOld.map((model) => model.id).join(",") === "new,old", "网关列表未返回的旧模型保留");

// ---- 模型下拉搜索（12-15 需求「切换模型添加搜索选项」） ----
const searchGroups = [
  { id: "a", name: "DeepSeek", models: ["deepseek-v4.1-flash", "deepseek-v4-pro"] },
  { id: "b", name: "GLM", models: ["glm-5.3", "grok-4.7"] },
];
assert(filterModelGroups(searchGroups, "").length === 2, "空查询返回所有分组");
assert(filterModelGroups(searchGroups, "   ").length === 2, "纯空白等同于空查询");
{
  const hit = filterModelGroups(searchGroups, "DEEPSEEK");
  assert(hit.length === 1 && hit[0].id === "a" && hit[0].models.length === 2, "模型搜索忽略大小写");
  const one = filterModelGroups(searchGroups, " v4-pro ");
  assert(one.length === 1 && one[0].models.join(",") === "deepseek-v4-pro", "模型搜索按子串匹配并保留首尾空白无关");
  const none = filterModelGroups(searchGroups, "not-exist");
  assert(none.length === 0, "无命中返回空数组");
  const cross = filterModelGroups(searchGroups, "gl");
  assert(cross.length === 1 && cross[0].models.join(",") === "glm-5.3", "命中过滤后不残留空分组");
  assert(searchGroups[0].models.length === 2, "过滤不修改原分组数组");
}

// ---- token 用量（0.39.47） ----
assert(estimateTokens("") === 0, "空文本 0 token");
assert(estimateTokens("你好世界") === 6, "中文按 1.5 token/字");
assert(estimateTokens("hello world") === 3, "英文按 1.3 token/词（向上取整）");
assert(formatTokens(999) === "999", "token 显示：999");
assert(formatTokens(1234) === "1.2k", "token 显示：1.2k");
assert(formatTokens(128000) === "128k", "token 显示：128k");
assert(formatTokens(1_500_000) === "1.5m", "token 显示：1.5m");
assert(contentText([{ type: "text", text: "hi" }, { type: "image_url" }]).includes("hi"), "分段内容取文本");
{
  const stated = { activeToolId: null };
  const usageEvents = mapXsaiEvent(
    { type: "step.done", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } },
    stated,
  );
  assert(
    usageEvents[0].type === "step.done" && usageEvents[0].usage?.inputTokens === 12,
    "step.done 透传 usage",
  );
}

// ---- 对话式配置厂商预设（0.39.47） ----
assert(AI_PROVIDER_PRESETS.length >= 1, "厂商预设非空");
assert(presetById("deepseek")?.baseUrl === "https://api.deepseek.com/v1", "DeepSeek 预设 Base URL");
assert(presetById("deepseek")?.defaultModel === "deepseek-chat", "DeepSeek 默认模型");
assert((presetById("opencode")?.extraHeaders ?? "").includes("x-opencode-session"), "OpenCode 预设带头");
assert(presetById("nope") === null, "未知厂商返回 null");
for (const preset of AI_PROVIDER_PRESETS) {
  assert(preset.name !== "" && /^https?:\/\//.test(preset.baseUrl), `预设 ${preset.id} 字段完整`);
}

// ---- agent 记忆（0.39.47：ZCode 式跨会话记忆） ----
assert(resolveMemoryPath("") === ".quicknote/AI 记忆.md", "记忆路径空串回落默认（0.39.53 收进 .quicknote）");
assert(resolveMemoryPath("notes\\AI 记忆.md") === "notes/AI 记忆.md", "记忆路径反斜杠归一");
assert(normalizeMemorySection("偏好") === "用户偏好", "分节别名：偏好");
assert(normalizeMemorySection("项目规范") === "项目约定", "分节别名：项目规范");
assert(normalizeMemorySection("随便") === "其他", "未知分节归其他");
assert(normalizeMemorySection("") === "其他", "空分节归其他");
const mem1 = appendMemoryEntry("", "回答用中文，代码注释用英文", "用户偏好");
assert(mem1.added && mem1.text.includes("# AI 记忆") && mem1.text.includes("## 用户偏好"), "空文件首次写入建标题与分节");
assert(mem1.text.includes("- 回答用中文，代码注释用英文"), "记忆条目写法");
assert(countMemoryEntries(mem1.text).total === 1, "记忆条目计数");
const memDup = appendMemoryEntry(mem1.text, "回答用中文，代码注释用英文", "用户偏好");
assert(!memDup.added && memDup.text === mem1.text, "完全相同条目不重复追加");
const mem2 = appendMemoryEntry(mem1.text, "测试仓库用 test-vault", "项目约定");
assert(mem2.added && mem2.text.includes("## 项目约定"), "第二个分节自动创建");
assert(mem2.text.indexOf("- 回答用中文") < mem2.text.indexOf("- 测试仓库用 test-vault"), "分节顺序保持");
const mem3 = appendMemoryEntry(mem2.text, "第二个偏好", "用户偏好");
assert(mem3.text.indexOf("- 第二个偏好") < mem3.text.indexOf("## 项目约定"), "同分节条目插在该节内（不落到文末）");
const memRemoved = removeMemoryEntry(mem3.text, "第二个偏好");
assert(memRemoved.removed && !memRemoved.text.includes("- 第二个偏好"), "forget 精确删除");
assert(!removeMemoryEntry(mem3.text, "不存在的记忆").removed, "不存在的条目不删");
assert(memoryForPrompt("") === null, "空记忆不注入");
assert(memoryForPrompt("# AI 记忆\n\n## 其他\n") === null, "无条目记忆不注入");
assert(memoryForPrompt(mem1.text).includes("回答用中文"), "有条目时注入正文");
assert(memoryForPrompt(`- 记忆\n${"x".repeat(9000)}`).length <= 8000 + 20, "注入长度截断");
let oversizeThrew = false;
try {
  appendMemoryEntry(`# AI 记忆\n${"x".repeat(20000)}`, "新记忆");
} catch {
  oversizeThrew = true;
}
assert(oversizeThrew, "超过记忆上限时拒绝追加");

// ---------------------------------------------------------------- 变更汇总
// 0.39.61（12-14 用户需求「agent 修改文件不要备份…列出哪部分修改了」）：
// 编辑器工具给精确行数、run_command 用文件快照（大小+mtime）对比找文件，
// 全程不写任何备份。
const {
  countTextLines,
  mergeFileChanges,
  summarizeChanges,
  diffFileSnapshots,
} = await import("../src/lib/ai/changes.ts");

assert(countTextLines("") === 0, "空文本 0 行");
assert(countTextLines("a") === 1, "单行无换行");
assert(countTextLines("a\n") === 1, "末尾换行不多算一行");
assert(countTextLines("a\nb\n") === 2, "两行带尾换行");
assert(countTextLines("a\n\n") === 2, "末尾空行保留（a + 空行）");

{
  const merged = mergeFileChanges(
    [{ path: "笔记.md", kind: "modify", added: 3, removed: 1 }],
    [{ path: "笔记.md", kind: "modify", added: 2, removed: 4 }],
  );
  assert(merged.length === 1, "同路径合并为一条");
  assert(merged[0].added === 5 && merged[0].removed === 5, "同路径多次修改行数累加");
}
{
  // 近似值遇到精确值：精确优先（run_command 快照把编辑器改的文件也算出来时）
  const merged = mergeFileChanges(
    [{ path: "a.md", kind: "modify", approximate: true }],
    [{ path: "a.md", kind: "modify", added: 2, removed: 0 }],
  );
  assert(!merged[0].approximate && merged[0].added === 2, "精确记录覆盖近似记录");
  const kept = mergeFileChanges(
    [{ path: "b.md", kind: "modify", added: 5, removed: 1 }],
    [{ path: "b.md", kind: "modify", approximate: true }],
  );
  assert(!kept[0].approximate && kept[0].added === 5, "近似记录不覆盖精确记录");
}
{
  const created = mergeFileChanges(undefined, [{ path: "新.md", kind: "create", added: 8 }]);
  const merged = mergeFileChanges(created, [{ path: "新.md", kind: "modify", added: 2 }]);
  assert(merged[0].kind === "create", "新建后继续修改仍显示为新建");
  const deleted = mergeFileChanges(
    [{ path: "x.md", kind: "create", added: 1 }],
    [{ path: "x.md", kind: "delete" }],
  );
  assert(deleted[0].kind === "delete", "删除覆盖其它状态");
}
{
  const stats = summarizeChanges([
    { path: "a.md", kind: "modify", added: 3, removed: 1 },
    { path: "b.md", kind: "create", added: 5, removed: 0 },
    { path: "c.md", kind: "modify", approximate: true },
  ]);
  assert(stats.files === 3 && stats.added === 8 && stats.removed === 1, "汇总统计精确行数");
  assert(stats.approximate === 1, "近似文件单独计数（不计入行数）");
}
{
  const prev = new Map([
    ["same.md", { size: 10, mtimeMs: 1 }],
    ["changed.md", { size: 10, mtimeMs: 1 }],
    ["gone.md", { size: 5, mtimeMs: 1 }],
  ]);
  const next = new Map([
    ["same.md", { size: 10, mtimeMs: 1 }],
    ["changed.md", { size: 12, mtimeMs: 2 }],
    ["added.md", { size: 3, mtimeMs: 2 }],
  ]);
  const diff = diffFileSnapshots(prev, next);
  const byPath = new Map(diff.map((item) => [item.path, item]));
  assert(byPath.get("added.md")?.kind === "create", "快照：新增文件");
  assert(byPath.get("changed.md")?.kind === "modify", "快照：大小/mtime 变化=修改");
  assert(byPath.get("gone.md")?.kind === "delete", "快照：消失=删除");
  assert(!byPath.has("same.md"), "快照：未变化文件不列出");
  assert(diff.every((item) => item.approximate === true), "快照出来的变更标记 approximate");
}

// 0.40.13：agent 单轮工具调用上限可配置（0 = 不限制默认；非法值回落 0；夹 10000）
{
  assert(normalizeAgentMaxSteps(undefined) === 0, "上限：缺省 0 = 不限制");
  assert(normalizeAgentMaxSteps(0) === 0, "上限：0 = 不限制");
  assert(normalizeAgentMaxSteps(-5) === 0, "上限：负数回落不限制");
  assert(normalizeAgentMaxSteps("abc") === 0, "上限：非数字回落不限制");
  assert(normalizeAgentMaxSteps(NaN) === 0 && normalizeAgentMaxSteps(Infinity) === 0, "上限：NaN/Infinity 回落不限制");
  assert(normalizeAgentMaxSteps(30) === 30, "上限：正整数原样生效");
  assert(normalizeAgentMaxSteps("120") === 120, "上限：数字字符串解析");
  assert(normalizeAgentMaxSteps(3.9) === 3, "上限：小数向下取整");
  assert(normalizeAgentMaxSteps(99999) === 10000, "上限：超大值夹 10000");
  // 0.40.14：0 = 不限制时必须传「恒不停」的 stopWhen（xsAI 缺省会按 1 步即停）
  const unlimitedStop = agentStopWhen(0);
  assert(typeof unlimitedStop === "function", "stopWhen(0) 返回函数（不能传 undefined）");
  assert(
    unlimitedStop({ steps: [1] }) === false && unlimitedStop({ steps: new Array(200).fill(1) }) === false,
    "0 = 不限制：任意步都不触发 stopWhen",
  );
  assert(agentStopWhen(undefined)({ steps: [1] }) === false, "上限缺省等同不限制（第一步不会停）");
  assert(agentStopWhen(-3)({ steps: new Array(99).fill(1) }) === false, "负数上限按不限制");
  const limitedStop = agentStopWhen(3);
  assert(limitedStop({ steps: [1, 2] }) === false, "上限 3：第 2 步前不停");
  assert(limitedStop({ steps: [1, 2, 3] }) === true, "上限 3：第 3 步停（口径同 xsAI stepCountAtLeast）");
}

// 0.40.15：对话模式（12-24 需求「agent添加模式：简单提问题，agent」）
{
  assert(DEFAULT_AGENT_MODE === "agent", "模式：默认 agent（兼容旧会话）");
  assert(normalizeAgentMode(undefined) === "agent", "模式：缺省按 agent");
  assert(normalizeAgentMode("agent") === "agent", "模式：agent 原样");
  assert(normalizeAgentMode("chat") === "chat", "模式：chat 原样");
  assert(normalizeAgentMode("其他") === "agent" && normalizeAgentMode(null) === "agent", "模式：非法值回落 agent");
  assert(AGENT_MODE_LABEL.agent === "Agent" && AGENT_MODE_LABEL.chat === "简单提问", "模式：菜单文案");
  assert(
    AGENT_MODE_OPTIONS.length === 2 &&
      AGENT_MODE_OPTIONS[0].value === "agent" &&
      AGENT_MODE_OPTIONS[1].value === "chat",
    "模式：菜单两项顺序（agent 在前，简单提问在后）",
  );
  assert(
    AGENT_MODE_OPTIONS.every((option) => option.label && option.desc), 
    "模式：每项带名称与说明",
  );
}

if (failed > 0) {
  console.error(`\n验证失败：${failed} 条`);
  process.exit(1);
}
console.log("AI agent 工具契约/路径/事件映射全部通过 ✓");
