/**
 * 多供应商/多模型配置的纯函数（0.39.47 用户需求「支持配置多个模型厂商，以及
 * 厂商各自的模型；模型以卡片形式展示，模型列表自动获取，用户可改视觉/上下文」）。
 *
 * 与 settings.ts 的类型解耦：这里只接 `{ aiProviders, aiActive }` 形状，便于
 * verify-ai-agent 直接断言；AI 调用方（aiVision/engine/AiChatPanel）共用。
 */

import type { AiActiveRef, AiModelInfo, AiProvider, Settings } from "../settings";

const KNOWN_VISION_HINTS = /(vision|vl|4o|omni|gemini|claude|glm-4v|qwen-vl|internvl|llava)/i;

/** 供应商显示名：优先 hostname（迁移时也用它）。 */
export function providerNameFromBaseUrl(baseUrl: string): string {
  const text = (baseUrl ?? "").trim();
  if (text === "") return "新供应商";
  try {
    return new URL(text).hostname || "新供应商";
  } catch {
    return "新供应商";
  }
}

export function defaultModelInfo(id: string): AiModelInfo {
  return {
    id,
    // 名称带 vision/vl/4o 等线索的默认按视觉模型；没有线索也默认 true（旧行为
    // 允许发图，用户可在设置里关掉）
    vision: true,
    contextWindow: 0,
  };
}

export function newProviderId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function newProvider(partial: Partial<AiProvider> = {}): AiProvider {
  return {
    id: partial.id ?? newProviderId(),
    name: partial.name ?? "新供应商",
    baseUrl: partial.baseUrl ?? "",
    apiKey: partial.apiKey ?? "",
    extraHeaders: partial.extraHeaders ?? "",
    models: partial.models ?? [],
  };
}

/**
 * 合并「自动获取到的模型 id 列表」与「已有模型配置」：
 * - 已有 id 保留 vision/contextWindow 设置；
 * - 新 id 用默认配置（名称线索只用于提示，不改变默认 "");
 * - 不在新列表里的旧模型保留在末尾（网关列表可能不完整，手工配置不能丢）。
 */
export function mergeModelInfos(existing: AiModelInfo[] | undefined, ids: string[]): AiModelInfo[] {
  const byId = new Map<string, AiModelInfo>();
  for (const model of existing ?? []) {
    if (!model || typeof model.id !== "string" || model.id.trim() === "") continue;
    byId.set(model.id, { ...model });
  }
  const out: AiModelInfo[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const found = byId.get(id);
    out.push(found ? { ...found, id } : defaultModelInfo(id));
  }
  for (const model of existing ?? []) {
    if (!model || typeof model.id !== "string") continue;
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    out.push({ ...model });
  }
  return out;
}

/** 解析当前激活的供应商与模型；激活项失效时回落到第一张有模型的卡片。 */
export function resolveActiveAi(
  settings: Pick<Settings, "aiProviders" | "aiActive">,
): { provider: AiProvider; model: AiModelInfo } | null {
  const providers = Array.isArray(settings.aiProviders) ? settings.aiProviders : [];
  const active: AiActiveRef | null = settings.aiActive ?? null;
  if (active) {
    const provider = providers.find((item) => item.id === active.providerId);
    if (provider) {
      const model = provider.models.find((item) => item.id === active.modelId);
      if (model) return { provider, model };
      if (active.modelId.trim() !== "") {
        return { provider, model: { ...defaultModelInfo(active.modelId), id: active.modelId } };
      }
      if (provider.models[0]) return { provider, model: provider.models[0] };
    }
  }
  for (const provider of providers) {
    if (provider.models.length > 0) return { provider, model: provider.models[0] };
  }
  return null;
}

/** 当前模型是否视觉模型（无激活项时 null，调用方按旧行为放行）。 */
export function activeModelVision(settings: Pick<Settings, "aiProviders" | "aiActive">): boolean | null {
  const resolved = resolveActiveAi(settings);
  return resolved ? resolved.model.vision : null;
}

/** 当前模型上下文窗口（0 = 未知）。 */
export function activeModelContextWindow(settings: Pick<Settings, "aiProviders" | "aiActive">): number {
  const resolved = resolveActiveAi(settings);
  return resolved ? Math.max(0, resolved.model.contextWindow) : 0;
}

/** 模型名带视觉线索时给设置页一个「建议开启」提示（不自动改配置）。 */
export function looksLikeVisionModel(id: string): boolean {
  return KNOWN_VISION_HINTS.test(id);
}

export function upsertProvider(providers: AiProvider[], provider: AiProvider): AiProvider[] {
  const index = providers.findIndex((item) => item.id === provider.id);
  if (index < 0) return [...providers, provider];
  const next = providers.slice();
  next[index] = provider;
  return next;
}

export function removeProvider(providers: AiProvider[], id: string): AiProvider[] {
  return providers.filter((item) => item.id !== id);
}

/** 供应商卡片上的一行摘要（设置列表/模型下拉分组用）。 */
export function providerSummary(provider: AiProvider): string {
  const base = provider.baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  return base || "未填写 Base URL";
}

export interface ProviderGroup {
  /** 空串 = 迁移前的旧单供应商（选模型时只写 aiModel）。 */
  id: string;
  name: string;
  models: string[];
}

/** 对话面板模型下拉的分组数据：每个供应商一组；没有卡片时回退旧 aiModelList。 */
export function providerGroups(settings: Pick<Settings, "aiProviders" | "aiModelList">): ProviderGroup[] {
  const providers = Array.isArray(settings.aiProviders) ? settings.aiProviders : [];
  if (providers.length > 0) {
    return providers.map((provider) => ({
      id: provider.id,
      name: provider.name || providerNameFromBaseUrl(provider.baseUrl),
      models: provider.models.map((model) => model.id).filter((id) => id.trim() !== ""),
    }));
  }
  const legacy = (settings.aiModelList ?? []).filter((id) => typeof id === "string" && id.trim() !== "");
  return legacy.length > 0
    ? [{ id: "", name: "默认供应商", models: [...new Set(legacy)] }]
    : [];
}

/**
 * 模型下拉的搜索过滤（0.39.62/0.40.0 需求「切换模型添加搜索选项」）：
 * 按模型 id 子串匹配（忽略大小写与首尾空白）；空查询原样返回所有分组。
 * 有查询时过滤掉没有命中的分组（避免空组头占位）。
 */
export function filterModelGroups(groups: ProviderGroup[], query: string): ProviderGroup[] {
  const needle = (query ?? "").trim().toLowerCase();
  if (needle === "") return groups;
  return groups
    .map((group) => ({
      ...group,
      models: group.models.filter((id) => id.toLowerCase().includes(needle)),
    }))
    .filter((group) => group.models.length > 0);
}
