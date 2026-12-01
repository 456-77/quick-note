/**
 * 供应商模型列表的纯函数（0.39.40 用户需求「用户只需要输入 base url 和 api key
 * 就行，剩下的有程序自动获取，并能够生成支持的模型列表」）。
 *
 * 放在无依赖模块里：Node 侧 verify 直接断言，不拉起 @tauri-apps/api。
 */

/** Base URL / chat/completions 地址 → `{base}/models`（与 sendChat 同口径归一）。 */
export function modelsUrlOf(baseUrl: string): string {
  const base = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "");
  return base === "" ? "" : `${base}/models`;
}

/**
 * 解析 /models 响应：兼容 OpenAI 标准 `{data:[{id}]}`、`{models:[{id|name|model}]}`
 * 与字符串数组；按返回顺序去重，最多保留 300 个（设置要落 localStorage）。
 */
export function collectModelIds(parsed: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (item: unknown) => {
    let id = "";
    if (typeof item === "string") id = item;
    else if (item && typeof item === "object") {
      const raw = item as { id?: unknown; name?: unknown; model?: unknown };
      const value = raw.id ?? raw.name ?? raw.model;
      if (typeof value === "string") id = value;
    }
    id = id.trim();
    if (id === "" || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  if (Array.isArray(parsed)) parsed.forEach(add);
  else if (parsed && typeof parsed === "object") {
    const obj = parsed as { data?: unknown; models?: unknown };
    if (Array.isArray(obj.data)) obj.data.forEach(add);
    if (Array.isArray(obj.models)) obj.models.forEach(add);
  }
  return out.slice(0, 300);
}
