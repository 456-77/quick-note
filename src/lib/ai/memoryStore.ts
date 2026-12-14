/**
 * agent 记忆文件的读写通道（0.39.60 从 memory.ts 拆出：那边保持纯字符串函数，
 * 便于 verify-ai-agent 在 Node 里直接断言，不拖 Tauri API 依赖）。
 *
 * 读：配置指向 `.quicknote/…` 但文件还留在仓库根时，回退旧位置并顺手补迁移
 * ——0.39.53 的启动迁移只要没生效（文件被占用/旧版本窗口先跑了设置迁移），
 * 记忆与 DDL/实体库一样会「设置指向新路径、文件在根」，读不到就整库空。
 * 写：父目录不在就先幂等建（`.quicknote/` 不存在时 write_note 会失败）。
 * 口径与 App.tsx 的 readFunctionalNote / writeFunctionalNote 一致。
 */

import { ensureVaultDir, moveEntry, readNoteOptional, writeNote, type NoteContent } from "../api.ts";
import { functionalDirOf, legacyFunctionalPath } from "../functionalFiles.ts";

export async function readMemoryNote(vault: string, path: string): Promise<NoteContent | null> {
  const note = await readNoteOptional(vault, path);
  if (note) return note;
  const legacy = legacyFunctionalPath(path);
  if (!legacy) return null;
  const old = await readNoteOptional(vault, legacy);
  if (!old) return null;
  try {
    const dir = functionalDirOf(path);
    if (dir) await ensureVaultDir(vault, dir);
    await moveEntry(vault, legacy, dir);
  } catch {
    // 迁移失败不拦读取（文件可能被锁），下次启动再试
  }
  return old;
}

export async function writeMemoryNote(
  vault: string,
  path: string,
  content: string,
  hasBom: boolean,
): Promise<void> {
  const dir = functionalDirOf(path);
  if (dir) await ensureVaultDir(vault, dir).catch(() => {});
  await writeNote(vault, path, content, hasBom);
}
