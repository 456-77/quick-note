#!/usr/bin/env bash
# GUI 端到端验收：启动真实应用，用 CDP 读取渲染后的 DOM 并模拟真实输入。
#
#   ./scripts/verify-gui.sh
#
# 覆盖内容：
#   1. 应用渲染、仓库载入、文件树内容（Rust 命令 → IPC → React）
#   2. 打开 CRLF 笔记、编辑器渲染、状态栏换行符/BOM 显示
#   3. 真实鼠标点击 + 键盘输入 → 自动保存 → 磁盘字节仍全为 CRLF
#   4. 全程结束后文件字节与基线一致（测试会自动还原被改动的文件）
#   5. 仓库打开方式弹窗（点最近仓库）、新建笔记写入一级标题、选中文件夹新建
#   6. 0.33.0 移动端界面优化全量（gui-035：CDP 伪造 Android 三件套）
#
# 前置：先构建二进制（npm run tauri build -- --no-bundle）。
# 用 CDP 而不是截图：本机屏幕捕获不可用，且 DOM 断言比看图更精确。
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
VAULT="$ROOT/test-vault"
EXE="$ROOT/src-tauri/target/release/quick-note.exe"
PORT=9222
FIXTURE="日记/2026-W37 周记.md"

echo "=== 1/35 构建 GUI 测试专用二进制 ==="
# 0.37.2 加固：套件期间保持显示器/系统唤醒 + 清理父进程已死的 WebView2 孤儿。
#  - 凌晨跑套件时显示器休眠/会话锁定会让全屏切换（截图冻结浮层）死锁主线程
#    （Responding=False、全部 invoke 悬挂），批测随机挂在任何一步
#  - taskkill /F 只杀主 exe 时 WebView2 子进程孤儿化，占住固定 CDP 调试端口，
#    新实例绑不上、批测连到僵尸页面（0.34.3「WebView2 残留抢占调试端口」同族）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/keep-awake.ps1 -Minutes 40 > /dev/null 2>&1 &
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/kill-orphan-webview.ps1 || true
# 用独立 identifier 构建，让 WebView2 使用独立的数据目录。两个好处：
#   · 测试不再读写你日常使用的应用配置（localStorage 里存着上次打开的仓库）
#   · 即使本机有残留/卡死实例锁住了正式数据目录，测试照样能跑
#
# 注意：这会把 target/release/quick-note.exe 覆盖成测试变体。
# 需要正式二进制时重新跑 `npm run tauri build -- --no-bundle`。
npm run tauri build -- --no-bundle --config '{"identifier":"com.quicknote.gui-test"}' > /dev/null
echo "已构建测试变体（identifier=com.quicknote.gui-test）"

echo
echo "=== 2/35 准备测试仓库 ==="
bash scripts/make-test-vault.sh "$VAULT" > /dev/null
bash scripts/verify-roundtrip.sh snapshot "$VAULT" > /dev/null

BACKUP_DIR="$(mktemp -d)"
cp "$VAULT/$FIXTURE" "$BACKUP_DIR/w37.md"
cp "$VAULT/features.md" "$BACKUP_DIR/features.md"
cp "$VAULT/日记/2026-09-14.md" "$BACKUP_DIR/daily.md"

# 让 WebView2 优雅退出，再兜底强杀。
# 直接 taskkill 会打断 WebView2 的收尾流程，进程可能卡在"终止中"状态——此后连
# taskkill /F 都会返回"拒绝访问"，只能重启或管理员结束。已经踩过多次。
close_app() {
  node -e "
    fetch('http://127.0.0.1:$PORT/json/version')
      .then((r) => r.json())
      .then((v) => {
        const ws = new WebSocket(v.webSocketDebuggerUrl);
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
          setTimeout(() => process.exit(0), 600);
        });
        setTimeout(() => process.exit(0), 2500);
      })
      .catch(() => process.exit(0));
  " > /dev/null 2>&1 || true

  # 等它自己退完再兜底强杀：正在退出的进程是无法再被强杀的（Windows 会拒绝访问），
  # 所以要给它时间，最多等 10 秒。
  for _ in $(seq 1 10); do
    if ! tasklist //FI "IMAGENAME eq quick-note.exe" 2>/dev/null | grep -q "quick-note.exe"; then
      return 0
    fi
    sleep 1
  done

  taskkill //F //IM quick-note.exe > /dev/null 2>&1 || true
  sleep 1
}

# 还原被测试改动的 fixture。
restore_fixtures() {
  cp "$BACKUP_DIR/w37.md" "$VAULT/$FIXTURE" 2>/dev/null || true
  cp "$BACKUP_DIR/features.md" "$VAULT/features.md" 2>/dev/null || true
  cp "$BACKUP_DIR/daily.md" "$VAULT/日记/2026-09-14.md" 2>/dev/null || true
  rm -f "$VAULT/外部新建.md"
}

cleanup() {
  close_app
  restore_fixtures
  rm -rf "$BACKUP_DIR"
}
trap cleanup EXIT

echo
echo "=== 3/35 启动应用（注入调试端口） ==="
# 用干净的 WebView 配置：localStorage 里存着上次的设置与仓库，残留会让断言不稳定。
rm -rf "$HOME/AppData/Local/com.quicknote.gui-test" 2>/dev/null || true
# 同步状态也要清掉。它是每台设备一份的（游标 + 各文件哈希），上一轮跑完留下的哈希
# 会让"首次同步应当把全部笔记推上去"这类断言莫名其妙地失败。
# 注意它**不在仓库里**——里面有服务端密码与令牌。
# 0.34.0 补：按仓库拆分的 `sync-state-<key>.json` 也必须清——0.29 步给 test-vault
# 配过的同步（固定路径 key）会残留在 per-vault 文件里，下一轮套件的**前置步骤**
# （gui-livepreview 等）一启动就继承"已启用同步"，批测改文件触发自动同步打
# 不存在的桩服务器 → 云同步失败横幅（.banner-error）+ 后台重试扰动滚动断言。
rm -f "$APPDATA/com.quicknote.gui-test/sync-state.json" 2>/dev/null || true
rm -f "$APPDATA/com.quicknote.gui-test"/sync-state-*.json 2>/dev/null || true
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=$PORT" \
  "$EXE" "$VAULT" > /dev/null 2>&1 &

for i in $(seq 1 60); do
  if curl -s "http://127.0.0.1:$PORT/json/list" > /dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl -s "http://127.0.0.1:$PORT/json/list" > /dev/null 2>&1; then
  echo "调试端口未就绪，应用可能启动失败" >&2
  exit 1
fi

# 端口就绪只说明浏览器进程起来了，页面可能还是 about:blank。必须等真正的页面出现
# 再往下走，否则测试会连到 about:blank 上，得到一片「应用没渲染」的**假失败**
# （#root 长度 0、文件树 0 条），看起来像应用坏了，其实是测试连错了目标。
for i in $(seq 1 60); do
  if curl -s "http://127.0.0.1:$PORT/json/list" | grep -q "tauri.localhost"; then break; fi
  sleep 1
done
if ! curl -s "http://127.0.0.1:$PORT/json/list" | grep -q "tauri.localhost"; then
  echo "应用页面没有加载（仍是 about:blank），放弃" >&2
  exit 1
fi
echo "应用已就绪（端口 $PORT）"

echo
echo "=== 4/35 GUI 冒烟测试 ==="
node scripts/gui-smoke.mjs "$PORT"

echo
echo "=== 5/35 编辑保存路径（真实输入） ==="
node scripts/gui-edit-save.mjs "$VAULT" "$PORT"

echo
echo "=== 6/35 Live Preview / 表格 / Mermaid / 图片 ==="
node scripts/gui-livepreview.mjs "$VAULT" "$PORT"

echo
echo "=== 7/35 文件监听与外部改动 ==="
node scripts/gui-external-change.mjs "$VAULT" "$PORT"

echo
echo "=== 8/35 粘贴附件 ==="
bash scripts/make-test-vault.sh "$VAULT" > /dev/null
node scripts/gui-paste.mjs "$VAULT" "$PORT"

echo
echo "=== 9/35 文件管理：新建 / 重命名 / 删除 ==="
node scripts/gui-file-manage.mjs "$VAULT" "$PORT"

echo
echo "=== 10/35 额外语法渲染与主题 ==="
bash scripts/make-test-vault.sh "$VAULT" > /dev/null
node scripts/gui-rendering.mjs "$VAULT" "$PORT"

echo
echo "=== 11/35 日记与日历（含库内配置写回） ==="
# 不重建仓库：上一步刚重建过，配置是干净的。gui-daily 自己备份/还原 quick-daily-note.json
# 并清掉它创建的两篇日记。
node scripts/gui-daily.mjs "$VAULT" "$PORT"

echo
echo "=== 12/35 多标签页与目录 ==="
node scripts/gui-tabs.mjs "$VAULT" "$PORT"

echo
echo "=== 13/35 云同步（对着桩后端跑完整往返） ==="
# 用桩后端而不是真后端：验收要在没有网络与 Docker 的机器上跑得完；而这里要验证的
# 恰恰是"字节怎么进怎么出"与"状态码不被吞掉"，桩比真服务器更容易构造这些边界。
# 脚本自己起后端、自己清理创建的文件（含被墓碑删进 .trash 的那些）。
node --experimental-strip-types --no-warnings scripts/gui-sync.mjs "$VAULT" "$PORT"

echo
echo "=== 14/35 UI 修复与新功能：居中/表格右键删行删列/设置面板/快捷键 ==="
bash scripts/make-test-vault.sh "$VAULT" > /dev/null
node scripts/gui-uifixes.mjs "$VAULT" "$PORT"

echo
echo "=== 15/35 仓库打开方式（点最近仓库弹窗） ==="
# 自己种子第二仓库并断言弹窗与切换，结束前切回原仓库（临时目录自清理）。
node scripts/gui-openmode.mjs "$VAULT" "$PORT"

echo
echo "=== 16/35 顺延提醒 / 代码块语义色 / 快速笔记 / 标签仪表盘 ==="
# 自种往日待办与收件仓库，结束自清理（配置、设置、临时文件全部还原）。
node scripts/gui-capture-and-tags.mjs "$VAULT" "$PORT"

echo
echo "=== 17/35 速记管理：标签筛选 / 批量归档 / 快速笔记弹窗 ==="
# 自种临时收件仓库（新旧格式混合），结束自清理（设置、features.md、临时目录还原）。
node scripts/gui-capture-manager.mjs "$VAULT" "$PORT"

echo
echo "=== 18/35 0.23 批测：粘贴多表格/字段联动/搜索跳转红高亮/悬停预览保持/md链接/单词本/mermaid3x/跨窗口热加载 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-023-batch.mjs 9333

echo
echo "=== 19/35 0.24 批测：搜索×表格保渲染/mermaid导出原生文本/单词面板v2/截图DPI全屏/热键仲裁加固/归档自动同步 ==="
# 自起实例与桩后端（独立 UDF+端口+临时仓库），结束时自清理。
node --experimental-strip-types --no-warnings scripts/gui-024-batch.mjs 9344 9355

echo
echo "=== 20/35 0.25 批测：单词面板0.25规范重排/释义自动获取(有道)/背景图遮罩/左栏页签/热键仲裁(登记表清空+进程枚举) ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-025-batch.mjs 9366

echo
echo "=== 21/35 0.27 批测：目录加粗/最近文件弹窗/快速待办/单词面板三行结构+复习/标签置顶重命名/开关样式/背景调节/日历等高/mermaid导出预降采样/多窗口同步状态拆分 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-026-batch.mjs 9377

echo
echo "=== 22/35 0.28 批测：背景预览+锐化/同步状态与禁点/标签⋯菜单/最近文件已编辑/日历数字对齐/PDF缩放上限+Ctrl滚轮/单词本账户级/方案D图标 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node --experimental-strip-types --no-warnings scripts/gui-028-batch.mjs 9388

echo
echo "=== 23/35 0.29 批测：标签详情⋯菜单/背景界面浓度/背景下拉不截断/全局搜索跨仓库/单词本云同步 ==="
# 自起实例（独立 UDF+端口+临时仓库+桩后端），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-029-batch.mjs 9399 9499

echo
echo "=== 24/35 0.30 批测：搜索标题命中进内容组/代码块上下对称/加词自动在线释义/新图标全链路 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；加词断言走真网络（有道免 key）。
node scripts/gui-030-batch.mjs 9420

echo
echo "=== 25/35 0.31 批测：表格内高亮渲染+行内代码双通道复制/标签分屏查看+目录跟随/DDL收录弹窗+表名悬浮/空状态背景/阅读位置记忆/关闭回写仓库+重启恢复 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；含一次应用重启（仓库恢复断言）。
node scripts/gui-031-batch.mjs 9421

echo
echo "=== 25b/35 0.39.19 批测：Excel 预览单元格编辑（双击/右键/日期/数字/Esc/磁盘真值） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-03919-xlsx-edit.mjs 9422

echo
echo "=== 25c/35 0.39.19 批测：弹窗拖动+置顶/图片 OCR（预览+灯箱）/代码块括号彩虹 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-03919-dialogs-ocr.mjs 9423

echo
echo "=== 25d/35 0.39.38 批测：右键工作区菜单（清空工作区/工作文件）/标签头复制项/DDL 弹窗编辑标签+默认条目+occurrence 精确保存 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-03938-workspace-ddl-tags.mjs 9498

echo
echo "=== 25e/35 0.39.48 批测（12-04 反馈）：设置面板层级/工作文件分类层级+折叠/不折行三击选区（原生高亮/归零）/分隔线行高/DDL 悬浮卡文案 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1204-feedback.mjs 9497

echo
echo "=== 25f/35 0.39.50 批测（12-07 需求）：工作文件缩进+拖拽归类/整理附件到附件目录/导出 Markdown 压缩包 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1207-feedback.mjs 9493

echo
echo "=== 25g/35 0.39.53 批测：功能/设置文件收进 .quicknote/（迁移/隐藏/同步/搜索/DDL 悬浮） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-03953-quicknote-dir.mjs 9494

echo
echo "=== 25h/35 0.39.55 批测（12-10 反馈）：AI 多会话并行/重命名/工作时刻/空块折叠/选中文本进输入框/后台红点 + 草稿视图 + docx 铺满横滚 ==="
# 自起实例（独立 UDF+端口+临时仓库+mock 网关），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1210-feedback.mjs 9495

echo
echo "=== 25i/35 0.39.56 批测（12-11 反馈）：slash 命令菜单（/ 弹出/过滤/Esc 保留/未选中回车保留/键盘与点击应用/代码块内不弹）+ AI 代码块滚轮放行 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1211-feedback.mjs 9498

echo
echo "=== 25j/35 0.39.57 补测（12-11 17:10）：仅代码块搜索不再误报「不在代码块」（大文档/视口外代码块/块内外切换） ==="
node scripts/gui-1213-feedback.mjs 9499

echo
echo "=== 25k/35 0.39.58 需求（12-14）：Ctrl+N 粘贴并规范标题改弹窗选级（设置项移除/粘贴变体/原样粘贴/Esc 取消/选区标题归一不受影响） ==="
node scripts/gui-1214-paste-heading.mjs 9501

echo
echo "=== 25l/35 0.39.59 补修（12-14 11:13）：切换标签再切回阅读位置不移动（700 行文档/两次往返/顶部行与贴顶偏移不变） ==="
node scripts/gui-1214-scroll-anchor.mjs 9502

echo
echo "=== 25m/35 0.39.59 补修（12-14 10:51）：同步正文上限 4MB + 8MB 批预算（1.5MB 与 3×3.5MB 笔记完整入云） ==="
node scripts/gui-1214-sync-limit.mjs 9506

echo
echo "=== 25n/35 0.39.60 反馈批（12-14）：语句库路径兜底+自愈搬迁/代码块搜索「上一个」/AI 面板标题显示会话名并可改名 ==="
node scripts/gui-1214-heal-search-ai.mjs 9512

echo
echo "=== 25o/35 0.39.61（12-14 21:33）：agent 改动汇总卡片（不备份文件/精确+2行数/shell 新建标新建/折叠展开/打开） ==="
node scripts/gui-1214-agent-changes.mjs 9521

echo
echo "=== 25p/35 12-15 需求：模型切换菜单搜索（过滤模型/隐藏空组/无命中空态/清空按钮/Esc 逐级/选中仍生效/重开重置） ==="
node scripts/gui-1215-model-search.mjs 9522

echo
echo "=== 25q/35 12-16 反馈批：AI 会话按仓库隔离（含旧全局键迁移）/ 日期+标题笔记重命名生效（主日记仍保护）/ 表格 Shift+Enter 换行（源码 <br>+渲染断行）/ 图片预览缩放改宽高不糊 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1216-feedback.mjs 9533

echo
echo "=== 25r/35 12-16 下午反馈批：尖括号泛型彩虹 / Java 实体悬浮弹窗保存不报错（真实类名）/ 语句库搜索整段内容 / 表格右键导出 CSV ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1216-pm-feedback.mjs 9536

echo
echo "=== 25s/35 12-17 反馈批：多表格长文档向上滚动平滑（estimatedHeight 高度估算）/ CSV 文件预览（引号/BOM/GBK/列筛选/只读） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1217-feedback.mjs 9547

echo
echo "=== 25t/35 12-18 反馈批：有序列表编辑态序号与渲染一致（残留 3. 渲染成 2. 点进不露旧值/源码自动对齐/起始值 3、5 的独立列表不被误改/回车新序号取渲染+1 且后续项源序号后移） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-1218-feedback.mjs 9548

echo
echo "=== 25u/35 12-20/12-21 补修：切换仓库后自动同步不带旧仓库内容 + 文件列表立即切到新仓库（同步进行中切仓/迟到 persist 不串状态文件与云端/新旧仓库互不污染/切后不残留旧列表） ==="
# 自起实例 + 桩后端（独立 UDF+端口+临时仓库），结束时自清理；需要 strip-types（导入 sync.ts 纯函数）。
node --experimental-strip-types --no-warnings scripts/gui-1220-vault-switch-sync.mjs 9510 9511
echo
echo "=== 25v/35 12-21 补修：大量缺失附件自动续跑补下（130 个跨轮 100 额度/1.5s 自动续跑补齐/按轮文件名缓存） ==="
# 自起实例 + 桩后端（独立 UDF+端口+临时仓库），结束时自清理；需要 strip-types。
node --experimental-strip-types --no-warnings scripts/gui-1221-attachment-followup.mjs 9520 9521
echo
echo "=== 25w/35 12-21 移动端反馈：切仓库标签页按仓库隔离（不累积）/ 工具栏 / 按钮触发 slash 菜单 / AI 历史弹窗 z-index 与不透明背景 ==="
# 自起实例（移动仿真：Android UA + 390x844 + 触屏），结束时自清理；需要 strip-types。
node --experimental-strip-types --no-warnings scripts/gui-1222-mobile-fixes.mjs 9530

echo
echo "=== 25x/36 12-21 响应式布局反馈：窗口缩窄时右栏内容不被截断（766 视口两栏收缩 246/220/编辑区 220；日历网格/统计/日记完整；拉宽恢复偏好 479/272；拖分界线写回；收起左栏右栏保持偏好） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理；需要 strip-types。
node --experimental-strip-types --no-warnings scripts/gui-1221-sidebar-layout.mjs 9555

echo
echo "=== 25y/39 12-21 工时记录页：Ctrl+Alt+W 打开 / 自动发现 工时记录.md / 按天分组与工时统计 / 搜索排序 / 新增编辑删除写回（保留表外内容）/ 详情抽屉 / 定位 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理；需要 strip-types。
node --experimental-strip-types --no-warnings scripts/gui-1224-worklog.mjs 9556

echo
echo "=== 25z/39 12-21 AI 反馈：选中文本提问消息显式标注（卡片+请求带上下文+落盘） / 流式输出上滑不再被拉回底部（滚回底部恢复跟随） ==="
# 自起实例 + mock 流式网关（独立 UDF+端口+临时仓库），结束时自清理。
node --experimental-strip-types --no-warnings scripts/gui-1222-ai-context-scroll.mjs 9557

echo
echo "=== 25aa/39 12-21 功能栏摆放：右键图标设置放左/右边栏，点击在对应侧展开；偏好落盘/重载保持；至少保留一项 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理。
node --experimental-strip-types --no-warnings scripts/gui-1223-tab-placement.mjs 9558

echo
echo "=== 25ab/39 12-22 AI agent 业务领域工具：语句库/工时记录/标签/单词本/待办 17 个工具 27 次调用（mock agent 完全访问，结果+磁盘+无备份核对） ==="
# 自起实例 + mock 网关（独立 UDF+端口+临时仓库），结束时自清理并恢复账户级单词本/同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1225-ai-domain-tools.mjs 9559

echo
echo "=== 25ac/40 12-23 反馈批：设置迁移标记/替换模式同一文件多标签去重/欢迎页透明+窄窗响应式/设置输入框软件风格/目录搜索 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理；需要 strip-types。
node --experimental-strip-types --no-warnings scripts/gui-1223-feedback.mjs 9560

echo
echo "=== 25ad/41 12-24 对话模式：Agent / 简单提问（默认 Agent；简单提问隐藏权限 chip、请求无 tools/无 system、多轮仅对话历史；Agent 带 system+全部工具；模式跟着会话走、落盘重载保留、新对话默认 Agent） ==="
# 自起实例 + mock 网关（独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1224-simple-chat.mjs 9561

echo
echo "=== 25ae/42 12-24 下午反馈：语句库响应式页头（桌面单行⋯/✕ 不换行；窄屏两行不溢出）+ Inbox 界面支持打开侧边栏（窄窗不再强制隐藏，左右图标条展开/收起，右图标切面板保留 Inbox） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1224-pm-feedback.mjs 9562

echo
echo "=== 25af/43 12-25 同步：切换仓库后同步状态还在读盘/损坏时点「立即同步」不再误报「请先选择仓库」——挂起请求、引擎就绪后自动补跑；状态文件损坏时超时给出真实原因 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1225-sync-switch.mjs 9563

echo
echo "=== 25ag/44 12-25 反馈：docx 宽表格超出页边距时不再被裁切（白纸扩宽到内容宽后重新 fit，多视口+放大仍完整）+ AI 输入框底部按钮响应式（宽面板单行、窄右栏自动折行不溢出） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1225-docx-ai-footer.mjs 9564

echo
echo "=== 25ah/45 12-25 晚反馈：顶栏左上/右上与侧栏图标条对齐 + 单词本/定位/AI 换图标 + 工时记录页「报表」（0.40.20 起页面内视图：KPI 卡 / 环形占比 / 每日堆叠柱 / 星期分布 / 条目排行；Esc 报表→列表→关整页） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1226-feedback.mjs 9565

echo
echo "=== 25ai/46 12-29 反馈：Oracle 风格 DDL 收录不截断（CREATE TABLE 后紧跟的 CREATE INDEX / COMMENT ON / ALTER TABLE 一并收录）+ 表格单元格 DDL 悬浮只认指针下的表名（格内空白/顿号/未收录表名不弹卡，同格换表名换卡） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1229-feedback.mjs 9566

echo
echo "=== 25aj/47 12-29 追加反馈：Ctrl+左键点击表格中的链接有反应——表格内部/外部链接普通点击与 Ctrl+点击都能打开（外部链接走系统浏览器）；Shift+点击仍不跟随；正文链接 Ctrl+点击保持可用 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1229-link.mjs 9567

echo
echo "=== 25ak/48 12-30 反馈批：DDL 悬浮弹窗「DDL / 结构」切换（表结构视图：列名/类型/可空/默认值/注释/主键 + 搜索 + 排序 + 编辑态实时解析）+ 选中单元格内容后悬停仍弹 DDL 卡（拖选松手后停住/同文本节点内移动）+ 编辑态单元格 Alt+左键快捷复制 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1230-feedback.mjs 9568

echo
echo "=== 25al/49 12-30 仓库加密访问（端到端加密同步）：开启加密只传密文信封/附件 QNC1（本地保持明文）→ 重启锁屏 → 解锁恢复同步 → 远端密文拉取解密 → 忘记密码邮箱绑定+托管恢复重设密码 → 新密码持久化 → 关闭加密明文重传 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库+桩同步服务），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1230-encryption.mjs 9569

echo
echo "=== 25am/50 12-31 附件写入失败健壮性：只读附件清只读自愈；附件被其他程序占用写入失败不中断整轮同步（正文照常推拉、横幅提示稍后重试、本地旧文件不被破坏、云端不被反向覆盖）；释放占用后再同步补齐 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库+桩同步服务），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-1231-write-fail.mjs 9570

echo
echo "=== 25an/51 01-01 表结构编辑：DDL 弹窗「结构」视图可编辑（单击不进入编辑/不切换，双击单元格改列名/类型/默认值/注释，Enter/失焦提交、Esc 取消、重名/空类型拦截；双击可空 YES/NO 切换；钥匙切换主键；＋添加列自动改名；✕ 删除列）；改动写回 DDL 文本并保存落盘，重开结构视图保持 ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-0101-ddl-edit.mjs 9571

echo
echo "=== 25ao/52 01-01 追加反馈：表格/无序列表里已收录 DDL 表名与 Java 实体名高亮且库更新及时刷新；CREATE VIEW 可收录并悬停查看；知识库文件树目录展开/收起状态按仓库持久化（重载后保持） ==="
# 自起实例（桌面，独立 UDF+端口+临时仓库），结束时自清理并恢复同步状态。
node --experimental-strip-types --no-warnings scripts/gui-0101-feedback.mjs 9572

echo
echo "=== 26/35 0.32 批测：分屏双编辑器（编辑/搜索/关闭高亮清理）/DDL硬边界+着色+表格内悬浮/全局搜索表格行+计数/壁纸轮换/单词弹窗自动查义/图片预览容器适配 ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；查词断言走真网络（有道免 key）。
node scripts/gui-032-batch.mjs 9432

echo
echo "=== 27/35 0.32.2 批测：窗口关闭修复（✕destroy+capabilities）/DDL新默认键Ctrl+Alt+J/Obsidian分栏（右栏多标签/单标签关闭/左栏守卫） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；含一次进程退出断言。
node scripts/gui-033-batch.mjs 9443

echo
echo "=== 28/35 0.32.2 第二批：分栏分界线拖动+占比持久化/服务器仓库组（桩后端列仓+已落地识别+未配置引导） ==="
node scripts/gui-034-batch.mjs 9474 9484

echo
echo "=== 29/35 0.33.0 批测：移动端界面优化全量（移动仿真三件套/仓库页13节/设置行三段式/两级头部贴顶+‹标题并排靠左/空状态聚焦/背景veil） ==="
# 自起实例（独立 UDF+端口+临时仓库），结束时自清理；前置是第 1 步构建的 gui-test 变体。
node scripts/gui-035-batch.mjs 9465

echo
echo "关闭应用（必须先关：应用还开着的话，排队中的自动保存会把内容又写回文件）…"
close_app

echo
echo "还原 fixture 并比对基线…"
restore_fixtures
bash scripts/verify-roundtrip.sh check "$VAULT"

echo
echo "GUI 验收全部通过 ✓"
