/**
 * 标题级别选择弹窗：两个用途共用同一套六宫格。
 *
 * - clamp（默认）：选区标题归一的级别选择。0.20 用户反馈：不要每个等级一个
 *   快捷键，触发后弹窗让用户选设置几级标题。选中级别后由 App 侧对当前编辑器
 *   执行 {@link codeEdit.clampHeadings}；弹窗本身不碰编辑器。
 * - paste：0.39.58 用户需求——Ctrl+N「粘贴并规范标题」不再读设置里的固定等级，
 *   而是参照选区标题归一弹窗让用户现场选；选完（含「原样粘贴」=0）由 App 侧把
 *   缓存的剪贴板文本按该级别 clampHeadingText 后插入。
 */

import { useEffect } from "react";
import { IconX } from "./icons";

interface Props {
  open: boolean;
  onClose: () => void;
  /** level=0 表示原样粘贴（仅 paste 变体提供该选项）。 */
  onPick: (level: number) => void;
  variant?: "clamp" | "paste";
}

export default function HeadingLevelDialog({ open, onClose, onPick, variant = "clamp" }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  const paste = variant === "paste";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card clamp-heading-card"
        role="dialog"
        aria-label={paste ? "选择粘贴内容的最大标题级别" : "选择标题级别"}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <span>{paste ? "粘贴内容：最大标题级别？" : "选区标题归一：设置几级标题？"}</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconX size={13} />
          </button>
        </div>
        <div className="clamp-heading-grid">
          {[1, 2, 3, 4, 5, 6].map((level) => (
            <button
              key={level}
              type="button"
              className="clamp-heading-btn"
              title={
                paste
                  ? `粘贴内容里的最高级标题设为 H${level}，其余标题保持相对层级`
                  : `选区内最高级标题设为 H${level}，其余小标题保持层级相对平移`
              }
              onClick={() => {
                onClose();
                onPick(level);
              }}
            >
              <span className={`clamp-heading-tag clamp-heading-tag-${level}`}>
                {"#".repeat(level)} H{level}
              </span>
              {level === 1 && <span className="clamp-heading-badge">最高级</span>}
            </button>
          ))}
        </div>
        <div className="clamp-heading-note">
          {paste
            ? "内容里的最高级标题设为该级，其余标题保持相对层级；代码块内的标题不参与。"
            : "空选区时作用于全文；只调整标题行，正文不动。"}
        </div>
        {paste && (
          <button
            type="button"
            className="clamp-heading-skip"
            title="不调整任何标题，按剪贴板原文插入"
            onClick={() => {
              onClose();
              onPick(0);
            }}
          >
            原样粘贴（不调整标题）
          </button>
        )}
      </div>
    </div>
  );
}
