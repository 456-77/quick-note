/**
 * 对话式配置的厂商预设（0.39.47 用户需求「对于一般用户来说，配置模型学习成本
 * 太高，可以这样通过对话方式直接配置」）。
 *
 * 新增厂商只改这一处：baseUrl + 默认模型 + 额外请求头（如 opencode 的 session）。
 */

export interface AiProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  /** 拿不到 /models 时的兜底模型（也是测试连接用的模型）。 */
  defaultModel: string;
  /** 附加请求头（每行 Key: Value）。 */
  extraHeaders?: string;
  /** 列表里的一句话说明。 */
  note?: string;
}

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    note: "官方 API，注册后可在控制台创建 Key",
  },
  {
    id: "opencode",
    name: "OpenCode",
    baseUrl: "https://opencode.ai/zen/go/v1",
    defaultModel: "deepseek-v4.1-flash",
    extraHeaders: "x-opencode-session: quick-note",
    note: "需要 x-opencode-session 请求头（自动填好）",
  },
];

export function presetById(id: string): AiProviderPreset | null {
  return AI_PROVIDER_PRESETS.find((preset) => preset.id === id) ?? null;
}
