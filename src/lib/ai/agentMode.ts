/**
 * AI 对话模式（0.40.15，12-24 用户需求「agent添加模式：简单提问题，agent」）。
 *
 * - agent：完整 agent——系统提示（仓库 / 当前笔记 / 长期记忆）+ 工具调用循环 +
 *   写操作确认；
 * - chat：简单提问——不注入系统提示 / 记忆、不提供任何工具，只把对话历史 +
 *   本轮消息流式发给模型，响应更快、不消耗工具定义的 token。
 *
 * 纯模块（不依赖 Tauri/React），Node strip-types 测试可直接 import。
 */
export type AgentMode = "agent" | "chat";

/** 默认模式（兼容 0.40.15 之前的会话：未记录 mode 时按 agent）。 */
export const DEFAULT_AGENT_MODE: AgentMode = "agent";

/** 归一化任意存储值：只有显式 "chat" 才是简单提问，其余一律按 agent。 */
export function normalizeAgentMode(value: unknown): AgentMode {
  return value === "chat" ? "chat" : "agent";
}

export const AGENT_MODE_LABEL: Record<AgentMode, string> = {
  agent: "Agent",
  chat: "简单提问",
};

export type AgentModeOption = { value: AgentMode; label: string; desc: string };

/** 模式菜单里的两项（顺序固定：agent 在前，简单提问在后）。 */
export const AGENT_MODE_OPTIONS: AgentModeOption[] = [
  {
    value: "agent",
    label: AGENT_MODE_LABEL.agent,
    desc: "带工具：可读写笔记、搜索、执行命令",
  },
  {
    value: "chat",
    label: AGENT_MODE_LABEL.chat,
    desc: "纯问答：不调用工具、不夹带笔记上下文，响应更快",
  },
];
