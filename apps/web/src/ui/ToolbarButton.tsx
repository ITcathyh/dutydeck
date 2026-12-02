import type { ReactNode } from 'react';

/**
 * 任务详情工具栏里打开浮层的按钮（目标与步骤、工作目录与验证）。
 * 窄屏只留图标，完整文案在 aria-label / title 里，所以自带 min-w-10 守住触控宽度。
 */
/** text 是可见的短标签，无障碍名与悬停提示始终用完整的 label。 */
export function ToolbarButton({ label, text = label, icon, onClick }: { label: string; text?: string; icon: ReactNode; onClick(): void }) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} className="flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-body font-medium text-secondary transition-colors duration-fast ease-out hover:bg-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring">{icon}<span className="hidden lg:inline">{text}</span></button>;
}
