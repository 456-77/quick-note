/**
 * xsAI 原始事件 → 统一 AgentEvent 的纯映射（可单测；UI 不直接依赖 xsAI 类型）。
 *
 * 注意：xsAI 的 `tool-call.delta` 不带 toolCallId，只能在 `tool-call.start`
 * 时记住当前工具；写工具已要求 parallelToolCalls=false，一次只会有一个。
 */

import type { Event } from "@xsai/shared-chat";
import type { AgentEvent } from "./types";

export interface EventMapperState {
  activeToolId: string | null;
}

function stringifyResult(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function mapXsaiEvent(event: Event, state: EventMapperState): AgentEvent[] {
  switch (event.type) {
    case "text.delta":
      return [{ type: "text.delta", delta: event.delta }];
    case "text.done":
      return [{ type: "text.done", text: event.content }];
    case "reasoning.delta":
      return [{ type: "reasoning.delta", delta: event.delta }];
    case "tool-call.start":
      state.activeToolId = event.toolCallId;
      return [{ type: "tool.start", id: event.toolCallId, name: event.toolName }];
    case "tool-call.delta":
      return state.activeToolId
        ? [{ type: "tool.args", id: state.activeToolId, delta: event.delta }]
        : [];
    case "tool-call.done":
      state.activeToolId = null;
      return [{ type: "tool.call", id: event.toolCallId, name: event.toolName, args: event.args }];
    case "tool-result.done": {
      const result = stringifyResult(event.result);
      let ok = !event.isError;
      try {
        const parsed = JSON.parse(result) as { ok?: unknown } | null;
        if (parsed && parsed.ok === false) ok = false;
      } catch {
        // 非 JSON 结果按成功处理（只要 xsAI 没标 isError）
      }
      return [{ type: "tool.result", id: event.toolCallId, name: event.toolName, ok, result }];
    }
    case "step.done":
      return [
        {
          type: "step.done",
          usage: event.usage
            ? {
                inputTokens: event.usage.inputTokens,
                outputTokens: event.usage.outputTokens,
                totalTokens: event.usage.totalTokens,
              }
            : undefined,
        },
      ];
    case "error":
      return [{ type: "error", message: event.message }];
    default:
      return [];
  }
}
