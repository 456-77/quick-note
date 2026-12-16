/**
 * 代码块括号彩虹嵌套着色（0.39.19 用户反馈「对于代码块中的{}或者[],往往会
 * 存在多对，并且会有多重嵌套的形式，这样阅读体验就很差，改成嵌套时显示不同
 * 颜色，成对的颜色要相同」）。
 *
 * 纯函数：扫一遍代码文本，给每个括号字符（{} [] ()）算出嵌套层级 → 颜色档位
 * （6 色循环）。同一层级的开/闭括号档位相同，即「成对同色」；混合嵌套
 * （[ { } ]）按**深度**着色而不是按括号类型配对——深度相同的层永远是同一色，
 * 阅读时一眼能看出当前在第几层。
 *
 * 引号字符串里的括号不参与计数（`"{}"`、'[' 这类字面量不是结构），反斜杠
 * 转义跟着引号走。注释不识别（语言各异，误伤比漏配对更难看，先不做）。
 * 超长文本直接放弃着色（10 万字符以上的块扫描成本开始可见）。
 */

/** 单个括号的着色区间：相对代码起点的 [from, to)，level = 1..6（6 色循环）。 */
export interface RainbowMark {
  from: number;
  to: number;
  level: number;
}

/** 颜色档位数（CSS 类 qn-bracket-1..6 与这里的 6 对应，改要同步 styles.css）。 */
export const RAINBOW_LEVELS = 6;

/** 超过这个长度不再着色（扫描是每次装饰重建都要跑的 O(n)）。 */
const MAX_TEXT_LENGTH = 100_000;

const OPEN = new Set(["{", "[", "("]);
const CLOSE = new Set(["}", "]", ")"]);

/**
 * 尖括号泛型识别（12-16 用户反馈「尖括号也要类似大括号和小括号成对标成彩色」）：
 * `<` 在代码里还可能是比较运算符 / HTML 标签 / 移位，不能无条件计入深度——
 * 只把「像泛型参数列表」的 `<...>` 当括号着色：
 * - `<` 前**紧邻**标识符尾（`Map<`、`Foo.Bar<`、`T[]<`）——排除 `a < b`、行首/空白后的 `<div>`；
 * - `<` 后首个非空白是类型参数起始（字母/_/$/? 或菱形 `<>` 的 `>`）；
 * - 配对 `>` 之间的字符全是类型参数可能出现的（标识符/空白/`,`/`.`/`?`/`[]`/`:``<`/`>`），
 *   出现 `; { } ( ) = & | 引号` 等就放弃（`a < b && c > d` 这类比较不会误染色）。
 * 匹配函数整体限长 200 字符，找最近的配对 `>`（支持嵌套 `Map<String, List<X>>`）。
 */
const ANGLE_PREV = /[A-Za-z0-9_$.\]]/;
const ANGLE_NEXT = /[A-Za-z_$?>]/;
const ANGLE_INNER = /[A-Za-z0-9_$ \t\r\n,.[\]?:<>]/;

function matchGenericAngle(code: string, open: number): number | null {
  if (open <= 0 || !ANGLE_PREV.test(code[open - 1])) return null;
  let next = open + 1;
  while (next < code.length && (code[next] === " " || code[next] === "\t")) next += 1;
  if (next >= code.length || !ANGLE_NEXT.test(code[next])) return null;
  let depth = 1;
  for (let i = open + 1; i < code.length; i += 1) {
    if (i - open > 200) return null;
    const ch = code[i];
    if (ch === "<") {
      depth += 1;
      continue;
    }
    if (ch === ">") {
      depth -= 1;
      if (depth === 0) return i;
      continue;
    }
    if (!ANGLE_INNER.test(ch)) return null;
  }
  return null;
}

/** 扫描代码文本，返回括号字符的着色区间（按出现顺序）。 */
export function bracketRainbowMarks(code: string): RainbowMark[] {
  if (!code || code.length > MAX_TEXT_LENGTH) return [];
  const marks: RainbowMark[] = [];
  let depth = 0;
  let quote: string | null = null;
  /** 已确认是泛型配对的 `>` 位置（不在其中的 `>` 是运算符，忽略）。 */
  const angleClose = new Set<number>();
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1; // 转义字符连着下一个一起跳过
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "<") {
      const close = matchGenericAngle(code, i);
      if (close !== null) {
        angleClose.add(close);
        const level = (depth % RAINBOW_LEVELS) + 1;
        marks.push({ from: i, to: i + 1, level });
        depth += 1;
      }
      continue;
    }
    if (ch === ">" && angleClose.has(i)) {
      depth = Math.max(0, depth - 1);
      const level = (depth % RAINBOW_LEVELS) + 1;
      marks.push({ from: i, to: i + 1, level });
      continue;
    }
    if (OPEN.has(ch)) {
      const level = (depth % RAINBOW_LEVELS) + 1;
      marks.push({ from: i, to: i + 1, level });
      depth += 1;
      continue;
    }
    if (CLOSE.has(ch)) {
      depth = Math.max(0, depth - 1);
      const level = (depth % RAINBOW_LEVELS) + 1;
      marks.push({ from: i, to: i + 1, level });
    }
  }
  return marks;
}
