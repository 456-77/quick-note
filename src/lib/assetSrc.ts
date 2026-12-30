import { convertFileSrc } from "@tauri-apps/api/core";

/**
 * 本地/仓库文件的资源 URL（0.40.28 本地加密）。
 *
 * 统一走自定义协议 `qnasset`（Rust 侧注册）：读文件时若内容以 QNL1 开头且属于
 * 已解锁的加密仓库，就透明解密后再返回；明文/非仓库文件（如壁纸）原样返回。
 * 这样图片、预览、壁纸只用 `<img src>` / CSS `url(...)` 就能显示加密仓库里的附件，
 * 不必在前端各处改成异步 readBinary + blob URL。
 */
export function assetSrc(absPath: string): string {
  return convertFileSrc(absPath, "qnasset");
}
