/**
 * 单词本的存储（0.28 用户反馈：单词本应该按账户共用，而不是一个仓库一份）。
 *
 * 单词本从「仓库根的 单词本.md」搬到**应用配置目录**的 `vocabulary.md`：
 * 换仓库、多窗口、多个库看到的是同一份词库；仍然是不随仓库同步的本机文件
 * （与同步账号无关，纯粹是这台设备的学习记录）。
 *
 * 旧数据的迁移是**每个仓库一次**的合并：
 * - 首次使用（全局文件不存在）：直接采用当前仓库的 单词本.md（保留小节结构）；
 * - 之后打开每个仓库：把该库 单词本.md 里的新词并进全局（同词保留全局的
 *   释义/状态），并用 `vocabulary-migrated.json` 记下已迁移的仓库路径。
 * 记过标记就不再读那个库的旧文件——否则用户删掉的词会在下次打开库时复活。
 */

import { readAppText, readNoteOptional, writeAppText } from "./api.ts";
import {
  VOCAB_FILENAME,
  VOCAB_QUICKNOTE_PATH,
  initialVocabulary,
  mergeVocabulary,
} from "./vocabulary.ts";

/** 读仓库里的旧单词本：仓库根（老版本）→ `.quicknote/单词本.md`（0.39.53 迁移后）。 */
async function readLegacyVocab(vault: string) {
  const root = await readNoteOptional(vault, VOCAB_FILENAME).catch(() => null);
  if (root) return root;
  return readNoteOptional(vault, VOCAB_QUICKNOTE_PATH).catch(() => null);
}

/** 账户级单词本在应用配置目录下的文件名。 */
export const VOCAB_GLOBAL_FILE = "vocabulary.md";
/** 已迁移仓库清单（JSON 字符串数组）。 */
const VOCAB_MIGRATED_FILE = "vocabulary-migrated.json";

/** 本会话已处理过的仓库（避免每次面板刷新都读一遍标记文件）。 */
const migratedThisSession = new Set<string>();

function vaultKey(vault: string): string {
  return vault.replace(/[\\/]+$/, "");
}

async function markMigrated(vault: string): Promise<void> {
  try {
    const raw = await readAppText(VOCAB_MIGRATED_FILE);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    const keys = Array.isArray(list)
      ? list.filter((item): item is string => typeof item === "string")
      : [];
    const key = vaultKey(vault);
    if (!keys.includes(key)) {
      keys.push(key);
      await writeAppText(VOCAB_MIGRATED_FILE, JSON.stringify(keys, null, 2));
    }
  } catch {
    // 标记写不上只会导致下次再合并一遍（同词去重），不阻塞单词本使用
  }
  migratedThisSession.add(vaultKey(vault));
}

/** 单词本内容落盘后的监听（0.29 云同步据此推送；返回退订函数）。 */
export type VocabSavedListener = (content: string) => void;
const savedListeners = new Set<VocabSavedListener>();
export function onVocabSaved(listener: VocabSavedListener): () => void {
  savedListeners.add(listener);
  return () => {
    savedListeners.delete(listener);
  };
}

async function migratedVaults(): Promise<string[]> {
  try {
    const raw = await readAppText(VOCAB_MIGRATED_FILE);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * 读账户级单词本。首次调用会创建全局文件，并把当前仓库的旧 单词本.md
 * 合并进来（每个仓库只做一次）。
 */
export async function loadVocabularyContent(vault: string | null): Promise<string> {
  const global = await readAppText(VOCAB_GLOBAL_FILE);
  let content = global;
  if (content === null) {
    const local = vault ? await readLegacyVocab(vault) : null;
    content = local?.content ?? initialVocabulary();
    await saveVocabularyContent(content);
  }

  if (!vault) return content;
  const key = vaultKey(vault);
  if (migratedThisSession.has(key)) return content;
  const migrated = await migratedVaults();
  if (migrated.includes(key)) {
    migratedThisSession.add(key);
    return content;
  }
  const local = await readLegacyVocab(vault);
  const merged = local ? mergeVocabulary(content, local.content) : content;
  if (merged !== content) {
    await saveVocabularyContent(merged);
    content = merged;
  }
  await markMigrated(vault);
  return content;
}

/**
 * 写账户级单词本（所有仓库共用这一份）。
 *
 * 写完通知监听者（云同步的内存缓存与推送触发都挂在这条唯一通道上）——
 * 所以 loadVocabularyContent 里的首次创建/迁移合并也要走这里，不能直接
 * writeAppText，否则同步缓存会停在旧内容上。
 */
export async function saveVocabularyContent(content: string): Promise<void> {
  await writeAppText(VOCAB_GLOBAL_FILE, content);
  for (const listener of [...savedListeners]) {
    try {
      listener(content);
    } catch {
      // 单个监听者出错不影响其余（写盘本身已经成功）
    }
  }
}
