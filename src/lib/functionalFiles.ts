/**
 * 仓库内的「功能/设置文件」目录（0.39.53，12-08 用户需求「仓库设置文件，以及
 * 功能文件直接放在根目录不好，考虑放在 .quicknote 目录中」）。
 *
 * 这里只放**路径常量与迁移清单**（纯数据，无依赖），Rust 侧的
 * `migrate_quicknote_files` 与 `validate_rel` 必须与清单保持同步。
 *
 * 目录本身是点开头：文件树/list_entries 不显示，但读写、搜索、同步、文件监听
 * 都对 `.quicknote` 第一段特判放行（见 vault.rs / watch.rs / sync.ts）。
 */

export const QUICKNOTE_DIR = ".quicknote";

/** 库内配置（日记/待办/插件共享配置）。 */
export const DEFAULT_DAILY_CONFIG_FILE = `${QUICKNOTE_DIR}/quick-daily-note.json`;
/** 兼容旧版本：仓库根的配置文件名（只读回退用，写回一律新路径）。 */
export const LEGACY_DAILY_CONFIG_FILE = "quick-daily-note.json";

export const DEFAULT_DDL_PATH = `${QUICKNOTE_DIR}/数据库表DDL.md`;
export const DEFAULT_JAVA_ENTITY_PATH = `${QUICKNOTE_DIR}/Java实体.md`;
export const DEFAULT_AI_MEMORY_PATH = `${QUICKNOTE_DIR}/AI 记忆.md`;

/** 仓库根旧功能文件 → `.quicknote/` 新位置（顺序即迁移顺序）。 */
export const FUNCTIONAL_FILE_MIGRATIONS: ReadonlyArray<readonly [string, string]> = [
  ["quick-daily-note.json", DEFAULT_DAILY_CONFIG_FILE],
  ["AI 记忆.md", DEFAULT_AI_MEMORY_PATH],
  ["数据库表DDL.md", DEFAULT_DDL_PATH],
  ["Java实体.md", DEFAULT_JAVA_ENTITY_PATH],
  ["单词本.md", `${QUICKNOTE_DIR}/单词本.md`],
];

/**
 * 把「恰好等于旧默认值」的路径升级成新默认值；自定义路径原样返回。
 * 设置迁移用（用户改过 DDL/实体/记忆路径时不能强行搬走）。
 */
export function upgradedFunctionalPath(path: string): string {
  for (const [from, to] of FUNCTIONAL_FILE_MIGRATIONS) {
    if (path === from) return to;
  }
  return path;
}
