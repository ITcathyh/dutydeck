import { FolderOpen } from 'lucide-react';
import { imeCompositionHandlers, isImeKey } from '../../lib/ime';
import { Button, IconButton, Input } from '../../ui/primitives';

export function FilePanel({ filePath, filePicker, onFilePathChange, onPickFile, onConfirm }: { filePath: string; filePicker: boolean; onFilePathChange(value: string): void; onPickFile(): void; onConfirm(): void }) {
  return <div className="p-3">
    <div className="text-body font-semibold text-primary">引用本地文件</div>
    <p className="mt-1 text-caption text-subtle">输入绝对路径，Agent 将从本机工作区读取该文件。</p>
    <div className="mt-3 flex gap-2">
      <Input
        autoFocus
        {...imeCompositionHandlers}
        aria-label="本地文件路径"
        value={filePath}
        onChange={event => onFilePathChange(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !isImeKey(event)) { event.preventDefault(); onConfirm(); } }}
        placeholder="/Users/name/project/file.ts"
        className="min-w-0 flex-1 font-mono"
      />
      {filePicker && <IconButton label="选择本地文件" size="md" onClick={onPickFile}><FolderOpen size={15}/></IconButton>}
      <Button variant="secondary" tone="inverse" disabled={!filePath.trim()} onClick={onConfirm}>引用</Button>
    </div>
  </div>;
}
