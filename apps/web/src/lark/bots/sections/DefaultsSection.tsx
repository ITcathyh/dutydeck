import { participationLevelBehaviors, participationLevelFields, participationLevelLabels, participationLevels, type ParticipationLevel } from '@dutydeck/shared';
import type { useBotData } from '../useBotData';
import type { deriveBotView } from '../bot-view';
import type { useBotQueries } from '../useBotQueries';
import type { useBotSave } from '../useBotSave';
import { botDetailFields } from '../../../settings/settings-search';
import { AgentModelSettings } from '../../../agents/AgentModelSettings';
import type { Agent, LarkBotConfig } from '../../../api';
import type { BotDraft } from '../../draft-store';
import { Field, Input, Select } from '../../../ui/primitives';
import { AgentSelect, CompactSelect } from '../../../ui/CompactSelect';
import { DirectoryPicker } from '../../../ui/DirectoryPicker';

export function DefaultsSection({ currentDraft, updateCurrentDraft, agents, activeBot, data, view, queries, save }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  agents: Agent[];
  activeBot: LarkBotConfig;
  data: ReturnType<typeof useBotData>;
  view: ReturnType<typeof deriveBotView>;
  queries: ReturnType<typeof useBotQueries>;
  save: ReturnType<typeof useBotSave>;
}) {
  const { systemCapabilities } = data;
  const { claudeModelSettings, botLevel, botLevelExact } = view;
  const { agentOptions } = queries;
  const { idleCompactHoursValid } = save;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1.5 block text-caption font-medium text-secondary">
            默认执行 Agent
          </label>
          <AgentSelect
            agents={agents}
            value={currentDraft.defaultAgentId}
            onChange={val => updateCurrentDraft({ defaultAgentId: val, ...(val === currentDraft.fallbackAgentId ? { fallbackAgentId: '', fallbackModel: '' } : {}), defaultModel: '', defaultReasoningEffort: '' })}
          />
        </div>

        <div>
          <label className="mb-1.5 block text-caption font-medium text-secondary">
            默认模型
          </label>
          {claudeModelSettings ? <Input aria-label="默认模型" value={currentDraft.defaultModel} placeholder="网关支持的模型 ID；留空沿用 Agent 默认" onChange={event => updateCurrentDraft({ defaultModel: event.target.value, defaultReasoningEffort: '' })}/> : <CompactSelect
            options={[
              { value: '', label: agentOptions.data?.defaultModel ? `使用 Agent 默认 (${agentOptions.data.defaultModel})` : '使用 Agent 默认' },
              ...(agentOptions.data?.models ?? []).map(m => ({ value: m.id, label: m.name, meta: m.id !== m.name ? m.id : undefined }))
            ]}
            value={currentDraft.defaultModel}
            placeholder="选择默认模型"
            disabledText=""
            onChange={val => updateCurrentDraft({ defaultModel: val, defaultReasoningEffort: '' })}
          />}
        </div>
      </div>

      <div><label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-fallback-agent">兜底 Agent</label>
        <Select id="bot-fallback-agent" value={currentDraft.fallbackAgentId} onChange={event => updateCurrentDraft({ fallbackAgentId: event.target.value, fallbackModel: '' })}>
          <option value="">不启用兜底</option>{agents.filter(agent => agent.id !== currentDraft.defaultAgentId).map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </Select><p className="mt-1 text-caption text-subtle">主 Agent 不可用且本轮尚无输出或工具调用时，自动切换一次。兜底模型留空时使用 Agent 自己的默认模型。</p>
      </div>

      {currentDraft.fallbackAgentId && <div>
        <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-fallback-model">兜底模型</label>
        <Input id="bot-fallback-model" value={currentDraft.fallbackModel} onChange={event => updateCurrentDraft({ fallbackModel: event.target.value })} placeholder="留空使用兜底 Agent 默认模型"/>
      </div>}

      <div>
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            id={botDetailFields.quotaAutoResume.anchor}
            checked={currentDraft.quotaAutoResume}
            onChange={event => updateCurrentDraft({ quotaAutoResume: event.target.checked })}
          />
          <span>{botDetailFields.quotaAutoResume.label}</span>
        </label>
        <p className="mt-1 text-caption text-subtle">任务因账号额度用完或限流而中断时，不等发起人点按钮，直接排期到恢复后在原会话接着做。会自动消耗额度；关闭时由发起人在结果卡上决定。</p>
      </div>

      <div>
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            id={botDetailFields.voiceTranscription.anchor}
            checked={currentDraft.voiceTranscription}
            onChange={event => updateCurrentDraft({ voiceTranscription: event.target.checked })}
          />
          <span>{botDetailFields.voiceTranscription.label}</span>
        </label>
        <p className="mt-1 text-caption text-subtle">发给机器人的语音用飞书语音识别转成文字，当作普通请求处理。需要运行机器人的电脑装有 ffmpeg，应用开通 speech_to_text:speech 权限（飞书免费版不支持）；单条不超过 60 秒。</p>
      </div>

      {claudeModelSettings && <AgentModelSettings key={`${activeBot.appId}:${currentDraft.defaultAgentId}`} agentId={currentDraft.defaultAgentId} botAppId={activeBot.appId}/>}

      <DirectoryPicker
        value={currentDraft.workspace}
        onChange={val => updateCurrentDraft({ workspace: val })}
        label="默认工作目录"
        description="新任务默认在这个目录下执行；留空则用 Agent 自己的默认目录。"
        allowNative={Boolean(systemCapabilities.data?.directoryPicker)}
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-p2p-mode">
            {botDetailFields.p2pMode.label}
          </label>
          <Select
            id="bot-p2p-mode"
            value={currentDraft.p2pMode}
            onChange={e => updateCurrentDraft({ p2pMode: e.target.value as 'chat' | 'thread' })}
          >
            <option value="chat">直接在聊天里回复</option>
            <option value="thread">每个任务开一个话题</option>
          </Select>
        </div>

        <div>
          <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-group-reply">
            {botDetailFields.groupReplyMode.label}
          </label>
          <Select
            id="bot-group-reply"
            value={currentDraft.groupReplyMode}
            onChange={e => updateCurrentDraft({ groupReplyMode: e.target.value as any })}
          >
            <option value="">自动选择</option>
            <option value="chat">直接回在群里</option>
            <option value="shared">回在同一个话题里</option>
            <option value="new-topic">每个任务开一个话题</option>
            <option value="chat-topic">回在提问所在的话题里</option>
          </Select>
        </div>

        {/*
          参与强度：一个选项同时写唤醒方式和默认群参与模式。两个底层字段仍在下方「分别设置」里，
          组合不是四档之一时如实标出，选一档才会改写。
        */}
        <div>
          <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-participation-level">
            {botDetailFields.participationLevel.label}
          </label>
          <Select
            id="bot-participation-level"
            value={botLevel}
            onChange={e => {
              const fields = participationLevelFields(e.target.value as ParticipationLevel);
              updateCurrentDraft({ mentionPolicy: fields.mentionPolicy, defaultGroupParticipation: fields.participation as BotDraft['defaultGroupParticipation'] });
            }}
          >
            {participationLevels.map(level => <option key={level} value={level}>{participationLevelLabels[level]}</option>)}
          </Select>
          <p className="mt-1.5 text-caption text-subtle">
            {participationLevelBehaviors[botLevel]}。{botLevelExact ? '' : '当前是自定义组合，选一档会同时改写下方两项。'}群里也可以 @ 它说「积极点」「按需」来调整单个群。
          </p>
        </div>
      </div>

      <div className="space-y-3">
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            id={botDetailFields.idleCompactEnabled.anchor}
            checked={currentDraft.idleCompactEnabled}
            onChange={e => updateCurrentDraft({ idleCompactEnabled: e.target.checked })}
            className="rounded border-default text-action focus:ring-action"
          />
          <span>{botDetailFields.idleCompactEnabled.label}</span>
        </label>
        <p className="text-caption text-subtle">
          会话空闲达到设定时长后，下次收到消息时先压缩历史上下文；仅对支持原生压缩的 Agent 生效。
        </p>
        <Field htmlFor={botDetailFields.idleCompactHours.anchor} label={botDetailFields.idleCompactHours.label} error={!idleCompactHoursValid ? '请输入至少 1 小时的整数。' : undefined}>
          <Input
            aria-label="空闲时长（小时）"
            type="number"
            min={1}
            step={1}
            value={currentDraft.idleCompactHours}
            onChange={e => updateCurrentDraft({ idleCompactHours: e.target.value })}
          />
        </Field>
      </div>

      <details className="rounded-lg border border-subtle p-3">
        <summary className="cursor-pointer text-caption font-medium text-secondary">分别设置唤醒方式和群参与模式（高级）</summary>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-mention">
              {botDetailFields.mentionPolicy.label}
            </label>
            <Select
              id="bot-mention"
              value={currentDraft.mentionPolicy}
              onChange={e => updateCurrentDraft({ mentionPolicy: e.target.value as any })}
            >
              <option value="always">每次都要 @ 它</option>
              <option value="topic">新话题要 @，同一话题里可以直接说</option>
              {/*
                never 与 ambient 都是「不用 @」。原先这里把 never 写成
                「从不响应」，与运行时相反——那会让人以为选它等于关掉这个群。
              */}
              <option value="ambient">群里任何消息都响应</option>
              <option value="never">不用 @ 也会响应</option>
            </Select>
          </div>
          <div>
            <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-default-group-participation">
              {botDetailFields.defaultGroupParticipation.label}
            </label>
            <Select
              id="bot-default-group-participation"
              value={currentDraft.defaultGroupParticipation}
              onChange={e => updateCurrentDraft({ defaultGroupParticipation: e.target.value as BotDraft['defaultGroupParticipation'] })}
            >
              <option value="off">在群聊里关闭</option>
              <option value="observe">仅观察</option>
              <option value="selective">Tag 按需参与</option>
              <option value="eager">积极参与</option>
            </Select>
          </div>
        </div>
        <p className="mt-1.5 text-caption text-subtle">
          选择「Tag 按需参与」后，所有群默认先判断普通消息是否需要回复；决定回复时用 OK 标记开始处理。「积极参与」除了明显对别人说的、表情和致谢，群里真人的消息都接。群可单独覆盖。关闭时沿用唤醒规则，仅观察时不自动回复普通消息。
        </p>
      </details>
      <div>
        {currentDraft.defaultGroupParticipation !== 'off' && (!currentDraft.groupToolsEnabled || currentDraft.defaultGroupParticipation !== 'observe' && !currentDraft.groupToolsAllowSend) && (
          <p className="mt-1.5 text-caption text-warning">
            此模式需要在高级设置开启「允许它读取群聊内容」；Tag 回复还需要「允许它主动往群里发消息」。当前权限尚未满足。
          </p>
        )}
      </div>
    </>
  );
}
