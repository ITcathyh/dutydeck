# Requester docs credential provider

A self-contained example of `credentialProviders`. It lets a shared bot read a fictional docs system with the bot account and write to it only as the person who asked. There is no real service behind it; the integration test runs it against a local fake.

The docs system is expected to implement:

- `GET /oauth/authorize?client_id&redirect_uri&state`: the user signs in there and is sent back to `redirect_uri` with `code` and `state`.
- `POST /oauth/token` with `grant_type: authorization_code`: returns `{ "refresh_token", "account" }`.
- `POST /oauth/token` with `grant_type: refresh_token` and `scope: read|write`: returns `{ "access_token", "expires_in", "refresh_token"? }`, or 401 when the grant is no longer valid.
- `POST /oauth/revoke` with `token`.

Set up:

```bash
dutydeck plugin install ./examples/plugins/requester-docs
printf %s "$CLIENT_SECRET" | dutydeck settings plugin-binding secret-set requester-docs client-a --value-fd 0
```

Then create a binding for a bot or group with `endpoint`, `client_id`, the `client_secret` reference and, if reads use the bot account, a `bot_token` reference. `identity_mode` selects whose identity is used. The bot also needs a public HTTPS Web address, because the requester signs in through it.

An Agent then uses `credential run requester-docs/docs -- <command>` for reads and adds `--write` for changes. The command receives `DOCS_URL` and `DOCS_TOKEN`.

## Writing as the machine owner

`command.mjs` shows a strict `resolveCommand`. It accepts `docs records list|create|update|delete` and `docs tables alter` with exact options, and refuses everything else. The host then runs `docs-cli.mjs` itself, so the Agent never holds the token:

```bash
dutydeck settings plugin-binding set requester-docs --app <appId> \
  'config={"endpoint":"https://docs.example","client_id":"<client id>","owner_login_file":"/home/<user>/.docs/login.json"}' \
  'secrets={"client_secret":"plugin.requester-docs.client-a"}' \
  'credentials={"docs":{"operations":{"create":"owner","update":"owner"},"owner":{"openId":"ou_owner","resources":["tbl_shared"]}}}'
```

The plugin reads the owner's existing login file (`{ "access_token" }`) for each command. Dutydeck neither copies nor stores it, and no Web address or redirect URL is needed for this mode.

Numbers in `--data` must survive JSON exactly: integers beyond 2^53 - 1 and values such as `1e400` are refused, because they would be written differently from what was confirmed. Send long ids as strings.

An Agent then uses `credential run requester-docs/docs --hosted -- docs records create --table tbl_shared --data '{"title":"..."}'`.

## Permissions

In the split mode the bot token must be read-only in the docs system. Dutydeck does not inspect what the command does with it.
