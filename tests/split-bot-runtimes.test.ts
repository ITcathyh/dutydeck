import { defaultDriverProviders } from '../apps/server/src/driver-providers.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRepositories } from '../packages/storage/src/index.js';
import { currentProcessIdentity } from '../packages/storage/src/process-identity.js';
import { DutydeckRuntime } from '../packages/agent-runtime/src/index.js';
import { deliverLarkStatusReaction, larkResultKey, sendLarkFile } from '../apps/server/src/lark/delivery/result-delivery.js';
import { agentConfigSchema, canonicalExecutionJson } from '@dutydeck/shared';
import { LocalFileSecretProvider, secretDirectoryForDatabase } from '@dutydeck/secret-provider';
import { AgentModelSettings } from '../apps/server/src/models/agent-model-settings.js';
import { split } from '../scripts/split-bot-runtimes.mts';

const dirs: string[] = [];
// 两个 it.each 矩阵的每一行原本都重建同一套重夹具（fixture + upstreamNotices +
// independentSchedules，含数十次账本写入）。基库只构建一次并跨 21 行复用；每行用
// VACUUM INTO 克隆出独立库再做变异，行目录仍进 dirs 由 afterEach 逐行清理，基库目录
// 进 retainedDirs 保留到文件结束由 afterAll 清理。
const retainedDirs = new Set<string>();
afterEach(() => { for (const d of dirs.splice(0)) if (!retainedDirs.has(d)) rmSync(d, { recursive: true, force: true }); });
afterAll(() => { for (const d of retainedDirs) rmSync(d, { recursive: true, force: true }); retainedDirs.clear(); });
const use = <T>(file: string, f: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file); try { return f(db); } finally { db.close(); } };

type RichBase = {
  f: Awaited<ReturnType<typeof fixture>>;
  states: Awaited<ReturnType<typeof upstreamNotices>>;
  records: Awaited<ReturnType<typeof independentSchedules>>;
};
let richBasePromise: Promise<RichBase> | undefined;
function richBase(): Promise<RichBase> {
  if (!richBasePromise) {
    richBasePromise = (async () => {
      const f = await fixture(false);
      retainedDirs.add(dirname(f.database));
      const states = await upstreamNotices(f);
      const records = await independentSchedules(f);
      return { f, states, records };
    })();
  }
  return richBasePromise;
}
async function cloneRichBase(base: RichBase): Promise<Awaited<ReturnType<typeof fixture>>> {
  const dir = mkdtempSync(join(tmpdir(), 'bot-split-row-')); dirs.push(dir);
  const database = join(dir, 'source.db');
  const source = new DatabaseSync(base.f.database);
  try { source.exec(`VACUUM INTO '${database.replaceAll("'", "''")}'`); } finally { source.close(); }
  // 克隆复制了基库 dutydeck_control 中基文件的 dev:ino；分区器按克隆文件自身的
  // entity() 校验 SOURCE_CONTROL_IDENTITY，这里把身份行改写为克隆文件的真实值。
  const fileStat = statSync(database);
  const clone = new DatabaseSync(database);
  try { clone.prepare('UPDATE dutydeck_control SET entity=?').run(`${fileStat.dev}:${fileStat.ino}`); } finally { clone.close(); }
  return { database, output: join(dir, 'split'), cliFile: process.execPath, peers: [] };
}
async function fixture(memory = true, extraSessions: ReadonlyArray<readonly [string, string, string]> = []) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-split-')); dirs.push(dir);
  const database = join(dir, 'source.db'), output = join(dir, 'split');
  const repos = createRepositories(database);
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_aaa', name: 'A', appSecret: 'a', webBaseUrl: 'https://dock.example/' }, { appId: 'cli_bbb', name: 'B', appSecret: 'b' }]));
  await repos.config.set('auth.shareLinkSecret', 'share-secret');
  for (const name of ['aaa', 'bbb']) {
    await repos.secretRefs.create({ id: `secret_${name}`, kind: 'lark_app_secret', provider: 'live_lark_config', referenceKey: `cli_${name}`, status: 'configured' });
    await repos.channelBots.create({ id: `bot_${name}`, channel: 'lark', externalAppId: `cli_${name}`, displayName: name, brand: 'feishu', credentialRef: `secret_${name}`, state: 'staged' });
  }
  const time = '2026-01-01T00:00:00.000Z';
  for (const [id, source, sourceId] of [['a', 'lark', 'cli_aaa:chat:thread'], ['b', memory ? 'lark-memory' : 'lark', 'cli_bbb:chat:memory'], ['w', undefined, undefined], ...extraSessions] as const) {
    await repos.sessions.save({ id, agentId: 'agent', state: 'idle', cwd: '/tmp', source, sourceId, runId: `run_${id}`, createdAt: time, updatedAt: time });
    await repos.tasks.save({ id: `t_${id}`, sessionId: id, prompt: `history ${id}`, status: id === 'b' ? 'queued' : 'completed', createdAt: time, updatedAt: time });

  }
  repos.execution.upgradeLegacy(); repos.close();
  use(database, db => {
    for (const id of ['a', 'b', 'w']) db.prepare('INSERT INTO configs VALUES (?,?)').run(`runtime_native_context:${id}`, JSON.stringify({ sessionId: id, native: `native_${id}` }));
    // Native selection above is legacy fixture data, retained byte-for-byte by the partitioner.
    db.prepare('INSERT INTO events(id,session_id,sequence,type,timestamp,data) VALUES (?,?,?,?,?,?)').run('ev_a', 'a', 1, 'text', time, '{"text":"history"}');
    db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,?,?,?)').run('map_a', 'lark-card:cli_aaa', 'om_a', 'a', '{}', time);
  });
  return { database, output, cliFile: process.execPath, peers: [] };
}

it('blocks splitting a live bot whose credential file would stay in the source directory', async () => {
  const f = await fixture();
  const repos = createRepositories(f.database);
  try {
    const bots = JSON.parse((await repos.config.get('lark.bots'))!);
    delete bots[0].appSecret;
    bots[0].appSecretRef = 'a'.repeat(32);
    await repos.config.set('lark.bots', JSON.stringify(bots));
  } finally { repos.close(); }
  expect(split(f).blockers).toContain('SECRET_PROVIDER_UNSUPPORTED:live-lark:cli_aaa');
  expect(() => split({ ...f, apply: true })).toThrow('MIGRATION_BLOCKED');
  expect(existsSync(f.output)).toBe(false);
});

async function independentSchedules(f: Awaited<ReturnType<typeof fixture>>) {
  const repos=createRepositories(f.database),claim=repos.control.attachRuntime('partition-schedules'),x=repos.execution.bind(claim);
  const records: Array<{origin:string;executionId:string;scheduleId:string;taskId:string;owner:string;keys:string[]}>=[];
  try {
    for(const [origin,owner] of [['a','cli_aaa'],['b','cli_bbb'],['w','web']] as const){
      const scheduleId='partition-'+origin,executionId='ses_schedule_'+createHash('sha256').update(scheduleId).digest('hex'),time='2026-10-26T00:00:00.000Z';
      const actor=owner==='web'?{kind:'installation_owner' as const,id:'installation_owner' as const}:{kind:'channel' as const,id:'ou_'+origin,appId:owner};
      const schedule={schemaVersion:1,id:scheduleId,revision:1,generation:1,sessionId:origin,actorId:actor.id,mode:'independent',
        executionSessionId:executionId,executionContext:{cwd:'/tmp',sourceCwd:'/tmp',agentId:'agent',permissionMode:'ask',contextMode:'prompt_only'},
        name:'Scheduled '+origin,prompt:'Frozen '+origin,trigger:{kind:'interval',everySeconds:3600,anchorAt:time},timezone:'UTC',dstPolicy:{gap:'skip',overlap:'first'},condition:{kind:'always'},
        enabled:false,createdAt:time,updatedAt:time};
      await repos.config.set('session_automation/schedule/'+scheduleId,JSON.stringify(schedule));
      x.createSession({id:executionId,runId:'run-'+origin,agentId:'agent',cwd:'/tmp',state:'idle',source:'schedule',sourceId:scheduleId,workspaceMode:'worktree',createdAt:time,updatedAt:time});
      const request={version:1 as const,namespace:'automation' as const,sessionId:executionId,key:'occurrence-'+origin,prompt:schedule.prompt,mode:'queue' as const,actor,skills:[],options:{},sources:[],sourcePayload:null};
      const content={version:2 as const,prompt:request.prompt,executionOptions:{permissionMode:'ask' as const},executionContext:{agentPrompt:request.prompt,actorId:actor.id},contentSources:[]};
      const task=x.acceptTask({sessionId:executionId,runId:'run-'+origin},request,{...content,digest:createHash('sha256').update(canonicalExecutionJson(content)).digest('hex')},'back').task!;
      const occurrenceId='occ-'+origin;
      await repos.config.set('session_automation/occurrence/'+occurrenceId,JSON.stringify({schemaVersion:2,id:occurrenceId,revision:1,generation:1,sessionId:origin,executionSessionId:executionId,scheduleId,actor,
        scheduledForUtc:time,conditionStatus:'passed',runStatus:'accepted',taskId:task.id,admission:{version:1,kind:'canonical',taskIdVersion:'v1',taskId:task.id,request},
        delivery:{status:'not_requested',attempts:0,updatedAt:time},createdAt:time,updatedAt:time}));
      await repos.config.set('session_automation/task/'+task.id,JSON.stringify({schemaVersion:2,kind:'schedule',sessionId:executionId,occurrenceId,scheduleId,taskId:task.id,taskIdVersion:'v1',generation:1}));
      await repos.config.set('session_automation/stop_request/'+task.id,JSON.stringify({version:1,sessionId:origin,taskId:task.id,attemptId:'attempt-'+origin,
        occurrenceId,scheduleId,generation:1,actorId:actor.id,status:'applied'}));
      await repos.config.set('session_automation/ci/ci-'+origin,JSON.stringify({schemaVersion:2,id:'ci-'+origin,revision:1,sessionId:origin,actorId:actor.id,actor,
        provider:'github',repository:{owner:'org',name:'repo',slug:'org/repo'},headSha:'a'.repeat(40),prompt:'Watch CI',status:'waiting',
        expiresAt:'2026-10-27T00:00:00.000Z',delivery:{status:'not_requested',attempts:0,updatedAt:time},createdAt:time,updatedAt:time}));
      if(owner!=='web') await repos.config.set('automation.delivery-target.'+scheduleId,JSON.stringify({appId:owner,chatId:'oc_'+origin,replyMessageId:'om_'+origin,replyInThread:true}));
      x.patchSession({sessionId:origin,runId:'run_'+origin},{state:'stopped'});
      const keys=['session_automation/schedule/'+scheduleId,'session_automation/occurrence/'+occurrenceId,'session_automation/task/'+task.id,'runtime_execution_workspace:'+executionId,'session_automation/stop_request/'+task.id,'session_automation/ci/ci-'+origin,
        ...(owner==='web'?[]:['automation.delivery-target.'+scheduleId])];
      records.push({origin,executionId,scheduleId,taskId:task.id,owner,keys});
    }
  } finally {claim.release();repos.close();}
  return records;
}

/** Runtime and schedule notices in the formats written by packages/agent-runtime/src/runtime.ts and apps/server/src/automation/session-automation.ts. */
async function upstreamNotices(f: Awaited<ReturnType<typeof fixture>>) {
  const repos=createRepositories(f.database),time='2026-10-26T00:00:00.000Z';
  let claim=repos.control.attachRuntime('upstream-notices'),x=repos.execution.bind(claim);
  const states:Array<{sessionId:string;runId:string;owner:string;attemptId:string;queuedTaskId:string;resourceId:string;revision:number;identityId:string}>=[];
  try {
    for(const [origin,owner] of [['a','cli_aaa'],['b','cli_bbb']] as const){
      const fence={sessionId:'term_'+origin,runId:'run_term_'+origin},cwd=join(dirname(f.database),'repo_'+origin);mkdirSync(cwd);
      x.createSession({id:fence.sessionId,runId:fence.runId,agentId:'agent',state:'idle',cwd,source:'lark',sourceId:owner+':chat:term',createdAt:time,updatedAt:time});
      const accept=(key:string)=>{
        const request={version:1 as const,namespace:'runtime' as const,sessionId:fence.sessionId,key,prompt:key,mode:'queue' as const,actor:{kind:'channel' as const,id:'ou_'+origin,appId:owner},skills:[],options:{},sources:[],sourcePayload:null};
        const content={version:2 as const,prompt:key,executionOptions:{permissionMode:'ask' as const},executionContext:{agentPrompt:key,actorId:'ou_'+origin},contentSources:[]};
        return x.acceptTask(fence,request,{...content,digest:createHash('sha256').update(canonicalExecutionJson(content)).digest('hex')},'back').task!;
      };
      accept('settled-'+origin);
      const attempt=x.claimNext(fence)!.attempt!;
      x.settleAttempt({...fence,taskId:attempt.taskId,attemptId:attempt.attemptId,expectedRevision:attempt.revision},'settle-'+origin,{kind:'not_submitted',outcome:'failed',reason:'fixture'});
      const queued=accept('queued-'+origin),identityId='pty_identity_'+origin;
      let r=x.beforeCreate(fence,{resourceId:'pty_'+origin,kind:'local_only'});
      r=x.spawned(fence,r.resourceId,r.revision,{identityId,kind:'local_only',locator:{owner:'runtime-adapter'}});
      r=x.creationFinished(fence,r.resourceId,r.revision,'created');
      await repos.config.set('runtime_idle_terminal:'+fence.sessionId,canonicalExecutionJson({runId:fence.runId,resourceId:r.resourceId,identityId,
        options:{permissionMode:'full-trust'},identity:{kind:'tmux',socket:'/tmp/tmux-'+origin,session:'dd-'+origin,pane:'%1'}}));
      await repos.config.set('runtime_notice:workspace_blocked:'+fence.sessionId,queued.id);
      for(const kind of ['overdue','abandoned']) await repos.config.set('runtime_notice:unknown_task_'+kind+':'+attempt.attemptId,'sent');
      states.push({...fence,owner,attemptId:attempt.attemptId,queuedTaskId:queued.id,resourceId:r.resourceId,revision:r.revision,identityId});
    }
    // The terminal later exits; its idle receipt has no delete path and stays behind.
    claim.release();claim=repos.control.attachRuntime('upstream-observer');x=repos.execution.bind(claim);
    for(const state of states)x.observeDetachedLocalResource({sessionId:state.sessionId,runId:state.runId},state.resourceId,state.revision,{observationId:'gone-'+state.sessionId,state:'gone',identityId:state.identityId,evidenceRef:'pty-absent:fixture',observedAt:time});
  } finally {claim.release();repos.close();}
  return states;
}

describe('offline bot partitions', () => {
  it('preserves terminal receipts and task and schedule notices only in their entity owner partition', async () => {
    const f=await fixture(false),states=await upstreamNotices(f),schedules=await independentSchedules(f);
    use(f.database,db=>{
      for(const [index,record] of schedules.entries()) db.prepare('INSERT INTO configs VALUES (?,?)').run('session_automation/overdue/occ-'+record.origin,
        JSON.stringify({version:1,status:['sending','sent','error'][index],attempts:index+1,updatedAt:'2026-10-26T00:00:00.000Z',...(index===2?{nextAttemptAt:'2026-10-26T00:01:00.000Z'}:{})}));
      for(const record of schedules)for(const kind of ['wait','ownership']) db.prepare('INSERT INTO configs VALUES (?,?)').run('session_automation/'+kind+'/'+record.scheduleId,JSON.stringify({version:1,scheduleId:record.scheduleId}));
    });
    const repos=createRepositories(f.database),claim=repos.control.attachRuntime('notice-name-collision'),x=repos.execution.bind(claim);
    try {
      for(const state of states)for(const id of [state.attemptId,'occ-'+(state.owner==='cli_aaa'?'a':'b')])
        x.createSession({id,runId:'collision_'+id,agentId:'agent',cwd:'/tmp',state:'idle',source:'lark',sourceId:(state.owner==='cli_aaa'?'cli_bbb':'cli_aaa')+':chat:collision',createdAt:'2026-10-26T00:00:00.000Z',updatedAt:'2026-10-26T00:00:00.000Z'});
    } finally {claim.release();repos.close();}
    const snapshot=()=>use(f.database,db=>Object.fromEntries(['sessions','tasks','task_attempts','driver_resources','configs'].map(table=>[table,
      db.prepare('SELECT * FROM '+table+(table==='configs'?" WHERE key!='dutydeck.bot_process_migration'":'')+' ORDER BY 1').all()])));
    const original=snapshot(),hash=createHash('sha256').update(readFileSync(f.database)).digest('hex');
    const keys=new Map<string,string>();
    for(const state of states){
      keys.set('runtime_idle_terminal:'+state.sessionId,state.owner);
      keys.set('runtime_notice:workspace_blocked:'+state.sessionId,state.owner);
      for(const kind of ['overdue','abandoned']) keys.set('runtime_notice:unknown_task_'+kind+':'+state.attemptId,state.owner);
    }
    for(const record of schedules){
      keys.set('session_automation/overdue/occ-'+record.origin,record.owner);
      for(const kind of ['wait','ownership'])keys.set('session_automation/'+kind+'/'+record.scheduleId,record.owner);
    }
    expect(split(f).blockers).toEqual([]);
    expect(createHash('sha256').update(readFileSync(f.database)).digest('hex')).toBe(hash);
    expect(existsSync(f.output)).toBe(false);
    expect(split({...f,apply:true}).blockers).toEqual([]);
    expect(snapshot()).toEqual(original);
    for(const shard of ['cli_aaa','cli_bbb','web'])use(join(f.output,shard,'dutydeck.db'),db=>{
      for(const [key,owner] of keys)expect(db.prepare('SELECT value FROM configs WHERE key=?').get(key)?.value)
        .toBe(owner===shard?(original.configs as Array<{key:string;value:string}>).find(row=>row.key===key)!.value:undefined);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
  });

  it.each(['idle-orphan','idle-malformed','idle-cross-bot-resource','workspace-orphan','workspace-cross-bot-task','workspace-malformed',
    'attempt-orphan','attempt-malformed','attempt-unknown-kind','attempt-extra-suffix','overdue-orphan','overdue-malformed','overdue-extra-suffix','overdue-cross-bot','companion-orphan','companion-mismatch'])
  ('refuses malformed, orphan or contradictory upstream notice evidence: %s',async mode=>{
    const base=await richBase();
    const f=await cloneRichBase(base);
    const states=base.states;
    expect(split(f).blockers).toEqual([]);
    use(f.database,db=>{
      let key='',value='';
      const first=states[0]!,other=states[1]!;
      if(mode.startsWith('idle')){
        key='runtime_idle_terminal:'+(mode==='idle-orphan'?'missing':first.sessionId);
        const receipt=JSON.parse(db.prepare('SELECT value FROM configs WHERE key=?').get('runtime_idle_terminal:'+first.sessionId)!.value as string);
        if(mode==='idle-cross-bot-resource')receipt.resourceId=other.resourceId;
        value=mode==='idle-malformed'?'{}':JSON.stringify(receipt);
      } else if(mode.startsWith('workspace')){
        key='runtime_notice:workspace_blocked:'+(mode==='workspace-orphan'?'missing':first.sessionId);
        value=mode==='workspace-cross-bot-task'?other.queuedTaskId:mode==='workspace-malformed'?'{}':first.queuedTaskId;
      } else if(mode.startsWith('attempt')){
        key='runtime_notice:unknown_task_'+(mode==='attempt-unknown-kind'?'future':'overdue')+':'+(mode==='attempt-orphan'?'missing':first.attemptId)+(mode==='attempt-extra-suffix'?':extra':'');
        value=mode==='attempt-malformed'?'{}':'sent';
      } else if(mode.startsWith('companion')){
        key='session_automation/ownership/'+(mode==='companion-orphan'?'missing':'partition-a');
        value=JSON.stringify({version:1,scheduleId:mode==='companion-orphan'?'missing':'partition-b'});
      } else {
        key='session_automation/overdue/'+(mode==='overdue-orphan'?'missing':'occ-a')+(mode==='overdue-extra-suffix'?'/extra':'');
        value=JSON.stringify(mode==='overdue-malformed'?{version:1,status:'future',attempts:1,updatedAt:'now'}:{version:1,status:'sent',attempts:1,updatedAt:'2026-10-26T00:00:00.000Z'});
        if(mode==='overdue-cross-bot'){
          const occurrence=JSON.parse(db.prepare("SELECT value FROM configs WHERE key='session_automation/occurrence/occ-a'").get()!.value as string);
          occurrence.sessionId='b';
          db.prepare("UPDATE configs SET value=? WHERE key='session_automation/occurrence/occ-a'").run(JSON.stringify(occurrence));
        }
      }
      db.prepare('INSERT OR REPLACE INTO configs VALUES (?,?)').run(key,value);
    });
    const hash=createHash('sha256').update(readFileSync(f.database)).digest('hex');
    expect(split(f).blockers.length).toBeGreaterThan(0);
    expect(()=>split({...f,apply:true})).toThrow('MIGRATION_BLOCKED');
    expect(existsSync(f.output)).toBe(false);
    expect(createHash('sha256').update(readFileSync(f.database)).digest('hex')).toBe(hash);
  });

  it('partitions real execution workspace identities and independent schedule state with their frozen origins', async()=>{
    const f=await fixture(false),records=await independentSchedules(f);
    const originals=use(f.database,db=>new Map(db.prepare('SELECT key,value FROM configs').all().map(row=>[row.key,row.value])));
    expect(split(f).blockers).toEqual([]);
    split({...f,apply:true});
    for(const shard of ['cli_aaa','cli_bbb','web'])use(join(f.output,shard,'dutydeck.db'),db=>{
      for(const record of records){
        expect(Boolean(db.prepare('SELECT id FROM sessions WHERE id=?').get(record.executionId))).toBe(record.owner===shard);
        expect(Boolean(db.prepare('SELECT id FROM tasks WHERE id=?').get(record.taskId))).toBe(record.owner===shard);
        for(const key of record.keys)expect(db.prepare('SELECT value FROM configs WHERE key=?').get(key)?.value).toBe(record.owner===shard?originals.get(key):undefined);
      }
    });
  });

  it.each(['missing-origin-map','wrong-execution','cross-bot-actor','cross-bot-delivery','cross-bot-task-reference','cross-bot-workspace','cyclic-origin'])('refuses ambiguous independent schedule partition evidence: %s',async mode=>{
    const base=await richBase();
    const f=await cloneRichBase(base);
    const records=base.records,record=records[0]!;
    use(f.database,db=>{
      const key=mode==='cross-bot-actor'?'session_automation/occurrence/occ-a':mode==='cross-bot-delivery'?'automation.delivery-target.'+record.scheduleId
        :mode==='cross-bot-task-reference'?'session_automation/task/'+record.taskId:mode==='cross-bot-workspace'?'runtime_execution_workspace:'+record.executionId:'session_automation/schedule/'+record.scheduleId;
      if(mode==='missing-origin-map'){db.prepare('DELETE FROM configs WHERE key=?').run(key);return;}
      const value=JSON.parse(db.prepare('SELECT value FROM configs WHERE key=?').get(key)!.value as string);
      if(mode==='wrong-execution')value.executionSessionId=records[1]!.executionId;
      if(mode==='cross-bot-actor')value.admission.request.actor.appId='cli_bbb';
      if(mode==='cross-bot-delivery')value.appId='cli_bbb';
      if(mode==='cross-bot-task-reference')value.occurrenceId='occ-b';
      if(mode==='cross-bot-workspace')value.sessionId=records[1]!.executionId;
      if(mode==='cyclic-origin')value.sessionId=record.executionId;
      db.prepare('UPDATE configs SET value=? WHERE key=?').run(JSON.stringify(value),key);
    });
    const blockers=split(f).blockers;
    expect(blockers.some(blocker=>blocker.startsWith(['missing-origin-map','wrong-execution','cyclic-origin'].includes(mode)
      ?'SESSION_OWNERSHIP_UNKNOWN:':'CONFIG_CROSS_SHARD_REFERENCE:'))).toBe(true);
    expect(()=>split({...f,apply:true})).toThrow('MIGRATION_BLOCKED');
    expect(existsSync(f.output)).toBe(false);
  });

  it('preserves automatic task admissions in only the owning bot partition', async () => {
    const f = await fixture();
    use(f.database, db => {
      const insert = db.prepare('INSERT INTO usage_background_admissions VALUES (?, ?, ?, ?)');
      insert.run('cli_aaa', '2026-09', 'root-a', '2026-09-26T00:00:00Z');
      insert.run('cli_bbb', '2026-09', 'root-b', '2026-09-26T00:01:00Z');
    });
    const original = use(f.database, db => db.prepare('SELECT * FROM usage_background_admissions ORDER BY app_id').all());
    expect(split(f).blockers).toEqual([]);
    split({ ...f, apply: true });
    for (const [shard, expected] of [['cli_aaa', [original[0]]], ['cli_bbb', [original[1]]], ['web', []]] as const) {
      expect(use(join(f.output, shard, 'dutydeck.db'), db => db.prepare('SELECT * FROM usage_background_admissions').all())).toEqual(expected);
    }
    const at = new Date('2026-09-26T00:01:30Z');
    const repos = createRepositories(join(f.output, 'cli_aaa/dutydeck.db'));
    try {
      expect(await repos.usage.backgroundTaskCounts('2026-09', at)).toEqual([{ appId: 'cli_aaa', tasks: 1 }]);
      expect(await repos.usage.claimBackgroundTask('cli_aaa', '2026-09', 'root-a', 1, at)).toBe(true);
      expect(await repos.usage.claimBackgroundTask('cli_aaa', '2026-09', 'new-root', 1, at)).toBe(false);
    } finally { repos.close(); }
  });

  it('preserves exact history and native context in one shard; web contains no bot sessions', async () => {
    const f = await fixture();
    const before = use(f.database, db => db.prepare('SELECT * FROM sessions').all());
    const plan = split(f); expect(plan.blockers).toEqual([]); expect(existsSync(f.output)).toBe(false);
    const result = split({ ...f, apply: true, peers: [{ id: 'tag', name: 'Tag', url: 'http://127.0.0.1:4311' }] });
    expect(result.blockers).toEqual([]);
    expect(use(f.database, db => db.prepare('SELECT * FROM sessions').all())).toEqual(before);
    expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeTruthy();
    for (const [shard, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b'], ['web', 'w']]) {
      const file = join(f.output, shard!, 'dutydeck.db');
      use(file, db => {
        expect(db.prepare('SELECT id FROM sessions').all()).toEqual([{ id: session }]);
        expect(db.prepare('SELECT external_app_id FROM channel_bots').all()).toEqual(shard === 'web' ? [] : [{ external_app_id: shard }]);
        expect(db.prepare('SELECT reference_key FROM secret_refs').all()).toEqual(shard === 'web' ? [] : [{ reference_key: shard }]);
        expect(db.prepare('SELECT COUNT(*) AS n FROM foundation_entity_versions').get()?.n).toBe(shard === 'web' ? 0 : 2);
        expect(db.prepare('SELECT session_id FROM tasks').all()).toEqual([{ session_id: session }]);
        expect(db.prepare('SELECT status FROM tasks').get()?.status).toBe(session === 'b' ? 'queued' : 'completed');
        expect(db.prepare("SELECT key FROM configs WHERE key LIKE 'runtime_native_context:%'").all()).toEqual([{ key: `runtime_native_context:${session}` }]);
        expect(db.prepare('SELECT COUNT(*) AS n FROM dutydeck_access').get()?.n).toBe(0);
        const s = statSync(file); expect(db.prepare('SELECT entity FROM dutydeck_control').get()?.entity).toBe(`${s.dev}:${s.ino}`);
      });
      const repos = createRepositories(file); repos.close(); // Real inode fencing accepts each new database.
    }
    const peers = JSON.parse(readFileSync(join(f.output, 'peers.json'), 'utf8'));
    expect(peers.map((p: any) => p.id)).toEqual(['bot-cli-aaa', 'bot-cli-bbb', 'tag']);
    expect(use(join(f.output, 'web/dutydeck.db'), db => JSON.parse(db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_session_routes'").get()!.value as string))).toEqual({ version: 1, routes: { a: 'bot-cli-aaa', b: 'bot-cli-bbb' } });
    const bot = use(join(f.output, 'cli_aaa/dutydeck.db'), db => JSON.parse(db.prepare("SELECT value FROM configs WHERE key='lark.bots'").get()!.value as string));
    expect(bot).toHaveLength(1); expect(bot[0].webBaseUrl).toBe('https://dock.example/instances/bot-cli-aaa');
    expect(readFileSync(join(f.output, 'cli_aaa/dutydeck-cli-aaa.service'), 'utf8')).toContain('DUTYDECK_DAEMON_DIR=');
    expect(() => split({ ...f, apply: true })).toThrow('OUTPUT_ALREADY_EXISTS');
    expect(split({ ...f, output: f.output + '-again' }).blockers).toContain('SOURCE_ALREADY_MIGRATED_OR_PARTITIONED');
  });

  it('resolves actual delivery records from process cards while bots share an incoming root', async () => {
    const f = await fixture();
    const resultKey = (id: string) => `lark.delivery.result_${createHash('sha256').update(id).digest('hex').slice(0, 40)}.summary`;
    use(f.database, db => {
      const mapping = db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,?,?,?)');
      for (const [app, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) {
        mapping.run(`root_${session}`, `lark-card:${app}`, 'om_shared_root', session!, JSON.stringify({ card_message_id: `om_process_${session}`, turn: 1 }), '2026-01-01T00:00:00.000Z');
        mapping.run(`silent_${session}`, `lark-card:${app}`, 'om_shared_silent_root', session!, JSON.stringify({ turn: 1 }), '2026-01-01T00:00:00.000Z');
        db.prepare('INSERT INTO configs VALUES (?,?)').run(resultKey(`om_process_${session}`), JSON.stringify({ messageId: `om_final_${session}`, elements: [] }));
      }
    });
    expect(split(f).blockers).toEqual([]);
    split({ ...f, apply: true });
    for (const [app, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) expect(use(join(f.output, app!, 'dutydeck.db'), db => db.prepare("SELECT key FROM configs WHERE key LIKE 'lark.delivery.%'").all())).toEqual([{ key: resultKey(`om_process_${session}`) }]);
    // A shared silent anchor with an actual receipt cannot be assigned safely.
    const g = await fixture();
    use(g.database, db => {
      const mapping = db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,?,?,?)');
      for (const [app, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) mapping.run(`root_${session}`, `lark-card:${app}`, 'om_shared', session!, '{"turn":1}', '2026-01-01T00:00:00.000Z');
      db.prepare('INSERT INTO configs VALUES (?,?)').run(resultKey('silent:om_shared:1'), '{}');
    });
    expect(split(g).blockers).toContain(`DELIVERY_OWNERSHIP_AMBIGUOUS:${resultKey('silent:om_shared:1').split('.')[2]}`);
  });

  it('partitions previous-turn summaries, result attachments and reactions produced by Lark delivery', async () => {
    const f = await fixture(), repos = createRepositories(f.database);
    const keys = new Map<string, string[]>();
    try {
      for (const [appId, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) {
        await repos.channelMappings.save({ id: `history_${session}`, channel: `lark-card:${appId}`, externalId: 'om_shared_history_root', sessionId: session!, createdAt: '2026-01-01T00:00:00.000Z', extra: JSON.stringify({ app_id: appId, card_message_id: `om_current_${session}`, turn: 2, earlier_message_ids: [`om_old_process_${session}`, `om_old_result_${session}`] }) });
        const result = larkResultKey(`om_old_process_${session}`), final = `final_${createHash('sha256').update(session!).digest('hex').slice(0, 40)}`;
        await repos.config.set(`lark.delivery.${result}.summary`, JSON.stringify({ messageId: `om_old_result_${session}`, elements: [] }));
        // Even when its process-card hash is no longer reconstructible, the receipt's earlier result ID identifies the owner.
        const earlierResultKey = `result_${'f'.repeat(39)}${session === 'a' ? 'a' : 'b'}`;
        await repos.config.set(`lark.delivery.${earlierResultKey}.summary`, JSON.stringify({ messageId: `om_old_result_${session}`, elements: [] }));
        await repos.config.set(`lark.explicit_final.${session}`, JSON.stringify({ provider_uuid: final, scope: { app_id: appId, session_id: session } }));
        const service = { uploadFile: async () => `file_${session}`, sendFile: async () => ({ messageId: `om_attachment_${session}` }), addReaction: async (messageId: string) => ({ messageId, reactionId: `reaction_${session}` }), deleteReaction: async () => {} };
        for (const providerId of [result, final, earlierResultKey]) await sendLarkFile(service as any, { chatId: 'oc_shared' }, { data: Buffer.from('history'), filename: 'result.md', idempotencyKey: `result_file_${createHash('sha256').update(providerId).digest('hex').slice(0, 36)}` }, { warn: vi.fn() }, repos.config);
        expect(await deliverLarkStatusReaction(service, { appId: appId!, messageId: 'om_shared_history_root', completed: true }, { warn: vi.fn() }, repos.config)).toBe(true);
        keys.set(appId!, (await repos.config.list!('lark.')).map(r => r.key).filter(key => key !== 'lark.bots' && ![...keys.values()].flat().includes(key)));
      }
    } finally { repos.close(); }
    expect(split(f).blockers).toEqual([]); split({ ...f, apply: true });
    for (const [appId, expected] of keys) expect(use(join(f.output, appId, 'dutydeck.db'), db => db.prepare("SELECT key FROM configs WHERE key LIKE 'lark.%' AND key!='lark.bots' ORDER BY key").all().map(r => r.key))).toEqual(expected.sort());
    expect(use(join(f.output, 'web/dutydeck.db'), db => db.prepare("SELECT COUNT(*) AS n FROM configs WHERE key LIKE 'lark.delivery.%' OR key LIKE 'lark.reaction.%'").get()?.n)).toBe(0);
  });

  it('keeps unreleased, expired and unattributable delivery claims blocked', async () => {
    const f = await fixture(), repos = createRepositories(f.database);
    const fileId = `result_file_${createHash('sha256').update(larkResultKey('om_pending_process')).digest('hex').slice(0, 36)}`;
    const uploadClaim = `lark.delivery_claim.${fileId}.upload`, reactionClaim = 'lark.reaction_claim.cli_bbb.om_pending_root';
    try {
      await repos.channelMappings.save({ id: 'pending_a', channel: 'lark-card:cli_aaa', externalId: 'om_pending_root', sessionId: 'a', createdAt: '2026-01-01T00:00:00.000Z', extra: JSON.stringify({ card_message_id: 'om_pending_process', turn: 1 }) });
      // Provider calls that never return leave the claims persisted by the real senders, as after a crash mid-send.
      let uploading!: () => void, reacting!: () => void;
      const started = [new Promise<void>(r => { uploading = r; }), new Promise<void>(r => { reacting = r; })];
      const service = { uploadFile: () => { uploading(); return new Promise<never>(() => {}); }, addReaction: () => { reacting(); return new Promise<never>(() => {}); }, deleteReaction: async () => {} };
      void sendLarkFile(service as any, { chatId: 'oc_pending' }, { data: Buffer.from('pending'), filename: 'result.md', idempotencyKey: fileId }, { warn: vi.fn() }, repos.config);
      void deliverLarkStatusReaction(service, { appId: 'cli_bbb', messageId: 'om_pending_root', completed: true }, { warn: vi.fn() }, repos.config);
      await Promise.all(started);
    } finally { repos.close(); }
    const unreleased = [`DELIVERY_CLAIM_UNRELEASED:${uploadClaim}`, `DELIVERY_CLAIM_UNRELEASED:${reactionClaim}`];
    expect(split(f).blockers.sort()).toEqual(unreleased);
    // An expired lease proves only that the sender stopped, not whether the provider call took effect.
    use(f.database, db => db.prepare("UPDATE configs SET value=? WHERE key GLOB 'lark.*_claim.*'").run(JSON.stringify({ owner: 'crashed', expiresAt: 0 })));
    expect(split(f).blockers.sort()).toEqual(unreleased);
    // Released claims still need an attributable delivery or bot.
    const shared = `result_file_${createHash('sha256').update(larkResultKey('om_shared_old_process')).digest('hex').slice(0, 36)}`, orphan = `result_file_${'0'.repeat(36)}`;
    use(f.database, db => {
      db.prepare("UPDATE configs SET value='' WHERE key GLOB 'lark.*_claim.*'").run();
      const mapping = db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,?,?,?)');
      for (const [app, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) mapping.run(`earlier_${session}`, `lark-card:${app}`, `om_earlier_${session}`, session!, JSON.stringify({ card_message_id: `om_now_${session}`, earlier_message_ids: ['om_shared_old_process'] }), '2026-01-01T00:00:00.000Z');
      for (const key of [`lark.delivery_claim.${shared}.upload`, `lark.delivery_claim.${orphan}.message`, 'lark.reaction_claim.cli_zzz.om_unknown']) db.prepare('INSERT INTO configs VALUES (?,?)').run(key, '');
    });
    expect(split(f).blockers.sort()).toEqual([`CONFIG_OWNERSHIP_UNKNOWN:lark.delivery.${orphan}.message`, `DELIVERY_OWNERSHIP_AMBIGUOUS:${shared}`, 'UNKNOWN_APP_REFERENCE:cli_zzz']);
    expect(() => split({ ...f, apply: true })).toThrow('MIGRATION_BLOCKED');
    expect(existsSync(f.output)).toBe(false);
    expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
    // Once only attributable released claims remain, each follows the delivery or bot it guarded.
    use(f.database, db => db.prepare('DELETE FROM configs WHERE key IN (?,?,?)').run(`lark.delivery_claim.${shared}.upload`, `lark.delivery_claim.${orphan}.message`, 'lark.reaction_claim.cli_zzz.om_unknown'));
    expect(split(f).blockers).toEqual([]); split({ ...f, apply: true });
    for (const [shard, expected] of [['cli_aaa', [uploadClaim]], ['web', []], ['cli_bbb', [reactionClaim]]] as const) {
      expect(use(join(f.output, shard, 'dutydeck.db'), db => db.prepare("SELECT key, value FROM configs WHERE key GLOB 'lark.*_claim.*'").all())).toEqual(expected.map(key => ({ key, value: '' })));
    }
  });

  it('rejects trace exports and ambiguous previous-turn attachment ownership', async () => {
    const f = await fixture(), shared = larkResultKey('om_shared_old_process');
    const fileKey = `lark.delivery.result_file_${createHash('sha256').update(shared).digest('hex').slice(0, 36)}.upload`;
    use(f.database, db => {
      const insert = db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,?,?,?)');
      for (const [app, session] of [['cli_aaa', 'a'], ['cli_bbb', 'b']]) insert.run(`earlier_${session}`, `lark-card:${app}`, `om_root_${session}`, session!, JSON.stringify({ card_message_id: `om_now_${session}`, earlier_message_ids: ['om_shared_old_process'] }), '2026-01-01T00:00:00.000Z');
      db.prepare('INSERT INTO configs VALUES (?,?)').run(fileKey, JSON.stringify('file_unattributed'));
      db.prepare('INSERT INTO configs VALUES (?,?)').run('lark.delivery.trace_abc.upload', JSON.stringify('file_trace'));
      db.prepare('INSERT INTO configs VALUES (?,?)').run('lark.delivery.trace_abc.message', JSON.stringify({ messageId: 'om_trace' }));
    });
    expect(split(f).blockers).toEqual(expect.arrayContaining([`DELIVERY_OWNERSHIP_AMBIGUOUS:${fileKey.split('.')[2]}`, 'TRACE_EXPORT_OWNERSHIP_UNSUPPORTED:lark.delivery.trace_abc.upload', 'TRACE_EXPORT_OWNERSHIP_UNSUPPORTED:lark.delivery.trace_abc.message']));
    expect(() => split({ ...f, apply: true })).toThrow('MIGRATION_BLOCKED');
    expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/systemd-analyze'))('emits units accepted by systemd, including paths containing spaces and percent signs', async () => {
    const f = await fixture(); f.output += ' space % path';
    split({ ...f, apply: true });
    const files = ['web', 'cli_aaa', 'cli_bbb'].map(shard => join(f.output, shard, `dutydeck-${shard.replaceAll('_', '-')}.service`));
    const result = spawnSync('/usr/bin/systemd-analyze', ['--user', 'verify', ...files], { encoding: 'utf8' });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  });

  it('persists startup defaults in each local .env and Node loads them after daemon state is absent', async () => {
    const f = await fixture(); f.output += ' env space # percent%';
    const cwd = join(f.output, 'workspace with spaces');
    split({ ...f, apply: true, cwd, webHost: '0.0.0.0', webPort: 4310 });
    for (const [shard, port] of [['web', '4310'], ['cli_aaa', '4401'], ['cli_bbb', '4402']]) {
      const dir = join(f.output, shard!), envFile = join(dir, '.env'), parsed = parseEnv(readFileSync(envFile, 'utf8'));
      expect(parsed).toMatchObject({ DUTYDECK_DATABASE_URL: join(dir, 'dutydeck.db'), DUTYDECK_DAEMON_DIR: join(dir, '.dutydeck/daemon'), DUTYDECK_SYSTEMD_UNIT: `dutydeck-${shard!.replaceAll('_', '-')}.service`, DUTYDECK_HOST: shard === 'web' ? '0.0.0.0' : '127.0.0.1', DUTYDECK_PORT: port, DUTYDECK_DEFAULT_CWD: cwd });
      if (shard === 'web') { expect(parsed).not.toHaveProperty('DUTYDECK_BOT_APP_ID'); expect(JSON.parse(parsed.DUTYDECK_INSTANCES_JSON!)).toHaveLength(2); }
      else expect(parsed).toMatchObject({ DUTYDECK_BOT_APP_ID: shard, DUTYDECK_LOCAL_ONLY: 'true' });
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      expect(existsSync(parsed.DUTYDECK_DAEMON_DIR!)).toBe(false);
      const env = { ...process.env }; for (const key of Object.keys(parsed)) delete env[key];
      const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', "import { loadEnvFile } from 'node:process'; loadEnvFile(); console.log(JSON.stringify(Object.fromEntries(JSON.parse(process.argv[1]).map(key => [key, process.env[key]]))))", JSON.stringify(Object.keys(parsed))], { cwd: dir, env, encoding: 'utf8' });
      expect({ status: loaded.status, stderr: loaded.stderr }).toEqual({ status: 0, stderr: '' });
      expect(JSON.parse(loaded.stdout)).toEqual(parsed);
    }
  });

  it('preserves real native selection, operation provenance and ledger graph across new inode identity', async () => {
    const f = await fixture(), repos = createRepositories(f.database), claim = repos.control.attachRuntime('native-source');
    const x = repos.execution.bind(claim), fence = { sessionId: 'native', runId: 'run_native' };
    x.createSession({ id: fence.sessionId, runId: fence.runId, agentId: 'agent', state: 'idle', cwd: '/tmp', source: 'lark', sourceId: 'cli_bbb:chat:native', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    const expected = { nativeCreationId: 'creation', sessionKey: 'native', agent: 'agent', command: ['unused'], cwd: '/tmp', executionDomain: 'local' };
    const root = x.beforeControlledOperation(fence, { resourceId: 'factory', driverInstanceId: 'driver' });
    const native = x.reserveNativeContext(fence, { resourceId: 'native_resource', parentResourceId: root.resourceId, expected });
    x.confirmNativeContext(fence, native.resourceId, native.revision, { ...expected, acpxRecordId: 'native', backendSessionId: 'backend', defaults: { model: 'model' } });
    x.creationFinished(fence, root.resourceId, root.revision, 'created');
    const selection = repos.execution.getNativeContext('native'), resources = repos.execution.getResources('native');
    claim.release(); repos.close();
    split({ ...f, apply: true });
    const target = createRepositories(join(f.output, 'cli_bbb/dutydeck.db'));
    try {
      expect(target.execution.getNativeContext('native')).toEqual(selection);
      expect(target.execution.getResources('native')).toEqual(resources);
      const other = createRepositories(join(f.output, 'cli_aaa/dutydeck.db'));
      try { expect(other.execution.getResources('native')).toEqual([]); } finally { other.close(); }
    } finally { target.close(); }
  });

  it('keeps an unverified local driver blocked after partition and real runtime initialization', async () => {
    const f = await fixture();
    const source = createRepositories(f.database), claim = source.control.attachRuntime('source');
    const x = source.execution.bind(claim), fence = { sessionId: 'blocked', runId: 'run_blocked' };
    x.createSession({ id: fence.sessionId, runId: fence.runId, agentId: 'agent', state: 'idle', cwd: '/tmp', source: 'lark', sourceId: 'cli_aaa:chat:blocked', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    let r = x.beforeCreate(fence, { resourceId: 'local_blocked', kind: 'local_only' });
    r = x.spawned(fence, r.resourceId, r.revision, { identityId: 'identity_blocked', kind: 'local_only', locator: { owner: 'runtime-adapter' } });
    r = x.creationFinished(fence, r.resourceId, r.revision, 'created');
    const block = JSON.stringify({ ...fence, reason: 'stop unverified' });
    await source.config.set(`runtime_driver_stop_block:${fence.sessionId}`, block);
    claim.release(); source.close();
    const original = use(f.database, db => db.prepare('SELECT json FROM driver_resources WHERE id=?').get('local_blocked')!.json);
    split({ ...f, apply: true });
    const repos = createRepositories(join(f.output, 'cli_aaa/dutydeck.db'));
    const factory = vi.fn(() => { throw new Error('must not start any driver'); });
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, driverFactory: factory });
    try {
      await runtime.initialize([{ id: 'agent', name: 'Agent', command: 'unused', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }]);
      await expect(runtime.restart('blocked')).rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
      expect(factory).not.toHaveBeenCalled();
      expect(await repos.config.get('runtime_driver_stop_block:blocked')).toBe(block);
      expect(use(join(f.output, 'cli_aaa/dutydeck.db'), db => db.prepare('SELECT json FROM driver_resources WHERE id=?').get('local_blocked')!.json)).toBe(original);
    } finally { await runtime.shutdown(); repos.close(); }
  });

  it.each(['missing', 'incomplete'])('rejects v2 with %s legacy startup configuration before retiring the source', async mode => {
    const f = await fixture();
    use(f.database, db => {
      db.exec("UPDATE configuration_authority SET authority='v2'");
      if (mode === 'missing') db.exec("DELETE FROM configs WHERE key='lark.bots'");
      else db.prepare("UPDATE configs SET value=? WHERE key='lark.bots'").run(JSON.stringify([{ appId: 'cli_aaa', name: 'A', appSecret: 'a' }]));
    });
    expect(split(f).blockers).toContain('BOT_STARTUP_CONFIG_UNSUPPORTED:cli_bbb');
    expect(() => split({ ...f, apply: true })).toThrow('BOT_STARTUP_CONFIG_UNSUPPORTED');
    expect(existsSync(f.output)).toBe(false);
    expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
  });

  it('refuses live and unknown process identities without modifying source or writing outputs', async () => {
    const f = await fixture();
    for (const identity of [currentProcessIdentity(), { ...currentProcessIdentity(), host: 'different-host' }]) {
      use(f.database, db => { db.exec('DELETE FROM dutydeck_access'); db.prepare('INSERT INTO dutydeck_access VALUES (?,?)').run('owner', JSON.stringify(identity)); });
      expect(() => split({ ...f, apply: true })).toThrow('SOURCE_OWNER_NOT_PROVEN_DEAD');
      expect(existsSync(f.output)).toBe(false);
      expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
    }
  });

  it('cleans failed staging and leaves the source unretired', async () => {
    const f = await fixture(), original = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (/^CREATE TABLE [\"]?sessions/.test(sql)) throw new Error('injected destination failure');
      return original.call(this, sql);
    });
    try { expect(() => split({ ...f, apply: true })).toThrow('injected destination failure'); } finally { spy.mockRestore(); }
    expect(existsSync(f.output)).toBe(false);
    expect(readdirSync(join(f.database, '..')).some(name => name.includes('.staging-'))).toBe(false);
    expect(use(f.database, db => db.prepare("SELECT value FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
  });

  it('rejects database-relative secret files and conflicting existing peer ports', async () => {
    const f = await fixture();
    expect(() => split({ ...f, apply: true, peers: [{ id: 'tag', name: 'Tag', url: 'http://127.0.0.1:4401' }] })).toThrow('INVALID_OR_CONFLICTING_PEER');
    use(f.database, db => db.exec("UPDATE secret_refs SET provider='local-file-v1' WHERE id='secret_aaa'"));
    expect(split(f).blockers).toContain('SECRET_PROVIDER_UNSUPPORTED:local-file-v1:secret_aaa');
  });

  it('refuses ambiguous state, live attempts, unknown populated tables and orphan references', async () => {
    const f = await fixture();
    use(f.database, db => { db.exec("INSERT INTO configs VALUES ('future_runtime:unknown','{}'); CREATE TABLE unknown_state(id TEXT); INSERT INTO unknown_state VALUES ('x'); UPDATE sessions SET source='other' WHERE id='a'; UPDATE tasks SET status='running' WHERE id='t_b'"); });
    const p = split(f); expect(p.blockers).toEqual(expect.arrayContaining(['CONFIG_OWNERSHIP_UNKNOWN:future_runtime:unknown', 'UNSUPPORTED_NONEMPTY_TABLE:unknown_state', 'SESSION_OWNERSHIP_UNKNOWN:a', 'TASK_ACTIVE:t_b']));
    expect(() => split({ ...f, apply: true })).toThrow('MIGRATION_BLOCKED'); expect(existsSync(f.output)).toBe(false);
  });
});

it('partitions registered global, bot and session keys by their declared scope', async () => {
  const f = await fixture();
  const repos = createRepositories(f.database);
  try {
    await repos.config.set('token_efficiency', '{}');
    await repos.config.set('session_name:b', 'B');
    await repos.config.set('dutydeck.bot_agent_model.cli_aaa.claude', '{}');
    await repos.config.set('lark.pin.cli_aaa.om_1', '{"pinned":true}');
  } finally { repos.close(); }

  expect(split(f).blockers).toEqual([]);
  split({ ...f, apply: true });
  for (const shard of ['web', 'cli_aaa', 'cli_bbb']) {
    use(join(f.output, shard, 'dutydeck.db'), db => {
      const get = (key: string) => db.prepare('SELECT value FROM configs WHERE key=?').get(key)?.value;
      expect(get('token_efficiency')).toBe('{}');
      expect(get('dutydeck.bot_agent_model.cli_aaa.claude')).toBe(shard === 'cli_aaa' ? '{}' : undefined);
      expect(get('session_name:b')).toBe(shard === 'cli_bbb' ? 'B' : undefined);
      expect(get('lark.pin.cli_aaa.om_1')).toBe(shard === 'cli_aaa' ? '{"pinned":true}' : undefined);
    });
  }
});

/** 每个机器人两张结果卡：一张已整理成结论，一张还在排队。 */
async function conclusions(f: Awaited<ReturnType<typeof fixture>>) {
  const bots = [
    { appId: 'cli_aaa', session: 'a', text: '支付超时是连接池打满，处理口令 alphaonly', pending: '库存对账延迟 alphapending' },
    { appId: 'cli_bbb', session: 'b', text: '登录失败是证书过期，处理口令 bravoonly', pending: '搜索索引重建 bravopending' }
  ];
  const repos = createRepositories(f.database), time = '2026-01-01T00:00:00.000Z';
  try {
    // 夹具里原有的卡先整理掉，之后只剩这里登记的。
    for (const entry of repos.conclusions.pending(100)) repos.conclusions.settle(entry);
    for (const { appId, session, text, pending } of bots) {
      const card = (kind: string, title: string) => repos.channelMappings.save({ id: `card_${kind}_${session}`, channel: `lark-card:${appId}`, externalId: `om_${kind}_${session}`, sessionId: session, extra: JSON.stringify({ task_name: title }), createdAt: time });
      await card('done', text);
      for (const entry of repos.conclusions.pending(100).filter(item => item.mappingId === `card_done_${session}`)) repos.conclusions.settle(entry,
        { appId, chatId: `oc_${session}`, sessionId: session, messageId: `om_done_${session}`, taskId: `t_${session}`, startedAt: 1, title: '怎么处理', summary: text }, [{ packId: 'alarm', match: `match_${session}`, fields: { rule: `rule_${session}` } }]);
      await card('queued', pending);
      await repos.config.set(`lark.conclusion-refs.t_${session}`, JSON.stringify([{ group: '示例群', date: '2026-01-01' }]));
      await repos.config.set(`lark.foreign-user.${appId}.ou_guest`, time);
    }
  } finally { repos.close(); }
  return bots;
}

it('moves each bot past conclusions, their index and pending cards only into its own partition', async () => {
  const f = await fixture(false), bots = await conclusions(f);
  expect(split(f).blockers).toEqual([]);
  split({ ...f, apply: true });
  for (const bot of bots) {
    const other = bots.find(item => item !== bot)!, file = join(f.output, bot.appId, 'dutydeck.db');
    const bytes = readFileSync(file);
    expect(bytes.includes(bot.text)).toBe(true);
    // 另一方的整句、单词、两字词元、会话的关联键都不在文件里；全文索引的内部表也算。
    for (const leaked of [other.text, other.pending, ...other.text.match(/[a-z]+only/g)!, ...other.pending.match(/[a-z]+pending/g)!, `match_${other.session}`, bot.session === 'a' ? '证书' : '连接']) expect(bytes.includes(leaked), leaked).toBe(false);
    const repos = createRepositories(file);
    try {
      const find = (target: typeof bot, query: string) => repos.conclusions.search({ appId: target.appId, chatIds: ['oc_a', 'oc_b'], query, perChat: 5 }).map(item => item.summary);
      const [chinese, word] = bot.session === 'a' ? ['连接池', 'alphaonly'] : ['证书过期', 'bravoonly'];
      // 中文和英文都能查到，每条只出现一次。
      expect(find(bot, chinese)).toEqual([bot.text]); expect(find(bot, word)).toEqual([bot.text]);
      expect(find(other, bot.session === 'a' ? '证书过期' : '连接池')).toEqual([]);
      expect(repos.conclusions.correlated({ appId: bot.appId, chatIds: [`oc_${bot.session}`], packId: 'alarm', match: `match_${bot.session}`, before: 2, limit: 5 })).toHaveLength(1);
      // 没整理完的卡跟着走，启动后再整理；重新整理已有的一条也不会多出一份。
      const queued = repos.conclusions.pending(100);
      expect(queued.map(item => item.mapping?.id)).toEqual([`card_queued_${bot.session}`]);
      const value = { appId: bot.appId, chatId: `oc_${bot.session}`, sessionId: bot.session, messageId: `om_queued_${bot.session}`, startedAt: 2, title: '怎么处理', summary: bot.pending };
      repos.conclusions.settle(queued[0]!, value);
      expect(find(bot, bot.pending)).toEqual([bot.pending]);
      await repos.channelMappings.save((await repos.channelMappings.get(`lark-card:${bot.appId}`, `om_done_${bot.session}`))!);
      repos.conclusions.settle(repos.conclusions.pending(1)[0]!, { ...value, messageId: `om_done_${bot.session}`, summary: bot.text });
      expect(find(bot, word)).toEqual([bot.text]);
      expect(await repos.config.get(`lark.conclusion-refs.t_${bot.session}`)).toBeTruthy(); expect(await repos.config.get(`lark.conclusion-refs.t_${other.session}`)).toBeUndefined();
      expect(await repos.config.get(`lark.foreign-user.${bot.appId}.ou_guest`)).toBeTruthy(); expect(await repos.config.get(`lark.foreign-user.${other.appId}.ou_guest`)).toBeUndefined();
    } finally { repos.close(); }
  }
  const web = readFileSync(join(f.output, 'web', 'dutydeck.db'));
  for (const { text, pending } of bots) for (const leaked of [text, pending]) expect(web.includes(leaked)).toBe(false);
  use(join(f.output, 'web', 'dutydeck.db'), db => { for (const table of ['lark_conclusions', 'lark_conclusion_keys', 'lark_conclusion_queue', 'lark_conclusions_fts_docsize']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, table).toBe(0); });
});

it('moves each bot team memory and rebuilds its index only in its own partition', async () => {
  const f = await fixture(false, ['cli_aaa', 'cli_bbb'].map(appId => [`ses_tm_${appId}`, 'lark-team-memory', `${appId}:team-memory`] as const)), bots = [{ appId: 'cli_aaa', text: '支付服务依赖连接池 alphaonly', waiting: '等着整理 alphawaiting' }, { appId: 'cli_bbb', text: '登录服务依赖证书 bravoonly', waiting: '等着整理 bravowaiting' }];
  const source = createRepositories(f.database);
  try {
    for (const { appId, text, waiting } of bots) {
      source.teamMemory.enqueue([text, waiting].map((value, index) => ({ appId, chatId: `oc_${appId}`, messageId: `om_${appId}_${index}`, text: value, topic: 'om_t', sentAt: index })), 1);
      source.teamMemory.commit({ appId, messageIds: [`om_${appId}_0`], operations: [{ op: 'new', kind: 'fact', content: text, sources: [`om_${appId}_0`] }], names: {}, chatNames: {}, now: 1 });
    }
  } finally { source.close(); }
  expect(split(f).blockers).toEqual([]);
  split({ ...f, apply: true });
  for (const bot of bots) {
    const other = bots.find(item => item !== bot)!, file = join(f.output, bot.appId, 'dutydeck.db'), bytes = readFileSync(file);
    for (const leaked of [other.text, other.waiting, ...other.text.match(/[a-z]+only/g)!]) expect(bytes.includes(leaked), leaked).toBe(false);
    const repos = createRepositories(file);
    try {
      expect(repos.teamMemory.search(bot.appId, bot.text, 5)).toMatchObject([{ item: { number: 1, content: bot.text, sources: [{ quote: bot.text }] } }]);
      expect(await repos.sessions.get(`ses_tm_${bot.appId}`)).toBeTruthy(); expect(await repos.sessions.get(`ses_tm_${other.appId}`)).toBeUndefined();
      expect(repos.teamMemory.chats(bot.appId)).toMatchObject([{ pending: 1 }]); expect(repos.teamMemory.chats(other.appId)).toEqual([]);
    } finally { repos.close(); }
  }
  const web = readFileSync(join(f.output, 'web', 'dutydeck.db'));
  for (const { text, waiting } of bots) for (const leaked of [text, waiting]) expect(web.includes(leaked)).toBe(false);
});

it('leaves out conclusions whose card is gone and blocks one that points at another bot', async () => {
  const f = await fixture(false); await conclusions(f);
  use(f.database, db => db.exec("DELETE FROM channel_mappings WHERE id='card_done_a'"));
  expect(split(f).blockers).toEqual([]);
  expect(split(f).counts.lark_conclusions).toEqual({ source: 2, cli_bbb: 1 });
  use(f.database, db => db.exec("UPDATE lark_conclusions SET app_id='cli_aaa' WHERE session_id='b'"));
  expect(split(f).blockers).toEqual([expect.stringMatching(/^CROSS_SHARD_REFERENCE:lark_conclusions:/)]);
  expect(() => split({ ...f, apply: true })).toThrow('MIGRATION_BLOCKED');
});

it('prints split usage with plain Node', () => {
  const result = spawnSync(process.execPath, ['scripts/split-bot-runtimes.mts', '--help'], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Usage: node scripts/split-bot-runtimes.mts');
});

it('blocks splitting a model configuration backed by a local secret file', async () => {
  const f = await fixture();
  const key = 'dutydeck.bot_agent_model.cli_aaa.claude';
  const repos = createRepositories(f.database);
  try {
    const provider = new LocalFileSecretProvider(secretDirectoryForDatabase(f.database), { createDirectory: true });
    const agent = agentConfigSchema.parse({ id: 'claude', name: 'Claude', command: process.execPath, cwd: dirname(f.database) });
    const settings = new AgentModelSettings(repos, [agent], provider);
    expect(await settings.set('claude', { apiKey: 'fixture-key' }, 'cli_aaa')).toMatchObject({ apiKeyAvailable: true });
  } finally { repos.close(); }
  const reason = 'SECRET_PROVIDER_UNSUPPORTED:local-file-v1:' + key;
  expect(split(f).blockers).toContain(reason);
  expect(() => split({ ...f, apply: true })).toThrow(reason);
  expect(existsSync(f.output)).toBe(false);
  expect(use(f.database, db => db.prepare("SELECT key FROM configs WHERE key='dutydeck.bot_process_migration'").get())).toBeUndefined();
});

it.each([
  ['case', 'case.1', true], ['origin', 'origin:tenant', true], ['origin', 'origin:tenant', false]
] as const)('uses the complete session ID for %s / %s (short ID exists: %s)', async (short, full, hasShort) => {
  const f = await fixture(true, [
    [full, 'lark', 'cli_bbb:chat:thread'],
    ...(hasShort ? [[short, 'lark', 'cli_aaa:chat:thread'] as const] : [])
  ]);
  use(f.database, db => {
    const insert = db.prepare('INSERT INTO configs VALUES (?, ?)');
    insert.run('session_name:' + full, 'name for ' + full);
    if (hasShort) insert.run('session_name:' + short, 'name for ' + short);
  });
  expect(split(f).blockers).toEqual([]);
  split({ ...f, apply: true });
  for (const shard of ['cli_aaa', 'cli_bbb', 'web']) use(join(f.output, shard, 'dutydeck.db'), db => {
    const name = (id: string) => db.prepare('SELECT value FROM configs WHERE key=?').get('session_name:' + id)?.value;
    expect(name(full)).toBe(shard === 'cli_bbb' ? 'name for ' + full : undefined);
    expect(name(short)).toBe(hasShort && shard === 'cli_aaa' ? 'name for ' + short : undefined);
  });
});

it('blocks a session key when only the shorter session exists', async () => {
  const f = await fixture();
  use(f.database, db => db.prepare('INSERT INTO configs VALUES (?,?)').run('session_name:a.missing', 'unknown'));
  expect(split(f).blockers).toContain('ORPHAN_SESSION_REFERENCE:a.missing');
});

it('blocks a composite key when two complete session IDs fit the key', async () => {
  const f = await fixture(true, [['a.b', 'lark', 'cli_bbb:chat:thread']]);
  use(f.database, db => db.prepare('INSERT INTO configs VALUES (?,?)').run('plan.web.a.b.task', '{}'));
  expect(split(f).blockers).toContain('CONFIG_OWNERSHIP_UNKNOWN:plan.web.a.b.task');
});
