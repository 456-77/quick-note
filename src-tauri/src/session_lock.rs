//! 系统锁屏 / 休眠监听（0.40.24 用户需求「系统锁屏/休眠即锁」）。
//!
//! 桌面端（Windows）：后台线程每 3 秒轮询两件事，变化时向所有窗口发
//! `qn-system-lock` 事件，前端收到即锁定加密仓库（清掉内存里的 DEK）：
//! 1. **锁屏**：当前输入桌面名 ≠ "Default"（锁屏时是 "Winlogon"）——拿不到句柄
//!    视为未知（不误判；权限/会话异常时不靠它锁屏，超时锁兜底）；
//! 2. **休眠 / 睡眠恢复**：墙钟前进量远大于 GetTickCount64 的增量（休眠时 tick 停走），
//!    差值超过 15 秒即视为刚从休眠恢复，发事件锁一次。
//!
//! 只用 kernel32/user32 的原始 FFI（OpenInputDesktop / GetUserObjectInformationW /
//! CloseDesktop / GetTickCount64），不新增 windows crate feature。
//! 非 Windows 平台（开发/移动）：这里空实现；移动端锁屏/切后台由前端
//! `visibilitychange` 兜底（见 App 的锁定监听）。

use tauri::{AppHandle, Emitter};

#[cfg(desktop)]
pub fn start(app: AppHandle) {
    #[cfg(windows)]
    std::thread::spawn(move || {
        let mut was_locked = false;
        let mut last_tick = win::tick_ms();
        let mut last_wall = win::wall_ms();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let tick = win::tick_ms();
            let wall = win::wall_ms();
            let d_tick = tick.saturating_sub(last_tick);
            let d_wall = wall.saturating_sub(last_wall);
            last_tick = tick;
            last_wall = wall;
            // 休眠恢复：墙钟跳远大于 tick 增量（系统时间被人为调整 >15s 也会触发一次锁定，属保守）
            if d_wall > d_tick + 15_000 {
                let _ = app.emit("qn-system-lock", "resume");
            }
            if let Some(locked) = win::session_locked() {
                if locked && !was_locked {
                    let _ = app.emit("qn-system-lock", "lock");
                }
                was_locked = locked;
            }
        }
    });
    #[cfg(not(windows))]
    let _ = app;
}

#[cfg(not(desktop))]
pub fn start(_app: AppHandle) {}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;

    type BOOL = i32;
    type HANDLE = *mut c_void;
    type HDESK = HANDLE;

    #[link(name = "user32")]
    extern "system" {
        fn OpenInputDesktop(dw_flags: u32, f_inherit: BOOL, dw_desired_access: u32) -> HDESK;
        fn GetUserObjectInformationW(
            h_obj: HANDLE,
            n_index: i32,
            pv_info: *mut c_void,
            n_length: u32,
            lpn_length_needed: *mut u32,
        ) -> BOOL;
        fn CloseDesktop(h_desktop: HDESK) -> BOOL;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount64() -> u64;
    }

    pub fn tick_ms() -> u64 {
        unsafe { GetTickCount64() }
    }

    pub fn wall_ms() -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    /// 当前输入桌面是否不是 "Default"（即系统锁屏中）。拿不到桌面句柄时返回 None（未知）。
    pub fn session_locked() -> Option<bool> {
        const DESKTOP_READOBJECTS: u32 = 0x0001;
        const UOI_NAME: i32 = 2;
        unsafe {
            let desk = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
            if desk.is_null() {
                return None;
            }
            let mut buf = [0u16; 64];
            let mut needed: u32 = 0;
            let ok = GetUserObjectInformationW(
                desk,
                UOI_NAME,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * 2) as u32,
                &mut needed,
            );
            CloseDesktop(desk);
            if ok == 0 {
                return None;
            }
            let chars = (needed as usize / 2).min(buf.len());
            let len = if chars > 0 && buf[chars - 1] == 0 {
                chars - 1
            } else {
                chars
            };
            let name = String::from_utf16_lossy(&buf[..len]);
            Some(!name.eq_ignore_ascii_case("Default"))
        }
    }
}
