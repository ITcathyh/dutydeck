import { Sparkles } from 'lucide-react';
import type { SkillReference } from '../../api';
import type { ComposerCommandAction } from '../composer-commands';

/** 面板里一行命令。available=false 时仍然列出，但禁用并显示 unavailableReason。 */
export type VisibleCommand = { name: string; description: string; action: ComposerCommandAction; available: boolean; aliases: string[]; unavailableReason?: string };

export function CommandPanel({ commands, skills, onChoose, onPickSkill }: { commands: VisibleCommand[]; skills: SkillReference[]; onChoose(command: VisibleCommand): void; onPickSkill(skill: SkillReference): void }) {
  return <div className="max-h-80 overflow-y-auto">
    <div className="px-2.5 pb-1.5 pt-1 text-caption font-semibold text-subtle">命令</div>
    {/*
      DOM 形状受测试约束：命令名必须是「button > span > span:first-child」。
      Composer.dom.test.tsx 的 commandButton() 用这条选择器按命令名精确取按钮，
      避免撞到描述文本里的同名字样。重排这层嵌套会让那组用例静默抓错元素。
    */}
    {commands.map(command => <button
      key={command.name}
      type="button"
      disabled={!command.available}
      aria-disabled={command.available ? undefined : true}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onChoose(command)}
      className={`flex min-h-10 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left ${command.available ? 'hover:bg-hover' : 'cursor-not-allowed opacity-60'}`}
    >
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-sm bg-muted font-mono text-body text-secondary">/</span>
      <span className="min-w-0">
        <span className="block text-body font-medium text-primary">/{command.name}</span>
        <span className={`block truncate text-caption ${command.available ? 'text-subtle' : 'text-warning'}`}>{command.available ? command.description : command.unavailableReason ?? command.description}</span>
      </span>
    </button>)}
    {skills.length > 0 && <div className="mx-2 mt-1 border-t border-subtle px-0.5 pb-1 pt-2 text-caption font-semibold text-subtle">Skills</div>}
    {skills.map(skill => <button
      key={skill.path}
      type="button"
      onMouseDown={event => event.preventDefault()}
      onClick={() => onPickSkill(skill)}
      className="flex min-h-10 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left hover:bg-hover"
    >
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-sm bg-warning-soft text-warning"><Sparkles size={13}/></span>
      <span className="min-w-0">
        <span className="block text-body font-medium text-primary">{skill.name}</span>
        <span className="block truncate text-caption text-subtle">{skill.source === 'workspace' ? '项目' : skill.source === 'plugin' ? '插件' : '个人'} · {skill.path}</span>
      </span>
    </button>)}
    {/*
      下拉里的「一行都没匹配上」不是 EmptyState 那种空态：EmptyState 是 icon + 标题 +
      描述 + CTA 的整块引导（py-10），塞进一个下拉里会把面板撑成两倍高。这里保持一行文本。
    */}
    {!commands.length && !skills.length && <div className="px-3 py-5 text-center text-caption text-subtle">没有匹配项</div>}
  </div>;
}
