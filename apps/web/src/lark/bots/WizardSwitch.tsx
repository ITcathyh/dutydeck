

/*
  四个手写开关（primitives 里没有 Switch 原语）。轨道是真正的胶囊滑块，
  契约 §3 允许 rounded-full。aria-label 必填：靠旁边的文本认不出这是哪个开关。

  关态轨道用 `bg-neutral-solid`：`border-strong` 只登记在 borderColor 里，没有同名的
  背景语义类，而中性实心灰正是「关闭」该有的语义。
*/
export function Switch({ id, label, checked, disabled, onToggle }: { id: string; label: string; checked: boolean; disabled?: boolean; onToggle(): void }) {
  return <button
    type="button"
    id={id}
    role="switch"
    aria-label={label}
    aria-checked={checked}
    disabled={disabled}
    onClick={onToggle}
    className="ml-auto flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-not-allowed"
  ><span className={`flex h-5 w-9 items-center rounded-full p-0.5 transition-colors duration-fast ease-out ${checked && !disabled ? 'bg-inverse' : 'bg-neutral-solid'}`}><span className={`h-4 w-4 rounded-full bg-surface shadow-card transition-transform ${checked ? 'translate-x-4' : 'translate-x-0'}`}/></span></button>;
}
