/**
 * agent 一轮文件变更的汇总纯函数（0.39.61，12-14 用户需求「agent 修改文件不要
 * 备份，太占空间了。参考 zcode，列出哪部分修改了」）。
 *
 * 设计约束（用户明确要求）：
 * - **不做文件备份**：不存旧内容、不写 `.bak`/快照目录。run_command 的改动靠
 *   执行前后文件列表（大小+mtime）对比找出来，只占内存、不占磁盘。
 * - 编辑器工具（insert/replace/append/create）在调用点就能精确算出新增/删除
 *   行数；run_command 改的文件行数不可得（approximate），UI 显示「已修改」。
 */

import type { FileChange, FileStamp } from "./types";

/** 文本行数（末尾换行不额外算一行；空文本 0 行）。 */
export function countTextLines(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n");
  return lines.length - (lines[lines.length - 1] === "" ? 1 : 0);
}

/**
 * 合并两批变更：同路径累加行数；精确值优先于近似值（编辑器工具比快照更准）；
 * 新建优先于修改、删除覆盖一切（同一轮里建了又删=最终不存在）。
 */
export function mergeFileChanges(prev: FileChange[] | undefined, incoming: FileChange[]): FileChange[] {
  const map = new Map<string, FileChange>();
  for (const item of prev ?? []) map.set(item.path, { ...item });
  for (const item of incoming) {
    const old = map.get(item.path);
    if (!old) {
      map.set(item.path, { ...item });
      continue;
    }
    if (item.kind === "delete" || old.kind === "delete") {
      map.set(item.path, { path: item.path, kind: "delete" });
      continue;
    }
    // 精确优先：近似记录遇到精确记录时让位
    if (old.approximate && !item.approximate) {
      map.set(item.path, {
        ...item,
        kind: old.kind === "create" ? "create" : item.kind,
      });
      continue;
    }
    if (!old.approximate && item.approximate) continue;
    map.set(item.path, {
      path: item.path,
      kind: old.kind === "create" ? "create" : item.kind,
      added: (old.added ?? 0) + (item.added ?? 0),
      removed: (old.removed ?? 0) + (item.removed ?? 0),
    });
  }
  return [...map.values()];
}

/** 卡片标题的汇总：文件数 + 精确的 +added/-removed（近似文件单独计数）。 */
export function summarizeChanges(list: FileChange[]): {
  files: number;
  added: number;
  removed: number;
  approximate: number;
} {
  let added = 0;
  let removed = 0;
  let approximate = 0;
  for (const item of list) {
    if (item.approximate) {
      approximate += 1;
      continue;
    }
    added += item.added ?? 0;
    removed += item.removed ?? 0;
  }
  return { files: list.length, added, removed, approximate };
}

/**
 * 文件快照差异（run_command 的变更检测）：新增 / 删除 / 大小或 mtime 变化。
 * 只比较元数据，**不读内容、不做备份**——这是「不要占空间」的落点。
 */
export function diffFileSnapshots(
  prev: ReadonlyMap<string, FileStamp>,
  next: ReadonlyMap<string, FileStamp>,
): FileChange[] {
  const out: FileChange[] = [];
  for (const [path, stamp] of next) {
    const old = prev.get(path);
    if (!old) {
      out.push({ path, kind: "create", approximate: true });
      continue;
    }
    if (old.size !== stamp.size || old.mtimeMs !== stamp.mtimeMs) {
      out.push({ path, kind: "modify", approximate: true });
    }
  }
  for (const path of prev.keys()) {
    if (!next.has(path)) out.push({ path, kind: "delete", approximate: true });
  }
  return out;
}
