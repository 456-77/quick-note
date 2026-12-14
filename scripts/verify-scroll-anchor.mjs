// 0.39.59：阅读位置锚点（12-14 反馈「切换标签再切回，阅读位置上移」的修复核心）。
//
// 只按像素 scrollTop 恢复不可靠：setState 后高度图未测量完，CM 的滚动锚定会在
// 测量落地时修正 scrollTop。锚点记录「顶部可见行 + 行内偏移」，恢复时按文档位置
// 校准。本测试锁住纯函数的口径与边界。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-scroll-anchor.mjs

import { anchorAt, targetTop } from "../src/lib/scrollAnchor.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures += 1;
};

console.log("滚动锚点：捕获\n");

{
  const block = { from: 1200, top: 5000, height: 26 };
  const anchor = anchorAt(5010, block);
  check(anchor.pos === 1200, "pos = 顶部行块起点");
  check(anchor.offset === 10, "offset = scrollTop 与块顶的距离");
  check(anchor.top === 5010, "top 原样保留（诊断用）");
}

{
  const block = { from: 80, top: 1000, height: 26 };
  check(anchorAt(1000, block).offset === 0, "恰好贴顶 offset=0");
  check(anchorAt(980, block).offset === 0, "scrollTop 落在块上方（padding）时 offset 钳到 0");
  check(anchorAt(1100, block).offset === 25, "超出块底时 offset 钳到 height-1");
  check(anchorAt(1005, { from: 0, top: 1000, height: 0 }).offset === 0, "零高度块 offset=0");
}

console.log("\n滚动锚点：恢复\n");

{
  const block = { from: 1200, top: 5000, height: 26 };
  const anchor = anchorAt(5010, block);
  check(targetTop(anchor, block) === 5010, "同一高度图下往返无损");
}

{
  // 切回后上方内容（表格/代码块）渲染高度变了：块顶从 5000 移到 4400，
  // 锚定行仍应贴住视口顶部同样的行内偏移（4400+10），而不是回到 5010。
  const anchor = anchorAt(5010, { from: 1200, top: 5000, height: 26 });
  check(targetTop(anchor, { from: 1200, top: 4400, height: 26 }) === 4410, "上方高度变化后按新块顶对齐");
}

{
  // 切回后同一行块变高（例如行内 widget 换行）：offset 不能超过块底
  const anchor = anchorAt(5010, { from: 1200, top: 5000, height: 26 });
  check(targetTop(anchor, { from: 1200, top: 5000, height: 6 }) === 5005, "块变矮时 offset 钳到块内");
}

console.log(failures === 0 ? "\n滚动锚点验证通过 ✓" : `\n失败 ${failures} 项`);
process.exitCode = failures === 0 ? 0 : 1;
