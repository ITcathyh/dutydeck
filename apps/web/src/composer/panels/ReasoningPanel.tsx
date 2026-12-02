import { BrainCircuit, Check } from 'lucide-react';
import type { AgentModel } from '../../api';

export function ReasoningPanel({ efforts, current, switching, onPick }: { efforts: AgentModel[]; current?: string; switching: boolean; onPick(id: string): void }) {
  return <div>
    <div className="flex items-center gap-2 border-b border-subtle px-3 py-2.5">
      <BrainCircuit size={13} className="text-subtle"/>
      <span className="text-body font-semibold text-primary">思考深度</span>
    </div>
    <div className="max-h-72 overflow-y-auto p-1.5">
      {efforts.map(effort => <button
        key={effort.id}
        type="button"
        disabled={switching || effort.id === current}
        onClick={() => onPick(effort.id)}
        className="flex min-h-10 w-full items-center rounded-md px-2.5 py-2 text-left text-body text-secondary hover:bg-hover disabled:opacity-55"
      >
        <span className="w-5">{effort.id === current && <Check size={13}/>}</span>
        <span className="min-w-0 flex-1 truncate">{effort.name}</span>
      </button>)}
      {!efforts.length && <p className="px-3 py-6 text-center text-caption text-subtle">当前模型未提供思考深度选项</p>}
    </div>
  </div>;
}
