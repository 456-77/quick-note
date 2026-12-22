/**
 * 详情抽屉左侧拖宽手柄（0.40.11，12-22 下午用户需求「这个支持拖动修改宽度」）。
 *
 * `.cm-drawer` 是贴在窗口右侧的 fixed 面板：向左拖 = 变宽、向右拖 = 变窄。
 * 宽度夹在 [min, min(max, 视口宽 - 60)]（与 CSS 的 max-width: calc(100vw - 60px)
 * 同口径）；双击恢复默认宽度。宽度由调用方持有并写入 localStorage（按页面分开存），
 * 拖拽过程只改内存态，松手才落盘。
 */

import { useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { clampDrawerWidth } from "../lib/drawerWidth";

export { clampDrawerWidth };

function readDrawerWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const saved = Number(localStorage.getItem(key));
    if (Number.isFinite(saved) && saved > 0) {
      return clampDrawerWidth(saved, min, max, window.innerWidth);
    }
  } catch {
    // localStorage 不可用：用默认宽度
  }
  return clampDrawerWidth(fallback, min, max, window.innerWidth);
}

/** 抽屉宽度状态 + 持久化（storageKey 每个页面独立，避免相互覆盖）。 */
export function useDrawerWidth(
  storageKey: string,
  defaultWidth: number,
  min = 320,
  max = 960,
): {
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onChange: (width: number) => void;
  onCommit: (width: number) => void;
} {
  const [rawWidth, setRawWidth] = useState(() => readDrawerWidth(storageKey, defaultWidth, min, max));
  const width = clampDrawerWidth(rawWidth, min, max, window.innerWidth);
  const onCommit = (value: number) => {
    try {
      localStorage.setItem(storageKey, String(clampDrawerWidth(value, min, max, window.innerWidth)));
    } catch {
      // 存不进只影响下次打开，本次拖拽照常生效
    }
  };
  return { width, min, max, defaultWidth, onChange: setRawWidth, onCommit };
}

export default function DrawerResizer({
  width,
  min,
  max,
  defaultWidth,
  onChange,
  onCommit,
}: {
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onChange: (width: number) => void;
  onCommit: (width: number) => void;
}) {
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = width;
    let latest = width;
    document.body.classList.add("is-resizing-drawer");
    const onMove = (move: PointerEvent) => {
      // 抽屉贴右：鼠标向左移（clientX 变小）→ 宽度变大
      latest = clampDrawerWidth(startWidth + (startX - move.clientX), min, max, window.innerWidth);
      onChange(latest);
    };
    const finish = () => {
      document.body.classList.remove("is-resizing-drawer");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      onCommit(latest);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  return (
    <div
      className="cm-drawer-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整详情抽屉宽度"
      title="拖动调整宽度（双击恢复默认）"
      onPointerDown={handlePointerDown}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onChange(defaultWidth);
        onCommit(defaultWidth);
      }}
    />
  );
}
