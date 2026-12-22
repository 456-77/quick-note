//! 全局快捷键截图 + 图内文字识别（OCR）。仅桌面（Windows 优先，0.20 用户需求）。
//!
//! 截屏与 OCR 都走 PowerShell，不引入 Rust 侧的截屏/WinRT 依赖：
//! - 截屏：`System.Windows.Forms` 的 VirtualScreen + `CopyFromScreen`，覆盖多显示器，
//!   PNG base64 回传（前端用 data URL 展示与裁剪，绕开 asset 协议白名单）；
//! - OCR：`Windows.Media.Ocr`（WinRT）。PS 5.1 自带 WindowsRuntime 投影，内联脚本
//!   直接调；语言包缺失时退回 zh-Hans-CN / en-US，再不行返回空串。
//!
//! 两条链路都对手动触发不敏感（PS 冷启动 ~0.5s），换稳定与零依赖是划算的；
//! 仓库里 PowerShell 调用已有先例（vault.rs 的剪贴板命令），错误处理同口径。
//! 脚本全部 `-Command` 内联：.ps1 文件在 PS 5.1 下必须 UTF-8 with BOM（见
//! docs/M0-实现说明.md），内联可绕开这个坑。输出统一先切 UTF-8（中文系统默认
//! GBK 代码页，中文文字会被弄乱）。

use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Windows 上 spawn powershell.exe 必须带 CREATE_NO_WINDOW：控制台子系统进程
/// 默认会闪出一个终端窗口——0.23 用户反馈，抓屏前闪出来的终端不仅挡住要截的
/// 区域，还被抓进了截图里。
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 组装一段 PowerShell 命令（统一带 -NoProfile/-NonInteractive 与窗口抑制）。
fn powershell_command(script: &str) -> Command {
    let mut command = Command::new("powershell");
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// 跑一段 PowerShell，返回 stdout 文本（UTF-8）。非零退出视为失败。
fn run_powershell(script: &str) -> Result<String, String> {
    let output = powershell_command(script)
        .output()
        .map_err(|e| format!("无法启动 PowerShell：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if stderr.trim().is_empty() { stdout } else { stderr };
        return Err(format!("PowerShell 执行失败：{}", detail.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")] // 前端按 imageBase64 读；serde 默认保留 snake_case
pub struct ScreenCapture {
    /// PNG 内容的 base64（`data:image/png;base64,` 前缀由前端拼）。
    pub image_base64: String,
    /// 虚拟屏幕宽（物理像素），前端按它换算选区到原始坐标。
    pub width: u32,
    /// 虚拟屏幕高。
    pub height: u32,
}

/// 抓取整个虚拟屏幕为 PNG。
///
/// DPI（0.24 用户反馈"冻结的只是部分屏幕"）：PowerShell 子进程默认不感知 DPI，
/// `SystemInformation.VirtualScreen` 报的是虚拟化的**逻辑**尺寸（125% 缩放的
/// 1920x1080 屏只报 1536x864），CopyFromScreen 照它抓就漏掉右侧/下侧的物理像素。
/// 抓屏前先 `SetProcessDPIAware` 把进程切成感知模式，VirtualScreen 与抓图都回到
/// 物理像素——多显示器合并的虚拟屏完整覆盖。
fn capture_blocking() -> Result<ScreenCapture, String> {
    let script = concat!(
        "$ErrorActionPreference='Stop';",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
        "Add-Type -TypeDefinition 'using System.Runtime.InteropServices;public sealed class QnDpi{[DllImport(\"user32.dll\")]public static extern bool SetProcessDPIAware();}';",
        "[QnDpi]::SetProcessDPIAware()|Out-Null;",
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;",
        "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;",
        "$bmp=New-Object Drawing.Bitmap $b.Width,$b.Height;",
        "$g=[Drawing.Graphics]::FromImage($bmp);",
        "$g.CopyFromScreen($b.X,$b.Y,0,0,$bmp.Size);",
        "$ms=New-Object IO.MemoryStream;",
        "$bmp.Save($ms,[Drawing.Imaging.ImageFormat]::Png);",
        "Write-Output (\"{0}x{1}\" -f $b.Width,$b.Height);",
        "Write-Output ([Convert]::ToBase64String($ms.ToArray()));",
    );
    let stdout = run_powershell(script)?;
    let mut lines = stdout.lines().filter(|l| !l.trim().is_empty());
    let (width, height) = lines
        .next()
        .and_then(|head| {
            let mut parts = head.trim().splitn(2, 'x');
            let w = parts.next()?.parse::<u32>().ok()?;
            let h = parts.next()?.parse::<u32>().ok()?;
            Some((w, h))
        })
        .ok_or("截屏输出无法解析（缺尺寸行）")?;
    let image_base64 = lines.next().ok_or("截屏输出无法解析（缺图片数据）")?.trim().to_string();
    Ok(ScreenCapture { image_base64, width, height })
}

/// 对一段 PNG（base64）做 OCR，返回识别出的纯文本。
fn ocr_blocking(image_base64: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(image_base64.trim())
        .map_err(|e| format!("图片数据无法解码：{e}"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("quicknote-ocr-{stamp}.png"));
    std::fs::write(&tmp, &bytes).map_err(|e| format!("写入临时文件失败：{e}"))?;
    let result = ocr_file(&tmp);
    let _ = std::fs::remove_file(&tmp);
    result
}

/// 对一个图片文件做 OCR（WinRT：StorageFile → BitmapDecoder → OcrEngine）。
///
/// 0.22 起对齐 PowerToys Text Extractor 的两处做法（用户反馈"识别不够完善"）：
/// 1. **多语言引擎**：用户语言 + zh-Hans + en-US 逐个识别（按语言去重），取文本
///    最长的结果——中英混排（代码截图、报错弹窗）时单引擎常丢一半；
/// 2. **超尺寸缩放**：WinRT OCR 有 `OcrEngine.MaxImageDimension` 上限，多联屏
///    整屏截图超出会直接抛异常。
///
/// 实测踩出来的点（PS 5.1 本机验证）：
/// 1. `System.Windows.RuntimeSystemExtensions` 在 `System.Runtime.WindowsRuntime`
///    程序集里，不 Add-Type 就找不到 AsTask；
/// 2. `BitmapDecoder::CreateAsync(IStorageFile)` 重载绑定不上（StorageFile 不是
///    IRandomAccessStream），必须先 `OpenAsync` 拿流再建解码器；
/// 3. **5 参数的 `GetSoftwareBitmapAsync(fmt, mode, transform, exif, color)` 绑不上**
///    （重载在投影表里存在，PS 却报"找不到重载，参数计数为:5"——0.22.0 因此整链
///    报错），只能用 2 参数重载；超尺寸缩放退而用 System.Drawing 预缩放落盘再解码；
/// 4. 输出先切 UTF-8，中文识别结果才不乱码。
fn ocr_file(path: &Path) -> Result<String, String> {
    // 单引号字符串里反斜杠不需要转义；路径里出现单引号的概率可以忽略
    let file = path.to_string_lossy();
    let scaled = format!("{file}.scaled.png");
    let script = format!(
        concat!(
            "$ErrorActionPreference='Stop';",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime;",
            "[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Storage.StorageFile,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Storage.Streams.IRandomAccessStream,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Storage.FileAccessMode,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "[Windows.Globalization.Language,Windows.Foundation,ContentType=WindowsRuntime]|Out-Null;",
            "$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{{ $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }})[0];",
            "function Await($op,$t){{ $task=$asTask.MakeGenericMethod($t).Invoke($null,@($op)); $task.Wait(); $task.Result }}",
            "$file=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('{file}')) ([Windows.Storage.StorageFile]);",
            "$stream=Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);",
            "$decoder=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder]);",
            "$max=[Windows.Media.Ocr.OcrEngine]::MaxImageDimension;",
            "if($decoder.PixelWidth -gt $max -or $decoder.PixelHeight -gt $max){{",
            "  Add-Type -AssemblyName System.Drawing;",
            "  $img=[System.Drawing.Image]::FromFile('{file}');",
            "  $scale=[Math]::Min([double]$max/$img.Width,[double]$max/$img.Height);",
            "  $scaledBmp=New-Object System.Drawing.Bitmap ([int][Math]::Round($img.Width*$scale)),([int][Math]::Round($img.Height*$scale));",
            "  $g=[System.Drawing.Graphics]::FromImage($scaledBmp);",
            "  $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;",
            "  $g.DrawImage($img,0,0,$scaledBmp.Width,$scaledBmp.Height);",
            "  $g.Dispose();$img.Dispose();",
            "  $scaledBmp.Save('{scaled}',[System.Drawing.Imaging.ImageFormat]::Png);",
            "  $scaledBmp.Dispose();",
            "  $file=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('{scaled}')) ([Windows.Storage.StorageFile]);",
            "  $stream=Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);",
            "  $decoder=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder]);",
            "}}",
            "$bmp=Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap]);",
            "$engines=@();",
            "$seen=@{{}};",
            "$u=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages();",
            "if($u -and -not $seen.ContainsKey($u.RecognizerLanguage.LanguageTag)){{ $seen[$u.RecognizerLanguage.LanguageTag]=1; $engines+=,$u }};",
            "foreach($tag in @('zh-Hans-CN','zh-Hant-TW','en-US')){{",
            "  $e=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($tag));",
            "  if($e -and -not $seen.ContainsKey($e.RecognizerLanguage.LanguageTag)){{ $seen[$e.RecognizerLanguage.LanguageTag]=1; $engines+=,$e }}",
            "}}",
            "if($engines.Count -eq 0){{ Write-Output ''; exit }}",
            "$best='';",
            "foreach($engine in $engines){{",
            "  try{{",
            "    $result=Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult]);",
            "    if($result.Text.Trim().Length -gt $best.Trim().Length){{ $best=$result.Text }}",
            "  }}catch{{}}",
            "}}",
            "Write-Output $best",
        ),
        file = file,
        scaled = scaled,
    );
    let stdout = run_powershell(&script)?;
    // 缩放中间图只在超尺寸时产生；常态下删除不存在的文件是无害的 no-op
    let _ = std::fs::remove_file(&scaled);
    // 识别文本原样回传（可能是多行）；去掉结尾换行
    Ok(stdout.trim_end().to_string())
}

#[tauri::command]
pub async fn screenshot_capture() -> Result<ScreenCapture, String> {
    tauri::async_runtime::spawn_blocking(capture_blocking)
        .await
        .map_err(|e| format!("截屏任务中断：{e}"))?
}

#[tauri::command]
pub async fn screenshot_ocr(image_base64: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_blocking(image_base64))
        .await
        .map_err(|e| format!("OCR 任务中断：{e}"))?
}

/// 注册/更换全局截图快捷键。空串 = 取消注册。
/// 快捷键格式与 tauri-plugin-global-shortcut 一致：`Ctrl+Alt+A` / `CommandOrControl+Shift+S`。
/// 按下时由插件的统一 handler 发 `screenshot-hotkey` 事件给前端。
///
/// 返回值告诉前端**本进程是否真的持有热键**：`Ok(true)` = 注册成功；`Ok(false)` =
/// 让位给了自家兄弟进程（热键由先启动的进程持有）——前端据此置"未持有"标志，
/// 等兄弟窗口关闭、本窗口聚焦时重试接管（0.23：让位后置标志，修复"兄弟关了
/// 热键却没人接"的孤儿窗口期）。
///
/// 多窗口场景（0.21 用户反馈）：新仓库窗口是独立进程，但设置共享同一个
/// localStorage，读出同一个快捷键再注册必然撞 OS 级唯一性。占用者是自家兄弟
/// 进程时（open-vaults 登记表里还有别的活实例）静默让位——热键由先启动的进程
/// 持有，截屏事件进它的窗口；只有确认不是自己人才报"被其他程序占用"。
///
/// **必须是同步命令**（主线程执行）：插件内部维护一张已注册表，register/unregister
/// 都要回主线程结账；异步命令跑在运行时线程上，`unregister_all` 之后紧接 `register`
/// 会出现"旧表还没清完、新注册撞 already registered"的时序（实测踩过）。
#[tauri::command]
pub fn set_screenshot_hotkey(app: tauri::AppHandle, hotkey: Option<String>) -> Result<bool, String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let manager = app.global_shortcut();
    manager.unregister_all().map_err(|e| format!("注销旧快捷键失败：{e}"))?;
    let Some(raw) = hotkey else { return Ok(true) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(true);
    }
    let parsed: tauri_plugin_global_shortcut::Shortcut = trimmed
        .to_lowercase()
        .parse()
        .map_err(|e| format!("无法识别快捷键「{trimmed}」：{e}"))?;
    if let Err(e) = manager.register(parsed) {
        let message = format!("{e}");
        if message.to_lowercase().contains("already registered")
            && crate::open_vaults::other_instance_alive(&app)
        {
            return Ok(false);
        }
        return Err(format!("注册快捷键失败（可能被其他程序占用）：{e}"));
    }
    Ok(true)
}

/// 一个组合键的系统占用检测结果（0.32.2 用户需求：快捷键面板自动检测冲突）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyCheck {
    pub combo: String,
    /// free = 无人占用；occupied = 被其他程序注册（应用收不到按键）；
    /// own = 本程序（或本程序的其他窗口）已注册；invalid = 无法解析的组合。
    pub status: String,
}

/// 试探性检测一组快捷键是否被**系统级**占用（RegisterHotKey）：逐个注册，
/// 成功说明空闲（立即注销还原），失败说明有程序占着——被占的组合即使本应用
/// 聚焦也收不到按键（QQ「锁定」占 Ctrl+Alt+L 就是这类）。own 里是本程序当前
/// 注册的组合（全局截图键），它们报 already registered 属正常，标 own 不算
/// 冲突。同步命令（主线程）：RegisterHotKey 的线程要求，与 set_screenshot_
/// hotkey 同一约束。不碰已有注册：只对被测组合单独 register/unregister。
#[tauri::command]
pub fn check_hotkey_conflicts(
    app: tauri::AppHandle,
    combos: Vec<String>,
    own: Vec<String>,
) -> Result<Vec<HotkeyCheck>, String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let manager = app.global_shortcut();
    let own_set: Vec<String> = own
        .into_iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let mut out = Vec::new();
    for combo in combos {
        let trimmed = combo.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        if own_set.contains(&trimmed.to_lowercase()) {
            out.push(HotkeyCheck { combo: trimmed, status: "own".into() });
            continue;
        }
        let parsed: tauri_plugin_global_shortcut::Shortcut = match trimmed.to_lowercase().parse() {
            Ok(shortcut) => shortcut,
            Err(_) => {
                out.push(HotkeyCheck { combo: trimmed, status: "invalid".into() });
                continue;
            }
        };
        match manager.register(parsed) {
            Ok(()) => {
                // 还原：检测不留副作用
                let _ = manager.unregister(parsed);
                out.push(HotkeyCheck { combo: trimmed, status: "free".into() });
            }
            Err(_) => {
                // RegisterHotKey 失败都算「被其他程序占用」。特别注意
                // ERROR_HOTKEY_ALREADY_REGISTERED（global-hotkey 的 Display 是
                // "HotKey already registered: ..."）：它恰恰表示**系统里已有别的
                // 程序**（如微信的 Ctrl+Alt+W）注册了这个组合——本程序自己的全局
                // 热键（截图键）在 own 集合里已提前返回 own，走不到这里。
                // 0.40.10（12-22 用户反馈「检测系统占用功能失效了，工时记录快捷键
                // 其实被微信占用了，却没有检测出来」）：旧实现把 already registered
                // 当成 own，正好把所有被其他程序占用的组合全放过了。
                out.push(HotkeyCheck { combo: trimmed, status: "occupied".into() });
            }
        }
    }
    Ok(out)
}
