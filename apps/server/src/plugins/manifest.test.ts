import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isHostApiCompatible, loadPluginDirectory, parseCommandMarkdown, PluginValidationError, satisfiesVersionRange, strictPluginIssues } from './manifest.js';
import { directPack, providerPack, writePlugin } from './scenario-fixtures.test-helpers.js';

const examplePlugin = resolve(import.meta.dirname, '../../../../examples/plugins/hello');

const issuesOf = async (root: string) => {
  try { await loadPluginDirectory(root); }
  catch (error) { if (error instanceof PluginValidationError) return error.issues; throw error; }
  throw new Error('expected validation to fail');
};

describe('loadPluginDirectory', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'dutydeck-plugin-manifest-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each(['plugins/codebase', 'plugins/github', 'examples/plugins/fake-ticket', 'examples/plugins/private-export'])('passes strict inspection for %s', async path => {
    const plugin = await loadPluginDirectory(resolve(import.meta.dirname, '../../../..', path));
    expect(await strictPluginIssues(plugin)).toEqual([]);
  });

  it('loads the hello example with one command, one trigger and one hook', async () => {
    const plugin = await loadPluginDirectory(examplePlugin);
    expect(plugin.manifest.name).toBe('hello');
    expect(plugin.commands).toEqual([expect.objectContaining({ name: 'greet', argumentHint: '<名字>' })]);
    expect([...plugin.triggers.keys()]).toEqual(['ping']);
    expect(plugin.capabilities).toEqual(['hooks:task.received']);
  });

  it('a declarative plugin needs no trusted capabilities; agents do', async () => {
    await writePlugin(root, {
      '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'docs' }),
      'commands/summary.md': '---\ndescription: "总结"\n---\n总结 $ARGUMENTS',
      'skills/lint/SKILL.md': '---\nname: lint\ndescription: lint\n---\nbody'
    });
    const plugin = await loadPluginDirectory(root);
    expect(plugin.capabilities).toEqual([]);
    expect(plugin.commands).toEqual([{ name: 'summary', description: '总结', template: '总结 $ARGUMENTS' }]);
    expect(plugin.skillsDir).toBe(join(root, 'skills'));

    await writePlugin(root, { 'agents/reviewer.json': JSON.stringify({ id: 'reviewer', name: 'Reviewer', command: 'reviewer-agent' }) });
    const withAgent = await loadPluginDirectory(root);
    expect(withAgent.agents.map(agent => agent.id)).toEqual(['reviewer']);
    expect(withAgent.capabilities).toEqual(['agents']);
  });

  it('loads query frontmatter and rejects mixed prompt/query, missing arguments and reserved names', async () => {
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'tickets' }), 'commands/ticket.md': '---\nquery: get\nargument: ticket\n---\n' });
    expect((await loadPluginDirectory(root)).commands[0]).toMatchObject({ name: 'ticket', template: '', query: { tool: 'get', argument: 'ticket' } });
    await writePlugin(root, { 'commands/ticket.md': '---\nquery: get\nargument: ticket\n---\nrun prompt' });
    await expect(loadPluginDirectory(root)).rejects.toThrow('空正文');
    await writePlugin(root, { 'commands/ticket.md': '---\nquery: get\n---\n' });
    await expect(loadPluginDirectory(root)).rejects.toThrow('argument');
    await writePlugin(root, { 'commands/help.md': '---\nquery: get\nargument: ticket\n---\n' });
    expect(await issuesOf(root)).toContainEqual(expect.objectContaining({ file: 'commands/help.md', message: expect.stringContaining('内置命令') }));
  });

  it('reports the file and field of every problem at once', async () => {
    await writePlugin(root, {
      '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'bad', agents: 'missing-agents' }),
      'commands/help.md': '内置命令重名',
      'commands/Bad.md': 'x',
      'commands/empty.md': '---\ndescription: x\n---\n',
      'triggers/ping.json': JSON.stringify({ auth: { type: 'token' }, target: { botAppId: '{{config.bot}}', chatId: 'oc' }, prompt: 'x' }),
      'triggers/broken.json': '{',
      'triggers/tpl.json': JSON.stringify({ auth: { type: 'token' }, target: { botAppId: 'cli', chatId: 'oc' }, workTemplate: { session: '{{config.tpl_session}}', id: 't', version: '{{config.tpl_version}}', goal: 'g' } }),
      'triggers/both.json': JSON.stringify({ auth: { type: 'token' }, target: { botAppId: 'cli', chatId: 'oc' }, prompt: 'x', workTemplate: { session: 's', id: 't', version: 1, goal: 'g' } }),
      'hooks/hooks.json': JSON.stringify({ 'task.received': [{ command: 'x' }] })
    });
    const issues = await issuesOf(root);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: '.dutydeck-plugin/plugin.json', field: 'agents' }),
      expect.objectContaining({ file: 'commands/help.md', message: expect.stringContaining('内置命令') }),
      expect.objectContaining({ file: 'commands/Bad.md' }),
      expect.objectContaining({ file: 'commands/empty.md' }),
      expect.objectContaining({ file: 'triggers/ping.json', field: 'target.botAppId' }),
      expect.objectContaining({ file: 'triggers/broken.json', message: expect.stringContaining('JSON') }),
      expect.objectContaining({ file: 'triggers/tpl.json', field: 'workTemplate.session' }),
      expect.objectContaining({ file: 'triggers/tpl.json', field: 'workTemplate.version' }),
      expect.objectContaining({ file: 'triggers/both.json', message: expect.stringContaining('workTemplate') }),
      expect.objectContaining({ file: 'hooks/hooks.json', field: 'task.received.0.timeout' })
    ]));
  });

  it('rejects a bad manifest with the manifest path in the message', async () => {
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'Bad Name' }) });
    await expect(loadPluginDirectory(root)).rejects.toThrow(/\.dutydeck-plugin\/plugin\.json name/);
    await rm(join(root, '.dutydeck-plugin'), { recursive: true });
    await expect(loadPluginDirectory(root)).rejects.toThrow(/plugin\.json.*读取失败/);
  });

  it('refuses component paths that resolve outside the plugin', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'dutydeck-plugin-outside-'));
    try {
      await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'escape' }) });
      await symlink(outside, join(root, 'commands'));
      expect(await issuesOf(root)).toEqual([expect.objectContaining({ field: 'commands', message: expect.stringContaining('之外') })]);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it('marks hooks and providers as capabilities that need trust', async () => {
    await writePlugin(root, {
      '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'ci', providers: 'index.mjs' }),
      'index.mjs': 'export default () => {}',
      'hooks/hooks.json': JSON.stringify({ notify: [{ command: 'true', timeout: 1000 }], 'permission.request': [{ command: 'true', timeout: 1000 }] })
    });
    expect((await loadPluginDirectory(root)).capabilities).toEqual(['hooks:permission.request', 'hooks:notify', 'providers']);
  });

  it('validates declared external credentials and asks for trust', async () => {
    const declaration = { displayName: '文档系统', description: '读写文档', identity: 'requester', env: ['DOCS_TOKEN'] };
    const bindingConfig = { mode: { type: 'string', description: '身份', enum: ['bot', 'requester'] }, other: { type: 'string', description: '别的', enum: ['bot', 'owner'] } };
    const check = async (credentialProviders: unknown, providers: string | undefined = 'index.mjs') => {
      await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'docs', ...(providers ? { providers } : {}), bindingConfig, credentialProviders }), 'index.mjs': 'export default () => {}' });
      return loadPluginDirectory(root);
    };
    expect((await check({ docs: { ...declaration, identityConfig: 'mode' } })).capabilities).toEqual(['providers', 'credentials']);
    for (const env of ['PATH', 'NODE_OPTIONS', 'BASH_ENV', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'DUTYDECK_TOKEN', 'dutydeck_relay_token', 'A B']) await expect(check({ docs: { ...declaration, env: [env] } }), env).rejects.toThrow(PluginValidationError);
    for (const bad of [{ docs: { ...declaration, identity: 'owner' } }, { docs: { ...declaration, env: [] } }, { docs: { ...declaration, identityConfig: 'missing' } }, { docs: { ...declaration, identityConfig: 'other' } },
      { docs: { ...declaration, displayName: '[点这里](https://x.example)' } }, { docs: { ...declaration, description: '一行\n又一行' } }, { 'Bad Id': declaration }]) await expect(check(bad), JSON.stringify(bad)).rejects.toThrow(PluginValidationError);
    await expect(check({ docs: declaration }, '')).rejects.toThrow(PluginValidationError);
    // 操作编号和确认规则的类别编号用同一种格式，不合规时说清楚是哪一个、该怎么写。
    const operation = { label: '删除', kind: 'restricted' };
    await check({ docs: { ...declaration, operations: { 'delete-records': operation } } });
    for (const id of ['delete_records', 'Delete', '1delete', '删除', 'a'.repeat(65)]) await expect(check({ docs: { ...declaration, operations: { [id]: operation } } }), id).rejects.toThrow(new RegExp(`credentialProviders\\.docs\\.operations\\.${id}：.*编号只能用小写字母、数字和连字符，以字母开头`));
  });

  it('loads an isolated service entrypoint and marks it as trusted code', async () => {
    await writePlugin(root, {
      '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'service', service: { entry: 'service.mjs', mode: 'auto' } }),
      'service.mjs': 'setInterval(() => {}, 1000);'
    });
    const plugin = await loadPluginDirectory(root);
    expect(plugin.service).toEqual({ spec: { entry: 'service.mjs', mode: 'auto' }, entry: join(root, 'service.mjs') });
    expect(plugin.capabilities).toEqual(['service']);
  });

  it('parses command frontmatter', () => {
    expect(parseCommandMarkdown('---\ndescription: \'说明\'\nargument-hint: <x>\n---\n\nbody\n')).toEqual({ frontmatter: { description: '说明', 'argument-hint': '<x>' }, body: 'body' });
    expect(parseCommandMarkdown('no frontmatter')).toEqual({ frontmatter: {}, body: 'no frontmatter' });
  });
});

describe('plugin host compatibility', () => {
  it('accepts common semver ranges for the current host API and rejects incompatible ones', () => {
    expect(isHostApiCompatible('^1.0.0')).toBe(true);
    expect(isHostApiCompatible('>=1 <2')).toBe(true);
    expect(isHostApiCompatible('^2.0.0')).toBe(false);
    expect(satisfiesVersionRange('1.4.2', '~1.4')).toBe(true);
    expect(satisfiesVersionRange('2.0.0', '^1.0.0')).toBe(false);
  });

  it('bounds a complete zero-major zero-minor caret to one patch without narrowing partial ranges', () => {
    expect(satisfiesVersionRange('0.0.3', '^0.0.3')).toBe(true);
    expect(satisfiesVersionRange('0.0.2', '^0.0.3')).toBe(false);
    expect(satisfiesVersionRange('0.0.4', '^0.0.3')).toBe(false);
    expect(satisfiesVersionRange('0.1.0', '^0.0.3')).toBe(false);
    expect(satisfiesVersionRange('0.0.4', '^0.0.x')).toBe(true);
    expect(satisfiesVersionRange('0.0.4', '^0.0')).toBe(true);
    expect(satisfiesVersionRange('0.1.0', '^0.0')).toBe(false);
    expect(satisfiesVersionRange('0.1.0', '^0')).toBe(true);
    expect(satisfiesVersionRange('0.1.4', '^0.1.3')).toBe(true);
    expect(satisfiesVersionRange('0.2.0', '^0.1.3')).toBe(false);
    expect(satisfiesVersionRange('1.9.0', '^1.2.3')).toBe(true);
    expect(satisfiesVersionRange('2.0.0', '^1.2.3')).toBe(false);
    expect(satisfiesVersionRange('0.0.4', '>=0.0.3 <0.0.4')).toBe(false);
  });
});

describe('loadPluginDirectory scenario packs (static stage)', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'dutydeck-plugin-scenarios-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('loads declarative packs without any capability to trust', async () => {
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'packs' }), 'scenarios/demo.json': JSON.stringify(directPack('demo')) });
    const plugin = await loadPluginDirectory(root);
    expect(plugin.scenarios.map(({ file, pack }) => [file, pack.id])).toEqual([['scenarios/demo.json', 'demo']]);
    expect(plugin.scenarioIssues).toEqual([]);
    expect(plugin.capabilities).toEqual([]);
  });

  it('skips only the broken packs and keeps the rest of the plugin', async () => {
    const { quota: _quota, ...noQuota } = directPack('no-quota');
    await writePlugin(root, {
      '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'packs', scenarios: 'packs' }),
      'commands/hi.md': '你好',
      'packs/demo.json': JSON.stringify(directPack('demo')),
      'packs/no-quota.json': JSON.stringify(noQuota),
      'packs/renamed.json': JSON.stringify(directPack('other')),
      'packs/model.json': JSON.stringify({ ...directPack('model'), mode: 'model', trigger: { senderKinds: ['human'] }, decision: { guidance: '只在被问到时接' }, execution: { instruction: '按规则回答。' }, dedupe: undefined, dedupeWindowHoursParam: undefined, quota: undefined }),
      'packs/broken.json': '{'
    });
    const plugin = await loadPluginDirectory(root);
    expect(plugin.commands.map(command => command.name)).toEqual(['hi']);
    expect(plugin.scenarios.map(({ pack }) => pack.id)).toEqual(['demo', 'model']);
    expect(plugin.scenarioIssues).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'packs/no-quota.json', field: 'quota' }),
      expect.objectContaining({ file: 'packs/renamed.json', field: 'id', message: expect.stringContaining('other.json') }),
      expect.objectContaining({ file: 'packs/broken.json', message: expect.stringContaining('JSON') })
    ]));
  });

  it('a pack that references a provider needs a providers entry in the manifest', async () => {
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'packs' }), 'scenarios/pick.json': JSON.stringify(providerPack('pick')) });
    expect((await loadPluginDirectory(root)).scenarioIssues).toEqual([expect.objectContaining({ field: 'trigger.match.provider', message: expect.stringContaining('providers') })]);
  });

  it('runs phrase examples against the pack regexes in the host worker', async () => {
    const phrases = { maxLength: 20, enable: [{ source: '(开启|打开)测试' }], disable: [{ source: '关闭测试' }], examples: { enable: ['开启测试', '帮我开一下'], disable: ['关闭测试'] } };
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'packs' }), 'scenarios/demo.json': JSON.stringify(directPack('demo', { phrases })) });
    expect((await loadPluginDirectory(root)).scenarioIssues).toEqual([expect.objectContaining({ field: 'phrases.examples.enable.1', message: expect.stringContaining('帮我开一下') })]);
  });

  it('a declared scenarios path that does not exist fails the plugin like other components', async () => {
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify({ name: 'packs', scenarios: 'missing' }) });
    expect(await issuesOf(root)).toEqual([expect.objectContaining({ field: 'scenarios', message: expect.stringContaining('不存在') })]);
  });
});


it('validates optional manual declarations and bounds strict checks without adding them to required resources', async () => {
  const { writeFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'dutydeck-manual-manifest-'));
  try {
    const manifest = { name: 'docs', toolManuals: { read: { guide: { description: 'Optional guide', path: 'guide.md', maxBytes: 64 } } } };
    await writePlugin(root, { '.dutydeck-plugin/plugin.json': JSON.stringify(manifest), 'guide.md': 'guide' });
    const plugin = await loadPluginDirectory(root);
    expect(plugin.manifest.requiredSkills).toBeUndefined(); expect(plugin.manifest.skillResources).toBeUndefined();
    expect(await strictPluginIssues(plugin)).toEqual([]);
    await writeFile(join(root, 'guide.md'), 'x'.repeat(65));
    expect(await strictPluginIssues(plugin)).toEqual([expect.objectContaining({ field: 'toolManuals.read.guide' })]);
    for (const manual of [{ description: 'Bad', path: '../secret', maxBytes: 64 }, { description: 'Bad', path: 'guide.md', maxBytes: 65537 }]) {
      await writeFile(join(root, '.dutydeck-plugin/plugin.json'), JSON.stringify({ ...manifest, toolManuals: { read: { guide: manual } } }));
      await expect(loadPluginDirectory(root)).rejects.toBeInstanceOf(PluginValidationError);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
