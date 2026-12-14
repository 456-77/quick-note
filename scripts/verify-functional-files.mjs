// 0.39.60：功能文件路径兜底与代码块内搜索的「上一个」选点。
//
// 两个用户反馈的纯逻辑内核：
// 1. 12-14 17:52「语句库/实体库数据全被丢了」——设置迁移把路径改成
//    `.quicknote/…`，文件却还在仓库根（Rust 迁移没生效）。读取层按
//    legacyFunctionalPath 回退旧位置并补迁移；写路径要先幂等建目录。
// 2. 12-14 14:13「代码块内搜索点击上一个没有反应」——命中跳转后选区是
//    {anchor: from, head: to}，旧实现按 `from < head` 判上一个会命中当前
//    匹配自己 → 光标原地不动。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-functional-files.mjs

import { readFileSync } from "node:fs";
import {
  FUNCTIONAL_FILE_MIGRATIONS,
  functionalDirOf,
  legacyFunctionalPath,
  upgradedFunctionalPath,
} from "../src/lib/functionalFiles.ts";
import { pickCodeBlockTarget } from "../src/lib/searchPanel.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

console.log("功能文件：旧位置回退\n");

for (const [, to] of FUNCTIONAL_FILE_MIGRATIONS) {
  const legacy = legacyFunctionalPath(to);
  check(!!legacy && !legacy.includes("/"), `${to} → 根目录同名文件`, String(legacy));
}
check(legacyFunctionalPath(".quicknote/数据库表DDL.md") === "数据库表DDL.md", "DDL 库回退到根目录");
check(legacyFunctionalPath(".quicknote/Java实体.md") === "Java实体.md", "实体库回退到根目录");
check(legacyFunctionalPath(".quicknote/AI 记忆.md") === "AI 记忆.md", "AI 记忆回退到根目录");
check(legacyFunctionalPath(".quicknote\\单词本.md") === "单词本.md", "反斜杠路径归一后再回退");
check(legacyFunctionalPath("./.quicknote/数据库表DDL.md") === "数据库表DDL.md", "前导 ./ 归一");
check(legacyFunctionalPath("数据库表DDL.md") === null, "旧默认路径本身不回退（它不是 .quicknote 下的）");
check(legacyFunctionalPath("运维/数据库表DDL.md") === null, "自定义目录路径不回退");
check(legacyFunctionalPath(".quicknote/子目录/x.md") === null, "多级路径不猜（只认第一层同名）");
check(legacyFunctionalPath(".quicknote/") === null, "空文件名不猜");

console.log("\n功能文件：目录与设置迁移\n");

check(functionalDirOf(".quicknote/数据库表DDL.md") === ".quicknote", "取父目录");
check(functionalDirOf("a/b/c.md") === "a/b", "多级父目录");
check(functionalDirOf("数据库表DDL.md") === "", "根目录文件返回空串");
check(functionalDirOf(".quicknote\\x.md") === ".quicknote", "反斜杠也认");
check(upgradedFunctionalPath("数据库表DDL.md") === ".quicknote/数据库表DDL.md", "旧默认升级");
check(upgradedFunctionalPath("运维/数据库表DDL.md") === "运维/数据库表DDL.md", "自定义路径不动");
check(upgradedFunctionalPath(".quicknote/数据库表DDL.md") === ".quicknote/数据库表DDL.md", "已是新默认幂等");

console.log("\n代码块内搜索：上一个/下一个选点\n");

// 7 个命中，每个 3 字符，间隔 10：第 i 个 from = i*10，to = i*10+3
const matches = Array.from({ length: 7 }, (_, i) => ({ from: i * 10, to: i * 10 + 3 }));
const cur = (i) => ({ from: i * 10, to: i * 10 + 3 });

{
  // 用户截图：停在 3/7（下标 2），点「上一个」应到 2/7（下标 1）
  const t = pickCodeBlockTarget(matches, cur(2).from, cur(2).to, true);
  check(t?.from === 10, "第 3 个点上一个 → 第 2 个", JSON.stringify(t));
}
{
  const t = pickCodeBlockTarget(matches, cur(0).from, cur(0).to, true);
  check(t?.from === 60, "第 1 个点上一个 → 环绕到第 7 个", JSON.stringify(t));
}
{
  const t = pickCodeBlockTarget(matches, cur(6).from, cur(6).to, true);
  check(t?.from === 50, "第 7 个点上一个 → 第 6 个", JSON.stringify(t));
}
{
  const t = pickCodeBlockTarget(matches, cur(2).from, cur(2).to, false);
  check(t?.from === 30, "第 3 个点下一个 → 第 4 个", JSON.stringify(t));
}
{
  const t = pickCodeBlockTarget(matches, cur(6).from, cur(6).to, false);
  check(t?.from === 0, "第 7 个点下一个 → 环绕到第 1 个", JSON.stringify(t));
}
{
  // 光标在命中之外（空选区）：上一个取光标之前最近的，下一个取之后最近的
  const t1 = pickCodeBlockTarget(matches, 25, 25, true);
  check(t1?.from === 20, "光标 25 点上一个 → 第 3 个（20-23）", JSON.stringify(t1));
  const t2 = pickCodeBlockTarget(matches, 25, 25, false);
  check(t2?.from === 30, "光标 25 点下一个 → 第 4 个（30-33）", JSON.stringify(t2));
}
{
  const t = pickCodeBlockTarget([], 0, 0, true);
  check(t === undefined, "块内无命中返回 undefined（不跳转）");
}
{
  // 单命中：上一个/下一个都应停留在它自己（环绕语义）
  const one = [{ from: 5, to: 8 }];
  check(pickCodeBlockTarget(one, 5, 8, true)?.from === 5, "单命中外环绕到自身");
  check(pickCodeBlockTarget(one, 5, 8, false)?.from === 5, "单命中的下一个也是自身");
}

console.log("\nInbox 编辑/删除/标签写盘后触发同步（源码纪律）\n");

{
  // 12-14 18:04「在 inbox 面板中修改了行内容，为什么不自动触发 inbox 同步」：
  // 所有按行重写（rewriteLines / removeLines）与编辑正文（saveEdit）落盘后都要
  // 立即请求一次同步。这里锁住调用点，防止后续重构把同步又悄悄丢掉。
  const capture = readFileSync(new URL("../src/components/CaptureManager.tsx", import.meta.url), "utf8");
  const rewriteHits = (capture.match(/onArchiveSyncRef\.current\?\.\(\[vault\]\)/g) ?? []).length;
  check(rewriteHits === 2, "rewriteLines/removeLines 各有一处触发（共 2 处）", String(rewriteHits));
  check(
    /writeNote\(inboxVault, entry\.file[^]*?onArchiveSyncRef\.current\?\.\(\[inboxVault\]\)/.test(capture),
    "saveEdit 落盘后触发同步（改行内容立即同步）",
  );
}

console.log(`\n${failures === 0 ? "全部通过" : `${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);