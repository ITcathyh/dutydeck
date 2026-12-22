import { Check, Gauge, RefreshCw } from 'lucide-react';
import type { AgentModel } from '../../api';
import type { ModelReadiness } from '../composer-utils';
import { imeCompositionHandlers, isImeKey } from '../../lib/ime';
import { Banner, IconButton, Input, Spinner } from '../../ui/primitives';

export function ModelsPanel({ models, currentModel, switching, refreshing, modelReadiness, search, onSearch, onPick, onRefresh }: { models: AgentModel[]; currentModel?: string; switching: boolean; refreshing: boolean; modelReadiness: ModelReadiness; search: string; onSearch(value: string): void; onPick(id: string): void; onRefresh(): void }) {
  const searchable = models.length > 8;
  const query = searchable ? search.trim().toLowerCase() : '';
  const filtered = query ? models.filter(model => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query)) : models;
  return <div>
    <div className="flex items-center gap-2 border-b border-subtle px-3 py-2">
      <Gauge size={13} className="text-subtle"/>
      <span className="text-body font-semibold text-primary">切换模型</span>
      {/* Spinner 带 label 时自带 role=status aria-live=polite：读屏用户看不到转圈，只有播报能告诉他「还在刷」。 */}
      <span className="ml-auto">{refreshing
        ? <Spinner size="sm" label="正在刷新…"/>
        : <IconButton label="刷新模型列表" onClick={onRefresh}><RefreshCw size={14}/></IconButton>}</span>
    </div>
    {searchable && <div className="px-2.5 pt-2">
      <Input autoFocus type="search" aria-label="搜索模型" placeholder="搜索模型名称或 ID" value={search}
        {...imeCompositionHandlers}
        onChange={event => onSearch(event.target.value)}
        onKeyDown={event => {
          if (isImeKey(event)) { if (event.key === 'Escape') event.stopPropagation(); return; }
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const first = filtered.find(model => model.id !== currentModel);
          if (!switching && first) onPick(first.id);
        }}/>
    </div>}
    <div className="max-h-72 overflow-y-auto p-1.5">
      {filtered.map(model => <button
        key={model.id}
        type="button"
        disabled={switching || model.id === currentModel}
        onClick={() => onPick(model.id)}
        className="flex min-h-10 w-full items-center rounded-md px-2.5 py-2 text-left text-body text-secondary hover:bg-hover disabled:opacity-55"
      >
        <span className="w-5">{model.id === currentModel && <Check size={13}/>}</span>
        <span className="min-w-0 flex-1 truncate">{model.name}</span>
        {model.name !== model.id && <span className="ml-3 max-w-[48%] truncate font-mono text-meta text-subtle">{model.id}</span>}
      </button>)}
      {models.length > 0 && !filtered.length && <p className="px-3 py-5 text-center text-caption text-subtle">没有匹配的模型</p>}
      {!models.length && <div className="p-1.5">{modelReadiness.kind === 'blocked'
        ? <Banner tone="danger">{modelReadiness.reason}</Banner>
        : <p className="px-3 py-5 text-center text-caption text-subtle">{modelReadiness.kind === 'ready' ? 'Agent 未提供可切换模型' : modelReadiness.reason}</p>}</div>}
    </div>
  </div>;
}
