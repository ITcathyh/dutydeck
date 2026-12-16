import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { latestSchemaVersion, migrations } from '../packages/storage/src/migrations.js';
import { missingRelativeImports } from '../apps/server/src/daemon/import-closure.mjs';

const execFileAsync = promisify(execFile);

/** Run after build:packages: no repository source or development export conditions in this probe. */
it('runs structured content through packed ACP/shared modules outside the checkout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-content-pack-'));
  const checkout = process.cwd();
  try {
    // dist comes from build:packages; skipping prepack avoids rebuilding the shared checkout's dist mid-run,
    // so refuse to pack a dist older than its sources instead of silently probing stale output.
    await Promise.all([['shared', '0.1.0'], ['acp-client', '0.1.0'], ['plugin-sdk', '1.0.0']].map(async ([name, version]) => {
      const newest = async (path: string) => Math.max(...await Promise.all((await readdir(path, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && !entry.name.includes('.test.')).map(async entry => (await stat(join(entry.parentPath, entry.name))).mtimeMs)));
      expect(await newest(resolve(checkout, 'packages', name!, 'dist')), `packages/${name}/dist is older than src; run pnpm build:packages`).toBeGreaterThanOrEqual(await newest(resolve(checkout, 'packages', name!, 'src')));
      await execFileAsync('pnpm', ['--config.ignore-scripts=true', '--filter', `@dutydeck/${name}`, 'pack', '--pack-destination', directory], { cwd: checkout });
      const target = join(directory, 'node_modules', '@dutydeck', name!);
      await mkdir(target, { recursive: true });
      await execFileAsync('tar', ['xzf', join(directory, `dutydeck-${name}-${version}.tgz`), '-C', target, '--strip-components=1']);
    }));
    await symlink(resolve(checkout, 'packages/acp-client/node_modules/acpx'), join(directory, 'node_modules/acpx'), 'dir');
    for (const name of ['zod', 'safe-regex2', 'string-width']) {
      await symlink(resolve(checkout, 'packages/shared/node_modules', name), join(directory, 'node_modules', name), 'dir');
    }
    await cp(resolve(checkout, 'tests/fixtures/mock-acp-agent.mjs'), join(directory, 'agent.mjs'));
    await writeFile(join(directory, 'probe.mjs'), `
import assert from 'node:assert/strict';
import { AcpxAdapter } from '@dutydeck/acp-client';
import { eventContentLimits, extractEventArtifactReferences } from '@dutydeck/shared';
const config = { id:'pack-fixture',name:'Pack fixture',command:process.execPath,args:[new URL('./agent.mjs',import.meta.url).pathname],protocol:'acp',cwd:process.cwd(),env:{},permissionMode:'deny-all',timeout:10,capabilities:{pause:false,resume:true},builtin:false };
const turns=[];
for(let run=0;run<2;run++) {
 const events=[]; const adapter=new AcpxAdapter(config,{sessionKey:'packed-persistent-key',onEvent:event=>events.push(event)});
 try { await adapter.start(); await adapter.send('structured content fixture'); } finally { await adapter.stop(); }
 turns.push(events.filter(event=>event.type==='text'||event.type==='tool_result').map(event=>event.data.parts));
}
assert.deepEqual(turns[0],turns[1]);
assert.deepEqual(turns[0].slice(1).map(parts=>parts[0].type),['image','resource','resource_link']);
assert.equal(eventContentLimits.parts,64);
assert.equal(extractEventArtifactReferences({id:'e',taskId:'t',attemptId:'a',sequence:1,type:'text',data:{parts:turns[0][1]}})[0].source,'assistant_attachment');
console.log('PACKED_CONTENT_OK');
`);
    const output = execFileSync(process.execPath, ['probe.mjs'], { cwd: directory, env: { PATH: process.env.PATH, HOME: directory }, encoding: 'utf8' });
    expect(output.trim()).toBe('PACKED_CONTENT_OK');
    const saved = await readFile(join(directory, 'node_modules', '@dutydeck', 'shared', 'dist', 'event-content.js'), 'utf8');
    expect(saved).toContain('normalizeEventContent');
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 120_000);

it('packs every deferred chunk and resource without acpx or drizzle as production dependencies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-startup-pack-'));
  const server = resolve(process.cwd(), 'apps/server');
  try {
    const { stdout } = await execFileAsync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], { cwd: server });
    const [packed] = JSON.parse(stdout) as Array<{ filename: string }>;
    await execFileAsync('tar', ['xzf', join(directory, packed!.filename), '-C', directory]);
    const pkg = join(directory, 'package');
    const metadata = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8')) as { version: string; dependencies: Record<string, string> };
    expect(metadata.dependencies).not.toHaveProperty('acpx');
    expect(metadata.dependencies).not.toHaveProperty('drizzle-orm');
    for (const name of ['acpx', 'drizzle-orm']) expect(await stat(join(pkg, 'node_modules', name)).catch(() => undefined)).toBeUndefined();

    expect(JSON.parse(await readFile(join(pkg, 'dist/schema-reader.json'), 'utf8'))).toEqual({
      protocol: 1, schemaVersion: latestSchemaVersion, migrationNames: Object.fromEntries(migrations.map(m => [m.version, m.name]))
    });
    const cli = join(pkg, 'dist/cli.js');
    const internalAgentCli = join(pkg, 'dist/internal-agent-cli.js');
    expect(missingRelativeImports(cli)).toEqual([]);
    expect(missingRelativeImports(internalAgentCli)).toEqual([]);
    const source = await readFile(cli, 'utf8');
    expect(source).toContain('"TaskCliError")');
    const staticChunk = /\bfrom\s*['"](\.\/chunk-[^'"]+)['"]/.exec(source)?.[1];
    expect(staticChunk).toBeDefined();
    const staticPath = resolve(dirname(cli), staticChunk!);
    await rename(staticPath, `${staticPath}.missing`);
    try { expect(missingRelativeImports(cli).join('\n')).toContain(staticPath); }
    finally { await rename(`${staticPath}.missing`, staticPath); }
    const deferred = /\bimport\s*\(\s*['"](\.\/chunk-[^'"]+)['"]\s*\)/.exec(source)?.[1];
    expect(deferred).toBeDefined();
    const deferredPath = resolve(dirname(cli), deferred!);
    await rename(deferredPath, `${deferredPath}.missing`);
    try { expect(missingRelativeImports(cli).join('\n')).toContain(deferredPath); }
    finally { await rename(`${deferredPath}.missing`, deferredPath); }

    const shipped = (await readdir(join(pkg, 'dist'), { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile() && /\.(?:js|mjs)$/.test(entry.name));
    const sources = new Map<string, string>();
    for (const entry of shipped) {
      const path = join(entry.parentPath, entry.name);
      const code = await readFile(path, 'utf8');
      sources.set(path, code);
      expect(code, entry.name).not.toMatch(/\b(?:import\s*\(\s*|require\s*\(\s*)['"](?:acpx(?:\/|$)|drizzle-orm(?:\/|$))/);
    }
    for (const resource of [
      'dist/assets/session-insight/cli.js',
      'dist/assets/dutydeck-bouncing-ball.webp',
      'dist/agents/env-launcher.mjs',
      'dist/agents/launcher-process.mjs',
      'public/index.html'
    ]) expect((await readFile(join(pkg, resource))).byteLength, resource).toBeGreaterThan(0);
    expect((await readdir(join(pkg, 'dist/builtin-plugins'))).length).toBeGreaterThan(0);

    const markdownParser = 'mdast-util-from-markdown';
    expect(metadata.dependencies).toHaveProperty(markdownParser);
    for (const dependency of Object.keys(metadata.dependencies)) {
      // Both CLI entry points must start before the Lark Markdown parser is available.
      if (dependency === markdownParser) continue;
      const target = join(pkg, 'node_modules', dependency);
      await mkdir(dirname(target), { recursive: true });
      await symlink(await realpath(join(server, 'node_modules', dependency)), target, 'dir');
    }
    const env = { PATH: process.env.PATH, HOME: directory };
    const version = await execFileAsync(process.execPath, [cli, '--version'], { cwd: directory, env });
    expect(version.stdout.trim()).toBe(metadata.version);
    const agentHelp = await execFileAsync(process.execPath, [internalAgentCli, 'agent', '--help'], { cwd: directory, env });
    expect(agentHelp.stdout.startsWith('QUICKSTART')).toBe(true);
    expect(agentHelp.stderr).toBe('');
    await symlink(await realpath(join(server, 'node_modules', markdownParser)), join(pkg, 'node_modules', markdownParser), 'dir');

    const acpChunk = [...sources].find(([, code]) => code.includes('"AcpxAdapter")'))?.[0];
    const storageChunk = [...sources].find(([, code]) => code.includes('"createRepositories")'))?.[0];
    const builtinChunk = [...sources].find(([, code]) => code.includes('"defaultBuiltinPluginRoot")'))?.[0];
    const insightEngineChunk = [...sources].find(([, code]) => code.includes('"resolveSessionInsightEngine")'))?.[0];
    const runtimeChunk = [...sources].find(([, code]) => code.includes('"RuntimeError")'))?.[0];
    const larkErrorChunk = [...sources].find(([, code]) => code.includes('"LarkAppCreationError")'))?.[0];
    const agentErrorChunk = [...sources].find(([, code]) => code.includes('"AgentCliError")'))?.[0];
    const bouncingChunk = [...sources].find(([, code]) => code.includes('"./assets/dutydeck-bouncing-ball.webp"') && code.includes('import.meta.url'))?.[0];
    expect(acpChunk).toBeDefined();
    expect(storageChunk).toBeDefined();
    expect(builtinChunk).toBeDefined();
    expect(insightEngineChunk).toBeDefined();
    expect(runtimeChunk).toBeDefined();
    expect(larkErrorChunk).toBeDefined();
    expect(agentErrorChunk).toBeDefined();
    expect(bouncingChunk).toBeDefined();
    expect((await readFile(resolve(dirname(bouncingChunk!), 'assets/dutydeck-bouncing-ball.webp'))).byteLength).toBeGreaterThan(0);
    const insightEntry = resolve(dirname(insightEngineChunk!), 'assets/session-insight/cli.js');
    const insight = await execFileAsync(process.execPath, [insightEntry, 'version', '--json'], { cwd: directory, env });
    expect(JSON.parse(insight.stdout)).toMatchObject({ schemaVersion: 1, engineVersion: 'dutydeck-ts-v1' });
    const builtinRoot = resolve(dirname(builtinChunk!), 'builtin-plugins');
    await cp(resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'), join(directory, 'agent.mjs'));
    await cp(resolve(process.cwd(), 'tests/fixtures/acp-launcher-contract-agent.mjs'), join(directory, 'tail-agent.mjs'));
    await writeFile(join(directory, 'probe-startup.mjs'), `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as acpExports from ${JSON.stringify(pathToFileURL(acpChunk!).href)};
import * as storageExports from ${JSON.stringify(pathToFileURL(storageChunk!).href)};
import * as builtinExports from ${JSON.stringify(pathToFileURL(builtinChunk!).href)};
import * as runtimeExports from ${JSON.stringify(pathToFileURL(runtimeChunk!).href)};
import * as larkErrorExports from ${JSON.stringify(pathToFileURL(larkErrorChunk!).href)};
import * as agentErrorExports from ${JSON.stringify(pathToFileURL(agentErrorChunk!).href)};
const named=(module,name)=>{const value=Object.values(module).find(candidate=>typeof candidate==='function'&&candidate.name===name);assert.ok(value,name);return value};
const AcpxAdapter=named(acpExports,'AcpxAdapter'),listAcpxBuiltinAgents=named(acpExports,'listAcpxBuiltinAgents'),prepareAcpxAgentLaunch=named(acpExports,'prepareAcpxAgentLaunch');
const createRepositories=named(storageExports,'createRepositories'),listBuiltinPlugins=named(builtinExports,'listBuiltinPlugins');
const RuntimeError=named(runtimeExports,'RuntimeError'),LarkAppCreationError=named(larkErrorExports,'LarkAppCreationError'),AgentCliError=named(agentErrorExports,'AgentCliError');
assert.equal(new RuntimeError('PROBE','probe').name,'RuntimeError');
assert.equal(LarkAppCreationError.name,'LarkAppCreationError');
assert.equal(AgentCliError.name,'AgentCliError');
const config = { id:'pack-startup',name:'Pack startup',command:process.execPath,args:[new URL('./agent.mjs',import.meta.url).pathname],protocol:'acp',cwd:process.cwd(),env:{},permissionMode:'deny-all',timeout:10,capabilities:{pause:false,resume:true},builtin:false };
assert.ok(listBuiltinPlugins(${JSON.stringify(builtinRoot)}).length > 0);
for (const agent of listAcpxBuiltinAgents()) for (const arg of agent.argv) if (arg.endsWith('.mjs')) assert.ok(existsSync(arg),arg);
const launch = prepareAcpxAgentLaunch(config,{runtimeDirectory:new URL('./runtime-env',import.meta.url).pathname,sessionKey:'resource-probe',forceLauncher:true});
assert.ok(existsSync(launch.command[1]),launch.command[1]);
launch.cleanup();
const turns=[];
for(let run=0;run<2;run++) {
 const events=[]; const adapter=new AcpxAdapter(config,{sessionKey:'packed-startup-persistent',onEvent:event=>events.push(event)});
 try { await adapter.start(); await adapter.send('structured content fixture'); } finally { await adapter.stop(); }
 turns.push(events.filter(event=>event.type==='text'||event.type==='tool_result').map(event=>event.data.parts));
}
assert.deepEqual(turns[0],turns[1]);
assert.deepEqual(turns[0].slice(1).map(parts=>parts[0].type),['image','resource','resource_link']);
if (process.platform === 'linux') for (const fixtureMode of ['tail-on-exit', 'tail-and-error']) {
 const cwd = new URL('./' + fixtureMode, import.meta.url).pathname;
 await mkdir(cwd);
 const text = [];
 const adapter = new AcpxAdapter({ ...config, cwd, args: [new URL('./tail-agent.mjs', import.meta.url).pathname],
   env: { lifecycle_directory: cwd, fixture_mode: fixtureMode, VENDOR_FIXTURE: 'synthetic' } }, {
   onEvent: event => { if (event.type === 'text') text.push(event.data.text); }
 });
 try {
   await adapter.start();
   const [launcher] = adapter.agentChildren.keys();
   const exit = once(launcher, 'exit');
   const sending = adapter.send('deliver the buffered tail');
   void sending.catch(() => {});
   const calls = cwd + '/calls.jsonl';
   const ready = async () => (await readFile(calls, 'utf8')).includes('prompt-ready');
   for (let attempt = 0; !await ready() && attempt < 200; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
   assert.ok(await ready());
   // The Agent cannot write before this gate, so the buffered tail is
   // deliberately unread until the launcher has exited.
   launcher.stdout.pause();
   try {
     await writeFile(cwd + '/start-writer', '1');
     assert.deepEqual(await exit, [7, null]);
   } finally { launcher.stdout.resume(); }
   await assert.rejects(sending, fixtureMode === 'tail-on-exit' ? /disconnected.*exit=7/ : /fixture rejected business operation/);
   assert.deepEqual(text, Array.from({ length: 12 }, (_, index) => 'tail-' + index));
 } finally { await adapter.stop(); }
}
const database = new URL('./migration.db', import.meta.url).pathname;
const first = createRepositories(database);
await first.config.set('session_name:startup-probe','persisted');
first.close();
const reopened = createRepositories(database);
assert.equal(await reopened.config.get('session_name:startup-probe'),'persisted');
reopened.close();
console.log('PACKED_STARTUP_PROBE_OK');
`);
    const probe = execFileSync(process.execPath, ['probe-startup.mjs'], { cwd: directory, env, encoding: 'utf8' });
    expect(probe.trim()).toBe('PACKED_STARTUP_PROBE_OK');
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 120_000);
