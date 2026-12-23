import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../api';
import { GroupRoleProfile } from '../lark/groups/sections/GroupRoleProfile';
import { RoleBoundaryBadge } from '../sessions/RoleBoundaryBadge';
import { RoleProfiles } from './RoleProfiles';

const profile = { id: 'readonly', name: '只读', tools: { read: true, edit: false, execute: true, network: false, subagent: false }, commands: ['git log'], writableDirs: [], namedTools: [], revision: 3, updatedAt: '2026-12-22T00:00:00.000Z', usage: { bots: [{ appId: 'cli_a', name: '值班助手' }], groups: [] } };
const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const show = (node: ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const user = userEvent.setup({ delay: null });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('RoleProfiles', () => {
  it('creates a profile with everything but reading denied, and edits with the revision it was opened at', async () => {
    const bodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return respond(200, { profiles: [profile], groups: [] });
      bodies.push(JSON.parse(String(init.body)));
      return respond(200, { profile });
    }));
    show(<RoleProfiles/>);
    const list = await screen.findByRole('list', { name: '权限档案' });
    expect(list.textContent).toContain('只允许：读文件和搜索；执行 git log');
    expect(list.textContent).toContain('正在使用：机器人 值班助手');
    expect((screen.getByRole('button', { name: '删除 只读' }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: '新建档案' }));
    let form = within(screen.getByRole('form', { name: '新建权限档案' }));
    await user.type(form.getByLabelText('档案名称'), '发布');
    await user.type(form.getByLabelText('档案编号'), 'release');
    await user.click(form.getByLabelText('执行命令'));
    await user.type(form.getByLabelText('允许的命令'), 'git log\n\n  git status ');
    await user.click(form.getByRole('button', { name: '保存档案' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ expectedRevision: 0, profile: { id: 'release', name: '发布', tools: { read: true, edit: false, execute: true, network: false, subagent: false }, commands: ['git log', 'git status'], writableDirs: [], namedTools: [] } });

    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    await user.click(screen.getByRole('button', { name: '编辑 只读' }));
    form = within(screen.getByRole('form', { name: '编辑 只读' }));
    expect((form.getByLabelText('档案编号') as HTMLInputElement).disabled).toBe(true);
    await user.click(form.getByRole('button', { name: '保存档案' }));
    await waitFor(() => expect(bodies[1]?.expectedRevision).toBe(3));
  });

  it('keeps the form open with the reason when a save is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? respond(409, { error: { code: 'ROLE_PROFILE_CHANGED', message: '这份权限档案已被别人改过，请刷新后再改。' } })
      : respond(200, { profiles: [profile], groups: [] })));
    show(<RoleProfiles/>);
    await user.click(await screen.findByRole('button', { name: '编辑 只读' }));
    await user.click(screen.getByRole('button', { name: '保存档案' }));
    expect(await screen.findByText('这份权限档案已被别人改过，请刷新后再改。')).toBeTruthy();
    expect(screen.getByRole('form', { name: '编辑 只读' })).toBeTruthy();
  });

  it('deletes the version on screen, and reloads with the reason when it was changed meanwhile', async () => {
    let revision = 3; const deleted: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return respond(200, { profiles: [{ ...profile, revision, usage: { bots: [], groups: [] } }], groups: [] });
      deleted.push(url); if (deleted.length > 1) return respond(200, { removed: 'readonly' });
      revision = 4; return respond(409, { error: { code: 'ROLE_PROFILE_CHANGED', message: '这份权限档案已被别人改过，没有删除。请刷新后再决定。' } });
    }));
    show(<RoleProfiles/>);
    await user.click(await screen.findByRole('button', { name: '删除 只读' }));
    expect(await screen.findByText('这份权限档案已被别人改过，没有删除。请刷新后再决定。')).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: '删除 只读' }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: '删除 只读' }));
    await waitFor(() => expect(deleted).toEqual(['/api/role-profiles/readonly?expectedRevision=3', '/api/role-profiles/readonly?expectedRevision=4']));
  });

  it('explains that only the installation owner can manage profiles', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(403, { error: { code: 'ROLE_PROFILES_OWNER_REQUIRED', message: 'no' } })));
    show(<RoleProfiles/>);
    expect(await screen.findByText('安装管理员登录后才能查看和修改权限档案。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新建档案' })).toBeNull();
  });
});

describe('GroupRoleProfile', () => {
  it('binds and unbinds the group immediately', async () => {
    let groups: any[] = [];
    const puts: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const { profileId, expectedProfileId } = JSON.parse(String(init.body));
        puts.push([url, profileId, expectedProfileId]);
        groups = profileId ? [{ appId: 'cli_a', chatId: 'oc_1', profileId }] : [];
        return respond(200, { groups });
      }
      return respond(200, { profiles: [profile], groups });
    }));
    show(<GroupRoleProfile appId="cli_a" chatId="oc_1" botProfileId="readonly"/>);
    const select = await screen.findByLabelText<HTMLSelectElement>('本群的权限档案');
    expect(screen.getByText(/和机器人的档案「只读」同时生效，只能收紧、不能放宽/)).toBeTruthy();
    await user.selectOptions(select, 'readonly');
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('本群的权限档案').value).toBe('readonly'));
    await waitFor(() => expect(select.disabled).toBe(false));
    await user.selectOptions(select, '');
    await waitFor(() => expect(puts).toEqual([['/api/role-profiles/groups/cli_a/oc_1', 'readonly', null], ['/api/role-profiles/groups/cli_a/oc_1', null, 'readonly']]));
  });
});

describe('RoleBoundaryBadge', () => {
  const session = { id: 'ses_1', source: 'lark', state: 'running' } as Session;
  it.each([['prompt', '仅提示词约束'], ['strict', '受职责边界约束']])('marks a session in %s mode', async (mode, text) => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(200, { ...session, roleBoundary: { profiles: ['只读'], categories: ['发布'], mode } })));
    show(<RoleBoundaryBadge session={session}/>);
    expect((await screen.findByText(text)).parentElement!.title).toContain('权限档案「只读」；需确认的操作：发布');
  });
  it('shows nothing for a session without a boundary', async () => {
    const fetcher = vi.fn(async () => respond(200, session));
    vi.stubGlobal('fetch', fetcher);
    const { container } = show(<RoleBoundaryBadge session={session}/>);
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
