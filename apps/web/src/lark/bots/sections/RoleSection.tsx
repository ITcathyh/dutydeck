import { botDetailFields } from '../../../settings/settings-search';
import type { BotDraft } from '../../draft-store';
import { Card, Field, Input, Textarea } from '../../../ui/primitives';

export function RoleSection({ currentDraft, updateCurrentDraft }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
}) {
  return (
    <Card padding="lg" className="space-y-4">
      <div>
        <h3 className="text-body font-semibold text-primary">角色</h3>
        <p className="mt-0.5 text-caption text-subtle">
          不填写负责范围时保持现有接话行为；@ 仍可处理其他请求。
        </p>
      </div>

      <Field htmlFor={botDetailFields.roleTitle.anchor} label={botDetailFields.roleTitle.label} hint="一句话说明机器人的定位。">
        <Input
          value={currentDraft.roleTitle}
          onChange={e => updateCurrentDraft({ roleTitle: e.target.value })}
          placeholder="可选，例如：告警值班"
        />
      </Field>

      <Field htmlFor={botDetailFields.roleScope.anchor} label={botDetailFields.roleScope.label} hint="一句话写清它负责哪些事；留空时不按范围接话。">
        <Textarea
          rows={2}
          value={currentDraft.roleScope}
          onChange={e => updateCurrentDraft({ roleScope: e.target.value })}
          placeholder="可选，例如：报警和告警（ualarm、L 级功能报警、🚨 开头的告警卡）、服务异常与线上问题排查、告警统计与降噪"
        />
      </Field>

      <Field label="做法" hint="在每一轮对话前附加给 Agent，用来固定执行规范与注意事项。">
        <Textarea
          rows={3}
          value={currentDraft.preInjectPrompt}
          onChange={e => updateCurrentDraft({ preInjectPrompt: e.target.value })}
          placeholder="可选，例如：排查告警要给出确定的根因和影响，不要停在现象"
        />
      </Field>
    </Card>
  );
}
