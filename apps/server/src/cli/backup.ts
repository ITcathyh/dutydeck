import { createConfigReader } from '@dutydeck/storage/helpers';
import Database from 'better-sqlite3';
import { createHash, type Hash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { BACKUP_SCHEMA_VERSION, backupSqlite, restoreQuarantinePath, withOfflineDatabase } from '@dutydeck/storage';
import { sha256Hex } from '../platform/hash.js';
import { treeDigest } from '../plugins/store.js';

const exclusions = [
  'External credential files only (.env, local secret-provider files and private-key files); full SQLite is retained and may contain authentication tokens, signing keys and private content',
  'Agent executables, native CLI sessions, external worktrees and working directories',
  'External services, machine-specific environment and systemd configuration',
  'Plugin runtime data, trigger tokens, legacy mutable packages and staging directories',
  'Derived memory/decision views, terminal state and deployment history',
  'Unreferenced artifact snapshots and temporary snapshot files'
];
const entrySchema = z.object({ path: z.string(), kind: z.enum(['file', 'directory']), mode: z.number().int().min(0).max(0o777), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();
const manifestSchema = z.object({
  format: z.literal('dutydeck-offline-backup'), version: z.literal(1), createdAt: z.string(),
  schema: z.number().int(), database: z.literal('dutydeck.db'),
  consistency: z.literal('offline-database-and-plugin-locks'),
  entries: z.array(entrySchema), missing: z.array(z.string()), excluded: z.array(z.string())
}).strict();
export type BackupManifest = z.infer<typeof manifestSchema>;
function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('Invalid backup JSON document'); }
}
let digestBuffer: Buffer | undefined;
function hashFile(hash: Hash, file: string): Hash {
  // All reads and hash updates run synchronously, so component checks share one bounded buffer.
  const buffer = digestBuffer ??= Buffer.allocUnsafe(128 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (let size = readSync(fd, buffer); size; size = readSync(fd, buffer)) hash.update(buffer.subarray(0, size));
    return hash;
  } finally { closeSync(fd); }
}
const digest = (file: string) => hashFile(createHash('sha256'), file).digest('hex');
function safePath(root: string, path: string): string {
  if (!path || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || isAbsolute(path)) throw new Error('Unsafe backup component path');
  const absolute = resolve(root, path);
  if (!absolute.startsWith(`${resolve(root)}${sep}`)) throw new Error('Backup component escapes its root');
  let cursor = resolve(root);
  for (const part of path.split('/')) {
    cursor = join(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error('Symbolic links are not accepted in backups');
  }
  return absolute;
}
function regularRoot(path: string): string {
  const absolute = resolve(path);
  if (lstatSync(absolute).isSymbolicLink() || !statSync(absolute).isDirectory()) throw new Error('Expected a real directory');
  return realpathSync(absolute);
}
function newDestination(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute) || (() => { try { lstatSync(absolute); return true; } catch { return false; } })()) throw new Error('Destination already exists; overwriting is not supported');
  // Resolve the parent once; staging and publication stay on the same filesystem.
  return join(regularRoot(dirname(absolute)), basename(absolute));
}
function publish(stage: string, target: string): void {
  // mkdir is the atomic no-replace reservation; rename only replaces our empty directory.
  mkdirSync(target, { mode: 0o700 });
  try { renameSync(stage, target); } catch (error) { try { rmdirSync(target); } catch { /* Preserve anything another process placed here. */ } throw error; }
}
const integrityLinesShown = 5;
function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
function schemaRecoveryGuidance(database: string, actualVersion: number): string {
  const command = `dutydeck database execution-status --database ${shellArgument(database)}`;
  return `\nRead-only inspection:\n${command}\nUse a Dutydeck build that supports schema ${actualVersion}, or stop all writers and restore a known-good backup into a separate new directory with dutydeck backup restore --archive <backup-archive> --target <new-restored-directory>. Restoring a backup discards all writes made after that backup; switching to older code is not a database rollback.`;
}
function assertSupportedSchema(file: string): void {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const version = (db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version;
    if (version !== BACKUP_SCHEMA_VERSION) throw new Error(`Unsupported or mismatched database schema: database schema version ${version}; this build supports schema version ${BACKUP_SCHEMA_VERSION}.${schemaRecoveryGuidance(file, version)}`);
  } finally { db.close(); }
}
function validateSqlite(db: Database.Database, file: string, expectedSchema: number): void {
  const integrity = (db.pragma('integrity_check') as Array<{ integrity_check: string }>).map(row => row.integrity_check);
  const violations = db.pragma('foreign_key_check') as Array<{ table: string }>;
  const intact = integrity.length === 1 && integrity[0] === 'ok';
  if (!intact || violations.length) {
    // 保留原前缀；只附 integrity_check 的前几行和违反外键的表名、条数，不输出行内容。
    const details: string[] = [];
    if (!intact) details.push(`integrity_check: ${integrity.slice(0, integrityLinesShown).join('; ')}${integrity.length > integrityLinesShown ? ` (+${integrity.length - integrityLinesShown} more)` : ''}`);
    if (violations.length) {
      const counts = new Map<string, number>();
      for (const { table } of violations) counts.set(table, (counts.get(table) ?? 0) + 1);
      details.push(`foreign_key_check: ${[...counts].map(([table, count]) => `${table} ${count}`).join(', ')}`);
    }
    throw new Error(`SQLite integrity or foreign key check failed: ${details.join('; ')}`);
  }
  const version = (db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version;
  if (version !== expectedSchema || version !== BACKUP_SCHEMA_VERSION) throw new Error(`Unsupported or mismatched database schema: database schema version ${version}; this build supports schema version ${BACKUP_SCHEMA_VERSION}; archive manifest expects ${expectedSchema}.${schemaRecoveryGuidance(file, version)}`);
}
const snapshotSchema = z.object({ version: z.literal(1), id: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
function referencedSnapshots(db: Database.Database): Array<{ path: string; size: number; sha256: string }> {
  return createConfigReader(db).list('artifact.snapshot.', { ignoreAsciiCase: true }).map(row => {
    let value: z.infer<typeof snapshotSchema>;
    try { value = snapshotSchema.parse(JSON.parse(row.value)); } catch { throw new Error('Invalid artifact snapshot metadata'); }
    if (row.key !== `artifact.snapshot.${value.id}`) throw new Error('Artifact snapshot identity mismatch');
    return { path: `artifact-snapshots/${value.id}.bin`, size: value.size, sha256: value.sha256 };
  });
}
function validateSnapshots(root: string, manifest: BackupManifest, snapshots: ReturnType<typeof referencedSnapshots>): void {
  const referenced = new Set(snapshots.map(snapshot => snapshot.path));
  if (manifest.entries.some(entry => entry.path.startsWith('artifact-snapshots/') && !referenced.has(entry.path))) throw new Error('Unreferenced artifact snapshot component');
  for (const snapshot of snapshots) {
    const file = safePath(root, snapshot.path), entry = manifest.entries.find(entry => entry.path === snapshot.path);
    if (!entry || entry.kind !== 'file' || !existsSync(file)) throw new Error('Referenced artifact snapshot is missing');
    if (statSync(file).size !== snapshot.size || digest(file) !== snapshot.sha256) throw new Error('Artifact snapshot size or hash mismatch');
  }
}
function copyComponent(source: string, target: string, path: string, entries: BackupManifest['entries']): void {
  const from = safePath(source, path), to = safePath(target, path), info = lstatSync(from);
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink !== 1)) throw new Error('Backup components must be regular files or directories without links');
  if (info.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    entries.push({ path, kind: 'directory', mode: info.mode & 0o777 });
    for (const name of readdirSync(from).sort()) copyComponent(source, target, `${path}/${name}`, entries);
  } else {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    copyFileSync(from, to); chmodSync(to, 0o600);
    entries.push({ path, kind: 'file', mode: info.mode & 0o777, sha256: digest(to) });
  }
}
function containsSymbolicLinks(directory: string): boolean {
  return readdirSync(directory).some(name => {
    const path = join(directory, name), info = lstatSync(path);
    return info.isSymbolicLink() || info.isDirectory() && containsSymbolicLinks(path);
  });
}
async function withPluginLocks<T>(dataDir: string, action: () => Promise<T>): Promise<T> {
  const directory = safePath(dataDir, 'plugins');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const locks: Database.Database[] = [];
  try {
    for (const name of ['.config-lock.sqlite', '.binding-lock.sqlite']) {
      const path = safePath(dataDir, `plugins/${name}`);
      const lock = new Database(path, { timeout: 0 }); locks.push(lock);
      lock.exec('BEGIN IMMEDIATE'); chmodSync(path, 0o600);
    }
    return await action();
  } finally { for (const lock of locks.reverse()) lock.close(); }
}

export async function createBackup(options: { database: string; dataDir: string; output: string; busyTimeoutMs?: number }): Promise<{ status: 'offline-backup'; archive: string; missing: string[]; excluded: string[] }> {
  const dataDir = regularRoot(options.dataDir), database = realpathSync(options.database), output = newDestination(options.output);
  if (dirname(database) !== dataDir || lstatSync(resolve(options.database)).isSymbolicLink()) throw new Error('Explicit database must be a regular file directly inside the explicit data directory');
  if (output === dataDir || output.startsWith(`${dataDir}${sep}`)) throw new Error('Backup output must be outside the source data directory');
  assertSupportedSchema(database);
  const stage = mkdtempSync(join(dirname(output), '.dutydeck-backup-')); chmodSync(stage, 0o700);
  const manifest: BackupManifest = { format: 'dutydeck-offline-backup', version: 1, createdAt: new Date().toISOString(), schema: BACKUP_SCHEMA_VERSION, database: 'dutydeck.db', consistency: 'offline-database-and-plugin-locks', entries: [], missing: [], excluded: exclusions };
  try {
    await withPluginLocks(dataDir, () => withOfflineDatabase(database, async () => {
      const stagedDatabase = join(stage, manifest.database);
      await backupSqlite(database, stagedDatabase);
      const db = new Database(stagedDatabase);
      let snapshots: ReturnType<typeof referencedSnapshots>;
      try {
        db.pragma('journal_mode=DELETE');
        validateSqlite(db, stagedDatabase, manifest.schema);
        snapshots = referencedSnapshots(db);
      } finally { db.close(); }
      manifest.entries.push({ path: manifest.database, kind: 'file', mode: 0o600, sha256: digest(stagedDatabase) });
      for (const snapshot of snapshots) {
        if (!existsSync(safePath(dataDir, snapshot.path))) throw new Error('Referenced artifact snapshot is missing');
        copyComponent(dataDir, stage, snapshot.path, manifest.entries);
      }
      validateSnapshots(stage, manifest, snapshots);
      for (const name of ['plugins.lock.json', 'bindings.json', '.config.json']) {
        const path = `plugins/${name}`;
        if (existsSync(safePath(dataDir, path))) copyComponent(dataDir, stage, path, manifest.entries);
      }
      const lockPath = safePath(dataDir, 'plugins/plugins.lock.json');
      if (existsSync(lockPath)) {
        const lock = readJson(lockPath) as { version: number; plugins: Record<string, { active?: { id: string }; candidate?: { id: string }; previous?: { id: string } }> };
        if (lock.version !== 1 || !lock.plugins || typeof lock.plugins !== 'object') throw new Error('Unsupported plugin lock format');
        const copied = new Set<string>();
        for (const [name, entry] of Object.entries(lock.plugins)) {
          if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Unsafe plugin name');
          if (!entry.active || entry.active.id === 'legacy') manifest.missing.push(`Mutable legacy plugin package: ${name}`);
          for (const artifact of [entry.active, entry.candidate, entry.previous]) {
            if (!artifact || artifact.id === 'legacy') continue;
            if (!/^[a-f0-9]{64}$/.test(artifact.id)) throw new Error('Invalid immutable plugin identity');
            const path = `plugins/.artifacts/${name}/${artifact.id}`, source = safePath(dataDir, path);
            if (copied.has(path)) continue;
            if (!existsSync(source)) { manifest.missing.push(`Missing immutable plugin artifact: ${name}/${artifact.id}`); continue; }
            if (await treeDigest(source) !== artifact.id) throw new Error('Immutable plugin artifact hash mismatch');
            if (containsSymbolicLinks(source)) {
              manifest.missing.push(`Immutable plugin package with symbolic links (not copied): ${name}/${artifact.id}`);
              copied.add(path); continue;
            }
            copyComponent(dataDir, stage, path, manifest.entries); copied.add(path);
            if (await treeDigest(source) !== artifact.id) throw new Error('Immutable plugin artifact changed during backup');
          }
        }
      }
    }, options));
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    // Publish only archives that pass the same preflight as a later inspect or restore.
    inspectBackup(stage);
    publish(stage, output);
    return { status: 'offline-backup', archive: output, missing: [...manifest.missing, ...manifest.excluded], excluded: manifest.excluded };
  } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
}

function validateArtifacts(root: string, manifest: BackupManifest): void {
  const entries = new Map(manifest.entries.map(entry => [entry.path, entry]));
  for (const entry of manifest.entries) {
    const match = /^plugins\/\.artifacts\/([a-zA-Z0-9_-]+)\/([a-f0-9]{64})$/.exec(entry.path);
    if (!match) continue;
    const hash = createHash('sha256');
    const visit = (suffix: string) => {
      const path = suffix ? `${entry.path}/${suffix}` : entry.path;
      const component = entries.get(path);
      if (!component) throw new Error('Missing immutable artifact component');
      hash.update(JSON.stringify([suffix, component.mode, component.kind]));
      const file = safePath(root, path);
      if (component.kind === 'directory') for (const name of readdirSync(file).sort()) visit(suffix ? `${suffix}/${name}` : name);
      else hashFile(hash, file);
    };
    visit('');
    if (hash.digest('hex') !== match[2]) throw new Error('Immutable plugin artifact identity mismatch');
  }
}

/** Read-only preflight: this never opens a repository, migrates, or starts a runtime. */
export function inspectBackup(archive: string): { status: 'quarantined'; manifest: BackupManifest; missing: string[] } {
  const root = regularRoot(archive);
  const manifest = manifestSchema.parse(readJson(safePath(root, 'manifest.json')));
  if (manifest.schema !== BACKUP_SCHEMA_VERSION) throw new Error(`Unsupported backup schema: backup manifest schema version ${manifest.schema}; this build supports schema version ${BACKUP_SCHEMA_VERSION}.${schemaRecoveryGuidance(join(root, manifest.database), manifest.schema)}`);
  const paths = new Set<string>();
  let databaseBytes: Buffer | undefined;
  for (const entry of manifest.entries) {
    if (paths.has(entry.path) || entry.path === 'manifest.json') throw new Error('Duplicate or reserved backup component');
    paths.add(entry.path);
    if (entry.path !== 'dutydeck.db' && !entry.path.startsWith('plugins/') && !/^artifact-snapshots\/[a-f0-9]{64}\.bin$/.test(entry.path)) throw new Error('Unexpected backup component');
    const file = safePath(root, entry.path), info = lstatSync(file);
    if (entry.kind === 'directory') {
      if (!info.isDirectory()) throw new Error('Backup component type or hash mismatch');
    } else {
      if (!info.isFile() || info.nlink !== 1 || !entry.sha256) throw new Error('Backup component type or hash mismatch');
      if (entry.path === manifest.database) databaseBytes = readFileSync(file);
      const actualHash = entry.path === manifest.database && databaseBytes ? sha256Hex(databaseBytes) : digest(file);
      if (actualHash !== entry.sha256) throw new Error('Backup component type or hash mismatch');
    }
  }
  if (!paths.has(manifest.database)) throw new Error('Missing database component');
  const visit = (path: string) => {
    for (const name of readdirSync(path)) {
      const file = join(path, name), rel = relative(root, file).split(sep).join('/'), info = lstatSync(file);
      if (info.isSymbolicLink()) throw new Error('Symbolic links are not accepted in backups');
      if (rel !== 'manifest.json' && !paths.has(rel) && ![...paths].some(candidate => candidate.startsWith(`${rel}/`))) throw new Error('Unlisted backup component');
      if (info.isDirectory()) visit(file);
    }
  };
  visit(root);
  const database = join(root, manifest.database);
  // Check the bytes hashed above, isolated from SQLite sidecar files.
  const db = new Database(databaseBytes ?? readFileSync(database), { readonly: true });
  databaseBytes = undefined;
  try {
    validateSqlite(db, database, manifest.schema);
    validateArtifacts(root, manifest);
    validateSnapshots(root, manifest, referencedSnapshots(db));
  } finally { db.close(); }
  return { status: 'quarantined', manifest, missing: [...manifest.missing, ...exclusions] };
}

export function restoreBackup(options: { archive: string; target: string }): { status: 'quarantined'; target: string; database: string; missing: string[] } {
  const target = newDestination(options.target), archive = regularRoot(options.archive);
  const { manifest, missing } = inspectBackup(archive);
  const stage = mkdtempSync(join(dirname(target), '.dutydeck-restore-')); chmodSync(stage, 0o700);
  try {
    for (const entry of manifest.entries) {
      const source = safePath(archive, entry.path), destination = safePath(stage, entry.path);
      if (entry.kind === 'directory') mkdirSync(destination, { recursive: true, mode: 0o700 });
      else { mkdirSync(dirname(destination), { recursive: true, mode: 0o700 }); copyFileSync(source, destination); chmodSync(destination, 0o600); }
    }
    // Revalidate the copied bytes before any database changes or publication.
    copyFileSync(join(archive, 'manifest.json'), join(stage, 'manifest.json')); chmodSync(join(stage, 'manifest.json'), 0o600);
    inspectBackup(stage);
    const database = join(stage, manifest.database), db = new Database(database);
    try {
      const info = statSync(database);
      db.transaction(() => {
        db.prepare('DELETE FROM dutydeck_access').run();
        db.prepare("UPDATE dutydeck_control SET version=version+1,phase='idle',maintenance=NULL,runtime=NULL,instance=NULL,entity=? WHERE id=1").run(`${info.dev}:${info.ino}`);
      }).immediate();
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
    for (const entry of [...manifest.entries].reverse()) if (entry.path.startsWith('plugins/.artifacts/')) chmodSync(safePath(stage, entry.path), entry.mode);
    writeFileSync(restoreQuarantinePath(database), JSON.stringify({ version: 1, status: 'quarantined', missing, execution: 'disabled; unknown outcomes are preserved and never automatically replayed' }, null, 2), { mode: 0o600 });
    const restored = new Database(database, { readonly: true, fileMustExist: true });
    try { validateSqlite(restored, database, manifest.schema); } finally { restored.close(); }
    rmSync(join(stage, 'manifest.json'));
    publish(stage, target);
    return { status: 'quarantined', target, database: join(target, manifest.database), missing };
  } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
}
