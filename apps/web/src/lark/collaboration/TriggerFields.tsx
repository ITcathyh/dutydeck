import type { ScheduleDraft } from './schedule-draft';
import { Field, Input, Select } from '../../ui/primitives';

export function TriggerFields({ draft, disabled, cronHint, onChange }: {
  draft: ScheduleDraft;
  disabled?: boolean;
  cronHint: string;
  onChange(patch: Partial<ScheduleDraft>): void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="触发方式">
        <Select
          disabled={disabled}
          value={draft.triggerType}
          onChange={e => onChange({ triggerType: e.target.value as 'interval' | 'at' | 'cron' })}
        >
          <option value="interval">固定间隔</option>
          <option value="at">单次指定时间</option>
          <option value="cron">Cron 表达式</option>
        </Select>
      </Field>
      {draft.triggerType === 'interval' && (
        <Field label="间隔（分钟，≥1）">
          <Input
            disabled={disabled}
            type="number"
            min={1}
            value={draft.intervalMinutes}
            onChange={e => onChange({ intervalMinutes: Number(e.target.value) })}
          />
        </Field>
      )}
      {draft.triggerType === 'at' && (
        <Field label="触发时间">
          <Input
            disabled={disabled}
            type="datetime-local"
            value={draft.atTime}
            onChange={e => onChange({ atTime: e.target.value })}
          />
        </Field>
      )}
      {draft.triggerType === 'cron' && (
        <Field label="Cron 表达式" hint={cronHint}>
          <Input
            disabled={disabled}
            value={draft.cronExpr}
            onChange={e => onChange({ cronExpr: e.target.value })}
          />
        </Field>
      )}
    </div>
  );
}
