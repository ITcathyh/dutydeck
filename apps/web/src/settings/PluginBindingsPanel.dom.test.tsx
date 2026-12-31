import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PluginBindingsPanel } from './PluginBindingsPanel';
import { pluginBindingsApi } from '../api';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
it('edits typed settings and secret references in the same binding payload exposed by settings CLI', async()=>{
  vi.spyOn(pluginBindingsApi,'list').mockResolvedValue({bindings:[],diagnostics:[],packages:[{name:'sample',scope:'global',apiVersion:1,requiredSkills:['sample/answer'],legacyGlobal:[],configSchema:{count:{type:'integer',description:'Count',default:2},token:{type:'secret',description:'Token',required:true},mode:{type:'string',description:'Mode',enum:['brief','full']}}}]});
  const save=vi.spyOn(pluginBindingsApi,'save').mockImplementation(async input=>({binding:{...input,id:'binding',revision:1}}));
  const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
  fireEvent.change(await screen.findByLabelText('插件'),{target:{value:'sample'}});
  fireEvent.change(screen.getByLabelText('绑定目标'),{target:{value:'group'}});
  fireEvent.change(screen.getByLabelText('Bot App ID'),{target:{value:'bot'}});fireEvent.change(screen.getByLabelText('群 ID'),{target:{value:'group'}});
  fireEvent.change(screen.getByLabelText('count'),{target:{value:'3'}});fireEvent.change(screen.getByLabelText('mode'),{target:{value:'brief'}});
  fireEvent.change(screen.getByLabelText('token'),{target:{value:'plugin.sample.group-a'}});
  fireEvent.click(screen.getByRole('button',{name:'保存绑定'}));
  await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({plugin:'sample',botAppId:'bot',chatId:'group',config:{count:3,mode:'brief'},secrets:{token:'plugin.sample.group-a'},expectedRevision:0})));
});

it.each(['true', 'false'])('preserves typed payload conversion for boolean %s and server validation errors', async value=>{
  vi.spyOn(pluginBindingsApi,'list').mockResolvedValue({bindings:[],diagnostics:[],packages:[{name:'sample',scope:'global',apiVersion:1,requiredSkills:[],legacyGlobal:[],configSchema:{count:{type:'integer',description:'Count'},ratio:{type:'number',description:'Ratio'},active:{type:'boolean',description:'Active'},names:{type:'string_list',description:'Names'},note:{type:'string',description:'Note'},token:{type:'secret',description:'Token'}}}]});
  const save=vi.spyOn(pluginBindingsApi,'save').mockRejectedValue(new Error('Invalid configuration count'));
  const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
  fireEvent.change(await screen.findByLabelText('插件'),{target:{value:'sample'}});
  fireEvent.change(screen.getByLabelText('Bot App ID'),{target:{value:'bot'}});
  fireEvent.change(screen.getByLabelText('count'),{target:{value:'invalid'}});
  fireEvent.change(screen.getByLabelText('ratio'),{target:{value:'2.5'}});
  fireEvent.change(screen.getByLabelText('active'),{target:{value}});
  fireEvent.change(screen.getByLabelText('names'),{target:{value:' alpha, , beta , alpha,'}});
  fireEvent.change(screen.getByLabelText('note'),{target:{value:'text'}});
  fireEvent.change(screen.getByLabelText('token'),{target:{value:'plugin.sample.token'}});
  fireEvent.click(screen.getByRole('button',{name:'保存绑定'}));
  await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({config:{count:NaN,ratio:2.5,active:value==='true',names:['alpha','beta','alpha'],note:'text'},secrets:{token:'plugin.sample.token'}})));
  expect(await screen.findByText('Invalid configuration count')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('count'),{target:{value:'4'}});
  expect(screen.getByText('Invalid configuration count')).toBeTruthy();
  expect(screen.getByRole('button',{name:'保存绑定'}).hasAttribute('disabled')).toBe(false);
});

it('deletes cleared non-string values and secret references while saving an empty string', async()=>{
  vi.spyOn(pluginBindingsApi,'list').mockResolvedValue({bindings:[{id:'binding',plugin:'sample',botAppId:'bot',enabled:true,revision:2,skills:[],config:{count:3,ratio:2.5,active:true,names:['alpha'],note:'text'},secrets:{token:'plugin.sample.token'}}],diagnostics:[],packages:[{name:'sample',scope:'global',apiVersion:1,requiredSkills:[],legacyGlobal:[],configSchema:{count:{type:'integer',description:'Count'},ratio:{type:'number',description:'Ratio'},active:{type:'boolean',description:'Active'},names:{type:'string_list',description:'Names'},note:{type:'string',description:'Note'},token:{type:'secret',description:'Token'}}}]});
  const save=vi.spyOn(pluginBindingsApi,'save').mockImplementation(async input=>({binding:{...input,id:'binding',revision:3}}));
  const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:'sample · bot · r2'}));
  for(const name of ['count','ratio','active','names','note','token']) fireEvent.change(screen.getByLabelText(name),{target:{value:''}});
  fireEvent.click(screen.getByRole('button',{name:'保存绑定'}));
  await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({config:{note:''},secrets:{},expectedRevision:2})));
});

it('renders declarative Web slot elements as a bounded preview', async()=>{
  vi.spyOn(pluginBindingsApi,'list').mockResolvedValue({bindings:[],diagnostics:[],packages:[{name:'sample',scope:'global',apiVersion:1,requiredSkills:[],legacyGlobal:[],configSchema:{},slots:[{id:'overview',slot:'task_panel',title:'任务概览',description:'插件提供的只读信息',elements:[{kind:'text',label:'说明',text:'已连接'},{kind:'status',label:'状态',tone:'accent',value:'正常'},{kind:'table',columns:['键','值'],rows:[['版本','1.0']]},{kind:'action',label:'打开详情',target:{kind:'command',command:'details'}}]}]}]});
  const client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
  expect(await screen.findByText('任务概览')).toBeTruthy();
  expect(screen.getByText('已连接')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('正常');
  expect(screen.getByRole('columnheader',{name:'键'})).toBeTruthy();
  const action=screen.getByRole('button',{name:'打开详情'});
  expect(action.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/命令：details · 受限预览/)).toBeTruthy();
});

function mountBindings() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
}

it('keeps decimal points and list separators while typing and parses on save', async () => {
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: {
    ratio: { type: 'number', description: 'Ratio', default: 1 }, paths: { type: 'string_list', description: 'Paths' }
  } }] });
  const save = vi.spyOn(pluginBindingsApi, 'save').mockImplementation(async input => ({ binding: { ...input, id: 'binding', revision: 1 } }));
  mountBindings();
  const user = userEvent.setup({ delay: null });
  await user.selectOptions(await screen.findByLabelText('插件'), 'sample');
  await user.type(screen.getByLabelText('Bot App ID'), 'bot');
  const ratio = screen.getByLabelText('ratio') as HTMLInputElement;
  await user.clear(ratio);
  await user.type(ratio, '2.5');
  expect(ratio.value).toBe('2.5');
  await user.type(screen.getByLabelText('paths'), 'alpha, beta');
  await user.type(screen.getByLabelText('额外必需技能'), 'sample/one,sample/two');
  await user.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ config: { ratio: 2.5, paths: ['alpha', 'beta'] }, skills: ['sample/one', 'sample/two'] })));
});

it('parses an offline save using the submitted plugin even after switching plugins', async () => {
  const base = { scope: 'global' as const, apiVersion: 1, requiredSkills: [], legacyGlobal: [] };
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [
    { ...base, name: 'first', configSchema: { ratio: { type: 'number', description: 'Ratio' }, paths: { type: 'string_list', description: 'Paths' } } },
    { ...base, name: 'second', configSchema: {} }
  ] });
  const save = vi.spyOn(pluginBindingsApi, 'save').mockImplementation(async input => ({ binding: { ...input, id: 'binding', revision: 1 } }));
  mountBindings();
  const plugin = await screen.findByLabelText('插件') as HTMLSelectElement;
  fireEvent.change(plugin, { target: { value: 'first' } });
  fireEvent.change(screen.getByLabelText('Bot App ID'), { target: { value: 'bot' } });
  fireEvent.change(screen.getByLabelText('ratio'), { target: { value: '2.5' } });
  fireEvent.change(screen.getByLabelText('paths'), { target: { value: 'alpha, beta' } });
  const submit = screen.getByRole('button', { name: '保存绑定' }) as HTMLButtonElement;
  onlineManager.setOnline(false);
  try {
    fireEvent.click(submit);
    await waitFor(() => expect(submit.disabled).toBe(true));
    fireEvent.change(plugin, { target: { value: 'second' } });
    expect(save).not.toHaveBeenCalled();
  } finally { onlineManager.setOnline(true); }
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ plugin: 'first', config: { ratio: 2.5, paths: ['alpha', 'beta'] } }));
  expect(plugin.value).toBe('second');
});

it('keeps edits typed during save and uses the returned revision for the next save', async () => {
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: { note: { type: 'string', description: 'Note' } } }] });
  let finish!: (value: any) => void;
  let first: any;
  const save = vi.spyOn(pluginBindingsApi, 'save').mockImplementation(input => {
    if (save.mock.calls.length === 1) {
      first = structuredClone(input);
      return new Promise(done => { finish = done; });
    }
    return Promise.resolve({ binding: { ...input, id: 'binding', revision: 2 } });
  });
  mountBindings();
  fireEvent.change(await screen.findByLabelText('插件'), { target: { value: 'sample' } });
  fireEvent.change(screen.getByLabelText('Bot App ID'), { target: { value: 'bot-a' } });
  fireEvent.change(screen.getByLabelText('note'), { target: { value: 'submitted' } });
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  fireEvent.change(screen.getByLabelText('note'), { target: { value: 'new unsaved text' } });
  finish({ binding: { ...first, id: 'binding', revision: 1 } });
  await waitFor(() => expect((screen.getByRole('button', { name: '保存绑定' }) as HTMLButtonElement).disabled).toBe(false));
  expect((screen.getByLabelText('note') as HTMLInputElement).value).toBe('new unsaved text');
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0]).toMatchObject({ expectedRevision: 1, config: { note: 'new unsaved text' } });
});

it('does not switch back to a completed binding after another binding was opened', async () => {
  const a = { id: 'a', plugin: 'sample', botAppId: 'bot-a', enabled: true, revision: 1, skills: [], config: { note: 'A' }, secrets: {} };
  const b = { ...a, id: 'b', botAppId: 'bot-b', config: { note: 'B' } };
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [a, b], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: { note: { type: 'string', description: 'Note' } } }] });
  let finish!: (value: any) => void;
  vi.spyOn(pluginBindingsApi, 'save').mockImplementation(() => new Promise(done => { finish = done; }));
  mountBindings();
  fireEvent.click(await screen.findByRole('button', { name: 'sample · bot-a · r1' }));
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'sample · bot-b · r1' }));
  fireEvent.change(screen.getByLabelText('note'), { target: { value: 'B edited' } });
  finish({ binding: { ...a, revision: 2 } });
  await waitFor(() => expect((screen.getByRole('button', { name: '保存绑定' }) as HTMLButtonElement).disabled).toBe(false));
  expect((screen.getByLabelText('Bot App ID') as HTMLInputElement).value).toBe('bot-b');
  expect((screen.getByLabelText('note') as HTMLInputElement).value).toBe('B edited');
});

it('installs the returned revision when the submitted draft is unchanged', async () => {
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: {} }] });
  const save = vi.spyOn(pluginBindingsApi, 'save').mockImplementation(async input => ({ binding: { ...input, id: 'binding', revision: 2 } }));
  mountBindings();
  fireEvent.change(await screen.findByLabelText('插件'), { target: { value: 'sample' } });
  fireEvent.change(screen.getByLabelText('Bot App ID'), { target: { value: 'bot-a' } });
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect((screen.getByRole('button', { name: '保存绑定' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0].expectedRevision).toBe(2);
});

it('presets the machine owner scope per operation and keeps high-risk operations closed by default', async () => {
  const operations = { read: { label: '读取', kind: 'read' as const }, create: { label: '新增', kind: 'write' as const }, delete: { label: '删除', kind: 'restricted' as const } };
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: {}, credentialProviders: { docs: { displayName: '文档系统', description: '示例', operations }, plain: { displayName: '旧系统', description: '示例' } } }] });
  const save = vi.spyOn(pluginBindingsApi, 'save').mockImplementation(async input => ({ binding: { ...input, id: 'binding', revision: 1 } }));
  mountBindings();
  fireEvent.change(await screen.findByLabelText('插件'), { target: { value: 'sample' } });
  fireEvent.change(screen.getByLabelText('Bot App ID'), { target: { value: 'bot' } });
  expect(screen.queryByText(/旧系统：/)).toBeNull();
  fireEvent.click(screen.getByLabelText(/按操作指定身份/));
  expect((screen.getByLabelText('读取用谁的身份') as HTMLSelectElement).value).toBe('bot');
  expect((screen.getByLabelText('删除用谁的身份') as HTMLSelectElement).value).toBe('');
  expect(screen.queryByLabelText('可代写的资源')).toBeNull();
  fireEvent.change(screen.getByLabelText('新增用谁的身份'), { target: { value: 'owner' } });
  expect(screen.getByText(/不会再逐次确认/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('机器主人的 open_id'), { target: { value: 'ou_owner' } });
  fireEvent.change(screen.getByLabelText('可代写的资源'), { target: { value: 'tbl_a, ' } });
  expect((screen.getByLabelText('可代写的资源') as HTMLInputElement).value).toBe('tbl_a, ');
  fireEvent.change(screen.getByLabelText('可代写的资源'), { target: { value: 'tbl_a, tbl_b' } });
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  const owner = { enabled: true, openId: 'ou_owner', resources: ['tbl_a', 'tbl_b'], allowAutomated: false };
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ credentials: { docs: { operations: { read: 'bot', create: 'owner' }, owner } } })));
  // 停用只改开关，范围保留。
  fireEvent.click(await screen.findByLabelText('启用机器主人代写')); fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 1, credentials: { docs: { operations: { read: 'bot', create: 'owner' }, owner: { ...owner, enabled: false } } } })));
  // 不再用机器主人的身份时，范围一并去掉。
  fireEvent.change(screen.getByLabelText('新增用谁的身份'), { target: { value: '' } });
  expect(screen.queryByLabelText('可代写的资源')).toBeNull();
});

it('按绑定和工具授权内群真人与白名单机器人，列明覆盖范围、资源和操作，可立即撤销', async () => {
  const binding = { id: 'default', plugin: 'sample', botAppId: 'cli_bot', revision: 1, enabled: true, config: {}, secrets: {}, skills: [] };
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({
    bindings: [binding, { ...binding, id: 'group', chatId: 'oc_one' }, { ...binding, id: 'off', chatId: 'oc_off', enabled: false }],
    diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, configSchema: {}, requiredSkills: [], legacyGlobal: [],
      tools: [{ id: 'sample/get', effect: 'read' }, { id: 'sample/close', effect: 'write' }] }]
  });
  const grant = { id: 'new', actor: { kind: 'lark_group_members' as const, appId: 'cli_bot' }, bindingId: 'default', toolId: 'sample/get',
    resources: ['T1'], effects: ['read' as const], operations: ['invoke' as const], enabled: true };
  const list = vi.spyOn(pluginBindingsApi, 'toolGrants').mockResolvedValue([{ ...grant, actor: { ...grant.actor, appId: 'cli_other' } }]);
  const save = vi.spyOn(pluginBindingsApi, 'grantTool').mockImplementation(async input => { list.mockResolvedValue([input]); return input; });
  const revoke = vi.spyOn(pluginBindingsApi, 'revokeTool').mockImplementation(async () => {
    const revoked = { ...grant, enabled: false };
    list.mockResolvedValue([revoked]); return revoked;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PluginBindingsPanel/></QueryClientProvider>);
  const scope = await screen.findByLabelText('授权绑定');
  expect(scope.textContent).toContain('cli_bot');
  expect(scope.textContent).toContain('oc_one');
  expect(scope.textContent).not.toContain('oc_off');
  expect(await screen.findByText(/cli_other.*未匹配绑定/)).toBeTruthy();
  fireEvent.change(scope, { target: { value: 'default' } });
  expect(screen.getByText(/所有使用默认绑定的内部群/)).toBeTruthy();
  expect(screen.getByText(/停用该群的插件绑定/)).toBeTruthy();
  expect(screen.getByText(/重启.*重投原消息.*原发起人/)).toBeTruthy();
  expect(screen.getByText(/真人.*allowedBots.*同伴/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('授权工具'), { target: { value: 'sample/get' } });
  fireEvent.change(screen.getByLabelText('授权资源'), { target: { value: 'T1' } });
  fireEvent.click(screen.getByRole('button', { name: '授权给群成员' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ ...grant, id: expect.any(String) }));
  expect(await screen.findByText(/sample\/get.*只读.*调用.*T1/)).toBeTruthy();
  expect(screen.getByText(/阻止后续调用.*已提交的写入仍可能完成/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '撤销授权' }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith(save.mock.calls[0]![0].id));
  expect(await screen.findByText(/已撤销/)).toBeTruthy();
  fireEvent.change(scope, { target: { value: 'group' } });
  fireEvent.change(screen.getByLabelText('授权工具'), { target: { value: 'sample/close' } });
  fireEvent.change(screen.getByLabelText('授权操作'), { target: { value: 'reconcile' } });
  fireEvent.change(screen.getByLabelText('授权资源'), { target: { value: 'T2' } });
  fireEvent.click(screen.getByRole('button', { name: '授权给群成员' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith({ ...grant, id: expect.any(String), bindingId: 'group', toolId: 'sample/close',
    resources: ['T2'], effects: ['write'], operations: ['reconcile'] }));
  expect(await screen.findByText(/cli_bot.*oc_one.*真人.*白名单机器人/)).toBeTruthy();
});

it('groups installed plugin metadata, filters attention states, and shows CLI-only installation guidance', async () => {
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({
    bindings: [],
    diagnostics: [{ plugin: 'broken', message: '服务启动失败' }],
    packages: [
      { name: 'ready', source: 'npm:ready@1.2.0', scope: 'global', version: '1.2.0', apiVersion: 2, requiredSkills: ['ready/answer'], legacyGlobal: [], configSchema: {}, permissions: { effects: ['read'], network: ['api.example'], filesystem: [], secrets: ['TOKEN'] }, credentialProviders: { docs: { displayName: '文档系统', description: '读取文档' } }, service: { mode: 'auto', status: { status: 'running' } } },
      { name: 'broken', source: { kind: 'git', spec: 'https://example.invalid/plugin.git' }, scope: 'global', version: '0.1.0', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: {}, service: { mode: 'manual', status: { status: 'failed' } } }
    ]
  });
  mountBindings();
  expect(await screen.findByText('npm:ready@1.2.0')).toBeTruthy();
  expect(screen.getAllByText('来源').length).toBe(2);
  expect(screen.getAllByText('版本 / API').length).toBe(2);
  expect(screen.getAllByText('凭据').length).toBe(2);
  expect(screen.getAllByText('技能').length).toBe(2);
  expect(screen.getAllByText('服务状态').length).toBe(2);
  expect(screen.getByText('仅支持 CLI 安装，安装后回此处绑定。')).toBeTruthy();
  expect(screen.getByText('dutydeck plugin install ./my-plugin --yes')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('插件状态筛选'), { target: { value: 'attention' } });
  expect(screen.queryByText('npm:ready@1.2.0')).toBeNull();
  expect(screen.getByText(/example\.invalid\/plugin\.git/)).toBeTruthy();
});

it('shows a visible confirmation after a binding save succeeds', async () => {
  vi.spyOn(pluginBindingsApi, 'list').mockResolvedValue({ bindings: [], diagnostics: [], packages: [{ name: 'sample', scope: 'global', apiVersion: 1, requiredSkills: [], legacyGlobal: [], configSchema: {} }] });
  vi.spyOn(pluginBindingsApi, 'save').mockImplementation(async input => ({ binding: { ...input, id: 'binding', revision: 1 } }));
  mountBindings();
  fireEvent.change(await screen.findByLabelText('插件'), { target: { value: 'sample' } });
  fireEvent.change(screen.getByLabelText('Bot App ID'), { target: { value: 'bot' } });
  fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
  expect(await screen.findByText('绑定已保存，下一次工具调用会按当前配置重新核对。')).toBeTruthy();
});
