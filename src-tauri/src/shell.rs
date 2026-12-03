//! AI agent 的 shell 命令通道（用户确认后才执行）。
//!
//! 桌面优先用 Git Bash（`bash -c`），找不到常见安装路径时退回 PATH 里的 bash；
//! 移动端/Unix 用 `sh -c`。非交互：stdin 关闭、分页器禁用、超时杀进程。

use serde::Serialize;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellResult {
    /// 进程退出码；被信号杀死/超时时为 None。
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const MAX_TIMEOUT_MS: u64 = 120_000;

/// 在指定目录执行一条非交互命令。命令本身可以访问用户有权限的任何位置，
/// 因此调用方（前端工具层）默认必须让用户确认 command 原文。
#[tauri::command(async)]
pub async fn run_shell_command(
    command: String,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<ShellResult, String> {
    if command.trim().is_empty() {
        return Err("命令为空".into());
    }
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(1_000, MAX_TIMEOUT_MS),
    );

    let (program, args) = shell_invocation(&command);
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // 任何交互式等待都会挂住 UI，直接失败
        .env("GIT_PAGER", "cat")
        .env("PAGER", "cat")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .env("CI", "1");
    // 0.39.41 用户反馈「agent 执行命令时，前台会跳终端弹窗」：GUI 子系统进程
    // 启动控制台程序（bash.exe）默认会分配新控制台窗口——CREATE_NO_WINDOW 让
    // 子进程没有自己的控制台，输出仍走管道。
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Some(dir) = cwd.filter(|value| !value.trim().is_empty()) {
        let path = PathBuf::from(dir);
        if !path.is_dir() {
            return Err(format!("工作目录不存在: {}", path.display()));
        }
        cmd.current_dir(path);
    }

    let child = cmd
        .spawn()
        .map_err(|error| format!("无法启动命令（Windows 需要 Git Bash）: {error}"))?;

    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => Ok(ShellResult {
            exit_code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
            timed_out: false,
        }),
        Ok(Err(error)) => Err(format!("命令执行失败: {error}")),
        Err(_) => Ok(ShellResult {
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            timed_out: true,
        }),
    }
}

#[cfg(windows)]
fn shell_invocation(command: &str) -> (String, Vec<String>) {
    if let Some(bash) = find_git_bash() {
        return (
            bash.to_string_lossy().to_string(),
            vec!["-c".into(), command.into()],
        );
    }
    // 没有 Git Bash 时退回 PowerShell：ls/cat/git 等常用命令仍可用，
    // 但 bash 专属语法（grep 管道等）不保证。
    (
        "powershell.exe".into(),
        vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            command.into(),
        ],
    )
}

#[cfg(windows)]
fn find_git_bash() -> Option<PathBuf> {
    // 0.39.45 用户反馈「agent 执行 run_command 时前台还是会闪过终端弹窗」：
    // 0.39.41 只给 bash.exe 加了 CREATE_NO_WINDOW，但本函数里的 where.exe 探测
    // 同样是控制台程序、每次 run_command 都会跑两遍 → 每次都闪黑框。这里两条
    // 一起治：探测命令同样加 CREATE_NO_WINDOW，且结果只探测一次（OnceLock）。
    static CACHED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    CACHED.get_or_init(find_git_bash_uncached).clone()
}

/// 跑一次 `where.exe <name>` 并返回 stdout（无控制台窗口）。GUI 子系统进程
/// 直接 spawn 控制台程序会弹窗，探测命令也不例外。
#[cfg(windows)]
fn where_output(name: &str) -> Option<std::process::Output> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new("where.exe");
    cmd.arg(name).creation_flags(CREATE_NO_WINDOW);
    cmd.output().ok()
}

#[cfg(windows)]
fn find_git_bash_uncached() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    // 1) 常见安装位置（GUI 进程的 PATH 往往只有 Git\cmd，没有 bin\bash.exe）
    for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            let base = PathBuf::from(base);
            candidates.push(base.join("Git").join("bin").join("bash.exe"));
            candidates.push(
                base.join("Programs")
                    .join("Git")
                    .join("bin")
                    .join("bash.exe"),
            );
        }
    }
    if let Ok(root) = std::env::var("GIT_INSTALL_ROOT") {
        candidates.push(PathBuf::from(root).join("bin").join("bash.exe"));
    }
    // 2) 从 PATH 里的 git.exe 反推 Git 根目录（支持非默认安装位置）
    if let Some(output) = where_output("git") {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let git = PathBuf::from(line.trim());
            if let Some(dir) = git.parent() {
                candidates.push(dir.join("bash.exe"));
                if let Some(parent) = dir.parent() {
                    candidates.push(parent.join("bin").join("bash.exe"));
                    candidates.push(parent.join("usr").join("bin").join("bash.exe"));
                }
            }
        }
    }
    // 3) PATH 里直接有 bash.exe（Git Bash 终端启动的应用会继承）
    if let Some(output) = where_output("bash") {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            candidates.push(PathBuf::from(line.trim()));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(not(windows))]
fn shell_invocation(command: &str) -> (String, Vec<String>) {
    ("sh".into(), vec!["-c".into(), command.into()])
}
