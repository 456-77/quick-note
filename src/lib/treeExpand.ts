/**
 * 知识库文件树目录展开状态持久化（0.40.30，01-01 反馈「知识库的文件树伸缩状态
 * 能不能记录呀，不然每次打开都得重新设置一下，有点麻烦」）。
 *
 * 口径：per-vault 的 `目录相对路径 → 是否展开`；只记录用户手动切换过的目录，
 * 没记录的目录仍走原默认（`node.hasNotes`，只展开子树里有笔记的目录）。
 * 存在 localStorage（跨重启保留），与树焦点 treeFocus 同一套 per-vault map 约定。
 * 纯函数模块，Node 侧 verify 可直接断言。
 */

export const TREE_EXPAND_KEY = "quicknote.ui.treeExpanded.v1";

export type TreeExpandMap = Record<string, Record<string, boolean>>;

/** 解析 localStorage 里的原始 JSON（非法结构逐层丢弃，不抛错）。 */
export function parseTreeExpandMap(raw: string | null): TreeExpandMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: TreeExpandMap = {};
    for (const [vault, bucket] of Object.entries(parsed as Record<string, unknown>)) {
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
      const clean: Record<string, boolean> = {};
      for (const [path, value] of Object.entries(bucket as Record<string, unknown>)) {
        if (typeof value === "boolean") clean[path] = value;
      }
      if (Object.keys(clean).length > 0) out[vault] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadTreeExpandMap(storage?: Pick<Storage, "getItem"> | null): TreeExpandMap {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return {};
  try {
    return parseTreeExpandMap(store.getItem(TREE_EXPAND_KEY));
  } catch {
    return {};
  }
}

export function saveTreeExpandMap(
  map: TreeExpandMap,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return;
  try {
    store.setItem(TREE_EXPAND_KEY, JSON.stringify(map));
  } catch {
    // 存不进去只影响下次启动的记忆
  }
}

/** 该目录是否展开：用户显式记录优先，否则回落默认（hasNotes）。 */
export function isTreeNodeExpanded(
  map: TreeExpandMap,
  vault: string,
  path: string,
  fallback: boolean,
): boolean {
  const value = map[vault]?.[path];
  return typeof value === "boolean" ? value : fallback;
}

/** 记录某目录展开/收起（不可变更新；值没变返回原 map 引用）。 */
export function setDirExpanded(
  map: TreeExpandMap,
  vault: string,
  path: string,
  expanded: boolean,
): TreeExpandMap {
  const bucket = map[vault] ?? {};
  if (bucket[path] === expanded) return map;
  return { ...map, [vault]: { ...bucket, [path]: expanded } };
}
