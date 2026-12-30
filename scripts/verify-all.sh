#!/usr/bin/env bash
# 逻辑层验收：一条命令跑完「字节精确往返」与「渲染层」的全部检查。
#
#   ./scripts/verify-all.sh
#
# 流程：
#   1. 类型检查（能抓到 Node 类型擦除测试抓不到的类型错误）
#   2. 重建测试仓库并记录内容哈希基线
#   3. Rust 集成测试：往返无损 + 新建/重命名/删除
#   4. 从 Rust 导出换行符探测结果，作为编辑器层测试的地面真值
#   5. 编辑器层测试：字符串 ↔ CodeMirror 状态 无损
#   6. Live Preview 装饰层测试：语法标记隐藏、样式、小部件、表格、嵌入
#   7. 额外行内语法扫描测试：公式 / 高亮 / 注释 / 手写 HTML 的边界
#   8. 附件命名与链接测试
#   9. 日记与日历的纯逻辑：ISO 周号、命名、模板、统计、待办顺延、库内配置写回
#  10. 云同步的纯逻辑：冲突决策、状态兜底、快照与条目级合并、哈希口径、范围判定
#  11. 表格结构编辑与大纲：管道对齐（CJK 宽度）、行列增删、标题提取
#  12. M4 增强功能：语言识别、周回顾格式、提醒判定、天气文案、引用清理、共享配置写回
#  13. 行内代码 / 代码块切换的纯逻辑：包裹与取消判定、块级补位
#  14. Markdown 成对符号自动闭合的纯逻辑：补全规则、选区包裹、成长/跳出、代码语境禁用
#  15. 列表切换 / 日记改名日期 / 待办日期前缀的纯逻辑
#  16. 速记行格式：组装 / 解析（新格式 + 旧格式回退）/ 行级归档与加标签
#  18. DDL 收录 / 阅读位置持久化 / 表格单元格高亮切分（0.31）
#  19. 比对基线：确认以上过程没有改动任何文件
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
VAULT="$ROOT/test-vault"
DETECT="$ROOT/test-vault.detect.json"

echo "=== 1/18 类型检查 ==="
npx tsc --noEmit

echo
echo "=== 2/18 重建测试仓库并记录基线 ==="
bash scripts/make-test-vault.sh "$VAULT" > /dev/null
bash scripts/verify-roundtrip.sh snapshot "$VAULT" > /dev/null
echo "基线已记录（$(($(wc -l < "$VAULT.baseline.txt"))) 个文件）"

echo
echo "=== 3/18 Rust 测试（单元：文件 URL 编码 + 真实 PDF 导出；集成：往返/新建/重命名/删除/同步扫描） ==="
(cd src-tauri && cargo test --quiet --lib --test roundtrip --test create --test sync)

echo
echo "=== 4/18 导出 Rust 的换行符探测结果 ==="
(cd src-tauri && cargo run --quiet --example dump-detect -- "$VAULT") > "$DETECT"
echo "已导出 $DETECT"

echo
echo "=== 5/18 编辑器层测试：字符串 ↔ CodeMirror 状态 ==="
node --experimental-strip-types --no-warnings scripts/verify-cm6-roundtrip.mjs "$VAULT" "$DETECT"

echo
echo "=== 6/18 Live Preview 装饰层测试 ==="
node --experimental-strip-types --no-warnings scripts/verify-livepreview.mjs "$VAULT/features.md"

echo
echo "=== 7/18 额外行内语法扫描测试 ==="
node --experimental-strip-types --no-warnings scripts/verify-inline-syntax.mjs

echo
echo "=== 7b/18 Excel 合并单元格裁剪测试 ==="
node --experimental-strip-types --no-warnings scripts/verify-xlsx-merges.mjs

echo
echo "=== 7b2 CSV 预览解析（引号/换行/BOM/编码/截断/文件路由） ==="
node --experimental-strip-types --no-warnings scripts/verify-csv-parse.mjs

echo
echo "=== 7c/18 文件名排序（主名优先，变体殿后） ==="
node --experimental-strip-types --no-warnings scripts/verify-filesort.mjs

echo
echo "=== 7d/18 大纲围栏状态机（漏闭合围栏不能吞掉后续标题） ==="
node --experimental-strip-types --no-warnings scripts/verify-outline.mjs

echo
echo "=== 7e/18 代码块括号彩虹嵌套（成对同色/深度循环/字符串跳过） ==="
node --experimental-strip-types --no-warnings scripts/verify-bracket-rainbow.mjs

echo "=== 7f/18 sh / env 文本文件高亮（关键字/变量/注释/键值） ==="
node --experimental-strip-types --no-warnings scripts/verify-terminal-highlight.mjs

echo
echo "=== 8/18 附件命名与链接测试 ==="
node --experimental-strip-types --no-warnings scripts/verify-attachments.mjs

echo
echo "=== 9/18 日记与日历的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-daily.mjs

echo
echo "=== 10/18 云同步的纯逻辑（冲突决策、快照合并、哈希口径） ==="
node --experimental-strip-types --no-warnings scripts/verify-sync.mjs

echo
echo "=== 11/18 表格结构编辑与大纲的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-tables.mjs

echo
echo "=== 12/18 M4 增强功能的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-m4.mjs

echo
echo "=== 13/18 行内代码 / 代码块切换的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-code-edit.mjs

echo
echo "=== 14/18 Markdown 成对符号自动闭合的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-autopairs.mjs

echo
echo "=== 15/18 列表切换 / 日记改名日期 / 待办日期前缀的纯逻辑 ==="
node --experimental-strip-types --no-warnings scripts/verify-lists-daily.mjs

echo
echo "=== 16/18 速记行格式：组装/解析/行级编辑（纯逻辑） ==="
node --experimental-strip-types --no-warnings scripts/verify-capture.mjs

echo
echo "=== 17/18 搜索变体与单词本（字段联动/单词本纯变换） ==="
node --experimental-strip-types --no-warnings scripts/verify-search-vocab.mjs

echo
echo "=== 18/19 DDL 收录 / 阅读位置 / 高亮切分（0.31 新增纯逻辑） ==="
node --experimental-strip-types --no-warnings scripts/verify-ddl-progress.mjs

echo
echo "=== 18b/21 语句库多项目（0.34.13 DDL 分组 + Java 实体库） ==="
node --experimental-strip-types --no-warnings scripts/verify-ddl-projects.mjs

echo
echo "=== 18c/21 JSON 格式化与转换纯函数（0.34.6/0.34.13） ==="
node --experimental-strip-types --no-warnings scripts/verify-format-json.mjs

echo
echo "=== 18d/21 天气占位行协议（0.39.9 新建日记先落盘后回填） ==="
node --experimental-strip-types --no-warnings scripts/verify-weather-placeholder.mjs

echo
echo "=== 18e/21 AI agent 工具契约/路径/事件映射（0.39.38） ==="
node --experimental-strip-types --no-warnings scripts/verify-ai-agent.mjs

echo
echo "=== 18f/21 终端面板路径逻辑（0.39.47） ==="
node --experimental-strip-types --no-warnings scripts/verify-terminal.mjs

echo
echo "=== 18g/21 附件整理与压缩包导出（0.39.50） ==="
node --experimental-strip-types --no-warnings scripts/verify-note-bundle.mjs

echo
echo "=== 18h/21 slash 命令菜单（0.39.56） ==="
node --experimental-strip-types --no-warnings scripts/verify-slash-menu.mjs

echo
echo "=== 18i/21 阅读位置滚动锚点（0.39.59） ==="
node --experimental-strip-types --no-warnings scripts/verify-scroll-anchor.mjs

echo
echo "=== 18j/21 功能文件路径兜底 + 代码块搜索上一个（0.39.60） ==="
node --experimental-strip-types --no-warnings scripts/verify-functional-files.mjs

echo
echo "=== 18k/24 桌面三栏响应式宽度分配（0.40.7：窄窗收缩不溢出/拖拽/偏好恢复） ==="
node --experimental-strip-types --no-warnings scripts/verify-sidebar-layout.mjs

echo
echo "=== 18l/24 工时记录表格解析/写回/日期排序（0.40.8） ==="
node --experimental-strip-types --no-warnings scripts/verify-worklog.mjs

echo
echo "=== 18m/24 左右功能栏摆放位置（0.40.8：默认/归一化/移动/搬空守卫） ==="
node --experimental-strip-types --no-warnings scripts/verify-tab-placement.mjs

echo
echo "=== 18n/26 AI agent 业务领域工具（0.40.9：语句库/工时/标签/单词/待办） ==="
node --experimental-strip-types --no-warnings scripts/verify-ai-domain-tools.mjs

echo
echo "=== 18o/26 语句库关键字搜索 + 抽屉宽度夹取（0.40.11） ==="
node --experimental-strip-types --no-warnings scripts/verify-library-tools.mjs

echo
echo "=== 18p/27 OCR 中文空格规范化（0.40.12） ==="
node --experimental-strip-types --no-warnings scripts/verify-ocr-text.mjs

echo
echo "=== 18q/28 仓库加密访问纯格式层（0.40.24：信封/keyBlob/AAD/附件魔数/状态字段） ==="
node --experimental-strip-types --no-warnings scripts/verify-vault-enc.mjs

echo
echo "=== 27/27 比对基线：确认文件未被改动 ==="
bash scripts/verify-roundtrip.sh check "$VAULT"

echo
echo "全部通过 ✓"
