// 代码块括号彩虹嵌套着色的纯函数断言（0.39.19 用户反馈「改成嵌套时显示
// 不同颜色，成对的颜色要相同」）。
//
// 用法：node --experimental-strip-types --no-warnings scripts/verify-bracket-rainbow.mjs
import { bracketRainbowMarks, RAINBOW_LEVELS } from "../src/lib/bracketRainbow.ts";

let failures = 0;
const check = (ok, label, detail = "") => {
  if (ok) console.log(`✓ ${label}`);
  else {
    failures += 1;
    console.log(`✗ ${label}  ${detail}`);
  }
};
/** 只取括号字符的档位序列（开/闭成对断言用）。 */
const levels = (code) => bracketRainbowMarks(code).map((mark) => mark.level);
const spans = (code) => bracketRainbowMarks(code);

// 1. 单层成对：开/闭同档
check(
  JSON.stringify(levels("{a}")) === JSON.stringify([1, 1]),
  "单层 {}：成对同档 1",
  JSON.stringify(levels("{a}")),
);
check(
  JSON.stringify(levels("[a]")) === JSON.stringify([1, 1]),
  "单层 []：成对同档 1",
  JSON.stringify(levels("[a]")),
);
check(
  JSON.stringify(levels("(a)")) === JSON.stringify([1, 1]),
  "单层 ()：成对同档 1",
  JSON.stringify(levels("(a)")),
);

// 2. 嵌套：深度递增，闭括号回落到自己的层级
check(
  JSON.stringify(levels("{ a [ b ( c ) b ] a }")) === JSON.stringify([1, 2, 3, 3, 2, 1]),
  "三层嵌套 1→2→3→3→2→1",
  JSON.stringify(levels("{ a [ b ( c ) b ] a }")),
);

// 3. 超过 6 层循环回 1
const deep = "[".repeat(RAINBOW_LEVELS + 1) + "]".repeat(RAINBOW_LEVELS + 1);
check(
  levels(deep)[RAINBOW_LEVELS] === 1,
  "第 7 层循环回档 1",
  JSON.stringify(levels(deep)),
);

// 4. 混合嵌套按深度着色（不按括号类型配对）：[{ }] 的 } 回到 1 档
check(
  JSON.stringify(levels("[ { } ]")) === JSON.stringify([1, 2, 2, 1]),
  "混合嵌套按深度：[ { } ] → 1 2 2 1",
  JSON.stringify(levels("[ { } ]")),
);

// 5. 字符串里的括号不参与计数
check(
  spans('a = "{}"; b = [1]').length === 2 && levels('a = "{}"; b = [1]').join() === "1,1",
  "字符串字面量里的 {} 不计数（只剩 [1] 一对）",
  JSON.stringify(spans('a = "{}"; b = [1]')),
);
// say("[hi]") 本身只有一对 ()，字符串里的 [] 不该额外产出
check(
  spans('say("[hi]")').length === 2 && levels('say("[hi]")').join() === "1,1",
  "字符串里的 [] 不计数",
  JSON.stringify(spans('say("[hi]")')),
);
// 转义的引号不结束字符串（"a\"[b]" 整个是字符串），只剩 (1) 一对
check(
  spans('x = "a\\"[b]"; y = (1)').length === 2 && levels('x = "a\\"[b]"; y = (1)').join() === "1,1",
  "转义引号后的括号正常计数",
  JSON.stringify(spans('x = "a\\"[b]"; y = (1)')),
);

// 6. 不平衡：多出的闭括号不产生负深度（档位不低于 1）
check(
  Math.min(...levels("} } {"), 1) >= 1,
  "多余闭括号不会算出 0/负档",
  JSON.stringify(levels("} } {")),
);

// 7. 空文本/超长文本：不产出
check(bracketRainbowMarks("").length === 0, "空文本无着色");
check(bracketRainbowMarks("x".repeat(100_001)).length === 0, "超长文本放弃着色");

// 8. 尖括号泛型（12-16 需求）：成对同档、嵌套递增、与 () {} 同一深度体系
check(
  JSON.stringify(levels("Map<String, Object>")) === JSON.stringify([1, 1]),
  "单层泛型 Map<String, Object>：成对同档 1",
  JSON.stringify(levels("Map<String, Object>")),
);
check(
  JSON.stringify(levels("Map<String, Map<String, Object>>")) === JSON.stringify([1, 2, 2, 1]),
  "嵌套泛型 Map<String, Map<String, Object>> → 1 2 2 1",
  JSON.stringify(levels("Map<String, Map<String, Object>>")),
);
check(
  JSON.stringify(levels("List<Map<String,List<Map<String, Object>>>>")) ===
    JSON.stringify([1, 2, 3, 4, 4, 3, 2, 1]),
  "四层嵌套泛型（无空格逗号 + 连续 >>>>）→ 1 2 3 4 4 3 2 1",
  JSON.stringify(levels("List<Map<String,List<Map<String, Object>>>>")),
);
check(
  JSON.stringify(levels("{ Map<String, Object> }")) === JSON.stringify([1, 2, 2, 1]),
  "泛型与大括号混合嵌套按深度：{ Map<String, Object> } → 1 2 2 1",
  JSON.stringify(levels("{ Map<String, Object> }")),
);
check(
  JSON.stringify(levels("tabledata数据结构=busmodeldata=Map<String, Map<String,List<Map<String, Object>>>>")) ===
    JSON.stringify([1, 2, 3, 4, 4, 3, 2, 1]),
  "12-16 截图原句：tabledata 数据结构嵌套泛型全部着色",
  JSON.stringify(levels("tabledata数据结构=busmodeldata=Map<String, Map<String,List<Map<String, Object>>>>")),
);
// 比较运算符/HTML 标签不误染色
check(
  JSON.stringify(levels("if (a < b && c > d)")) === JSON.stringify([1, 1]),
  "比较运算符 a < b && c > d 不误当泛型（只有 () 着色）",
  JSON.stringify(levels("if (a < b && c > d)")),
);
check(levels("a < b").length === 0, "裸比较 a < b 不着色", JSON.stringify(levels("a < b")));
check(
  levels("<div>hello</div>").length === 0,
  "HTML 标签 <div>...</div> 不着色（前紧邻不是标识符）",
  JSON.stringify(levels("<div>hello</div>")),
);
check(
  levels('x = "Map<String, Object>"').length === 0,
  "字符串里的泛型字面量不着色",
  JSON.stringify(levels('x = "Map<String, Object>"')),
);
check(
  JSON.stringify(levels("Map<String, Object> x = new HashMap<>();")) === JSON.stringify([1, 1, 1, 1, 1, 1]),
  "菱形运算符 HashMap<>() 也成对着色",
  JSON.stringify(levels("Map<String, Object> x = new HashMap<>();")),
);

console.log(failures === 0 ? "\n括号彩虹嵌套断言全部通过 ✓" : `\n${failures} 项失败 ✗`);
process.exit(failures === 0 ? 0 : 1);
