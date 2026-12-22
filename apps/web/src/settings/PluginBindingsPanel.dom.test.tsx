import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
