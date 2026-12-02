import { formatLocalDateTime } from '../lib/format-time';
import { turnDiffQuery } from '../queries';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { FileDiff, Link2Off, MessageSquarePlus } from 'lucide-react';
import { api, ApiError, type TurnDiffCommentInput, type TurnDiffFile, type TurnDiffLine } from '../api';
import { currentInstance } from '../lib/instance';
import { sessionPath } from '../lib/app-route';
import { useTheme } from '../lib/useTheme';
import { DutydeckIcon } from '../ui/DutydeckIcon';
import { Banner, Button, Card, EmptyState, Spinner, Textarea } from '../ui/primitives';

type Target = Omit<TurnDiffCommentInput, 'body'>;
type Draft = TurnDiffCommentInput & { code: string };

const statusLabel: Record<TurnDiffFile['status'], string> = { added: '新增', deleted: '删除', modified: '修改', renamed: '改名' };
const placeholderText: Record<NonNullable<TurnDiffFile['placeholder']>, string> = {
  binary: '二进制文件，不显示内容。',
  too_large: '这个文件的改动太大，页面上不显示。',
  omitted: '超出页面显示上限，没有展开。',
  folded_lockfile: '已折叠：锁文件，只显示增删行数。',
  folded_generated: '已折叠：生成物（.gitattributes 标了 linguist-generated），只显示增删行数。'
};
const linePrefix = { add: '+', del: '-', context: ' ' } as const;
const lineTone = { add: 'bg-success-soft', del: 'bg-danger-soft', context: '' } as const;
/** 删除行按改动前的行号评论，其余按改动后的行号。 */
const targetOf = (path: string, line: TurnDiffLine): Target => line.kind === 'del' ? { path, side: 'old', line: line.oldLine! } : { path, side: 'new', line: line.newLine! };
const sameTarget = (left: Target, right: Target) => left.path === right.path && left.side === right.side && left.line === right.line;
const sideLabel = (side: Target['side']) => side === 'new' ? '' : '（改动前）';

/**
 * 「查看改动」页：一轮任务的改动，按文件折叠，手机上不横向撑破。
 * 点任意一行可以写评论，攒几条一起提交。登录用户提交后直接作为同一会话的新一轮发给 Agent；
 * 只持有分享链接的人提交后只会在飞书原话题里发一张确认卡，由有权限的人决定是否交给 Agent。
 */
export function TurnDiffPage(props: { sessionId: string; taskId: string; shared: boolean }) {
  useTheme();
  return <TurnDiffContent key={`${props.sessionId}:${props.taskId}`} {...props}/>;
}

/** 和独立分享页复用同一份记录、鉴权与提交路径。草稿只存于当前浏览器。 */
export function TurnDiffContent({ sessionId, taskId, shared, embedded = false, readOnly = false }: { sessionId: string; taskId: string; shared: boolean; embedded?: boolean; readOnly?: boolean }) {
  const Main = embedded ? 'div' : 'main';
  const diff = useQuery(turnDiffQuery(sessionId, taskId));
  const draftKey = `dutydeck:diff-review:${currentInstance() ?? '@local'}:${sessionId}:${taskId}`;
  const viewedKey = `dutydeck:diff-viewed:${currentInstance() ?? '@local'}:${sessionId}:${taskId}`;
  const [drafts, setDrafts] = useState<Draft[]>(() => {
    try { return JSON.parse(sessionStorage.getItem(draftKey) ?? '[]'); } catch { return []; }
  });
  const [viewed, setViewed] = useState<Record<string, string>>(() => {
    try { return JSON.parse(sessionStorage.getItem(viewedKey) ?? '{}'); } catch { return {}; }
  });
  useEffect(() => { try { sessionStorage.setItem(draftKey, JSON.stringify(drafts)); } catch { /* 浏览器存储不可用时保留内存草稿。 */ } }, [draftKey, drafts]);
  useEffect(() => { try { sessionStorage.setItem(viewedKey, JSON.stringify(viewed)); } catch { /* 查看标记不影响服务端记录。 */ } }, [viewedKey, viewed]);
  const [editing, setEditing] = useState<Target & { code: string } | null>(null);
  const [text, setText] = useState('');
  const submit = useMutation({
    mutationFn: (submitted: readonly Draft[]) => api.submitTurnDiffComments(sessionId, taskId, submitted.map(({ code: _code, ...comment }) => comment)),
    onSuccess: (_result, submitted) => setDrafts(current => current.filter(draft => !submitted.includes(draft)))
  });
  /** 折叠的锁文件、生成物点「展开查看」后按需读到的正文，按路径存。展开后的行不能评论：服务端按整页 diff 补全评论的代码片段，里面没有折叠文件的正文。 */
  const [expanded, setExpanded] = useState<Record<string, TurnDiffFile>>({});
  const expand = useMutation({
    mutationFn: (path: string) => api.turnDiffFile(sessionId, taskId, path),
    onSuccess: file => setExpanded(current => ({ ...current, [file.path]: file }))
  });
  const fileVersions = useMemo(() => diff.data?.files.map(file => JSON.stringify(file)) ?? [], [diff.data?.files]);

  if (diff.isPending) return <Main className={`grid ${embedded ? 'min-h-40' : 'min-h-[100dvh]'} place-items-center bg-canvas`}><Spinner size="sm" label="正在打开改动…"/></Main>;
  if (!diff.data) {
    const status = diff.error instanceof ApiError ? diff.error.status : 0;
    const title = [401, 403].includes(status) ? '链接无效或已失效' : status === 404 ? '这一轮没有记录到改动' : status === 410 ? '改动记录已过期' : '暂时打不开改动';
    const description = [401, 403].includes(status) ? '请回到飞书结果卡重新点「查看改动」；如果仍然打不开，请联系机器人管理员。' : diff.error?.message ?? '请稍后刷新重试。';
    return <Main className={`grid ${embedded ? 'min-h-40' : 'min-h-[100dvh]'} place-items-center bg-canvas p-5`}>
      <Card as="section" padding="lg" className="w-full max-w-md"><EmptyState icon={<Link2Off size={22}/>} title={title} description={description}/></Card>
    </Main>;
  }

  const { summary, files, truncated, title } = diff.data;
  const seenCount = files.filter((file, index) => viewed[file.path] === fileVersions[index]).length;
  const startComment = (target: Target, code: string) => { setEditing({ ...target, code }); setText(drafts.find(item => sameTarget(item, target))?.body ?? ''); };
  const addComment = () => {
    if (!editing || !text.trim()) return;
    setDrafts(current => [...current.filter(item => !sameTarget(item, editing)), { ...editing, body: text.trim() }]);
    setEditing(null);
    setText('');
  };
  const removeDraft = (target: Target) => setDrafts(current => current.filter(item => !sameTarget(item, target)));

  return <div className={`flex ${embedded ? 'min-h-0' : 'min-h-[100dvh]'} flex-col bg-canvas font-sans text-primary`}>
    <header className="border-b border-default bg-surface">
      <div className="mx-auto flex w-full max-w-4xl items-center gap-2.5 px-3 py-2 sm:px-5">
        {!embedded && <DutydeckIcon className="h-6 w-6 shrink-0"/>}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-title font-semibold text-primary" title={title}>{title ?? '查看改动'}</h1>
          <div className="mt-0.5 text-caption text-subtle">改动 {summary.files} 个文件 <span className="text-success">+{summary.additions}</span> <span className="text-danger">−{summary.deletions}</span>{shared ? ' · 分享审阅' : ''}</div>
        </div>
        {!shared && !embedded && <a className="shrink-0 text-caption text-link underline" href={sessionPath(sessionId)}>回到任务</a>}
      </div>
      <div className="mx-auto w-full max-w-4xl px-3 pb-2 text-caption text-subtle sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>本轮快照 · {taskId}{diff.data.finishedAt ? ` · ${formatLocalDateTime(diff.data.finishedAt)}` : ''}</span>
          <span><strong>{seenCount} / {files.length} 已查看</strong> · 已查看标记仅对所示文件版本有效</span>
        </div>
        {files.length > 0 && <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted"><div className="h-full bg-action transition-all" style={{ width: `${(seenCount / files.length) * 100}%` }}/></div>}
      </div>
    </header>
    <div className={embedded ? 'lg:grid lg:grid-cols-[180px_minmax(0,1fr)]' : ''}>
      {embedded && <nav aria-label="改动文件" className="hidden space-y-1 border-r border-default p-3 lg:block">
        <div className="px-2 pb-1 text-meta font-semibold text-subtle"><strong>{seenCount} / {files.length} 已查看</strong></div>
        {files.map((file, index) => <button type="button" key={file.path} className="min-h-11 w-full break-all rounded-md px-2 py-2 text-left font-mono text-caption text-secondary hover:bg-hover" onClick={() => document.getElementById(`diff-${taskId}-${index}`)?.scrollIntoView({ block: 'start', behavior: 'instant' })}>{viewed[file.path] === fileVersions[index] ? '✓ ' : ''}{file.path}<span className="block text-meta"><span className="text-success">+{file.additions}</span> <span className="text-danger">−{file.deletions}</span></span></button>)}
      </nav>}
    <Main className="mx-auto w-full min-w-0 max-w-4xl flex-1 space-y-3 px-3 py-3 pb-32 sm:px-5">
      {truncated && <Banner tone="warning">改动太多，只展开了前面的文件，其余文件只列出名字。</Banner>}
      {submit.isSuccess && <Banner tone="success">{submit.data.delivery === 'lark_confirmation' ? '评论已发到飞书话题，等有权限的人确认后交给 Agent 修改。' : '评论已作为新一轮请求发回当前任务。'}</Banner>}
      {submit.isError && <Banner tone="danger">提交失败：{submit.error.message}</Banner>}
      {files.length === 0 && <EmptyState icon={<FileDiff size={22}/>} title="这一轮没有改动文件"/>}
      {files.map((listed, fileIndex) => { const file = expanded[listed.path] ?? listed; const folded = Boolean(listed.placeholder?.startsWith('folded_')); return <div key={file.path} id={`diff-${taskId}-${fileIndex}`}>
      <label className="mb-1 flex min-h-11 items-center justify-end gap-2 text-caption text-subtle"><input type="checkbox" aria-label={`已查看 ${file.path}`} checked={viewed[file.path] === fileVersions[fileIndex]} onChange={event => setViewed(current => ({ ...current, [file.path]: event.target.checked ? fileVersions[fileIndex]! : '' }))}/>已查看此版本</label>
      <details open={files.length <= 8 && !file.placeholder} className="overflow-hidden rounded-md border border-default bg-surface">
        <summary className="flex cursor-pointer items-start gap-2 px-3 py-2 text-caption">
          <span className="shrink-0 rounded-sm bg-muted px-1.5 text-meta text-secondary">{statusLabel[file.status]}</span>
          <span className="min-w-0 flex-1 break-all font-mono text-primary">{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span>
          <span className="shrink-0 text-meta"><span className="text-success">+{file.additions}</span> <span className="text-danger">−{file.deletions}</span></span>
        </summary>
        {file.placeholder
          ? <div className="flex flex-wrap items-center gap-2 border-t border-default px-3 py-3 text-caption text-subtle">
            <p className="min-w-0 flex-1">{placeholderText[file.placeholder]}</p>
            {folded && file === listed && <Button size="sm" variant="ghost" loading={expand.isPending && expand.variables === file.path} onClick={() => expand.mutate(file.path)}>展开查看</Button>}
            {expand.isError && expand.variables === file.path && <p className="w-full text-danger">展开失败：{expand.error.message}</p>}
          </div>
          : <div className="border-t border-default font-mono text-meta">
            {file.hunks.map((hunk, hunkIndex) => <Fragment key={hunkIndex}>
              <div className="break-all bg-muted px-3 py-1 text-subtle">{hunk.header}</div>
              {hunk.lines.map((line, lineIndex) => {
                const target = targetOf(file.path, line);
                const draft = drafts.find(item => sameTarget(item, target));
                const open = editing && sameTarget(editing, target);
                return <Fragment key={lineIndex}>
                  <button type="button" disabled={readOnly || folded} aria-label={`评论 ${file.path} 第 ${target.line} 行${sideLabel(target.side)}`} onClick={() => startComment(target, hunk.lines.slice(Math.max(0, lineIndex - 2), lineIndex + 1).map(item => `${linePrefix[item.kind]}${item.text}`).join('\n'))}
                    className={`flex w-full items-start text-left hover:bg-hover ${lineTone[line.kind]}`}>
                    <span className="w-10 shrink-0 select-none px-1 text-right text-subtle">{line.oldLine ?? ''}</span>
                    <span className="w-10 shrink-0 select-none px-1 text-right text-subtle">{line.newLine ?? ''}</span>
                    <span className="w-4 shrink-0 select-none text-center text-subtle">{linePrefix[line.kind]}</span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2 text-primary">{line.text || ' '}</span>
                  </button>
                  {draft && !open && <div className="flex items-start gap-2 border-y border-default bg-info-soft px-3 py-2 font-sans text-caption">
                    <MessageSquarePlus size={14} className="mt-0.5 shrink-0 text-info"/>
                    <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-primary">{draft.body}</p>
                    <Button size="sm" variant="ghost" onClick={() => removeDraft(target)}>删除</Button>
                  </div>}
                  {open && <div className="space-y-2 border-y border-default bg-surface px-3 py-2 font-sans">
                    <Textarea disabled={readOnly} aria-label={`${file.path} 第 ${target.line} 行的评论`} value={text} maxLength={2000} autoFocus onChange={event => setText(event.target.value)} placeholder="写下这一行要怎么改"/>
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
                      <Button size="sm" variant="primary" disabled={readOnly || !text.trim()} onClick={addComment}>添加评论</Button>
                    </div>
                  </div>}
                </Fragment>;
              })}
            </Fragment>)}
          </div>}
      </details></div>; })}
    </Main>
    </div>
    {drafts.length > 0 && <footer className="sticky bottom-0 border-t border-default bg-surface">
      <div className="mx-auto flex w-full max-w-4xl items-center gap-3 px-3 py-2 sm:px-5">
        <p className="min-w-0 flex-1 text-caption text-secondary">{drafts.length} 条评论待提交 · {shared ? '提交后在飞书话题里发确认卡，有权限的人确认后才交给 Agent' : '提交后作为新一轮请求发回当前任务'}</p>
        {readOnly ? <p className="text-caption text-subtle">任务只读，审阅草稿已保留。</p> : <Button variant="primary" loading={submit.isPending} disabled={drafts.length > 20} onClick={() => submit.mutate([...drafts])}>提交评论</Button>}
      </div>
    </footer>}
  </div>;
}
