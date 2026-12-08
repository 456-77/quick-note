// 笔记附件整理 / 导出打包的纯逻辑（0.39.50，12-07 用户需求）。
//
// 这些函数直接决定「哪些文件会被移动」与「正文链接改成什么」，边界比 UI 更容易
// 出错：围栏里的示例不算引用、`%20` 与 `<>` 包裹要能还原、重名附件要唯一。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-note-bundle.mjs

import {
  applyRefEdits,
  attachmentsToMove,
  buildBundleRefEdits,
  buildMovedRefEdits,
  bundleAttachmentNames,
  collectNoteAttachments,
  formatMarkdownDest,
  isInsideAttachmentFolder,
  normalizeAttachmentFolder,
  relativeVaultPath,
  scanNoteRefs,
} from "../src/lib/noteBundle.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}${detail ? `  ${detail}` : ""}`);
  }
};

const notePath = "工作文件/国寿/国寿【报销易】交接文档/国寿【报销易】交接文档.md";
const noteDir = "工作文件/国寿/国寿【报销易】交接文档";
const ctx = {
  vaultPath: "V:/test-vault",
  notePath,
  embedIndex: new Map([["pasted image 1.png", "attachments/Pasted image 1.png"]]),
  generation: 0,
};

// ---------------------------------------------------------------- 扫描
console.log("引用扫描\n");
{
  const content = [
    "# 标题",
    "![image.png](图片和附件/image%2018.png)",
    '![alt](<图片和附件/a (1).png> "title")',
    "![[Pasted image 1.png|300]]",
    "[[x.pdf#p1]]",
    "```",
    "![code](图片和附件/in-code.png)",
    "```",
    "行内 `![inline](图片和附件/inline.png)` 不算",
    "[远程](https://example.com/a.png)",
    "",
  ].join("\n");
  const refs = scanNoteRefs(content);
  check(refs.length === 5, "只扫描真实写法（围栏/行内代码里的不算）", `got ${refs.length}`);
  check(refs[0]?.target === "图片和附件/image%2018.png", "Markdown 目标保留 URL 编码");
  check(
    refs[0]?.start === content.indexOf("图片和附件/image%2018.png") &&
      refs[0]?.end === refs[0].start + "图片和附件/image%2018.png".length,
    "Markdown 目标区间精确覆盖路径",
  );
  check(refs[1]?.wrapped === true && refs[1]?.target === "图片和附件/a (1).png", "`<>` 包裹允许空格与括号");
  check(
    content.slice(refs[1].start, refs[1].end) === "<图片和附件/a (1).png>",
    "`<>` 包裹区间包含尖括号（替换时整体回写）",
  );
  check(refs[2]?.kind === "wiki-embed" && refs[2]?.target === "Pasted image 1.png", "wiki 嵌入去掉 |别名");
  check(refs[3]?.kind === "wiki-link" && refs[3]?.target === "x.pdf", "wiki 链接去掉 #标题");
  check(
    content.slice(refs[2].start, refs[2].end) === "Pasted image 1.png",
    "wiki 区间只覆盖路径部分",
  );
}

// ---------------------------------------------------------------- 解析成仓库路径
console.log("\n附件解析\n");
const content = [
  "![a](图片和附件/image%2018.png)",
  "![b](<图片和附件/a (1).png>)",
  "![[Pasted image index.png]]",
  "[[本目录/说明.pdf]]",
  "![外链](https://example.com/x.png)",
  "![不存在](图片和附件/missing.png)",
  "[[另一篇笔记]]",
  "![绝对路径](C:/Windows/a.png)",
].join("\n");
const files = new Set([
  `${noteDir}/图片和附件/image 18.png`,
  `${noteDir}/图片和附件/a (1).png`,
  "attachments/Pasted image index.png",
  `${noteDir}/本目录/说明.pdf`,
  "另一篇笔记.md",
]);
const wikiCtx = {
  ...ctx,
  embedIndex: new Map([["pasted image index.png", "attachments/Pasted image index.png"]]),
};
const refs = collectNoteAttachments(content, notePath, wikiCtx, (candidate) => files.has(candidate));
check(refs.length === 4, "只留真实存在的附件（远程/缺失/笔记/绝对路径排除）", `got ${refs.length}`);
check(
  refs.some((ref) => ref.source === `${noteDir}/图片和附件/image 18.png`),
  "%20 能还原成空格找到文件",
);
check(
  refs.some((ref) => ref.source === "attachments/Pasted image index.png"),
  "wiki 纯文件名走全库索引",
);
check(
  refs.some((ref) => ref.source === `${noteDir}/本目录/说明.pdf`),
  "wiki 相对路径按笔记目录解析",
);

// ---------------------------------------------------------------- 附件目录判定
console.log("\n附件目录\n");
check(normalizeAttachmentFolder(" attachments/ ") === "attachments", "目录名去首尾空白与斜杠");
check(normalizeAttachmentFolder("\\图\\附件\\") === "图/附件", "反斜杠归一成正斜杠");
check(isInsideAttachmentFolder("attachments/a.png", "attachments"), "已在附件目录");
check(!isInsideAttachmentFolder("attachments-old/a.png", "attachments"), "前缀相似但不同目录不算");
check(isInsideAttachmentFolder("a.png", ""), "附件目录为空时仓库根算已在其中");
check(!isInsideAttachmentFolder("sub/a.png", ""), "附件目录为空时子目录文件仍要移动");
{
  const all = [
    { source: `${noteDir}/图片和附件/a.png` },
    { source: `${noteDir}/图片和附件/b.png` },
    { source: `${noteDir}/图片和附件/a.png` },
    { source: "attachments/c.png" },
  ];
  const todo = attachmentsToMove(all, "attachments");
  check(
    todo.length === 2 && todo[0].endsWith("a.png") && todo[1].endsWith("b.png"),
    "待移动清单去重、保持首次顺序、跳过已在附件目录的",
    JSON.stringify(todo),
  );
}

// ---------------------------------------------------------------- 引用改写
console.log("\n引用改写\n");
check(
  relativeVaultPath(notePath, "attachments/a.png") === "../../../attachments/a.png",
  "深目录到仓库根附件目录的相对路径",
);
check(
  relativeVaultPath("根.md", "attachments/a.png") === "attachments/a.png",
  "根目录笔记直接写附件目录",
);
check(
  relativeVaultPath("a/b.md", "a/b/c.png") === "b/c.png",
  "同前缀目录只回退差异段",
);
check(formatMarkdownDest("a/b c.png") === "a/b%20c.png", "空格编码成 %20");
check(formatMarkdownDest("a/(1).png") === "<a/(1).png>", "含括号用 <> 包裹");
check(formatMarkdownDest("a/100%25.png") === "a/100%2525.png", "百分号转义（避免被二次解码）");
{
  const src = "![x](图片和附件/a%20(1).png)\n![[图片和附件/a%20(1).png|100]]";
  const parsed = scanNoteRefs(src);
  const moved = new Map([[`${noteDir}/图片和附件/a (1).png`, "attachments/a (1).png"]]);
  const refsWithSource = parsed.map((ref) => ({
    ...ref,
    source: `${noteDir}/图片和附件/a (1).png`,
  }));
  const out = applyRefEdits(src, buildMovedRefEdits(refsWithSource, moved, notePath));
  check(
    out.startsWith("![x](<../../../attachments/a%20(1).png>)"),
    "Markdown 引用改成相对新位置的路径",
    out.split("\n")[0],
  );
  check(
    out.includes("![[a (1).png|100]]"),
    "wiki 引用改成新文件名且保留别名",
    out.split("\n")[1],
  );
}

// ---------------------------------------------------------------- 导出打包
console.log("\n导出打包\n");
{
  const names = bundleAttachmentNames([
    "x/a.png",
    "y/a.png",
    "z/b.png",
  ]);
  check(names.get("x/a.png") === "a.png", "首个同名附件保留原名");
  check(names.get("y/a.png") === "a 2.png", "重名附件加序号");
  check(names.get("z/b.png") === "b.png", "不同名不受影响");
  check(new Set([...names.values()].map((name) => name.toLowerCase())).size === 3, "包内文件名唯一");
  const src = [
    "![x](图片和附件/a%20(1).png)",
    "![[Pasted image 1.png|200]]",
    "![[说明.pdf]]",
    "[[资料.xlsx|附件表]]",
  ].join("\n");
  const parsed = scanNoteRefs(src);
  const sources = [
    `${noteDir}/图片和附件/a (1).png`,
    "attachments/Pasted image 1.png",
    `${noteDir}/说明.pdf`,
    `${noteDir}/资料.xlsx`,
  ];
  const refsWithSource = parsed.map((ref, index) => ({ ...ref, source: sources[index] }));
  const map = bundleAttachmentNames(refsWithSource.map((ref) => ref.source));
  const out = applyRefEdits(src, buildBundleRefEdits(refsWithSource, map));
  check(out.startsWith("![x](<attachments/a%20(1).png>)"), "导出副本指向包内 attachments/", out);
  check(
    out.includes("![200](attachments/Pasted%20image%201.png)"),
    "wiki 图片转标准 Markdown（el 别名作 alt）",
    out.split("\n")[1],
  );
  check(
    out.includes("[说明.pdf](attachments/%E8%AF%B4%E6%98%8E.pdf)") ||
      out.includes("[说明.pdf](attachments/说明.pdf)"),
    "wiki 非图片嵌入转标准链接",
    out.split("\n")[2],
  );
  check(
    out.includes("[附件表](attachments/%E8%B5%84%E6%96%99.xlsx)") ||
      out.includes("[附件表](attachments/资料.xlsx)"),
    "wiki 链接保留别名作为链接文字",
    out.split("\n")[3],
  );
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
