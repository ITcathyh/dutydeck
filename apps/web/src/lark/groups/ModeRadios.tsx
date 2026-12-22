export function ModeRadios<T extends string>({ name, value, options, onChange }: {
  name: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange(mode: T): void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-caption">
      {options.map(([mode, label]) => (
        <label key={mode} className="flex items-center gap-1 cursor-pointer">
          <input
            type="radio"
            name={name}
            checked={value === mode}
            onChange={() => onChange(mode)}
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
}
