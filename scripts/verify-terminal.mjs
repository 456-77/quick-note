// 0.39.47 终端面板：cwd 解析纯函数
import {
  cdCommandTarget,
  normalizeTerminalPath,
  resolveTerminalCwd,
  terminalDisplayCwd,
} from "../src/lib/terminal.ts";

let failed = 0;
const assert = (cond, msg) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    failed += 1;
  }
};

assert(normalizeTerminalPath(String.raw`H:\develop\project\quick-note`) === "H:/develop/project/quick-note", "反斜杠归一");
assert(normalizeTerminalPath("H:/a/../b/./c") === "H:/b/c", "折叠 . 与 ..");
assert(normalizeTerminalPath("C:\\") === "C:/", "盘符根");
assert(normalizeTerminalPath(String.raw`\\server\share\x`) === "//server/share/x", "UNC 路径");
assert(normalizeTerminalPath("") === "", "空路径");

assert(resolveTerminalCwd("H:/vault", "src") === "H:/vault/src", "相对目录");
assert(resolveTerminalCwd("H:/vault", "..") === "H:/", "相对 .. 到盘符根");
assert(resolveTerminalCwd("H:/vault/src", "..") === "H:/vault", "相对 .. 回上级");
assert(resolveTerminalCwd("H:/vault", '"my dir"') === "H:/vault/my dir", "引号目录");
assert(resolveTerminalCwd("H:/vault", "/h/develop") === "H:/develop", "Git Bash 盘符路径映射");
assert(resolveTerminalCwd("H:/vault", "D:/work") === "D:/work", "绝对盘符路径");
assert(resolveTerminalCwd("H:/vault", "~/x") === null, "~ 不支持");
assert(resolveTerminalCwd("H:/vault", "") === null, "空参数");

assert(cdCommandTarget("cd src") === "src", "cd 参数");
assert(cdCommandTarget("cd") === "", "裸 cd 返回空参数");
assert(cdCommandTarget("cdrom") === null, "非 cd 命令");
assert(cdCommandTarget("ls -la") === null, "其他命令不拦截");

assert(terminalDisplayCwd("H:/vault", "H:/vault") === ".", "仓库根显示 .");
assert(terminalDisplayCwd("H:/vault/src/a", "H:/vault") === "./src/a", "仓库内相对显示");
assert(terminalDisplayCwd("D:/other", "H:/vault") === "D:/other", "仓库外显示绝对路径");

if (failed > 0) {
  console.error(`\n验证失败：${failed} 条`);
  process.exit(1);
}
console.log("终端面板路径逻辑全部通过 ✓");
