# @dutydeck/plugin-sdk

Self-contained author contracts for Dutydeck API version 1. No server or private workspace dependency is required.

```ts
import { definePlugin } from '@dutydeck/plugin-sdk';
export default definePlugin(api => {
  api.registerQuery({
    name: 'project-name', description: 'Read the bound project name', version: '1',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    resource: (_input, binding) => String(binding.config.project),
    execute: async (_input, { binding }) => ({ project: String(binding.config.project) })
  });
});
```

Declare `apiVersion: 1`, `providers: "dist/index.mjs"` and typed `bindingConfig` in `.dutydeck-plugin/plugin.json`. Compile the entrypoint before packaging. Query/action grants default to deny and are configured by the installation administrator. Use `binding.getSecret` for declared secret fields; do not expose credentials in results.

Action authors return a durable receipt and keep execution/reconciliation semantics stable within their declared `version`. `actionId` comes from the host; reconciliation preserves the original identity, binding and handler contract.

Provider authors can also use the independent `CiProvider` and `PluginResultTool` contracts with `api.registerCiProvider` and `api.registerResultTool`. These types are defined in this package so provider entrypoints do not need a server or private shared dependency.

`api.registerCredentialProvider` connects an external system that a shared bot reaches as the bot account or as the person who asked (`CredentialProvider`). Declare the same id under `credentialProviders` in the manifest with its identity mode and the environment variables it may set. The host verifies the requester, stores each person's grant separately and passes only the current one to `issue`. Do not cache credentials across requesters, honour `signal`, and return a read-only credential for `access: 'read'` when reads and writes use different identities. To let administrators choose an identity per operation, declare `operations` and implement `resolveCommand`: return the operation, every exact resource id and a command rebuilt from what was parsed, or `undefined` whenever anything is unexpected. The host checks the scope and runs that command itself. Operation ids use lowercase letters, digits and hyphens, and an administrator's confirmation rule for the same id applies before a credential is obtained. This is not a sandbox; see the plugin guide for the boundary.

`api.registerFollowupProvider` lets the weekly todo patrol read team todos from an external system (`FollowupProvider`). `list` returns every open item, the recently closed ones and every item that has `signalKeys`; throw when the read fails and return `complete: false` when it is partial. Set `userMessage` on a thrown error to tell the administrator what to fix; other error content stays hidden. Give an owner's `id` as the id in your system; `name` is only shown and never used to identify anyone. If you provide `signals`, store the `signalKey` of an added item and return it in `signalKeys`: the host keeps no record of its own and would otherwise raise the same signal twice. Omit fields you do not know, because malformed items void the whole read. `write.command` only describes a change: the host resolves and runs it through a credential provider of the same plugin that declares `operations`, so there is no second write path and no delete. Implement the optional `target` so that only configuration changes that affect the data return the patrol to preview, and the optional `write.notice` to tell the person who clicked why a write failed or what was left out. Throw from `write.command` with a `userMessage` when the configuration is too incomplete to write; it runs before the host looks for an equal todo, so keep it free of side effects. Implement `write.title` when titles are stored differently from what was given. When a change has `ownerRequired`, fail without writing if the owner cannot be written. `examples/plugins/team-todos` is a complete example backed by a local JSON file.

`api.registerTeamMemoryProvider` tells team memory what matters in your business (`TeamMemoryProvider`). `guidance` (up to 2000 characters) is added to the organizing prompt. The optional `accept` returns `false` to skip a message; it receives only `chatId`, `messageId`, `text`, `rootId`, `threadId` and `sentAt`, and an exception or more than 2 seconds counts as accepted. The optional, synchronous `chatName` returns the group name the model sees, so that labels in it are not mistaken for business objects; the original name is used when it throws or returns an empty or non-string value, and is always the one stored and displayed. Collection, review and storage stay with the host, and the plugin's install scope decides which bots it affects: no binding is needed, and binding configuration is not read (use the install-level `api.config`). A disabled binding on a bot or group switches it off there.

Plugin installation unpacks the package without installing npm dependencies. Bundle runtime imports (including `definePlugin`) into your provider before publishing, e.g. `esbuild src/index.ts --bundle --platform=node --format=esm --outfile=dist/index.mjs`. Include the bundle and manifest in npm files and do not externalize this SDK. Type-only imports require no SDK runtime dependency.

A query may explicitly opt in to direct chat commands by declaring `commandOutput: 'chat'` (`PluginChatQuery`). Its `execute` receives either the usual task identity or a host-authenticated `PluginCommandIdentity` with `kind: 'command'`, `eventId`, actor, bot, chat and workspace. Check `'kind' in context.identity` before accessing task fields. Queries without this opt-in retain the original `PluginQuery` task-only contract; action identities are unchanged.

Declare a command in `commands/ticket-status.md` with frontmatter `query: status` and `argument: ticket`, plus optional `description` and `argument-hint`, and an empty body. The remaining command text is passed unchanged (apart from outer whitespace) as the single string property `ticket`; normal schema validation applies. A query must be registered in the same plugin and opt in to chat output. Prompt commands keep their Markdown body and `$ARGUMENTS` behavior. Include `commands` in the npm package files.

The host verifies the current binding, actor, read effect, exact resource and tool grants before execution and again before exposing results. A chat/talk permission alone grants no business resource access. Queries run within the host's time/output budgets; replies use the originating chat, a stable delivery key and one UTF-8/JSON-bounded text message, with a truncation notice if needed. Returned values are public to that chat: never opt in private exports, credentials or per-user confidential results. Use `PluginResultTool` for private file delivery.

In Lark groups, a bot can invoke a direct chat query by explicitly mentioning the receiving bot. The host uses the sending bot's own `open_id` in the receiving app as the channel actor. This requires a binding for that group and an exact `read`/`invoke` resource grant, along with current chat access and the bot turn guard.

Direct commands persist an inbound claim before execution. Repeated events do not execute or deliver again. A restart during execution or delivery leaves an unknown command receipt and never automatically starts a model or replays the query; the user may issue a new event to query again. A provider that performs writes must register an action and use the existing action ledger instead. This does not add a service-child RPC interface; direct commands use the same registered provider query as task tools.
