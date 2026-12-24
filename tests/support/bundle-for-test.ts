import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, transform, type PluginBuild } from 'esbuild';
import { lazyAcpSdkPlugin } from '../../apps/server/scripts/lazy-acp-sdk.mjs';
import { loadWorkspaceEntries } from '../../scripts/workspace-entries.mjs';

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const server = join(workspaceRoot, 'apps/server');
const cliEntries = { cli: join(server, 'src/cli.ts'), 'internal-agent-cli': join(server, 'src/internal-agent-cli.ts') };
const workspaceEntries = loadWorkspaceEntries() as Record<string, string>;
// Native addons and the Feishu SDK (which reads its own package.json) must stay external.
// Only the CLI bundles acpx/runtime to defer loading its SDK, as in the server build.
const externalModules = new Set(['better-sqlite3', 'node-pty', 'acpx/runtime', '@larksuiteoapi/node-sdk']);

function packageRoot(path: string) {
  for (let directory = dirname(path); directory !== dirname(directory); directory = dirname(directory)) {
    if (existsSync(join(directory, 'package.json'))) return directory;
  }
  return workspaceRoot;
}

/**
 * Bundles a TypeScript entry (the CLI or a test fixture) from source once, for tests that spawn it many times:
 * starting it through the TypeScript loader costs one to three seconds per process, which load turns into
 * timeouts. Workspace packages resolve to their sources, so no pnpm build is needed. The bundle is written inside
 * the entry's package, where its remaining bare imports resolve as they do for the source. Call cleanup in afterAll.
 */
export async function bundleForTest(label: string, entry: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const cli = Object.entries(cliEntries).find(([, path]) => path === entry)?.[0];
  // A full run owns both entry points until the last worker exits.
  const shared = process.env.DUTYDECK_TEST_CLI_DIR;
  if (cli && shared) return { path: join(shared, cli + '.mjs'), cleanup: async () => {} };
  const directory = await mkdtemp(join(packageRoot(entry), `.test-${label}-`));
  const path = join(directory, cli ? cli + '.mjs' : 'bundle.mjs');
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    await build({
      ...(cli ? {
        entryPoints: cliEntries, outdir: directory, outExtension: { '.js': '.mjs' },
        splitting: true, minify: true, keepNames: true
      } : { entryPoints: [entry], outfile: path }),
      bundle: true, format: 'esm', platform: 'node', target: 'node22',
      logLevel: 'error',
      banner: { js: "import { createRequire as __ddCreateRequire } from 'node:module'; const require = __ddCreateRequire(import.meta.url);" },
      plugins: [lazyAcpSdkPlugin, { name: 'workspace-sources', setup(builder: PluginBuild) {
        // Launcher paths are persisted: a bundled creator and the source-based restorer must use the same path.
        builder.onLoad({ filter: /[\\/]packages[\\/]acp-client[\\/]src[\\/]launch\.ts$/ }, async ({ path: sourcePath }) => ({
          contents: (await transform(await readFile(sourcePath, 'utf8'), {
            loader: 'ts', format: 'esm', target: 'node22',
            define: { 'import.meta.url': JSON.stringify(pathToFileURL(sourcePath).href) }
          })).code,
          loader: 'js'
        }));
        builder.onResolve({ filter: /^@dutydeck\// }, ({ path: specifier }) => {
          const path = workspaceEntries[specifier];
          return path ? { path } : undefined;
        });
        builder.onResolve({ filter: /^[^./]/ }, ({ path: specifier, resolveDir }) => {
          if (cli && specifier === 'acpx/runtime') return { path: createRequire(join(server, 'package.json')).resolve(specifier) };
          if (!externalModules.has(specifier)) return undefined;
          return { path: createRequire(join(resolveDir, 'noop.js')).resolve(specifier), external: true };
        });
      } }]
    });
  } catch (error) { await cleanup(); throw error; }
  return { path, cleanup };
}

/** Like bundleForTest, but bundles on first use only; register cleanup with afterAll. */
export function lazyBundleForTest(label: string, entry: string) {
  let pending: ReturnType<typeof bundleForTest> | undefined;
  return {
    path: async () => (await (pending ??= bundleForTest(label, entry))).path,
    cleanup: async () => { const bundle = await pending?.catch(() => undefined); await bundle?.cleanup(); }
  };
}

/** Bundles this checkout's CLI (apps/server/src/cli.ts), or another entry such as a test fixture. */
export function bundleCliForTest(label: string, entry = join(workspaceRoot, 'apps/server/src/cli.ts')) {
  return bundleForTest(label, entry);
}
