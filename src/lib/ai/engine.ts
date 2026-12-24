/**
 * xsAI 引擎适配（P1）：流式 + 工具循环 + 确认 + 取消。
 *
 * 传输用 @tauri-apps/plugin-http 的 fetch：Rust reqwest + rustls，桌面/安卓同一
 * 条链路（WebView 自带 fetch 在 Windows 上走 SChannel，过不了供应商证书链）。
 * 事件先过 mapXsaiEvent 归一化，UI 不直接依赖 xsAI 的类型。
 *
 * 首次请求偶发 transport error（冷启动/代理首轮）时自动重试；重试上限 3 次、
 * 退避 0.6/1.2/1.8 秒。已经输出过正文（text.delta）后不再重试，避免重复文本；
 * 只执行过工具（没有正文）的重试允许——工具会重新执行，写工具仍走确认。
 */

import "./polyfills";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { type Message } from "@xsai/shared-chat";
import { streamText } from "@xsai/stream-text";
import { rawTool } from "@xsai/tool";
import { aiConfig, parseExtraHeaders, type AiVisionConfig } from "../aiVision";
import { getSettings } from "../settings";
import { normalizeAgentMode, type AgentMode } from "./agentMode";
import { agentStopWhen, normalizeAgentMaxSteps } from "./agentLimits";
import { mapXsaiEvent, type EventMapperState } from "./events";
import { describeToolCall, executeTool } from "./executors";
import { memoryForPrompt, resolveMemoryPath } from "./memory";
import { readMemoryNote } from "./memoryStore";
import { diffFileSnapshots, mergeFileChanges } from "./changes";
import { clipText } from "./paths";
import { buildSystemPrompt } from "./prompt";
import { contentText, emptyUsage, estimateTokens, type TokenUsage } from "./tokens";
import {
  TOOL_DEFS,
  type AgentEvent,
  type FileChange,
  type FileStamp,
  type ToolDef,
  type ToolResult,
  type ToolRuntime,
} from "./types";

/** 用户消息里的多模态内容（图片附件直接进本轮请求）。 */
export type AgentContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "high" | "low" } };

export interface AgentMessage {
  role: "system" | "user" | "assistant";
  content: string | AgentContentPart[];
}

export interface RunAgentOptions {
  context: Parameters<typeof buildSystemPrompt>[0];
  messages: AgentMessage[];
  runtime: ToolRuntime;
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /** 本轮的模型配置覆盖（0.39.55：每个对话可以选自己的模型，互不干扰）。
   *  省略时读全局激活配置。 */
  config?: AiVisionConfig;
  /** 对话模式（0.40.15，12-24 需求「agent添加模式：简单提问题，agent」）：
   *  "agent"（默认）= 系统提示 + 长期记忆 + 工具调用循环；
   *  "chat" = 简单提问，不注入系统提示/记忆、不提供工具，纯流式问答。 */
  mode?: AgentMode;
}

/**
 * 单轮工具调用步数上限（0.40.13，12-23 反馈「agent 单轮对话工具调用 30 上限还是
 * 太少了，不限置或者在 ai 设置中自定义上限」）：读设置 aiAgentMaxSteps，0 = 不
 * 限制（默认；0.39.43 曾固定 30 步）；>0 时达到该步数后由 xsAI 的 stopWhen 收尾，
 * 未执行的工具补失败结果并提示回复「继续」。每次 run 现读设置，改完立即生效。
 */

/** 达到步数上限/中途结束时，未收到结果的工具调用补一条说明（UI 卡片不再挂着）。 */
function settlePendingTools(
  pending: Map<string, string>,
  onEvent: (event: AgentEvent) => void,
  reason: string,
): void {
  if (pending.size === 0) return;
  for (const [id, name] of pending) {
    onEvent({
      type: "tool.result",
      id,
      name,
      ok: false,
      result: JSON.stringify({
        ok: false,
        summary: reason,
        error: reason,
      }),
    });
  }
  pending.clear();
}

function extraHeadersObject(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const header of parseExtraHeaders(raw)) out[header.name] = header.value;
  return out;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function buildTools(
  runtime: ToolRuntime,
  onEvent: (event: AgentEvent) => void,
  options: { dropWebSearch: boolean },
  onFileChanges: (list: FileChange[]) => void = () => {},
) {
  /**
   * 文件快照（0.39.61 变更汇总）：只读元数据（路径/大小/mtime），**不读内容、
   * 不做备份**——用户明确要求「agent 修改文件不要备份，太占空间了」。
   */
  const takeSnapshot = async (): Promise<Map<string, FileStamp> | null> => {
    if (!runtime.listVaultFiles) return null;
    try {
      const entries = await runtime.listVaultFiles();
      return new Map(entries.map((entry) => [entry.path, { size: entry.size, mtimeMs: entry.mtimeMs }]));
    } catch {
      return null;
    }
  };
  return TOOL_DEFS.filter(
    // 0.39.43 用户需求「有些模型是自己支持 websearch」：模型自带联网时不再
    // 注入 Bing 工具（避免模型退而求其次用 RSS 结果），由系统提示引导它直接
    // 联网检索；彻底关闭联网时同样不注入。
    (def: ToolDef) => !(options.dropWebSearch && def.name === "web_search"),
  ).map((def: ToolDef) =>
    rawTool({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      execute: async (rawArgs, options) => {
        const args =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        const id = options.toolCallId;

        if (def.confirm !== "never" && !runtime.isAllowedForSession(def.name)) {
          onEvent({ type: "tool.wait", id });
          const decision = await runtime.confirm({
            id,
            tool: def.name,
            args: JSON.stringify(args, null, 2),
            summary: describeToolCall(def.name, args),
          });
          onEvent({ type: "tool.confirm", id, approved: decision.approved });
          if (!decision.approved) {
            const feedback = decision.feedback?.trim();
            return JSON.stringify({
              ok: false,
              summary: feedback ? "用户要求修改" : "用户拒绝了该操作",
              error: feedback ? `用户要求修改：${feedback}` : "用户拒绝执行该操作",
              feedback: feedback || undefined,
            });
          }
        }

        // run_command 可能用 shell 改任意文件：执行前后各取一次文件快照，
        // 差异就是本轮的改动（编辑类工具由执行器直接给出精确行数）。
        const shellTool = def.name === "run_command";
        const before = shellTool ? await takeSnapshot() : null;
        const result = await withTimeout(
          executeTool(def, args, runtime),
          def.timeoutMs,
          { ok: false, summary: `${def.name} 超时`, error: `超过 ${def.timeoutMs}ms` } satisfies ToolResult,
        );
        if (result.fileChanges?.length) onFileChanges(result.fileChanges);
        if (shellTool && before) {
          const after = await takeSnapshot();
          if (after) onFileChanges(diffFileSnapshots(before, after));
        }
        return JSON.stringify({
          ok: result.ok,
          summary: result.summary,
          path: result.path,
          data: result.data ? clipText(result.data, def.maxOutputChars) : undefined,
          error: result.error,
        });
      },
    }),
  );
}

/** 网络层失败（而不是模型/业务错误）：首次请求失败时值得重试。 */
function isTransportError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /error sending request|failed to fetch|connection|network|timed out|ECONN|无法连接/i.test(text);
}

/** 读取 agent 长期记忆（0.39.47）：开关关闭/无仓库/没有条目时返回 null。 */
async function loadAgentMemory(vault: string | null): Promise<string | null> {
  const settings = getSettings();
  if (!(settings.aiMemoryEnabled ?? true) || !vault) return null;
  try {
    const note = await readMemoryNote(vault, resolveMemoryPath(settings.aiMemoryPath));
    return note ? memoryForPrompt(note.content) : null;
  } catch {
    // 记忆文件读不出来不应该拦住对话（静默不注入）
    return null;
  }
}

/**
 * 跑一轮 agent：内部完成多步工具循环，逐步把事件推给 UI。
 * 取消：abortSignal 会同时中止 fetch 与工具循环；函数以 name="AbortError" 抛出。
 * 返回正文与本轮 token 用量（网关不返回 usage 时按字符估算，estimated=true）。
 */
export async function runAgent(options: RunAgentOptions): Promise<{ text: string; usage: TokenUsage }> {
  const cfg = options.config ?? aiConfig();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    throw new Error("先在 设置 → AI 配置模型供应商（Base URL / API Key / 模型名）");
  }

  // 设置里允许填完整 /chat/completions 地址（识图链路支持），xsAI 需要的是 API 根
  const baseURL = cfg.baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  const headers = extraHeadersObject(cfg.extraHeaders);
  /** 0.40.15：简单提问模式——不带系统提示/记忆/工具，只发对话历史 + 本轮消息。 */
  const simple = normalizeAgentMode(options.mode) === "chat";
  // 0.39.43 用户需求「有些模型是自己支持 websearch」：AI 设置里选「模型自带」。
  // 0.39.48（12-04 用户反馈「模型自带的联网搜索功能为什么用不了」）：多数
  // OpenAI 兼容网关的模型并没有真正的内置联网，去掉工具后模型只能干瞪眼。
  // native 改为**保留 web_search 兜底**，由提示词让模型优先自带联网；只有
  // 「关闭」才真正移除工具。
  const webMode = getSettings().aiWebMode ?? "tool";
  /** 单轮工具调用步数上限：0 = 不限制（0.40.13 起默认；旧版固定 30 步）。 */
  const maxSteps = normalizeAgentMaxSteps(getSettings().aiAgentMaxSteps);
  const memory = simple ? null : await loadAgentMemory(options.runtime.vault);
  /**
   * 本轮的改动汇总（0.39.61）：编辑器工具给精确行数、run_command 用快照对比
   * 找文件；同一路径多次修改累加，精确值优先于快照近似值。**不写任何备份文件。**
   */
  let collectedChanges: FileChange[] = [];
  const tools = simple
    ? undefined
    : buildTools(
        options.runtime,
        options.onEvent,
        { dropWebSearch: webMode === "off" },
        (list) => {
          collectedChanges = mergeFileChanges(collectedChanges, list);
        },
      );
  const messages = (
    simple
      ? options.messages
      : [
          { role: "system", content: buildSystemPrompt({ ...options.context, memory }, { webMode }) },
          ...options.messages,
        ]
  ) as Message[];

  /** 重试次数上限：网络抖动自动重试（0.39.54，12-10 用户反馈「参考 zcode 自动重试」；
   *  12-16 用户反馈「agent 对话报错 error sending request for url」：冷启动/代理首轮
   *  抖动常持续数秒，提高到 4 次、总退避 ~8s，重试期间 UI 仍显示「工作中」。 */
  const MAX_RETRIES = 4;
  /** 本轮是否已经输出过正文：重试会导致重复文本，输出过就不再整轮重来。 */
  let sawText = false;
  const runOnce = async (): Promise<{ text: string; usage: TokenUsage }> => {
    const state: EventMapperState = { activeToolId: null };
    let text = "";
    let streamError: string | null = null;
    /** 是否已经向 UI 发过事件：发过就不能整轮重试（工具可能已执行）。 */
    let emitted = false;
    /** 已经输出过正文（text.delta）：重试会造成重复文本，不能再整轮重来。 */
    const emit = (event: AgentEvent) => {
      if (event.type === "text.delta" && event.delta) sawText = true;
      options.onEvent(event);
    };
    /** 已开始但还没收到结果的工具（收尾时补一条失败结果，卡片不挂着「执行中」）。 */
    const pendingTools = new Map<string, string>();
    /** token 用量（0.39.47）：优先用供应商流里的真实 usage，拿不到按字符估算。 */
    const usage = emptyUsage();
    let realUsage = false;

    const requestBase = {
      baseURL,
      apiKey: cfg.apiKey,
      model: cfg.model,
      headers,
      // 插件 fetch 的类型比 xsAI 的 Fetch 宽松（接受 URL/Request/string），运行时兼容
      fetch: tauriFetch as unknown as typeof globalThis.fetch,
      messages,
      temperature: 0.3,
      // OpenAI 兼容流式默认不返回 usage；显式要求后 step.done 里带 input/output
      streamOptions: { includeUsage: true },
      abortSignal: options.signal,
    };
    // 0.40.15 简单提问模式：不传 tools/toolChoice/stopWhen——无工具时 xsAI 默认的
    // stepCountAtLeast(1) 正好让一步流式问答自然结束（注意别显式传 stopWhen:
    // undefined，0.40.14 的教训：xsAI 用 `??` 缺省，undefined 会被当成「1 步即停」，
    // 无工具场景倒也没影响，但直接不传最干净）。
    const result = simple
      ? streamText(requestBase)
      : streamText({
          ...requestBase,
          tools,
          toolChoice: "auto",
          parallelToolCalls: false,
          // 0.40.14：传 undefined 会被 xsAI 当成默认「1 步即停」（工具不执行）——
          // agentStopWhen 恒返回判定函数，0 = 不限制（恒 false）由无工具调用自然结束。
          stopWhen: agentStopWhen(maxSteps),
        });

    const reader = result.eventStream.getReader();
    // 只消费 eventStream；xsAI 同时喂 text/full/reasoning 三条流，没人读会一直
    // 在内存里排队（见 streamText 的 createControlledStream），主动取消掉。
    void result.textStream.cancel().catch(() => undefined);
    void result.fullStream.cancel().catch(() => undefined);
    void result.reasoningTextStream.cancel().catch(() => undefined);

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of mapXsaiEvent(value, state)) {
          emitted = true;
          if (event.type === "tool.start") pendingTools.set(event.id, event.name);
          if (event.type === "tool.result") pendingTools.delete(event.id);
          if (event.type === "text.delta") text += event.delta;
          if (event.type === "error") streamError = event.message;
          if (event.type === "step.done" && event.usage) {
            realUsage = true;
            usage.input += event.usage.inputTokens;
            usage.output += event.usage.outputTokens;
            usage.total += event.usage.totalTokens;
            usage.context = event.usage.inputTokens;
          }
          emit(event);
        }
      }
    } catch (error) {
      // 中断/网络错误：已开始的工具不会再有结果——补失败结果，卡片不挂着
      settlePendingTools(pendingTools, options.onEvent, "执行中断，该工具调用没有完成");
      if (options.signal.aborted) {
        const aborted = new Error("已停止生成");
        aborted.name = "AbortError";
        throw aborted;
      }
      // 0.39.51（12-08 用户截图）：fetch 插件/xsAI 可能以**字符串** reject
      // （"error sending request for url (...)"）——直接给字符串挂 `.emitted`
      // 会抛 TypeError: Cannot create property 'emitted' on string，把真正的
      // 网络错误盖成 JS 异常。先归一成 Error 再打标记。
      const normalized =
        error instanceof Error ? error : new Error(String(error ?? "AI 请求失败"));
      (normalized as Error & { emitted?: boolean }).emitted = emitted;
      throw normalized;
    } finally {
      reader.releaseLock();
    }

    if (streamError) {
      settlePendingTools(pendingTools, options.onEvent, "执行中断，该工具调用没有完成");
      const error = new Error(streamError) as Error & { emitted?: boolean };
      error.emitted = emitted;
      throw error;
    }
    if (options.signal.aborted) {
      settlePendingTools(pendingTools, options.onEvent, "已停止，该工具调用没有执行");
      const aborted = new Error("已停止生成");
      aborted.name = "AbortError";
      throw aborted;
    }

    // stopWhen 达到步数上限（或流提前结束）时，最后一批工具调用不会被执行：
    // 0.39.43 用户反馈「执行着执行着为什么自己停止下来」——补失败结果 + 可见提示
    if (pendingTools.size > 0) {
      // 0.40.14：0 = 不限制时流提前结束（非上限）不该说成「达到上限」
      const hitLimit = maxSteps > 0;
      settlePendingTools(
        pendingTools,
        options.onEvent,
        hitLimit
          ? "本轮工具调用达到上限，该调用未执行；可以继续发消息让我接着做。"
          : "本轮提前结束，该调用未执行；可以继续发消息让我接着做。",
      );
      const hint = hitLimit
        ? "\n\n（本轮工具调用达到上限，先停在这里；直接说「继续」我会接着做。）"
        : "\n\n（本轮提前结束，先停在这里；直接说「继续」我会接着做。）";
      text += hint;
      options.onEvent({ type: "text.delta", delta: hint });
      sawText = true;
    }

    if (!realUsage) {
      // 网关不返回 usage：按字符估算（界面标注「约」）
      usage.input = estimateTokens(messages.map((message) => contentText(message.content)).join("\n"));
      usage.output = estimateTokens(text);
      usage.total = usage.input + usage.output;
      usage.context = usage.input;
      usage.estimated = true;
    }

    options.onEvent({
      type: "done",
      text,
      changes: collectedChanges.length > 0 ? collectedChanges : undefined,
    });
    return { text, usage };
  };

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runOnce();
    } catch (error) {
      // 0.39.54（12-10 用户反馈「参考 zcode 自动重试」）：网络层失败自动重试。
      // 即使本轮已经执行过工具（截图是 read_note 完成后下一次请求失败）也重试，
      // 只要还没输出正文（sawText=false）——重试不会产生重复文本；写工具在重试
      // 时会再次走确认，不会静默重复执行。
      const retriable =
        attempt < MAX_RETRIES &&
        !options.signal.aborted &&
        !sawText &&
        isTransportError(error);
      if (retriable) {
        // 退避 0.8s / 1.6s / 2.4s / 3.2s
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
        continue;
      }
      if (isTransportError(error) && !options.signal.aborted) {
        // 12-16：原始文案只有 reqwest 的 "error sending request for url (...)"，
        // 看不出是网络/代理问题——保留原文并补一句人话。
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}\n网络请求失败（可能是网络或代理波动），请检查网络后重试。`);
      }
      throw error;
    }
  }
  throw new Error("AI 请求失败");
}
