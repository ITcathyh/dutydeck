import { File, Sparkles, X } from 'lucide-react';
import type { ComposerReference } from '../composer-utils';
import { IconButton } from '../../ui/primitives';

export function ReferenceChips({ references, onChange }: { references: ComposerReference[]; onChange(next: ComposerReference[]): void }) {
  if (!references.length) return null;
  return <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-1.5 pt-1">{references.map(reference => <span key={reference.id} className="flex max-w-full items-center gap-1 rounded-sm border border-default bg-muted py-0.5 pl-2 text-caption text-secondary">
    {reference.kind === 'file' ? <File size={12}/> : <Sparkles size={12}/>}
    <span className="truncate font-mono">/{reference.kind === 'skill' ? 'skills' : 'file'} {reference.label}</span>
    <IconButton label={`移除引用 ${reference.label}`} onClick={() => onChange(references.filter(item => item.id !== reference.id))}><X size={13}/></IconButton>
  </span>)}</div>;
}
