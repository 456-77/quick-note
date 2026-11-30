/**
 * xsAI 引擎适配（P1）：流式 + 工具循环 + 确认 + 取消。
 *
 * 传输用 @tauri-apps/plugin-http 的 fetch：Rust reqwest + rustls，桌面/安卓同一
 * 条链路（WebView 自带 fetch 在 Windows 上走 SChannel，过不了供应商证书链）。
 * 事件先过 mapXsaiEvent 归一化，UI 不直接依赖 xsAI 的类型。
 *
 * 首次请求偶发 transport error（冷启动/代理首轮）时自动重试一次；已经产出事件
 * （文本/工具调用）后不再重试，避免重复执行工具。
 */

import "./polyfills";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { stepCountAtLeast, type Message } from "@xsai/shared-chat";
import { streamText } from "@xsai/stream-text";
import { rawTool } from "@xsai/tool";
import { aiConfig, parseExtraHeaders } from "../aiVision";
import { mapXsaiEvent, type EventMapperState } from "./events";
import { describeToolCall, executeTool } from "./executors";
import { clipText } from "./paths";
import { buildSystemPrompt } from "./prompt";
import {
  TOOL_DEFS,
  type AgentEvent,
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
}

/** 工具循环上限：防止模型反复调用同一工具（第 N 步只出工具调用时不会再执行，留 2 步余量）。 */
const MAX_STEPS = 10;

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

function buildTools(runtime: ToolRuntime, onEvent: (event: AgentEvent) => void) {
  return TOOL_DEFS.map((def: ToolDef) =>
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

        const result = await withTimeout(
          executeTool(def, args, runtime),
          def.timeoutMs,
          { ok: false, summary: `${def.name} 超时`, error: `超过 ${def.timeoutMs}ms` } satisfies ToolResult,
        );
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

/**
 * 跑一轮 agent：内部完成多步工具循环，逐步把事件推给 UI。
 * 取消：abortSignal 会同时中止 fetch 与工具循环；函数以 name="AbortError" 抛出。
 */
export async function runAgent(options: RunAgentOptions): Promise<{ text: string }> {
  const cfg = aiConfig();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    throw new Error("先在 设置 → AI 配置模型供应商（Base URL / API Key / 模型名）");
  }

  // 设置里允许填完整 /chat/completions 地址（识图链路支持），xsAI 需要的是 API 根
  const baseURL = cfg.baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  const headers = extraHeadersObject(cfg.extraHeaders);
  const tools = buildTools(options.runtime, options.onEvent);
  const messages = [
    { role: "system", content: buildSystemPrompt(options.context) },
    ...options.messages,
  ] as Message[];

  const runOnce = async (): Promise<string> => {
    const state: EventMapperState = { activeToolId: null };
    let text = "";
    let streamError: string | null = null;
    /** 是否已经向 UI 发过事件：发过就不能整轮重试（工具可能已执行）。 */
    let emitted = false;

    const result = streamText({
      baseURL,
      apiKey: cfg.apiKey,
      model: cfg.model,
      headers,
      // 插件 fetch 的类型比 xsAI 的 Fetch 宽松（接受 URL/Request/string），运行时兼容
      fetch: tauriFetch as unknown as typeof globalThis.fetch,
      messages,
      tools,
      toolChoice: "auto",
      parallelToolCalls: false,
      temperature: 0.3,
      stopWhen: stepCountAtLeast(MAX_STEPS),
      abortSignal: options.signal,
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
          if (event.type === "text.delta") text += event.delta;
          if (event.type === "error") streamError = event.message;
          options.onEvent(event);
        }
      }
    } catch (error) {
      if (options.signal.aborted) {
        const aborted = new Error("已停止生成");
        aborted.name = "AbortError";
        throw aborted;
      }
      (error as Error & { emitted?: boolean }).emitted = emitted;
      throw error;
    } finally {
      reader.releaseLock();
    }

    if (streamError) {
      const error = new Error(streamError) as Error & { emitted?: boolean };
      error.emitted = emitted;
      throw error;
    }
    if (options.signal.aborted) {
      const aborted = new Error("已停止生成");
      aborted.name = "AbortError";
      throw aborted;
    }

    options.onEvent({ type: "done", text });
    return text;
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const text = await runOnce();
      return { text };
    } catch (error) {
      const emitted = (error as { emitted?: boolean }).emitted === true;
      if (attempt === 0 && !emitted && !options.signal.aborted && isTransportError(error)) {
        // 冷启动/代理首轮偶发 transport error：等半秒重试一次
        await new Promise((resolve) => setTimeout(resolve, 600));
        continue;
      }
      throw error;
    }
  }
  throw new Error("AI 请求失败");
}
