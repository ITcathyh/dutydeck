import { readFile } from 'node:fs/promises';

// acpx imports the ACP protocol SDK at the top of its client module, and the SDK builds its whole zod schema
// set on load (~20 MB of heap, ~200 ms). Hosts that never start an ACP session don't need it, so the bundle
// loads it when the first agent launches: the static import becomes bindings that launch-support fills in,
// which every launch awaits before it creates a connection.
export const acpSdk = '@agentclientprotocol/sdk';
export const lazyAcpSdkPlugin = {
  name: 'dutydeck-lazy-acp-sdk',
  setup(buildApi) {
    buildApi.onLoad({ filter: /[\\/]acpx[\\/]dist[\\/][^\\/]+\.js$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      if (!source.includes(`"${acpSdk}"`)) return undefined;
      const imports = [...source.matchAll(new RegExp(`^import \\{([^}]+)\\} from "${acpSdk.replace('/', '\\/')}";$`, 'gm'))];
      const launches = source.split('\n\tasync ensureLaunchSupport(plan, resourceScope) {\n').length - 1;
      if (imports.length !== 1 || launches !== 1 || source.split(`"${acpSdk}"`).length !== 2) {
        throw new Error(`${args.path}: expected one ${acpSdk} import and one ensureLaunchSupport; update the lazy ACP SDK rewrite in lazy-acp-sdk.mjs`);
      }
      const bindings = imports[0][1].split(',').map(name => name.trim()).filter(Boolean).map(name => name.split(/\s+as\s+/));
      const local = bindings.map(([imported, alias]) => alias ?? imported);
      const pattern = bindings.map(([imported, alias]) => alias ? `${imported}: ${alias}` : imported).join(', ');
      return {
        loader: 'js',
        contents: source
          .replace(imports[0][0], `let ${local.join(', ')};\nconst loadAcpSdk = async () => { ({ ${pattern} } = await import("${acpSdk}")); };`)
          .replace('\n\tasync ensureLaunchSupport(plan, resourceScope) {\n', '\n\tasync ensureLaunchSupport(plan, resourceScope) {\n\t\tawait loadAcpSdk();\n')
      };
    });
  }
};
