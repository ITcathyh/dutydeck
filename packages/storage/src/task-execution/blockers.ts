import {
  backgroundSource, dutydeckSessionKinds, runtimeStateKeys, taskExecutionSchemas,
  type DriverResource, type ExecutionBlocker, type ExecutionController, type LegacyRetirementReceipt, type ResourceCheckRef
} from '@dutydeck/shared';
import { createConfigReader } from '../config-reader.js';
import { assertConfigWrite } from '../config-write.js';
import { resolveExecutionWorkspace, type ExecutionWorkspaceIdentity } from '../execution-workspace.js';
import { LEGACY_RETIREMENT_NOTICE } from '../helpers.js';
import type { ExecutionRepositoryContext } from './context.js';
import { fail, hash, json, legacyResourceId, parse, parseStored, receiptEvidenceValid, same, sameController, stable } from './helpers.js';

/** Resource readers, safety predicates and admission blockers of the execution ledger. */
export function createExecutionBlockers(ctx: ExecutionRepositoryContext) {
  const { db, cached, session } = ctx;
  const configReader = createConfigReader(db);

  const validateResource = (value: unknown): DriverResource => {
    const r = parseStored(taskExecutionSchemas.resource, value);
    const provenance = r.creationProvenance;
    const closure = r.creationClosure;
    if (provenance && (r.kind !== 'operation' || !same(provenance.controller, r.controller))) fail('RESOURCE_CREATION_PROVENANCE_INVALID');
    if (closure && (!provenance || !['pending', 'unknown'].includes(r.stage) || r.revision !== closure.expectedRevision + 1
      || closure.provenanceDigest !== hash(stable(provenance)) || !same(closure.evidence.creator, provenance.creator))) fail('RESOURCE_CREATION_CLOSURE_INVALID');
    if (r.identity && (r.kind === 'operation' || r.identity.kind !== r.kind)) fail('RESOURCE_IDENTITY_CONFLICT');
    if (r.purpose && (r.kind !== 'remote' || !r.nativeExpected || !r.driverInstanceId)) fail('NATIVE_CONTEXT_INVALID');
    if (r.nativeReplacement && r.purpose !== 'acp_native_context') fail('NATIVE_CONTEXT_INVALID');
    if(r.purpose==='acp_native_context'&&r.identity) {
      const identity=parseStored(taskExecutionSchemas.nativeIdentitySchema,r.identity.locator),{acpxRecordId,backendSessionId,agentSessionId,defaults,...expected}=identity;
      if(!same(expected,r.nativeExpected)||r.identity.identityId!==`native_${hash(stable([r.resourceId,identity]))}`)fail('NATIVE_CONTEXT_IDENTITY_CONFLICT');
    }
    if(r.nativeBindings?.some(binding=>r.purpose!=='acp_native_context'||binding.sessionId!==r.sessionId||binding.context.resourceId!==r.resourceId||binding.context.identityId!==r.identity?.identityId||binding.context.originRunId!==r.runId))fail('NATIVE_CONTEXT_BINDING_INVALID');
    return r;
  };
  // Admission rereads every competing session's resources on each pass. Validation is a pure function of the
  // stored text, so identical text reuses the validated result. Callers mutate what they read, so each read
  // decodes a fresh copy of it (JSON, like the stored row, and cheaper than structuredClone).
  const validatedResources = new Map<string, string>();
  const readResource = (row: unknown): DriverResource | undefined => {
    if (!row) return;
    const stored = (row as { json: string }).json;
    const known = validatedResources.get(stored);
    if (known !== undefined) return JSON.parse(known) as DriverResource;
    const value = validateResource(JSON.parse(stored));
    if (validatedResources.size >= 4096) validatedResources.clear();
    const validated = json(value);
    validatedResources.set(stored, validated === stored ? stored : validated);
    return value;
  };
  const resourceById = cached('SELECT json FROM driver_resources WHERE id=?');
  const scopedResource = cached('SELECT json FROM driver_resources WHERE id=? AND session_id=?');
  const getResource = (sessionId: string, resourceId: string) => {
    const value = readResource(scopedResource.get(resourceId, sessionId));
    if (value && (value.sessionId !== sessionId || value.resourceId !== resourceId)) fail('RESOURCE_SCOPE_CONFLICT');
    return value;
  };
  const resourcesBySession = cached('SELECT json FROM driver_resources WHERE session_id=? ORDER BY rowid');
  const resource = (resourceId: string) => readResource(resourceById.get(resourceId));
  const resources = (sessionId: string, stored?: unknown[]) => (stored ?? resourcesBySession.all(sessionId)).map(row => readResource(row)!);
  const assertChecks = (sessionId: string, checks: ResourceCheckRef[]) => {
    for (const check of checks) {
      const r = resource(check.resourceId);
      if (!r || r.sessionId !== sessionId || r.revision !== check.expectedRevision || r.observations.at(-1)?.observationId !== check.observationId) fail('RESOURCE_OBSERVATION_CONFLICT');
    }
  };
  const steeringBlockers = (sessionId: string): ExecutionBlocker[] => (cached("SELECT task_id FROM task_steering_operations WHERE session_id=? AND state IN ('pending','unknown')").all(sessionId) as Array<{task_id:string}>).map(row => ({code:'STEERING_DELIVERY_UNKNOWN',sessionId,taskId:row.task_id}));
  // A manual settlement can deliberately retain an unknown outcome while releasing
  // admission. Only unresolved attempts (or missing ledger evidence) still hold it.
  const unresolvedUnknownTask = (sessionId: string) => cached(`SELECT t.id FROM tasks t
    LEFT JOIN task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
    WHERE t.session_id=? AND t.status='reconcile_required' AND (a.id IS NULL OR a.state!='settled')
    ORDER BY t.created_at,t.rowid LIMIT 1`).get(sessionId) as {id:string}|undefined;
  const resourceSafe = (r: DriverResource, owner?: ExecutionController): boolean => {
    if (r.purpose === 'acp_native_context') return Boolean(r.nativeReplacement || r.stage === 'created' && r.identity);
    if (r.kind === 'operation') return r.stage === 'created' || r.stage === 'not_created' || Boolean(r.creationClosure);
    if (r.stage === 'pending' && !(r.identity && r.observations.at(-1)?.state==='gone')) return false;
    if (r.stage === 'not_created' && !r.identity) return true;
    const observation = r.observations.at(-1);
    if (observation?.state === 'gone') return true;
    return Boolean(owner && sameController(r.holder ?? r.controller, owner) && r.stage === 'created' && r.identity && observation?.state === 'live');
  };
  const externalBlockers = (sessionId: string, stored?: Array<{ key: string; value: string }>): ExecutionBlocker[] => {
    const result: ExecutionBlocker[] = [];
    const rows = stored ?? cached("SELECT key,value FROM configs WHERE key IN (?,?) OR (key>=? AND key<?)").all(runtimeStateKeys.driverStopBlock.key(sessionId), runtimeStateKeys.workspace.key(sessionId), runtimeStateKeys.verification.sessionPrefix(sessionId), runtimeStateKeys.verification.sessionUpperBound(sessionId)) as Array<{ key: string; value: string }>;
    for (const row of rows) {
      if (row.key === runtimeStateKeys.driverStopBlock.key(sessionId) && row.value === '') continue;
      try {
        const v = JSON.parse(row.value);
        if (row.key.startsWith(runtimeStateKeys.driverStopBlock.prefix)) result.push({ sessionId, code: 'DRIVER_STOP_BLOCKED' });
        else if (row.key.startsWith(runtimeStateKeys.workspace.prefix) && ['preparing', 'cleaning', 'failed'].includes(v.state)) result.push({ sessionId, code: 'WORKSPACE_RECOVERY_REQUIRED' });
        else if (row.key.startsWith(runtimeStateKeys.verification.prefix)) {
          if (!v || v.sessionId !== sessionId || !['running', 'passed', 'failed', 'timed_out', 'interrupted', 'unverified'].includes(v.status)) {
            result.push({ sessionId, code: 'RESOURCE_EVIDENCE_INVALID', detail: row.key });
          } else if (v.status === 'running') result.push({ sessionId, code: 'VERIFICATION_RESOURCE_UNKNOWN' });
        }
      } catch { result.push({ sessionId, code: 'RESOURCE_EVIDENCE_INVALID', detail: row.key }); }
    }
    return result;
  };
  const blockers = (sessionId: string, owner?: ExecutionController): ExecutionBlocker[] => [
    ...resources(sessionId).filter(r => !resourceSafe(r, owner)).map(r => ({ sessionId, resourceId: r.resourceId, code: 'DRIVER_RESOURCE_UNSAFE' })),
    ...externalBlockers(sessionId),
    ...(cached("SELECT 1 FROM task_attempts WHERE session_id=? AND state='legacy_unresolved' LIMIT 1").get(sessionId) ? [{ sessionId, code: 'LEGACY_MULTIPLE_EXECUTIONS' }] : [])
  ];
  const workspaceIdentity = (sessionId: string, freeze = false): ExecutionWorkspaceIdentity => {
    const current = resolveExecutionWorkspace(session(sessionId).cwd);
    const key = runtimeStateKeys.executionWorkspace.key(sessionId);
    const stored = configReader.get(key);
    if (stored !== undefined && !same(JSON.parse(stored), current)) fail('WORKSPACE_RESOURCE_IDENTITY_CHANGED');
    const workspace = configReader.get(runtimeStateKeys.workspace.key(sessionId));
    if (workspace !== undefined) {
      const value = JSON.parse(workspace);
      if (value.gitCommonDir && current.key !== `git:${value.gitCommonDir}`) fail('WORKSPACE_RESOURCE_IDENTITY_CHANGED');
    }
    if (stored === undefined && freeze) {
      const value = json(current);
      assertConfigWrite(db, key, value);
      cached('INSERT INTO configs(key,value) VALUES(?,?)').run(key, value);
    }
    return current;
  };
  const idleResourceSafe = (r: DriverResource, checks: ResourceCheckRef[], owner?: ExecutionController): boolean => {
    const check = checks.find(value => value.resourceId === r.resourceId);
    if (!owner || !check || r.revision !== check.expectedRevision || r.observations.at(-1)?.observationId !== check.observationId
      || r.observations.at(-1)?.state !== 'live' || r.stage !== 'created' || !r.identity || !sameController(r.holder ?? r.controller, owner)) return false;
    if (r.kind === 'local_only') return true;
    if (r.kind !== 'process') return false;
    const parent = r.parentResourceId ? resource(r.parentResourceId) : undefined;
    return Boolean(parent?.kind === 'operation' && parent.stage === 'created'
      && ['lifecycle','strict-context-restore'].includes(parent.operationScope?.kind ?? ''));
  };
  const readRetirementReceipt = (sessionId: string): LegacyRetirementReceipt | undefined => {
    const stored = configReader.get(runtimeStateKeys.legacyRetirement.key(sessionId));
    return stored !== undefined ? parse(runtimeStateKeys.legacyRetirement.value, JSON.parse(stored)) : undefined;
  };
  const retiredLegacyResourceSafe = (r: DriverResource): boolean => {
    if (r.kind !== 'legacy' || r.resourceId !== legacyResourceId(r.sessionId) || r.stage !== 'unknown'
      || r.controller.instanceId !== 'legacy_unverified' || r.controller.generation !== 0) return false;
    try {
      const receipt = readRetirementReceipt(r.sessionId);
      if (!receipt) return false;
      const { receiptId, ...content } = receipt, s = session(r.sessionId);
      if (!receiptEvidenceValid(receipt, s.id)) return false;
      const entity = (cached('SELECT entity FROM dutydeck_control WHERE id=1').get() as {entity:string}).entity;
      return receiptId === `legacy_retirement_${hash(stable(content))}` && receipt.sessionId === r.sessionId
        && receipt.runId === r.runId && s.runId === receipt.runId && receipt.databaseEntity === entity
        && s.protocol === receipt.protocol && s.state === 'stopped' && s.archivedAt === receipt.archivedAt
        && Boolean(s.error?.includes(LEGACY_RETIREMENT_NOTICE));
    } catch { return false; }
  };
  const ordinarySession = (id: string, source: string | null | undefined) =>
    (source === null || source === 'web' || source === 'cli' || source === 'lark') && !dutydeckSessionKinds.collaboration.idPattern.test(id);
  // A scheduled occurrence may share its origin conversation. Check the turn being admitted.
  const ordinaryTask = (id: string) => Boolean(cached("SELECT 1 FROM task_requests WHERE task_id=? AND namespace IN ('runtime','lark')").get(id));
  const workspaceBlockers = (sessionId: string, interactive: boolean, checks: ResourceCheckRef[] = [], owner?: ExecutionController, freeze = false, preparation?: ExecutionWorkspaceIdentity): ExecutionBlocker[] => {
    let identity: ExecutionWorkspaceIdentity;
    try { identity = preparation ?? workspaceIdentity(sessionId, freeze); }
    catch { return [{ code: 'WORKSPACE_RESOURCE_UNVERIFIABLE', sessionId }]; }
    const result: ExecutionBlocker[] = [];
    // 飞书记忆作业只写自己的记忆目录：不参与仓库互斥，只和在同一目录里执行的会话（包括其他记忆作业）互斥。
    const selfSource = preparation ? 'work_item' : (cached('SELECT source FROM sessions WHERE id=?').get(sessionId) as {source:string|null}|undefined)?.source;
    const independentDirectory = interactive && identity.key.startsWith('directory:') && ordinarySession(sessionId, selfSource);
    const orchestrated = (source: string | null | undefined) => source === 'work_item' || source === backgroundSource.leader;
    // LIKE is ASCII case-insensitive and treats '_' as a wildcard. Preserve its candidates whenever
    // stop/verification evidence could make a LIKE-only orphan produce a blocker.
    const requiresLikeCandidates = cached(`SELECT 1 FROM configs WHERE key GLOB '${runtimeStateKeys.verification.prefix}*' LIMIT 1`).get()
      || cached(`SELECT 1 FROM configs WHERE key GLOB '${runtimeStateKeys.driverStopBlock.prefix}*' AND value!='' LIMIT 1`).get();
    const candidates = (requiresLikeCandidates ? cached(`SELECT DISTINCT session_id FROM task_attempts WHERE state IN ('preparing','active','reconcile_required','legacy_unresolved')
      UNION SELECT session_id FROM tasks WHERE status='reconcile_required'
      ${preparation ? "UNION SELECT session_id FROM tasks WHERE status='queued'" : ''}
      UNION SELECT session_id FROM task_steering_operations WHERE state IN ('pending','unknown')
      UNION SELECT session_id FROM driver_resources
      UNION SELECT substr(key,length('${runtimeStateKeys.workspace.prefix}')+1) AS session_id FROM configs WHERE key LIKE '${runtimeStateKeys.workspace.prefix}%'
      UNION SELECT substr(key,length('${runtimeStateKeys.driverConfiguration.prefix}')+1) AS session_id FROM configs WHERE key LIKE '${runtimeStateKeys.driverConfiguration.prefix}%' AND value!=''
      UNION SELECT id AS session_id FROM sessions WHERE id IN (SELECT substr(key,length('${runtimeStateKeys.driverStopBlock.prefix}')+1) FROM configs WHERE key LIKE '${runtimeStateKeys.driverStopBlock.prefix}%' AND value!='')
      UNION SELECT id AS session_id FROM sessions s WHERE EXISTS (SELECT 1 FROM configs WHERE key>=('${runtimeStateKeys.verification.prefix}'||s.id||':') AND key<('${runtimeStateKeys.verification.prefix}'||s.id||';'))`) : cached(`SELECT DISTINCT session_id FROM task_attempts WHERE state IN ('preparing','active','reconcile_required','legacy_unresolved')
      UNION SELECT session_id FROM tasks WHERE status='reconcile_required'
      ${preparation ? "UNION SELECT session_id FROM tasks WHERE status='queued'" : ''}
      UNION SELECT session_id FROM task_steering_operations WHERE state IN ('pending','unknown')
      UNION SELECT session_id FROM driver_resources
      UNION SELECT substr(key,length('${runtimeStateKeys.workspace.prefix}')+1) AS session_id FROM configs WHERE key GLOB '${runtimeStateKeys.workspace.prefix}*'
      UNION SELECT substr(key,length('${runtimeStateKeys.driverConfiguration.prefix}')+1) AS session_id FROM configs WHERE key GLOB '${runtimeStateKeys.driverConfiguration.prefix}*' AND value!=''
      UNION SELECT id AS session_id FROM sessions WHERE id IN (SELECT substr(key,length('${runtimeStateKeys.driverStopBlock.prefix}')+1) FROM configs WHERE key GLOB '${runtimeStateKeys.driverStopBlock.prefix}*' AND value!='')
      UNION SELECT id AS session_id FROM sessions s WHERE EXISTS (SELECT 1 FROM configs WHERE key>=('${runtimeStateKeys.verification.prefix}'||s.id||':') AND key<('${runtimeStateKeys.verification.prefix}'||s.id||';'))`)).all() as Array<{session_id:string}>;
    // Keep only raw rows for a bounded candidate chunk. Parsing and validation still happen below,
    // in candidate order and before any workspace comparison can discard that candidate.
    for (let offset = 0; offset < candidates.length; offset += 32) {
      const chunk = candidates.slice(offset,offset + 32).map(row => row.session_id);
      const ids = chunk.filter(otherId => otherId !== sessionId);
      if (!ids.length) continue;
      const placeholders = ids.map(() => '?').join(','), idValues = ids.map(() => '(?)').join(',');
      const sources = new Map((cached(`SELECT id,source FROM sessions WHERE id IN (${placeholders})`).all(...ids) as Array<{id:string;source:string|null}>).map(row => [row.id,row.source]));
      const unresolvedBySession = new Map<string,{taskId:string;attemptId:string;state:string}>();
      for (const row of cached(`WITH ids(session_id) AS (VALUES ${idValues})
        SELECT a.session_id,a.task_id AS taskId,a.id AS attemptId,a.state FROM ids JOIN task_attempts a ON a.rowid=(
          SELECT rowid FROM task_attempts WHERE session_id=ids.session_id AND state IN ('preparing','active','reconcile_required','legacy_unresolved')
            ORDER BY state LIMIT 1
        )`).all(...ids) as Array<{session_id:string;taskId:string;attemptId:string;state:string}>) {
        unresolvedBySession.set(row.session_id,row);
      }
      // Preserve the order from the original (session_id,created_at) index, including ties.
      const queuedBySession = new Map<string,{id:string}>(), unknownBySession = new Map<string,{id:string}>();
      const taskRows = cached(`WITH ids(session_id) AS (VALUES ${idValues})
        SELECT ids.session_id,'unknown' AS kind,u.id FROM ids JOIN tasks u ON u.rowid=(
          SELECT t.rowid FROM tasks t LEFT JOIN task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
            WHERE t.session_id=ids.session_id AND t.status='reconcile_required' AND (a.id IS NULL OR a.state!='settled')
            ORDER BY t.created_at,t.rowid LIMIT 1
        )`).all(...ids) as Array<{session_id:string;kind:'unknown'|'queued';id:string}>;
      if (preparation) taskRows.push(...cached(`WITH ids(session_id) AS (VALUES ${idValues})
        SELECT ids.session_id,'queued' AS kind,q.id FROM ids JOIN tasks q ON q.rowid=(
          SELECT rowid FROM tasks WHERE session_id=ids.session_id AND status='queued' ORDER BY created_at,rowid LIMIT 1
        )`).all(...ids) as Array<{session_id:string;kind:'unknown'|'queued';id:string}>);
      for (const row of taskRows) {
        if (row.kind === 'queued') queuedBySession.set(row.session_id,{id:row.id});
        else unknownBySession.set(row.session_id,{id:row.id});
      }
      const steeringBySession = new Map<string,ExecutionBlocker[]>();
      for (const row of cached(`SELECT session_id,task_id FROM task_steering_operations WHERE session_id IN (${placeholders}) AND state IN ('pending','unknown')`).all(...ids) as Array<{session_id:string;task_id:string}>) {
        const values = steeringBySession.get(row.session_id) ?? [];
        values.push({code:'STEERING_DELIVERY_UNKNOWN',sessionId:row.session_id,taskId:row.task_id});steeringBySession.set(row.session_id,values);
      }
      const resourcesBySession = new Map<string,unknown[]>();
      for (const row of cached(`SELECT session_id,json FROM driver_resources WHERE session_id IN (${placeholders}) ORDER BY rowid`).all(...ids) as Array<{session_id:string;json:string}>) {
        const values = resourcesBySession.get(row.session_id) ?? [];values.push(row);resourcesBySession.set(row.session_id,values);
      }
      const exactConfigs = cached(`SELECT key,value FROM configs WHERE key IN (${ids.map(() => '?,?,?').join(',')})`).all(...ids.flatMap(id => [
        runtimeStateKeys.driverStopBlock.key(id),runtimeStateKeys.workspace.key(id),runtimeStateKeys.driverConfiguration.key(id)
      ])) as Array<{key:string;value:string}>;
      const verificationConfigs = cached(`SELECT key,value FROM configs WHERE ${ids.map(() => '(key>=? AND key<?)').join(' OR ')}`).all(...ids.flatMap(id => [
        runtimeStateKeys.verification.sessionPrefix(id),runtimeStateKeys.verification.sessionUpperBound(id)
      ])) as Array<{key:string;value:string}>;
      const configsBySession = new Map<string,Array<{key:string;value:string}>>();
      for (const row of [...exactConfigs,...verificationConfigs]) for (const id of ids) {
        if ([runtimeStateKeys.driverStopBlock.key(id),runtimeStateKeys.workspace.key(id),runtimeStateKeys.driverConfiguration.key(id)].includes(row.key) || row.key.startsWith(runtimeStateKeys.verification.sessionPrefix(id))) {
          const values = configsBySession.get(id) ?? [];values.push(row);configsBySession.set(id,values);
        }
      }
      for (const otherId of chunk) {
        if (otherId === sessionId) continue;
        const otherSource = sources.get(otherId);
        const directoryOnly = selfSource === backgroundSource.memory || otherSource === backgroundSource.memory;
        const unresolved = unresolvedBySession.get(otherId);
        const queued = preparation ? queuedBySession.get(otherId) : undefined;
        const unknown = unknownBySession.get(otherId);
        const steering = steeringBySession.get(otherId) ?? [];
        const recorded = resources(otherId,resourcesBySession.get(otherId) ?? []);
        const notExited = recorded.filter(r => !resourceSafe(r) && !retiredLegacyResourceSafe(r));
        const unsafe = notExited.filter(r => !idleResourceSafe(r,checks,owner));
        const storedConfigs = configsBySession.get(otherId) ?? [];
        const configuration = storedConfigs.find(row => row.key === runtimeStateKeys.driverConfiguration.key(otherId));
        const externalRows = storedConfigs.filter(row => row.key === runtimeStateKeys.driverStopBlock.key(otherId) || row.key === runtimeStateKeys.workspace.key(otherId) || row.key.startsWith(runtimeStateKeys.verification.sessionPrefix(otherId)));
        // Only workspace maintenance and verification use the plain directory itself.
        // A normal conversation owns its own terminal, pending input and task outcome.
        const otherTask = unresolved?.taskId ?? unknown?.id ?? steering[0]?.taskId;
        const independent = independentDirectory && ordinarySession(otherId, otherSource) && !notExited.some(r => r.kind === 'legacy')
          && (!otherTask || ordinaryTask(otherTask));
        const external = independent
          ? externalBlockers(otherId,externalRows.filter(row => row.key !== runtimeStateKeys.driverStopBlock.key(otherId)))
          : [...externalBlockers(otherId,externalRows),...(configuration?.value ? [{code:'DRIVER_CONFIGURATION_UNKNOWN',sessionId:otherId}] : [])];
        if (!external.length && (independent || !unresolved && !queued && !unknown && !steering.length && !unsafe.length)) continue;
        let other: ExecutionWorkspaceIdentity;
        try { other = workspaceIdentity(otherId, freeze); }
        catch {
          const frozen = configReader.get(runtimeStateKeys.executionWorkspace.key(otherId));
          let knownKey: string | undefined, knownPath: string | undefined;
          try { const known = frozen !== undefined ? JSON.parse(frozen) : undefined; knownKey = known?.key; knownPath = known?.cwd?.path; } catch { /* Corrupt identity remains unknown. */ }
          if (directoryOnly ? knownPath && knownPath !== identity.cwd.path : knownKey && knownKey !== identity.key) continue;
          result.push({code:'WORKSPACE_RESOURCE_UNVERIFIABLE',sessionId:otherId});continue;
        }
        if (directoryOnly ? other.cwd.path !== identity.cwd.path : other.key !== identity.key) continue;
        if (independent) { result.push(...external); continue; }
        // ORDER BY state selects active, legacy_unresolved and preparing before reconcile_required.
        const onlyUnknown = unresolved ? unresolved.state === 'reconcile_required' : Boolean(unknown);
        if (onlyUnknown && !orchestrated(selfSource) && !orchestrated(otherSource)
          && recorded.length && !notExited.length && !external.length && !steering.length && !queued) continue;
        if (unresolved || queued || unknown || steering.length) result.push({code:'WORKSPACE_EXECUTION_BUSY',sessionId:otherId,...(unresolved ? {taskId:unresolved.taskId,attemptId:unresolved.attemptId} : unknown ? {taskId:unknown.id} : queued ? {taskId:queued.id} : {taskId:steering[0]!.taskId})});
        result.push(...unsafe.map(r => ({code:'WORKSPACE_PHYSICAL_RESOURCE_UNSAFE',sessionId:otherId,resourceId:r.resourceId})),...external);
      }
    }
    return result;
  };
  // Count actual claims and unresolved execution resources, never pure accepted queues.
  const assertWorkItemCapacity = (sessionId: string, checks: ResourceCheckRef[], owner: ExecutionController) => {
    if (session(sessionId).source !== 'work_item') return;
    const binding = cached('SELECT config_key FROM work_item_sessions WHERE session_id=? ORDER BY config_key LIMIT 1').get(sessionId) as {config_key:string}|undefined;
    const candidates = cached(`SELECT DISTINCT s.id,w.config_key FROM sessions s
      LEFT JOIN work_item_sessions w ON w.session_id=s.id
      WHERE s.source='work_item' AND s.id!=? AND (
        EXISTS (SELECT 1 FROM task_attempts a WHERE a.session_id=s.id AND a.state IN ('preparing','active','reconcile_required','legacy_unresolved'))
        OR EXISTS (SELECT 1 FROM tasks t LEFT JOIN task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
          WHERE t.session_id=s.id AND t.status='reconcile_required' AND (a.id IS NULL OR a.state!='settled'))
        OR EXISTS (SELECT 1 FROM task_steering_operations o WHERE o.session_id=s.id AND o.state IN ('pending','unknown'))
        OR EXISTS (SELECT 1 FROM driver_resources r WHERE r.session_id=s.id)
        OR EXISTS (SELECT 1 FROM configs c WHERE c.key='${runtimeStateKeys.driverStopBlock.prefix}'||s.id AND c.value!=''))`).all(sessionId) as Array<{id:string;config_key:string|null}>;
    const occupied = candidates.filter(row => cached("SELECT 1 FROM task_attempts WHERE session_id=? AND state IN ('preparing','active','reconcile_required','legacy_unresolved') LIMIT 1").get(row.id)
      || unresolvedUnknownTask(row.id) || steeringBlockers(row.id).length || externalBlockers(row.id).length
      || resources(row.id).some(resource => !resourceSafe(resource) && !retiredLegacyResourceSafe(resource) && !idleResourceSafe(resource,checks,owner)));
    if (new Set(occupied.map(row => row.id)).size >= 6 || binding && new Set(occupied.filter(row => row.config_key === binding.config_key).map(row => row.id)).size >= 3) fail('WORK_ITEM_CAPACITY_BLOCKED');
  };
  return {
    resource, getResource, resources, assertChecks, steeringBlockers, unresolvedUnknownTask, resourceSafe, externalBlockers, blockers,
    workspaceIdentity, readRetirementReceipt, ordinaryTask, workspaceBlockers, assertWorkItemCapacity
  };
}
