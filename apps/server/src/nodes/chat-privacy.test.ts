import { describe, expect, it } from 'vitest';
import { permissionScope, shownDirectory, shownText } from './chat-privacy.js';

const task = (chatType: string) => ({ place: { appId: 'a', chatId: 'c', chatType, scopeId: 's', messageId: 'm' }, cwd: '/home/dev/code/app', directories: ['/home/dev/code'] });
const wait = (operation: { cwd?: string; resource?: string }, approvable = true) => ({ kind: 'permission' as const, id: 'p', title: '', operation: { source: 'acp_tool_call' as const, ...operation }, approvable });

describe('群里不显示完整路径', () => {
  it('目录只留最后一级，文字里已知目录按最长的替换；私聊原样显示', () => {
    expect(shownDirectory('/home/dev/code/app', task('group'))).toBe('app');
    expect(shownDirectory('/home/dev/code/app', task('p2p'))).toBe('/home/dev/code/app');
    expect(shownText('见 /home/dev/code/app/a.ts 和 /home/dev/code/b.ts', task('group'))).toBe('见 …/app/a.ts 和 …/code/b.ts');
    expect(shownText('见 /home/dev/code/app/a.ts', task('p2p'))).toBe('见 /home/dev/code/app/a.ts');
  });

  it('审批涉及已知目录之外的路径时不显示完整路径，群里也不能批准', () => {
    expect(permissionScope(wait({ cwd: '/home/dev/code/app', resource: '/home/dev/code/app/a.ts' }), task('group'))).toEqual({ cwd: '…/app', resource: '…/app/a.ts', outside: false, approvable: true });
    // 用 .. 跳出去、只有前缀相同的目录都算目录之外。
    for (const resource of ['/etc/hosts', '/home/dev/code/../secret', '/home/dev/code-other/a.ts']) expect(permissionScope(wait({ resource }), task('group'))).toMatchObject({ outside: true, approvable: false });
    expect(permissionScope(wait({ resource: '/etc/hosts' }), task('p2p'))).toMatchObject({ resource: '/etc/hosts', approvable: true });
    expect(permissionScope(wait({}, false), task('p2p')).approvable).toBe(false);
  });
});
