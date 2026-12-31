# CLI Reference <a id="cli-reference"></a>

> [← Back to README](../../README.en.md) · [All docs](../../README.en.md#docs) · [简体中文](../zh/cli.md)

Before ending a turn, agents can run `dutydeck session report --status waiting --question "一个具体问题"` or `--status blocked --summary "一句原因"`. These reports appear in Lark `/tasks`, the web attention list, and the first line of the result card. Starting the next turn or handling the task through existing actions clears the report. `ready` means done (no report is required by default); `dropped` means no action is needed. Continue using `session ask --choices` for fixed choices that block until answered.

Ordinary `session ask` generates a `requestId` and writes it to stderr before connecting. Stdout still contains only the answer; `--json` includes the identity. Use `--request-id` to supply an ID you have saved. Reusing an ID in the same session requires the same question, full body, choices, diff, replacement target, timeout, original task and attempt; conflicts are rejected and the deadline never moves. The default is 300 seconds, with a maximum of 86400 seconds for persistent ordinary questions. Legacy requests without an ID retain their one-hour limit; native permission requests retain their own deadlines.

```bash
dutydeck session ask "Continue checking?" --request-id check-1 --timeout 86400
# Read the saved question and answer after disconnection or a server restart:
dutydeck session ask-result check-1 --json
# Wait again while the original attempt remains valid, without publishing or dispatching again:
dutydeck session ask-wait check-1
```

`ask` / `ask-wait` exit codes: 0 means an answer was returned and the original attempt can continue, 124 means expired, 2 means invalid usage, and 3 means unavailable, cancelled or an ended/unknown original attempt. `ask-result` includes `continuation=available|ended|unknown`. A successful query only confirms that a record was read; a historical answer does not authorize the next shell command. Current session credentials, permissions and the original task/attempt must remain valid. Stopped or archived session credentials cannot query results. HTTP disconnection and service shutdown preserve the question; ending its original attempt, revocation or expiry prevents continuation. Answers commit before display; display failures neither lose an answer nor reopen voting.

To ask someone in Lark to review a change before choosing, run `dutydeck session ask` with both `--choices` and `--diff-file <file>` during an active Lark turn. The machine running this CLI command must use Linux. Supply a shareable, regular UTF-8 unified diff within the current directory, up to 32,000 characters. The command rejects links, binary data and detected credentials. See [how to answer a diff question in Lark](lark.md#diff-questions).

```bash
dutydeck session ask "Use this change?" --request-id review-v1 \
  --choices '[{"label":"Use change","value":"accept"},{"label":"Keep as is","value":"keep"}]' --diff-file change.diff
```

While `review-v1` is still pending, use credentials for the same Lark turn to submit the replacement. Give it a new request ID and use `--supersedes` to identify the old one.

```bash
dutydeck session ask "Use the updated change?" --request-id review-v2 --supersedes review-v1 \
  --choices '[{"label":"Use change","value":"accept"},{"label":"Keep as is","value":"keep"}]' --diff-file change-v2.diff
```

A valid replacement closes the old question before delivering the new one. The old card cannot accept a reply even if the replacement fails to arrive. If the old question was already handled, expired or belongs to another turn, the new version is not published.

ADHD Lark structured confirmations retain their existing 24-hour card, same-session new turn after a click, and deferred acknowledgement. They do not return an answer to the original call.

`dutydeck update [version]` accepts only an exact semver, not a range, tag, or option string. Without the argument it still resolves `latest` or an explicit `--dist-tag`. Installation, verification, and restart errors keep their original prefix and append `npm install --global @byted/dutydeck@<actual previous version> && dutydeck restart` as the manual rollback steps. This reinstalls the old package directly and does not depend on the old CLI understanding `update [version]`. If the previous version is missing or is not an exact semver, the error says that no safe command can be generated. Dutydeck never rolls back automatically or bypasses the deployment window.

During the pre-install task drain, every `update` progress, unverifiable-state, query-failure and timeout message describes an update. To skip that wait, use `dutydeck update --force`, not `restart --force`. Drain conditions and wording are shared with restart, but **update under systemd does not enable restart's recoverable-tmux preservation path**: those tasks must finish or be bypassed with `--force`; they are not automatically resent. Existing `restart` / `deploy` progress, errors and preservation policies are unchanged. When deploy cannot verify tasks or times out, rerun the original `dutydeck deploy` command with `--force`.

```bash
# Daemon
dutydeck start [--cwd /path] [--port 4310] [--host 0.0.0.0]
dutydeck status | restart | stop | doctor   # doctor warns when the daemon runs as root (in full-trust mode the Agent then has whole-machine access; if no running daemon is found it checks the current command) and when a model has no price, so usage caps do not cover it (configured bot models other than aliases such as `opus`, plus models the usage ledger failed to price in the last 30 days); it also notes a large share of free pages in the database file
dutydeck update                 # latest dist-tag
dutydeck update 1.2.3           # exact semver; mutually exclusive with --dist-tag
dutydeck update --dist-tag next # explicit dist-tag

# Immutable release deploy and cleanup
dutydeck deploy --source /path/to/checkout
dutydeck deploy prune --releases /path/to/releases --dry-run     # preview what would be deleted and the space freed
dutydeck deploy prune --releases /path/to/releases [--keep 5] [--include-unmarked]

# Autostart (Linux systemd --user / macOS launchd)
dutydeck autostart enable | status | disable
#   Both the Linux unit and the macOS LaunchAgent run `start --foreground` in the daemon root and append to .dutydeck/daemon/dutydeck.log.
#   systemd restarts it on crash (Restart=always); launchd restarts it after a non-zero exit (KeepAlive.SuccessfulExit=false, at most every 30 s),
#   not after a clean `dutydeck stop` and not while another instance is already running. LaunchAgents registered by older versions run in
#   background mode with no restart; `autostart status` reports them as drifted, so rerun `autostart enable` and log in again.
#   Under launchd, `dutydeck restart` drains and waits for tasks as usual, then runs `launchctl kickstart -k gui/<uid>/com.dutydeck.server`:
#   launchd stops the old process and starts a new one from the plist, which it keeps watching. Server flags on the command line cannot be
#   passed through; put them in the root `.env`. If the job is not loaded (for example autostart was disabled), the CLI starts a background
#   process as before.
#   PATH is merged, not replaced: rerunning enable writes the current shell's PATH (in order) followed by entries of the old unit/plist PATH
#   that are missing from it and still exist; duplicates keep their first position, Agent-session temp dirs containing `/tmp/arg0/` are
#   dropped from both sides, and the node binary's directory is appended when absent. A first enable also dedupes, drops `/tmp/arg0/`
#   entries and appends the node directory, otherwise keeping the shell's order. Drift checks ignore PATH: when the current shell has
#   directories the unit/plist lacks, status and doctor show one note; rerunning enable merges them in.
#   Merging only adds, so rerunning enable from a narrower PATH does not narrow it. To narrow, edit `Environment=PATH=` in the unit (Linux:
#   then run `systemctl --user daemon-reload` and `dutydeck restart`) or `PATH` in the plist (macOS: takes effect at next login), or run
#   `dutydeck stop` and `dutydeck autostart disable` (on Linux this deletes the unit file), then `dutydeck autostart enable` from the shell
#   you want. A later enable from a wider shell merges the extra directories back in.
#   `autostart disable` refuses while the daemon is running (removing the macOS job would stop it); run `dutydeck stop` first.
#   When run through the `<releases>/current` symlink, enable and status compare and write the `current` path instead of pinning the unit to
#   that release; a unit still naming an older release while `current` points elsewhere is reported as drifted.

# Settings (everything the dashboard configures)
dutydeck settings bot show cli_xxx
dutydeck settings bot set cli_xxx adhdMode=true
dutydeck settings bot set cli_xxx notifyQuietHours=22:00-08:00
dutydeck settings bot set cli_xxx groupReplyMode=auto
dutydeck settings bot admin list cli_xxx  # also add / remove; see lark.md#bot-admins
dutydeck settings group set oc_xxx participation=selective
dutydeck settings group preview oc_xxx alarm --params '{"levels":["P0"]}' --limit 100
dutydeck settings group set oc_xxx 'scenarios={"alarm":{"enabled":true,"params":{"levels":["P0","P1"]}}}'
#   params lists only the keys to change; {"<pack id>":null} removes a binding; `group show` lists packs and params.
#   A direct pack must be confirmed in the group once first. alarm=<JSON> is a deprecated alias kept for one release.
dutydeck settings bot set cli_xxx externalGroupAccess=allow  # respond in every external group (default: deny)
dutydeck settings group set oc_xxx externalAccess=allow      # allow this external group only; inherit restores the bot setting
dutydeck settings group set oc_xxx colleagueInput=adopt      # colleagues' messages enter a task only after its requester adopts them; inherit restores the rule or bot setting
dutydeck settings group set oc_xxx shareConclusions=allow   # share conclusions with other groups; messages adds recent messages, deny shares nothing, inherit follows the name rule
dutydeck settings group set oc_xxx teamMemory=off   # leave this group out of team memory; on turns it on, inherit follows the name rule and the bot
dutydeck settings group rule-preview cli_xxx 'oncall-*'      # groups a name pattern matches now
dutydeck settings bot set cli_xxx 'groupRules=[{"id":"duty","name":"On-call","match":"oncall-*","participation":"selective","instructions":"Lead with the conclusion"}]'
dutydeck settings group rules cli_xxx                        # rules, owner confirmation state and the groups each rule covers
dutydeck settings followup show oc_xxx                       # todo patrol: settings, state, last run and available sources
dutydeck team-memory status --app cli_xxx                    # team memory; also list, show, confirm, reject, drop, end, delete, organize, backfill, see lark.md#team-memory
dutydeck team-memory search "gateway load" --app cli_xxx --limit 8
dutydeck settings followup set oc_xxx responsible=ou_xxx weekday=1 time=10:00 staleDays=14  # create or change; a new patrol first sends the responsible person a preview
dutydeck settings followup preview oc_xxx                    # send a new preview; refused once the patrol has started
dutydeck settings usage set-cap 50 --app cli_xxx       # monthly USD cap
dutydeck settings usage set-cap --app cli_xxx --user ou_xxx --tasks 100 --tokens 5000000  # one person's tasks and tokens
dutydeck settings approval-rules list [--app cli_xxx] [--workspace .]  # workspace approval rules per bot (path compared by real path)
dutydeck settings approval-rules remove war_xxx        # revoke a rule; the next matching command asks again
dutydeck settings role-profiles list                   # permission profiles, who uses them, and group bindings
dutydeck settings role-profiles set reviewer name=Review tools=read,execute 'commands=git log,git diff'  # create or change; omitted keys stay as they are
dutydeck settings role-profiles bind-group oc_xxx reviewer --app cli_xxx   # narrow one group; use none as the profile ID to remove
dutydeck settings role-profiles agents --workspace .   # what each Agent can block before execution
dutydeck settings role-profiles remove reviewer        # only when no bot or group uses it
dutydeck settings terminal-backend [tmux|herdr]

# Access
dutydeck auth password set [--generate]   # browser login password
dutydeck auth token [--rotate]            # token for CLI/scripts/API
dutydeck auth share-key rotate
```

**Read-only [team memory](lark.md#team-memory) search.** Programs running on the same machine outside a Dutydeck session can run `dutydeck team-memory search <query> --app <app-id> [--limit <n>]` with the installation administrator's credentials. Pass 1–200 characters as a single argument, separating keywords with spaces. The limit is 1–20 and defaults to 8. Conflicting statements count as one group. Inside a session, use `dutydeck agent team-memory search`.

On success the command prints one JSON line with `ok`, `query`, `items` and a usage reminder in `note`. Each item contains only `number`, `kind`, `status` and the attributed summary in `text`. Search excludes sources from disabled and external groups and omits original messages, `chat_id` and `open_id`. No matches yield an empty `items` array. If team memory is off for the bot, the command reports an error and exits with a nonzero status. Dutydeck cannot tell where the program sends results. The caller must keep them internal.

`groupRules` replaces the whole list; the first matching rule in array order applies and `null` clears it. Keys per rule: `id` (letters, digits, `-`, `_`; keep it stable), `name`, `match`, `enabled`, `owner` (`{"openId":"ou_...","name":"..."}`), `participation` (`mention` / `topic` / `selective` / `eager`), `instructions`, `maxProactivePerHour`, `maxDecisionsPerHour`, `colleagueInput` (`direct` / `adopt`), `shareConclusions` (`deny` / `allow` / `messages`, see [Look up past conclusions](lark.md#past-conclusions)), `teamMemory` (`on` / `off`, see [Team memory](lark.md#team-memory)) and `scenarios` (`{"<pack id>":{"enabled":true,"params":{...}}}`). Member lists, permissions and any other key are rejected. A rule that enables a scenario pack needs an `owner`; the bot sends that person a confirmation card in a private chat. Resend a missing or expired card with `group rule-confirm <app-id> <rule-id>`.

For a single group, `group set <chat-id> 'ruleChoices={"<item>":"own|rule|auto"}'` decides whether an item uses the rule: `own` ignores the rule, `rule` always uses it, and `auto` restores the default (the group's own value if it has one, otherwise the rule). Items are `participation`, `instructions`, `maxProactivePerHour`, `maxDecisionsPerHour`, `colleagueInput`, `shareConclusions`, `teamMemory` and `scenario:<pack id>`. `groupStatus` in `group show` reports whether the group is external, which rule matched, and whether each value comes from the group, the rule or the bot. See [Group name rules and external groups](lark.md#group-rules).

`settings group preview <chat-id> <scenario-id>` checks recent group messages against the scenario. Use `--params` to override individual parameters for this run. Omitted parameters use the saved values or package defaults. Use `--app <app-id>` if several bots share the group. The sample defaults to 50 messages and is capped at 200. The command returns counts and per-message reasons without saving the draft or consuming live quota. It prints permission guidance if the bot cannot read history.

When no daemon state record exists, `dutydeck status` and `dutydeck doctor` probe `/health` and `/health/ready` on the configured host and port with short timeouts and do not follow redirects. Both responses must succeed, carry the `x-dutydeck-product: dutydeck` product header (header names are case-insensitive), and retain the existing JSON shapes: `/health` returns `{"ok":true}`, while `/health/ready` returns `{"ok":true,"ready":<boolean>,"pending":<string[]>}`. Only then do they report an unregistered foreground service. An older build or another service returning the same generic JSON without the product header is not identified and does not clear a port conflict. `status --json` still adds only the optional `unregisteredForeground: { address, ready }` field while existing `running`, `processStatus`, `ready` and other fields retain their values. The daemon directory, raw record and process state come from one instance snapshot, with the state file read once. Probes use plain HTTP only for loopback or a local interface; no request is sent to a remote host. Registered, stale and unverifiable records are not probed.
Accepted root server flags select the instance: `dutydeck --host 127.0.0.1 --port 14310 status`, `dutydeck --local-only --port 14310 doctor`, and `dutydeck daemon status` all honor those arguments. Explicit flags override the process environment, and `--local-only` prefers `127.0.0.1`. When the current directory has no `.env`, status/doctor can supplement it from the located instance's service-root `.env`; an existing current-directory `.env` is not merged with the service-root file. Human-readable status still points to the original startup terminal. Once an unregistered foreground service is identified, `update` refuses before any npm call and a default-instance `restart` does not start another daemon as a substitute. Press Ctrl-C in the original terminal and rerun the original command with its original arguments. `update --force` skips only task waiting, not this refusal. `restart --unit <unit>` explicitly targets systemd and retains the existing unit restart path without the default/current-directory foreground preflight.

### Setup, first start and terminal preflight

Setup checks quotes and backslashes with the Node .env parser. If a value spans lines or cannot be saved exactly, setup reports an error and leaves the file unchanged.

When `dutydeck setup` detects a terminal Agent that needs tmux, it runs a private-socket preflight. A failure adds one warning to the result but does not prevent the configuration from being written. To read `dutydeck.terminal_backend`, preflight opens the existing SQLite database read-only. A missing database, `configs` table or setting key uses the tmux default; preflight never creates or migrates the database or writes control tables. An invalid setting produces a read warning and skips the tmux probe. Doctor's `terminal.backend` check distinguishes a missing command, a version failure, session create/verify failure and cleanup failure, with installation or `PATH` remedies. It never installs tmux and never connects to or stops the default tmux server. Every invocation uses `-f /dev/null`, `XDG_CONFIG_HOME` is private, and the test session runs only a controlled keep-alive command, so system and user tmux configuration is not loaded. ACP-only configurations receive only an informational terminal-backend note; Herdr configurations do not treat missing tmux as a failure.

After the bot is configured, interactive setup offers the delivery check through a dedicated default-No question; declining starts no listener and sends nothing. After you accept and the temporary listener is ready, the terminal shows a one-time UUID. Send that code to the bot in a Lark direct message. Only a user DM containing this UUID within the bounded wait is accepted; the bot then replies to that message with the same UUID. Lark accepting the reply means inbound passed and outbound was sent, not that you received it—confirm receipt in Lark. A timeout means inbound is unverified and nothing was sent. `--yes`, non-interactive mode and `--json` skip the check. The flow does not change bot scopes or persist a user's open_id.

An interactive foreground start with no bot configuration prints setup, doctor and the actual Web address below the listening line. It prints whenever the condition holds and stores no shown state. `--json`, non-TTY output and daemon children omit it. If the CLI is not on `PATH`, the guidance includes generic pnpm/npm repair options.

`auth` commands write to `--database` when given, otherwise to `DUTYDECK_DATABASE_URL` (relative paths resolve against the Dutydeck root, as for `start`), otherwise to the database of the running daemon whose process identity is verified; state left behind by a crashed daemon is ignored and the root's default `.dutydeck/dutydeck.db` is used. The output includes `database`, the file that was written. `secret` and `lark create` follow the same rule.

Run `dutydeck --database <database-path> secret migrate-lark --dry-run` to list the app IDs awaiting migration. Before migrating, stop the service using this database or deploy a version that supports file-based Lark credentials. Omit `--dry-run` to write each App Secret to the `secrets/` directory beside the database. The command reads each value back and checks it before removing the plaintext from `lark.bots`. Rerunning an interrupted migration skips completed bots. Creating or saving a bot still writes that bot’s App Secret to JSON. Run the migration again to move it.

If a migrated credential file becomes unavailable, use `dutydeck setup` with the same app ID to supply a replacement App Secret. This preserves the bot’s allowlists, prompt, risk controls, and listening setting.

To bind an international Lark app, use `dutydeck settings bot add <app-id> brand=lark --app-secret-fd 0`. Unless `LARK_OPEN_API_BASE_URL` overrides the service address, `brand=lark` validates credentials against the international Lark domain; omitting the brand defaults to Feishu. `brand`, App Secret and member lists share the credential-validation step. Submit default Agent, permissions or listening changes separately. With the Lark task dispatch channel enabled (`LARK_TASK_AGENT_ENABLED`), Dutydeck checks the bot's currently saved requester lists (`allowedUsers` / `allowedEmails`) and listening switch before each poll and when handing a task to message processing. Clearing both lists or turning listening off stops intake; an in-flight task whose handoff check sees the channel closed is returned for later dispatch and can be processed without duplicate dispatch when it reopens. Tasks that have already passed the handoff check are not withdrawn. Adding a list enables intake without a restart. An empty list still means open to everyone for ordinary direct messages.

`ou_` identities are application-scoped. Switching applications validates inherited owners and high-risk approvers against the target app, even when those lists are omitted. Definitively invalid identities reject the save without changing the saved configuration or revision. Peer bot IDs must be resolved by name through the target app or explicitly cleared. All Web and CLI save steps use the same identity boundary; temporary network or Contact-scope failures remain inconclusive rather than definitively invalid.

When the service fails to start or crashes while running, it writes `last-abnormal-exit.json` next to its database (time, kind, exit code, redacted first line of the error, version and database path); nothing is written while the database directory does not exist yet, and never into another instance that `last-daemon-dir` points to. The top level remains the latest `fatal|startup` abnormal record. Optional `history` retains only the latest 10 records, deduplicated by runId+database; `lifecycle`/`clean-exit` remain the current-generation compatibility view, while `lifecycleRuns`/`cleanExits` retain the latest 10 generations each, deduplicated by runId+database, with PID, start time, unit/boot and clean-stop metadata so databases in one directory and overlapping starts cannot overwrite one another; a late generation writes only its own `cleanExits` entry and never the current single-value view, and a clean exit never replaces the latest abnormal record. If the previous generation has no clean marker and is no longer running, the next generation first records that the cause is pending journal enrichment. On Linux with systemd, SIGKILL is added only when the same unit, boot, PID and start time align with an exit record; the bounded query does not block readiness, and missing or inaccessible journals leave the basic record intact. A previous generation that is still running is not reported as a historical crash. launchd enrichment is not supported in this release. When `dutydeck doctor` finds such a record from the last 7 days for the same database, it appends one sentence to the daemon item, "X 小时前异常退出（…）" (abnormal exit X hours ago): "已自动恢复" (recovered) when the current instance is ready and started after it, otherwise a pointer to journalctl. The item's level does not change, and the output is unchanged when there is no record.

### doctor exposure combinations<a id="doctor-exposure"></a>

`lark.exposure` evaluates the listener address, explicit `local-only`, authentication mode, socket activation, bot `permissionMode` / `fullTrustConfirmed`, high-risk user scope and `riskControlMode` in one finding. Listener and authentication state prefer the running daemon's record; authentication is reported as `local`, `token` or `open`, not merely as a boolean. `local-only` remains the explicit configuration fact visible to this doctor invocation and is never inferred from a resolved `127.0.0.1`; when another shell cannot see the daemon's launch arguments it reports unknown rather than incorrectly reporting disabled. Socket activation is accepted only from the current process's `LISTEN_PID` / `LISTEN_FDS` or the systemd unit recorded for the daemon. Even when the service is stopped, doctor follows `TriggeredBy` to each associated `.socket` and checks for `ActiveState=active` with `SubState=listening`; failed queries and incomplete states remain unknown. When those facts cannot establish the inherited descriptor's actual address, the finding degrades to "actual listener address unknown" instead of guessing from the `.env` host.

Only bots with listening enabled, a configured default Agent and a confirmed execution mode count as runnable permissions; a legacy record with only `fullTrustConfirmed=true` still means full trust. High-risk lists first pass through the runtime's read-only normalization so invalid users and blank emails are removed consistently. The projection then shows only broad/specific scope and ID/email counts, never openIds, names, email addresses, App Secrets or access tokens. An invalid bot entry is skipped individually and counted in the report while every valid bot is still evaluated, so it cannot downgrade another bot's dangerous fail/warn. `off` does not enforce a configured high-risk list and therefore remains broad; `guidance` only reminds, while `enforced` blocks. The new finding escalates only when non-loopback `open`, runnable full trust, broad high-risk scope and weak risk control are all present: fail for `off`, warn for `guidance`. Enforced mode, a narrower guidance list, token/local authentication, or a bot without full trust adds no new warning here; existing checks such as `access.posture` are unchanged. An unreadable database or wholly unparseable bot configuration degrades to skip rather than duplicating an error.

A dangerous result includes a remedy and a copyable command, such as `dutydeck settings bot set <appId> permissionMode=ask fullTrustConfirmed=false`, or `dutydeck setup --local-only`. To retain full trust, run `dutydeck settings bot install-hook <appId>` first, then set `riskControlMode=enforced` and configure `highRiskAllowedUsers` / `highRiskAllowedEmails`. Doctor only reports; it never edits `.env`, units or bot configuration. The conclusion covers only the observed listener and does not assume that reverse proxies, firewalls or port forwarding make other access paths safe or verified.

`restart` first holds queued work. Successfully submitted `full-trust` tmux turns with verified recovery logs and original turn identity keep running in the same CLI process; the new service adopts the original turn without resending input. Other running tasks still drain, including ACP, plain PTY, Herdr, submissions in progress, missing recovery evidence, pending approvals and unauthorized high-risk gates. With systemd, preservation requires the current `KillMode=process`; other or unknown values use a full drain. Older services without recovery counts, failed drain requests and failed lease renewals also use a full drain. `--drain-timeout`, `--force` and automatic exclusion of the invoking Agent session retain their existing behavior. `deploy` uses the same preservation policy; ACP and other non-preservable tasks still drain. A restarted service starts serving HTTP as soon as initialization finishes and connects Lark long connections in parallel in the background. After `/health` passes, `deploy` and `restart` also wait for `/health/ready` to report ready, meaning the startup Lark long-connection sync has an outcome (connected, or failed with a retry scheduled), before treating the restart as complete and moving on to the next unit; a Lark outage that prevents connecting does not trigger a rollback. Older versions without `/health/ready` are checked with `/health` only. The "飞书消息监听已连接" log entry carries `connectMs` (milliseconds): `identity` (bot identity lookup and SDK load), `recovery` (inbound records left by the previous process), `reconcile` (card reconciliation) and `total`. The Web retries a dropped stream at most every 5 seconds. Agent group tools and relay commands (`dutydeck send`, `ask`, `report` and others) wait up to 90 seconds, never beyond the request's own deadline, when the connection is refused; requests that may already have arrived are not retried. With [systemd socket activation](#socket-activation), HTTP connections made during a restart wait in a queue instead of being refused.

The `codex` entry defaults to terminal mode; `codex-cli` remains available for compatibility. Existing ACP sessions continue through ACP, while new sessions use the current default protocol. Bot permissions are never raised automatically. Terminal Agents such as Codex that lack Lark per-action approval reject new Lark sessions under `ask` / `approve-reads`; choose the built-in “Codex (ACP)” (`codex-acp`), or choose a terminal Agent with approval support, such as Claude Code / Seed / Relay. Only tmux tasks already authorized for `full-trust` and backed by complete recovery evidence can continue across a service restart. A first submission without a known transcript path still drains. An adopted task that finishes fires the plugin `task.completed` hook, trigger result delivery and the trigger run status update once, as other tasks do; one that is stopped or whose result stays unknown fires none of them. Safe restart and deployment drain also wait for native background tasks that remain after the main turn completes; direct process termination and `--force` do not provide this guarantee.

**Shutdown**: on a stop signal the service closes its modules in order and, when done, logs one "停服各阶段耗时" entry (`shutdownMs`, milliseconds, such as `runtime`, `http`, `database`). If it is still not done after 12 seconds it exits with code 1 and logs the phases that had not finished (with how long they had been running), the phases that had not started, and the durations of finished phases. 12 seconds is below the unit's `TimeoutStopSec=15`, so the process exits with this information before systemd kills it.

**Forced termination** (such as `kill -9` or a crash): the tmux terminal of an idle session stays alive. After the restart, Dutydeck checks that it is still the original terminal, is not busy and has an empty composer, then takes it back, so the next message runs right away; if the terminal is gone, a new one is started. Only Claude-family CLIs can currently confirm an empty composer from the screen. Terminals of other CLIs, busy terminals and terminals holding unsent text are not taken back, and later messages stay queued. A session whose turn had an unknown result when the service was killed does not continue automatically; confirm that result first.

**Concurrent starts**: the service process takes an exclusive lock on its daemon directory (`.dutydeck/daemon`) before writing the state file and holds it until exit. When two `start` commands run against the same directory at once, only one starts and the other reports that Dutydeck is already running. The lock is released when the process exits, including when it is killed, so there is nothing to clean up. The state file is written to a temporary file and renamed, so `status` and other commands never read a half-written file.

**Daemon log rotation**: when `.dutydeck/daemon/dutydeck.log` exceeds 10 MB it is rotated to `.1` (keeping `.1`–`.3`) right before a new process opens it: before a detached start, and before `start`, `restart`, `restart --unit` and `deploy` call `systemctl start` or `restart`. The last lines the old process writes while stopping land in `.1`. Automatic restarts by systemd after a crash do not rotate; the next restart or deploy does.

`GET /api/system/activity` counts sessions with an active main turn or native background tasks remaining after the main turn in `runningTasks`, once per session. Add `?restart=true` to verify recovery evidence and receive `restartBlockers` and `recoverableTasks`; no tasks are deducted unless queue claiming is held. `excludeSessionId` applies to all three counts.

### Recent logs (`logs`)<a id="logs"></a>

```bash
dutydeck logs
dutydeck logs -n 200
dutydeck logs --unit dutydeck.service -n 100
```

Without `--unit`, the command reads the current daemon's `.dutydeck/daemon/dutydeck.log`, reading at most the last 256KiB and printing the last 50 lines by default. Use `-n` to request 1–10000 lines. With `--unit`, it instead runs a streaming `journalctl --user` child process without a shell and retains only the last 256KiB of stdout. In this mode, the command asks `journalctl` for the most recent N unfiltered lines, then filters suspected secrets, so fewer than N lines may be printed. Both sources produce a one-time snapshot; follow mode is not available.

If the default log file does not exist (ENOENT), the error keeps its full path and adds the next step: inspect the startup terminal for a foreground root command, or use `journalctl --user -u <unit>` for the corresponding systemd unit; `dutydeck logs --unit <unit>` is the equivalent CLI route. Other read errors are unchanged.

Ordinary and error lines retain their original order, and multiline stacks are not flattened. To keep credentials out of terminal records, any line containing a suspected secret such as token, secret, password, credential, API key, Authorization or Bearer is omitted. This does not change the original log file or journal. A unit that does not exist or has no matching log entries, unavailable `journalctl`, or an invalid line count produces a clear error and a non-zero exit code; environment configuration is not printed.

### Static peer instances on one host<a id="static-peers"></a>

A primary service can register other Dutydeck instances on the same host as static peers. Start each peer with its own database and port in `--local-only` mode, then add its address to the **primary service's** `.env`:

```bash
# Terminal 1: peer A stays in the foreground; press Ctrl-C in this terminal to stop it
dutydeck --local-only --port 4311 --database /path/to/peer-a/dutydeck.db --no-lark-listen
# Terminal 2: start peer B in a separate terminal; press Ctrl-C there to stop it
dutydeck --local-only --port 4312 --database /path/to/peer-b/dutydeck.db --no-lark-listen

# Primary service .env: one-line JSON; ids use lowercase letters, digits and hyphens
DUTYDECK_INSTANCES_JSON='[{"id":"peer-a","name":"Peer A","url":"http://127.0.0.1:4311"},{"id":"peer-b","name":"Peer B","url":"http://127.0.0.1:4312"}]'
```

Peer addresses must be `http:` URLs, and each peer must be a local `--local-only` HTTP service. The primary service removes its own Cookie, Authorization, Origin and related headers before forwarding, so this is not an authenticated remote proxy. `/api/instances/<id>/...` on the primary forwards to `/api/...` on the selected peer. `/api/instances` only verifies loaded `id` / `name` entries and does not return URLs, so it cannot prove that a new address is active; check the primary configuration and verify a known proxied request instead.

The primary reads this list once while assembling the service. Restart the primary after adding or removing a peer or changing an address; update this setting as well when a peer's own address changes. A peer database path is not part of this JSON, so a database change does not require editing the primary instance list. The list is static: there is no dynamic discovery or health-based removal. Requests fail while a peer is unavailable, but its configured entry remains.

Use `channel-bot` for the draft bots shown in the experimental “Groups & permissions” page. Its argument is the internal `id` returned by `list`, not the Lark App ID:

```bash
dutydeck settings channel-bot list
dutydeck settings channel-bot show <id>
dutydeck settings channel-bot set <id> credentialRef=<secret-ref-id> --expected-revision 3
dutydeck settings channel-bot set <id> credentialRef=null
```

Editable keys: `externalAppId`, `displayName`, `brand=feishu|lark`, `credentialRef`, and `state=staged|disabled`. Omitted keys keep their values; `credentialRef=null` clears the reference. Without `--expected-revision`, the command uses the revision just read; conflicting edits are rejected. Only draft metadata changes and listening remains disabled; use `settings bot` for bots already managed by the runtime. The same `--instance`, `--url`, and `--database` targeting options apply. Credential values are never returned.

The first group sync links the live bot to its ChannelBot record. Subsequent `settings bot` saves update the name, brand and default policy on the existing projection in the same transaction. Turning off group-tool sending also blocks the next send from an existing session.

Offline foundation group policy drafts in the experimental “Groups & permissions” page are managed with `group-binding`, following the same draft addressing, runtime protection, and optimistic concurrency (CAS) rules as `channel-bot`:

```bash
dutydeck settings group-binding list [--bot <internal-bot-id>]
dutydeck settings group-binding show <binding-id>
dutydeck settings group-binding add <binding-id> --bot <internal-bot-id> --chat <external-chat-id> [key=value...]
dutydeck settings group-binding set <binding-id> <key=value...> [--expected-revision N]
```

`add` creates a staged draft binding (initial `state=staged`; the `state` key cannot be passed on `add`), requiring the internal Channel Bot ID (`--bot`) and external chat ID (`--chat`), and never overwrites an existing binding. Policy override fields align with the GroupBinding API and UI, including `routingOverride`, `groupToolsOverride`, `rolePolicyOverride`, `reviewReasons`, `oncall`, and others; `set` can update these fields and supports setting `state=staged|disabled|needs_review|archived` (never `active`). Omitted keys retain their existing values; without `--expected-revision`, the command defaults to the revision just read and rejects conflicting concurrent edits. These commands manage offline experimental drafts only and do not activate runtime policies or apply migrations; live bots continue to be managed via `dutydeck settings group`.

Examples:
```bash
# Create a staged offline policy draft with oncall enabled
dutydeck settings group-binding add draft-group --bot draft-bot --chat oc_example oncall=true

# Update routing and group tools overrides using CAS revision checking
dutydeck settings group-binding set draft-group 'routingOverride={"groupReplyMode":{"mode":"set","value":"chat-topic"},"mentionPolicy":{"mode":"set","value":"topic"}}' 'groupToolsOverride={"read":"deny","discover":"deny","send":"deny"}' --expected-revision 1
```

Automatic bot welcomes are enabled by default. Set `welcomeEnabled=false` to suppress group-join and first-DM welcomes immediately after saving; user message handling continues. For group replies only when mentioned, also set `mentionPolicy=always` and `defaultGroupParticipation=off`.

```bash
dutydeck settings bot set cli_xxx welcomeEnabled=false
```

Lark applications can register multiple HTTP event handlers. Matching handlers run sequentially in array order. Supported events are card clicks (`card.action.trigger`) and incoming messages (`im.message.receive_v1`):

```bash
dutydeck settings bot set cli_xxx 'eventHandlers=[{"id":"observer","eventTypes":["card.action.trigger"],"url":"https://receiver.example/events","token":"<observer-token>"},{"id":"buttons","eventTypes":["card.action.trigger"],"owner":"sample-service","legacyActions":["ack"],"url":"http://127.0.0.1:14432/events","token":"<receiver-token>"}]'
dutydeck settings bot set cli_xxx 'eventHandlers=[{"id":"messages","eventTypes":["im.message.receive_v1"],"url":"https://receiver.example/messages","token":"<receiver-token>"}]'
dutydeck settings bot set cli_xxx eventHandlers=null  # disable; [] also clears the list
```

Each entry requires a unique, stable `id` (1–64 letters, digits, dots, underscores or hyphens), nonempty `eventTypes`, `url`, and `token`. Optional card `owner` matches `action.value.owner`; `legacyActions` matches only ownerless old cards and cannot contain built-in Dutydeck actions. Without either filter, an entry matches all external cards. Message handlers receive every message event delivered by the application's subscriptions, before chat allowlists or group access checks; receivers authorize their own business actions. Any entry containing the message event type must omit card filters. An entry without filters may list both event types.

Dutydeck sends a `POST` with `Authorization: Bearer <token>` and `Content-Type: application/json`:

```json
{"version":1,"app_id":"<trusted connection App ID>","handler_id":"buttons","event_type":"card.action.trigger","event":{"event_id":"<platform event ID>","operator":{},"context":{},"action":{}}}
```

`event` preserves the complete SDK event, including event_id, operator, context, action, token, and message content; the example shows only selected fields. Card callbacks first normalize flat or `{event,header}` envelopes, object or JSON-string action values, and behavior values when explicit value is absent. Form results appear in `action.value.form_value`. Operator and chat/message identity come only from event fields, never similarly named fields inside value. Top-level `app_id` comes from the trusted connection configuration, and `handler_id` comes from the registration. Receivers return HTTP 200 or 202 with the same `event_id` and an explicit `decision`:

```json
{"event_id":"<same event ID>","decision":"continue"}
{"event_id":"<same event ID>","decision":"stop","toast":{"type":"success","content":"Accepted."}}
```

Only `continue` invokes the next matching handler. When all handlers continue, Dutydeck runs its existing built-in handling and authorization. `stop` ends propagation immediately, also suppressing message welcome cards. HTTP 202 means the propagation decision is established, not that business processing is complete. Optional toast types are `success`, `info`, `warning`, and `error`, with nonempty string content; only a card's stop toast reaches the user. Receivers performing side effects must persist acceptance before acknowledging, deduplicate by `app_id + handler_id + event_id`, and return the original decision for duplicates.

The entire external chain shares a 2-second budget, including requests and response bodies. Errors, timeouts, redirects, or invalid receipts stop later handlers and built-ins. Cards show an error or an unconfirmed-outcome warning; message failures are thrown to the SDK. Dutydeck adds no background retries or persistent queue. Receivers must remain idempotent on platform redelivery. Built-in `task_id`, `taskId`, `dutydeck_*`, and legacy `dockmux_workflow` cards bypass external handlers completely, retaining existing authorization and deduplication. With card handlers enabled, mixed owner/built-in markers and external owners without a matching receiver are rejected. Registering only message handlers leaves card behavior unchanged.

Saving `eventHandlers` replaces the array; omitting it preserves existing registrations. Public API and CLI results omit tokens. For an existing stable id, omitting token preserves its credential during edits or reordering; new ids or changed URLs require an explicit token. URLs must use HTTPS or local HTTP (`127.0.0.1`, `localhost`, `[::1]`) without userinfo or fragments; redirects are prohibited. Corrupt stored registrations expose a safe `eventHandlersError` and prevent that bot's listener from starting. Original values are retained, and that bot requires an explicit valid replacement or null before other settings can be saved.

Existing `cardActionForwarding` is adapted internally into the same pipeline. Its request remains `{"version":1,"app_id":"<trusted App ID>","event":<complete SDK event>}`; persisted acceptance returns `202 {"status":"accepted","event_id":"<same event ID>"}`, and a duplicate returns `200 {"status":"duplicate","event_id":"<same event ID>"}`. Both stop propagation. Legacy forwarding and nonempty `eventHandlers` cannot be enabled together. Once the receiver adds `decision:"stop"`, migrate atomically in one save:

```bash
dutydeck settings bot set cli_xxx cardActionForwarding=null 'eventHandlers=[{"id":"buttons","eventTypes":["card.action.trigger"],"owner":"sample-service","legacyActions":["ack"],"url":"http://127.0.0.1:14432/events","token":"<existing-receiver-token>"}]'
```

Old clients ignore the additional decision field. Corrupt legacy forwarding still exposes `cardActionForwardingError` and requires explicit repair or removal.

- Release directories include the compiled SQLite driver and omit `sqlite3.c`, which is used during compilation. To rebuild the driver, work in the source checkout and deploy the new build.
- **Web assets**: the build writes `.br` and `.gz` copies of text files such as JS, CSS and HTML. When the browser accepts one of these encodings the server sends the compressed copy (with `Content-Encoding` and `Vary: Accept-Encoding`); otherwise, or when the request carries `Range`, it sends the original file. HEAD requests check file readability and size and return the same headers as GET without reading the file body.
- **Generate a systemd unit**: `dutydeck deploy --unit <unit> --releases "/path/with spaces/releases" --print-unit` only prints the unit rewritten to use `releases/current/dist/cli.js`; it writes no file and deploys nothing. The generated entry quotes paths containing spaces and preserves the Node path and original service arguments.
- **Deploy**: drain → switch `releases/current` → restart → health check. On a failed health check the service is stopped first. When multiple units share the same `current`, the rollback target is the release the target unit was actually running; the switch is refused if that version cannot be verified. When the target is stopped, a past successfully deployed release is a rollback candidate only when its database schema matches the current one. After verifying the backup fingerprint, deploy can switch back with the current database if its schema is unchanged. For a changed schema, new migrations must declare a minimum reader supported by both the pre-deployment schema and the previous build. Each recorded migration within that build’s version range must match the name listed in its release package. See the [upgrade notes](upgrading.md).
- **Refused without address or database**: when the target unit has no usable health-check address or database path recorded (for example after `dutydeck stop`), deploy is refused without switching versions or restarting. Start the unit so it records them, or point `--runtime` at a `deployment.json` with `address` and `databasePath`.
- **Failure and interruption**: when a deploy fails, throws, or is interrupted by Ctrl-C / kill / a dropped ssh session, it writes a deployment record with `status: failed` (signals are also recorded in `aborted_by`) and waits for all drain renewals already sent to finish before taking the old service out of draining. New tasks resume without waiting for the lease to expire, and a late renewal cannot pause the service again. After an interruption it no longer switches releases, restarts or rolls back.
- **Startup timing**: once listening, the service logs one "启动各阶段耗时" entry (`startupMs`, milliseconds): `boot` (process and module load), `plugins`, `config`, `database` (open), `migrate`, `wiring`, `insight`, `integrations`, `relay`, `agentDefaults`, `agents` (agent registration), `sessions` (session recovery and reconciliation), `routes`, `listen`, plus `total`.
- **Concurrent deployment and cleanup**: operations sharing the same real release root are mutually exclusive, including deployments for different units, `--no-restart` and manual `deploy prune` (including `--dry-run`). A later command reports that the root is busy and refuses to proceed; retry after the active operation finishes. Different release roots operate independently.
- **Drain held during backup**: after draining, deploy backs up the database before switching versions and renews the drain every 5 seconds meanwhile. If a renewal fails, or tasks are running again when the backup finishes, deploy leaves `current` unchanged, does not restart, keeps the old service running and records a failure with the reason. Deploy again after those tasks finish, or add `--force` if interrupting them is acceptable.
- **Cleanup**: after each successful deploy the newest 5 releases are kept, and the newest 5 deployment records are kept per unit; only the newest 2 records of each unit (including this one) keep their database backups, so deploying several units under one release root in turn does not push out each other's backups. Older records lose just the backup files and keep `manifest.json`; records whose `manifest.json` has no unit never lose their backups to this count. Records created by deploy that still have no `manifest.json` after 24 hours (left by a force-killed deploy) do not count toward the limit and are deleted. `current`, its previous release and releases still referenced by running processes are always kept; both automatic cleanup and manual `deploy prune` additionally keep the most recent successfully deployed release of each unit. Cleanup failures only warn. Records from manual deployments (no `created_by: dutydeck deploy` in `manifest.json`) are left alone unless you pass `--include-unmarked`, and even then skipped when referenced by a process or modified within the last hour. `.partial` directories modified in the last hour are skipped too.
- **History retention**: every hour the service trims old data in batches, touching only finished tasks; unfinished, result-unknown and legacy sessions awaiting retirement are left alone. Terminal-mode turns older than 30 days keep only their last screen; session-state snapshots stored by older versions and tool-call mirrors older than 30 days are deleted; revision records of group policies, bindings, chat facts and roles keep the latest 20 per item. Event rows themselves are kept, so Web history stays complete and contiguous. For older databases with gaps in terminal output, the Web can still expand turns, raw logs and execution traces and show the remaining records; reads that stop before the requested end or return invalid pages still fail and can be retried. No `VACUUM` is run, so the database file does not shrink and freed space is reused by later writes; to shrink the file, follow [VACUUM during downtime](#vacuum). `dutydeck doctor` notes it once free pages make up at least 30% of the file and at least 64 MB; it never runs VACUUM itself.
- **Splitting bot data**: `scripts/split-bot-runtimes.mts` moves idle terminal state, blocked-queue and unknown-result reminders, and overdue schedule reminders into the database of the bot that owns the session. Session names follow the complete session ID. Past conclusions go only to the bot that produced them and can still be looked up after the split. If a model configuration references a local secret file, preflight reports the configuration key and blocks the split. Unknown records or records whose owner cannot be established still block the split. After `pnpm build:packages`, run `node scripts/split-bot-runtimes.mts --help` for usage.
- **systemd service root and database resolution**: For units that invoke `node cli.js` directly, management commands (`restart`, `status`, `deploy`, and others) resolve the target database and listen address in this order: explicit ExecStart arguments, unit environment, then `WorkingDirectory/.env`. Relative working directories are based on `WorkingDirectory`. Unit environment covers both `Environment=` and `EnvironmentFile=`; environment files are parsed with systemd's quoting and comment rules and override `Environment=` in order. A missing `.env` is allowed; unreadable files or invalid critical settings cause the operation to be refused. An `EnvironmentFile=` is skipped only when it has the `-` prefix and does not exist; any other unreadable file, a relative or glob path, or an unparseable `Environment=` entry also refuses the operation. An unset database defaults to `<cwd>/.dutydeck/dutydeck.db`. Deployment backups and schema rollback checks use that same actual database. Foreground daemons continue to use daemon state, and explicit `deploy --runtime` metadata retains priority.
- When both `--runtime` and `--unit` are set, a conflicting unit name, working directory or port stops deployment before draining. An explicit `--port` overrides the recorded port. Pruning through a symlink also protects releases referenced by units under the real release root.
- **systemd socket activation** <a id="socket-activation"></a>: between the old process closing its port and the new one listening, Web requests and Agent relay calls are refused. Give the unit a `.socket` of the same name and systemd holds the port instead, queueing connections in the kernel until the new process takes over. The service uses a listening socket passed by systemd (`LISTEN_FDS`) and otherwise binds the port itself.

  ```ini
  # ~/.config/systemd/user/<unit>.socket: address and port must match the service's --host/--port; exactly one ListenStream=
  [Socket]
  ListenStream=127.0.0.1:4310
  FreeBind=true

  [Install]
  WantedBy=sockets.target
  ```

  ```ini
  # ~/.config/systemd/user/<unit>.service.d/socket-activation.conf
  [Unit]
  Requires=<unit>.socket
  After=<unit>.socket
  ```

  Then run `systemctl --user daemon-reload && systemctl --user enable <unit>.socket` and switch over with `dutydeck restart --unit <unit>`: systemd stops the old process, starts the `.socket` and hands it to the new process. Deploy a version that includes this feature first; older versions ignore the passed socket, try to bind the same port and fail to start. Once enabled, `restart` and `deploy` restart only the service and leave the `.socket` running; `dutydeck stop` and the stop during a deploy rollback also stop the `.socket`, since otherwise the next connection would start the service again; `dutydeck start` starts both. The service refuses to start when systemd passes more than one socket or an actual address or port that differs from `--host` / `--port` (`0.0.0.0` and the dual-stack `::` wildcard are equivalent). With a local-only configuration, requests from non-loopback peers are rejected by their real connection address even during the short interval before that validation closes the service; a forged Host header cannot bypass the check. The passed socket stays with the service process and is not inherited by tmux, Agents or other children. To revert, run `systemctl --user disable --now <unit>.socket`, delete the `.socket` file and the drop-in, `daemon-reload`, then `systemctl --user start <unit>`; the service binds its port itself again. Keeping verified recoverable tmux turns across restarts also needs `KillMode=process` (units generated by `dutydeck autostart` already have it); any other value kills tmux and Agents in the unit cgroup on stop, so restarts wait for every task to finish.
- **Remote access**: Dutydeck listens on `127.0.0.1` by default. With `--host 0.0.0.0`, browsers log in with the password from `dutydeck auth password set`; CLI and API use the access token. After signing out you can log in again directly with the same password. With a valid explicit port in Host, the browser cookie is `dutydeck_access_<port>`; without an explicit port it remains `dutydeck_access`, so logging in or out on different ports of one host no longer overwrites cookies. Authentication tries Bearer first, then scoped and legacy cookies in order, validating each against the current instance. Logout clears the current port's scoped cookie; with an explicit port, an additional shared legacy cookie is cleared only if it validates against this instance. Without an explicit port the scoped and legacy names are the same, preserving the existing logout behavior. After the token is rotated or the password is reset, live streams and terminal connections opened with the old credential (including ones forwarded to other instances) close within 10 seconds. Never use `--no-auth` on a reachable address.
- **Request approval for a high-risk operation.** Use the turn-bound `dutydeck agent risk request --summary <reason> --command <original-command>` to send administrators a private approval card. See [High-risk operation approval](lark.md#high-risk-operation-approval) for continuation and expiry rules.
- **Credential protection**: once a bot is open to others, it keeps group members from getting the agent to reveal local tokens, keys and agent session records. It follows the bot's risk control setting and only restricts senders outside the high-risk allowlist and other bots; people on the list work as before, including full-trust mode.
  - Guidance: the agent gets a rule not to read, copy, print or send credentials and agent session records (such as `~/.claude`, `~/.claude.json`, `~/.codex`), and to refuse in one sentence when asked.
  - Enforced: tool calls are also checked first. Reading or writing credential files and session records (such as `~/.codex/auth.json`, `~/.ssh` private keys, `.env`) or printing secret environment variables is blocked; the command does not run and the agent gets the reason. For Claude Code (terminal and ACP) and Codex terminal sessions in full-trust mode, the check is passed in the launch arguments of that agent process only; global config under `~/.claude` and `~/.codex` is not changed. Codex over ACP is checked by the workspace hook; Cursor, Trae and Pi are also checked by workspace hooks (a project extension for Pi), applying the same rules to command tools (such as Cursor `Shell` and Pi `bash`) and file tools. The turn's risk policy files (under `.dutydeck/`) and these hook configs (`.codex/hooks.json`, `.cursor/hooks.json`, `.trae/hooks.json`, `.claude/settings.json`, `.pi/extensions/`) are protected too, so the agent cannot disable the guard before running a command. A hook whose files differ from what this version generates shows as not installed and must be reinstalled.
  - Custom agents with an explicit `adapterId` use that adapter for hook installation, checks, and upgrades. A custom ACP entry with `adapterId=codex` still requires native Codex loading and trust checks.
  - Codex workspace hooks (including `codex-acp`) are ready only when native Codex loads and enables the generated hook and trusts its current content hash. A `hooks.json` file alone is insufficient. Enforced saves and session starts check `config/read` and `hooks/list` without a model turn; unsupported RPCs, errors and a 5-second timeout refuse execution. Using the Agent's `CODEX_PATH` / `CODEX_HOME`, confirm trust for the target workspace, review only the Dutydeck PreToolUse hook in `/hooks`, then choose **重新检查 Hook** in the Web. Dutydeck never trusts a project or other hooks automatically.
  - For Claude Code terminal agents (including custom agents whose adapter is `claude-code`, such as ccflash) and ACP Claude launched by Dutydeck, the same check also enforces the high-risk pattern, so enforced mode needs no workspace hook. A custom ACP Claude must launch with the released `dist/agents/claude-acp.mjs`; an old copy made elsewhere does not include the check.
  - In every mode, Lark cards, results and group tool messages replace common secret formats (such as `sk-ant-`, `ghp_`, JWTs) and secret values from the service and agent environments with `[REDACTED]`. Lark card tags written by the agent in replies or approval requests (such as `<at id=all></at>`, `<text_tag>`, `<font>`) are shown as text; they do not mention anyone or render as colored tags.

### Connecting other machines (`node`)<a id="nodes"></a>

When you run Dutydeck on several machines, you can connect them to one main service, see them all from its web console or CLI, and choose which machine runs a task. The connected machine dials out to the main service and opens no inbound port. Several instances on the same host still use static peers, described above.

The main service needs an https address the other machines can reach, for example behind a reverse proxy that allows WebSocket. Dutydeck must be running on the machine that joins.

```bash
# On the main service: issue a one-time code (valid for 10 minutes, usable once)
dutydeck node invite --name laptop

# On the machine that joins: paste the code when asked; --allow-dir is repeatable
dutydeck node join https://dutydeck.example.com --allow-dir ~/code --allow tasks
# In scripts, read the code from stdin instead of putting it in the arguments
dutydeck node join https://dutydeck.example.com --allow-dir ~/code --code-fd 0 < code.txt

dutydeck node status                      # is this machine connected
dutydeck node permissions                 # show what is allowed
dutydeck node permissions --allow ""      # back to read-only; --allow-dir replaces the whole list
dutydeck node leave                       # disconnect and delete the local credential
```

**What joining hands over.** Only the connected machine decides what is allowed. The choice is stored there, and the main service cannot change it:

| Setting | What the main service can do |
|---|---|
| `--allow-dir` only (default) | Read only: sessions inside these directories, including conversations, tool output, code changes, usage and saved artifacts, plus the host name, version, Agent list and the names of subdirectories |
| `--allow tasks` | Create tasks, continue and stop sessions, and answer Agent questions. **Agents run commands as your system user on that machine** |
| `--allow tasks,approvals` | Also approve permission requests, create and continue full-trust sessions, and clean up workspaces. With `tasks` alone, permission requests must be handled on that machine |
| `--allow terminal` | Open session terminals and run verification commands. A terminal accepts input, so this is equivalent to a shell |

- The directory list limits where tasks start and which sessions are visible. It is **not a sandbox**: an Agent running in an allowed directory can still read and write anything your user can. Before allowing `tasks`, treat the administrator of the main service as someone who can run commands on this machine.
- Directories are compared by real path, so a symlink pointing outside the list is not included. Sessions outside the list do not exist as far as the main service can tell.
- Settings, secrets, bots, deployment, share links, usage summaries and schedule management are not available to the main service. Use the machine itself for those.
- If the main service is compromised, the attacker gets exactly what you allowed in the table above. Stay read-only or list only dedicated directories if that is not acceptable.

**Credential.** The code is only exchanged for a credential. The credential is a private key generated on this machine and stored next to the database in `<database file name>.node-link.json`, for example `dutydeck.db.node-link.json` (mode 0600). It is never sent to the main service and is not part of database backups. Both sides verify each other on every connection. The credential is bound to this machine's database and does not work when copied elsewhere. With several instances on one machine, use `--database` to name the one to change. When `join`, `permissions` or `leave` also gets `--url`, the command first verifies that the service at that address uses this very database; if it cannot, it reports an error and changes nothing. An empty `--url` or `--database`, for example from an unset script variable, is an error and never means the default instance.

**Plain http.** Unless the main service is on the same host, its address must start with `https://`. Add `--insecure-http` only on a network you trust: anyone who can see the traffic can read the task content and may be able to alter it.

Manage machines and dispatch tasks on the main service. Every command prints JSON:

```bash
dutydeck node list                                   # machines, status, last seen, version, Agents, permissions and dispatches
dutydeck node rename node-1a2b3c4d study
dutydeck node dispatch node-1a2b3c4d --agent codex --cwd /home/me/code/app --prompt "Fix the failing test"
dutydeck node dispatch node-1a2b3c4d --agent codex --stdin --wait-online < goal.md
dutydeck node cancel <dispatch-id>                   # only before it has been sent
dutydeck node revoke node-1a2b3c4d                   # disconnect now and invalidate the credential
```

- **When a machine is offline**, no task is created and the command says so. Only `--wait-online` queues the task until the machine reconnects, for at most 30 days and 50 tasks per machine. A task is never moved to another machine.
- Jobs still unsent after 30 days free their slots at the next queue update. The list retains the prompt and failure reason for 30 days from that update. Dutydeck looks up unacknowledged deliveries by their original dispatch ID. If the result is still unknown at expiry, check the original session.
- **When the connection drops**, running tasks show "机器离线，状态未知" (machine offline, state unknown). They are not marked failed and are not run again. The task keeps running on that machine, and the main service updates from its records after it reconnects.
- **The workspace** is the chosen directory itself by default. `--workspace worktree` always means an isolated working directory: if the directory is not in a Git repository, the repository has no commit, or the chosen subdirectory is not committed yet, the task does not run and the reason is reported. It never falls back to the original directory. `workspaceMode` in the result is the mode actually used.
- **The dispatch id** makes a task run at most once. If a command reports that no complete answer arrived, retry with the `--key` it prints. The full dispatch record is kept for 30 days after the task ends; after that only the id, a digest of the content and the outcome remain, and submitting the old id still returns the original task's result. Reusing an id with different content is refused.
- **Revoking a machine** does not stop its running tasks or delete its records. Tasks already sent without a result show "结果未知" (result unknown) on the main service. The same is shown when the task can no longer be looked up on that machine, for example because its session was cleaned up or its history is too long to read.
- **Dispatching from Lark**: bot administrators can use `/node` in a topic to pick a machine, dispatch, approve, stop and continue; see the [Lark guide](lark.md#node-tasks). Joined machines do not need an upgrade.

## Bot setting keys

Every key accepted by `dutydeck settings bot set <app-id> key=value ...` is listed below; `dutydeck settings bot show` prints the current values. Omitted keys keep their values. Booleans are `true` / `false`; lists accept comma-separated values or a JSON array. The default is what the server uses when a saved configuration lacks the key.

| Key | Effect | Default |
|---|---|---|
| `eventHandlers` | External HTTP handlers for Lark events (card clicks, incoming messages), called in array order; see above. `null` or `[]` disables | None |
| `cardLinks` | Extra links on progress and result cards, at most two; see Commands for external programs; `cardLinks=` clears | `[]` |
| `cardActionForwarding` | Legacy card-callback forwarding, still supported; cannot be enabled together with a non-empty `eventHandlers` | None |
| `welcomeEnabled` | Send a welcome when joining a group and on the first direct message | `true` |
| `workspace` | Default working directory for new sessions; must be absolute | None |
| `workspaceAliases` | Alias table for `/new --cwd <alias>`, a JSON object `{"alias":"/absolute/path"}` | None |
| `webBaseUrl` | Console address used for “查看详情” and other Web links on cards | A new bot reuses an existing bot's address |
| `webMobileReachable` | Whether phones can open `webBaseUrl`; `false` stores no address and cards show no “查看详情” | `true` |
| `displayName` | Custom display name, display only | None |
| `brand` | `feishu` / `lark`, selects the open platform domain; submitted in the same step as the App Secret and member lists | `feishu` |
| `defaultAgentId` | Default Agent; required in the Agent settings step | None |
| `fallbackAgentId` | Fallback Agent: when the main Agent cannot start, is rate-limited or out of quota and the turn has no output yet, switches once; must differ from the default Agent; empty disables | None |
| `fallbackModel` | Model used after switching to the fallback Agent | The fallback Agent's default model |
| `defaultAgentWeights` | Split new sessions across Agents by weight, a JSON array; `[]` disables | No split |
| `defaultModel` | Default model | The Agent's own default |
| `defaultReasoningEffort` | Default reasoning effort | The Agent's own default |
| `permissionMode` | How Lark tasks confirm actions: `ask` confirms each one, `approve-reads` auto-approves read-only actions, `full-trust` runs unattended | A saved configuration without this key is treated as `approve-reads` (`full-trust` when `fullTrustConfirmed=true`); the Web form for a new bot prefills `full-trust` before an Agent is chosen; a new bot saved without it gets `ask` if the default Agent supports per-action approval in Lark, otherwise `full-trust` |
| `fullTrustConfirmed` | Confirms that Lark tasks run unattended in full trust; must be `true` before changing Agents or enabling listening under `full-trust` | `false` |
| `roleTitle` | Role name, used for display and prompts | None |
| `roleScope` | Area of responsibility, used for display and prompts | None |
| `preInjectPrompt` | Bot-level instructions passed to the Agent with every Lark task | Empty |
| `verificationCommand` | Platform verification command run in the session directory; when unset, result cards neither mention verification nor offer “运行验证” | None |
| `listening` | Whether the bot connects to Lark and receives messages | `false` |
| `mentionPolicy` | How the bot is woken in groups: `always` / `topic` / `never` / `ambient` | `topic` for new bots; `always` when a saved configuration lacks the key |
| `defaultGroupParticipation` | Default participation when not mentioned in a group: `off` / `observe` / `selective` / `eager` | `off` |
| `externalGroupAccess` | Whether to respond in external groups (groups with members of another tenant): `deny` / `allow`; a group can override it | `deny` |
| `groupRules` | Group name rules (JSON array): participation, instructions, hourly limits, handling of colleagues' messages, content shared with other groups and scenario packs for groups matched by name | Empty |
| `colleagueInput` | Messages in the topic from anyone but the requester and administrators while a task runs: `direct` queues them or passes them to the task as before, `adopt` lists them as suggestions that [enter the task only after the requester adopts them](lark.md#colleague-input). Group name rules and group settings can override it | `direct` |
| `p2pMode` | Direct-message routing: `chat` uses one session for the whole DM, `thread` opens a topic per top-level message | `chat` |
| `groupReplyMode` | Reply mode in ordinary groups: `chat` / `shared` / `new-topic` / `chat-topic`; `auto` clears the override | Automatic routing |
| `idleCompactEnabled` | Compact the context after a session has been idle | `true` (not among the Web new-bot form defaults; the server fills it in) |
| `idleCompactHours` | Idle hours before compaction, at least 1 | `24` |
| `groupToolsEnabled` | Let the Agent use group tools; required for Leader mode | `false` |
| `groupToolsAllowSend` | Let group tools send messages; requires `groupToolsEnabled` | `false` |
| `memoryEnabled` | Session memory; `false` injects no memory and disables the related commands and tools | On when `defaultGroupParticipation` is `selective` / `eager`, otherwise off |
| `memoryAutoExtract` | Extract and consolidate memory in the background; `false` leaves only manual `/memory consolidate` | `true` |
| `groupMemoryScope` | Group memory scope: `shared` is one pool for all groups, `per-group` one pool per group; switching does not migrate data. External groups always use their own pool; groups that cannot currently be confirmed as internal see only their own entries | `shared` |
| `claudeAutoMemory` | Claude's own auto memory in group chats: `inherit` follows Claude's own settings, `off` turns it off for Claude-family sessions in group chats of a bot with session memory on (see [features.md](features.md)) | `inherit` |
| `memoryAgentId` | Agent that extracts and consolidates memory | Same as `defaultAgentId` |
| `memoryModel` | Model that extracts and consolidates memory | Same as `defaultModel` |
| `teamMemoryEnabled` | [Team memory](lark.md#team-memory): what members say in the bot's internal groups, including new ones, is organized into items daily and can be quoted in the bot's other covered groups | `false` |
| `teamMemoryAgentId` | Agent that organizes team memory; it must be able to run with every tool disabled (terminal Claude Code family today) | `memoryAgentId`, then `defaultAgentId` |
| `teamMemoryModel` | Model that organizes team memory | `memoryModel`, then `defaultModel` |
| `busyTriage` | Triage while busy: progress questions are answered by the host and additions to the current task try to interject; off queues as usual | `false` |
| `steerOwnMessages` | Send my follow-ups into the running task: plain text the task's requester sends during a turn goes straight into that turn without a model call; it queues as usual when it cannot be delivered | `false` |
| `reactionTriggerEmoji` | Lark emoji code that triggers a task confirmation, such as `THUMBSUP`. Clear it to disable the trigger. The bot's receipt emoji are reserved. | Unset |
| `botLoopGuard` | Bot loop guard that stops bots from talking to each other indefinitely | `false` |
| `decisionAgentId` | Agent that decides whether to respond in a group | `memoryAgentId`, then `defaultAgentId` |
| `decisionModel` | Model that decides whether to respond in a group | Same chain, using the matching model |
| `responseAgentId` | Agent for direct replies in groups | `memoryAgentId`, then `defaultAgentId` |
| `responseModel` | Model for direct replies in groups | Same chain, using the matching model |
| `replyPolishEnabled` | Polish final answer wording; requires an ACP polishing Agent | `false` |
| `replyPolishAgentId` | Independent polishing Agent; empty string clears it | Unset |
| `replyPolishModel` | Polishing model; empty or changing the polishing Agent uses its own default model | Unset |
| `replyPolishTimeoutMs` | Editing deadline in positive integer milliseconds; `null` restores the default; retained while off | `60000` |
| `executionMode` | `single` or `layered` (Leader mode: front agent + Leader + Workers; requires group tools, see [Leader mode](lark.md#leader-mode)) | `single` |
| `leaderAgentId` | Leader Agent for Leader mode | None |
| `workerAgentIds` | Worker Agents for Leader mode, 1 to 8 | None |
| `leaderSkill` | Leader guide: a skill name, `plugin-name/skill-name`, or the absolute path of a `SKILL.md` (or its directory). A value starting with `/` or `~/` is read as an absolute path, any other value is matched first as a plugin reference, then as a path relative to the working directory, then as a skill name (duplicate names are an error). An absolute path need not be in a skill directory; only the `SKILL.md` is delivered and the Leader reads sibling reference files itself when needed. Skill directories skip symlinks that point outside them, so give a guide kept elsewhere by absolute path. `leaderSkill=` clears it and goes back to the built-in rules | Empty (built-in rules) |
| `structuredAskCards` | Ask questions with structured cards; `false` uses text options and quoted replies | `true` |
| `groupCardMention` | Mention the requester on group cards: at the end of result cards, at the top of approval and question cards | `true` |
| `pushIntervalMs` | Progress card refresh interval, 500–20000 ms | `1000` |
| `traceLimit` | Maximum entries kept on the trace card; `null` restores the default | `50` |
| `hideTraceOnComplete` | Collapse the trace card entries when the task finishes; has no effect on the trace card when compact traces are on | `true` (not among the Web new-bot form defaults; the server fills it in) |
| `compactTrace` | Compact trace card, one line per phase | `true` |
| `resultCardImages` | Upload and show local images referenced in the conclusion on result cards; only for full-trust turns, see [Images on result cards](lark.md#result-images) | `true` |
| `showAgentName` | Show the Agent's short name in the card header | `false` |
| `completionReactionOnly` | On completion only react to the triggering message instead of sending a result card; group settings can override | `false` |
| `silentProgress` | Suppress intermediate progress and keep only the final result; group settings can override | `false` |
| `adhdMode` | ADHD-friendly output; adds the matching output instructions to every Lark task | `false` |
| `quotaAutoResume` | When a task stops on an exhausted quota or rate limit, schedule it to continue in the same session after recovery without waiting for the requester to press the button; this spends quota automatically | `false` |
| `voiceTranscription` | Convert voice messages with Lark speech recognition and handle the text as an ordinary request; needs local `ffmpeg` and the `speech_to_text:speech` scope, see [Voice messages to text](lark.md#voice) | `false` |
| `urgentEnabled` | Send an in-app urgent notice for approval or question cards left unhandled, which shows as a strong alert on the recipient's phone | `false` |
| `urgentThresholdMs` | How long a card stays unhandled before the urgent notice, at least 60000; `null` restores the default | 10 minutes |
| `urgentMaxPerHourPerChat` | Maximum urgent notices per group per hour; `null` restores the default | `3` |
| `notifyMentionAction` | Mention the requester for the “需要你操作” tier; requires `groupCardMention` | `true` |
| `notifyMentionDone` | Mention the requester for the “完成” tier; requires `groupCardMention` | `true` |
| `notifyQuietHours` | Quiet hours `HH:MM-HH:MM` (daemon local time, may cross midnight); only “需要你操作” still mentions and urgent notices wait until the end; empty clears | None |
| `pinLongTasks` | Pin the progress card of long tasks; pinning changes the conversation list of group members | `false` |
| `pinAfterMs` | How long a task runs before it counts as long, at least 1000; `null` restores the default | 10 minutes |
| `allowedUsers` | Requester list, a JSON array `[{"openId":"ou_…","name":"…"}]`; no restriction when this and `allowedEmails` are both empty | Empty |
| `allowedUserNames` | Requester list by name, resolved into `allowedUsers` when saved | Empty |
| `allowedEmails` | Requester list by email | Empty |
| `allowedBots` | Bot allowlist in the same format as `allowedUsers`. Listed bots can still start tasks when the requester list is restricted. See [trusted bots](lark.md#trusted-bots) and [group member tool grants](plugins.md#group-tool-grants). | Empty |
| `allowedBotNames` | `allowedBots` by name, resolved when saved | Empty |
| `peerBotsAllowed` | When the requester list is restricted, whether authorized peer bots in the same group are allowed (requires group tools); while on, those bots are trusted bots whether or not the list is restricted | `true` |
| `highRiskAllowedUsers` | People who may run high-risk commands under enforced risk control, same format as `allowedUsers`; no extra restriction when this and `highRiskAllowedEmails` are both empty | Empty |
| `highRiskAllowedUserNames` | `highRiskAllowedUsers` by name, resolved when saved | Empty |
| `highRiskAllowedEmails` | People who may run high-risk commands, by email | Empty |
| `highRiskPattern` | High-risk command regex; empty restores the built-in rule | Built-in rule |
| `riskControlMode` | High-risk command control: `off`, `guidance` (warn only), `enforced` (block) | `off` |
| `roleProfileId` | ID of the bound [permission profile](lark.md#role-profiles); empty removes it | Empty |
| `roleProfileEnforcement` | When the Agent cannot block before execution: `strict` refuses to start, `prompt` starts with prompt instructions only | `strict` |
| `approvalRules` | [Approver rules by category](lark.md#category-approvals), a JSON array that replaces the whole list; empty clears it | Empty |

## Changing a schedule's frequency

`dutydeck schedule update` changes the trigger with `--every`, `--cron` or `--at`, one at a time; other settings stay as they are. See [Scheduled tasks](web-console.md) for the full usage.

```bash
dutydeck schedule update schedule_xxx --session ses_xxx --every 60                    # every 60 minutes, counted from now
dutydeck schedule update schedule_xxx --session ses_xxx --cron '30 8 * * 1-5'         # weekdays at 08:30
dutydeck schedule update schedule_xxx --session ses_xxx --at 2026-12-01T09:00          # once, in the schedule's timezone
```

Before switching to a one-off time, clear the completion condition and deadline (`--input '{"completionCondition":null,"deadlineAt":null}'`); one-off schedules cannot have either.

## VACUUM during downtime <a id="vacuum"></a>

VACUUM rewrites the whole database file and holds it exclusively, so the service must be stopped first. Do it inside a deploy window, running every command from the daemon root (the unit's `WorkingDirectory`):

1. Make sure the Web shows no running tasks; `dutydeck stop` does not wait for them.
2. Run `dutydeck stop`, then confirm with `dutydeck status`. Under systemd it calls `systemctl --user stop`, so the unit is not restarted.
3. Back up: `dutydeck backup create --database <database file> --data-dir <its directory> --output <new directory outside the data directory>`.
4. Make sure free disk space is at least the size of the database file; VACUUM writes a full temporary copy.
5. Run VACUUM. Without the `sqlite3` CLI, use the driver bundled in the release:

   ```bash
   node -e "const D=require(process.argv[1]); const db=new D(process.argv[2]); db.pragma('wal_checkpoint(TRUNCATE)'); db.exec('VACUUM'); db.close()" \
     "$PWD/.dutydeck/releases/current/node_modules/better-sqlite3" "$PWD/.dutydeck/dutydeck.db"
   ```

   With `sqlite3` available, the equivalent is `sqlite3 .dutydeck/dutydeck.db 'PRAGMA wal_checkpoint(TRUNCATE); VACUUM;'`.
6. Start with `dutydeck start`; the free-page note in `dutydeck doctor` disappears. If something goes wrong, stop the service and restore the backup from step 3 into a new directory as described under offline backups below to check it.

## Offline backups and quarantined restore

Passing `--database` before `backup` or after `backup create` uses the specified path and leaves legacy state directories in place.

```bash
dutydeck backup create --database /path/to/runtime/dutydeck.db --data-dir /path/to/runtime --output /path/to/backups/snapshot-1
dutydeck backup inspect --archive /path/to/backups/snapshot-1
dutydeck backup restore --archive /path/to/backups/snapshot-1 --target /path/to/restored-runtime
```

All three commands emit JSON and require explicit paths, without inferring the source from `.env` or daemon records. The source database must be directly inside the data directory and use the current schema; active users block backup. Output and restore directories must not exist, and their parents must exist. Keep backups outside the source data directory. Restore never overwrites an existing target.

When startup reports `DATABASE_SCHEMA_TOO_NEW`, the error includes both the database schema and the version supported by this build, plus a read-only inspection command containing the actual path:

```bash
dutydeck database execution-status --database /path/to/runtime/dutydeck.db
```

This command is read-only: it does not migrate or downgrade the database and does not require the service to open successfully. `--database` is explicit and required. Use a Dutydeck build that supports the schema, or stop every writer and restore a backup whose timestamp you have checked into a separate new directory with `dutydeck backup restore --archive <backup-directory> --target <new-restore-directory>`. **Restoring a backup loses every write made after that backup; switching to older code is not a database rollback.**

Backups include SQLite primary data, non-secret plugin configuration/bindings/lock files, referenced immutable plugin packages and database-referenced artifact snapshots. Database and plugin write locks span copying. Component hashes, artifact size, schema, SQLite integrity and foreign keys are checked; missing or inconsistent referenced snapshots fail. The manifest lists missing and excluded dependencies. Backup directories use 0700 and files 0600. The full database may contain authentication tokens and share signing keys still valid against the source instance, as well as private content. This format adds no encryption and is not secret-free.

Only external credential files, such as `.env`, local secret-provider files and private-key files, are excluded; credentials inside SQLite are preserved intact. Native CLI sessions, external working directories/worktrees, external services and plugin runtime data are excluded. Missing packages, legacy mutable packages and immutable packages containing symlinks are omitted as whole packages and reported as missing dependencies. Inspection and restore report `status: quarantined`, not a ready-to-run complete instance. Restored data preserves unknown execution outcomes and submission facts; service startup and runtime attachment are blocked, and tasks are never replayed automatically. These commands do not reconnect credentials or remove quarantine. Enabling a restored instance requires separately verified dependencies and authorization.

## Agent CLI (`dutydeck agent`)

Agents in Lark sessions use `dutydeck agent` for general operations. Every turn, the host supplies a complete command prefix bound to that execution: `<absolute path> agent --turn <credential>`, plus available capabilities. Reuse that prefix without looking up or guessing the current task. Examples below use `$TURN` for the host-provided credential. Controlled exports use the separate `plugin-tool` entry; see [Controlled plugin results](plugins.md#controlled-plugin-results).

Unattended group-collaboration mandates using `ask` or an unset permission mode analyze frozen material without tool, Herdr or interactive-question instructions. Mandates explicitly using `approve-reads` / `full-trust` retain tool guidance. Missing material is reported with unfinished work; it cannot justify “nothing new.” The scheduler delivers the result.

The `adhdMode` output setting puts commands, paths or code first, groups lists, and makes progress and verification explicit. Lark result cards hide follow-up buttons and omit the verification placeholder when neither a verification command nor a suggestion is available. Structured ask cards contain only the question and choices. Cards omit the header and brand footer, a single choice uses a primary button, and the optional "Other" text box of regular question cards is not shown. Registration returns `deferred` and quietly ends the original turn (recorded as cancelled for durable confirmation), without an interruption result card or a retry of the original request; confirmation survives later messages and service restarts, and expires after 24 hours without a click: the original request is not replayed (confirmations registered before this deadline existed count from when their card was sent). The expired card keeps the question and one 「重新发起」 (ask again) button. A tap rechecks current authority and the session, then posts a new card with the same question, choices and a fresh 24-hour deadline; it runs nothing and carries over no earlier choice. The same people who may confirm may tap it, once per expired card. Cards that expired before the upgrade have no button. Only the original requester or a currently listed high-risk approver may click; chat membership and authority are checked against the current state at click time, and chat members are not queried while waiting. A click registers one input in the original session with the question, fixed operation context and selected options; its Lark cards, task navigation and queue previews use the original request title, falling back to “已确认” when unavailable, while the internal replay text remains unchanged; the agent must search for duplicates before writing. This deduplicates input registration per card, not external writes. Two to four questions asked at once appear on one card that is submitted after every question has a choice; if they do not fit one card, only the first question is registered. Archiving the original session or disabling listening ends confirmation; revoked authority for the original request (for example, the requester left the chat) is detected and ends it at click time. Answered cards show the selected option, responder and time; terminated cards show one short status. Free-text asks, plan and permission cards retain their existing timeout and authorization boundaries. This mode adds no confirmation requirements and does not stop repairs after three attempts.

For every bot, static pending ask, approval and plan cards use non-streaming mode; content-generating process and result cards keep their existing streaming behavior. Workflow decisions and closing text are persisted before returning the callback response; cards close asynchronously about one second later. Failed closing logs a warning and retries at most five times across restarts. If the process exits before closing, startup reconciliation repairs the card.

- **Tool approval**: In `ask` / `approve-reads`, sessions with injected tool credentials automatically approve a single `dutydeck agent …` command using the exact session command prefix, in Claude Code / Seed / Relay terminal mode and ACP. The approval reason is recorded. Shell chaining, redirection and expansions still require approval; `group send-file` uploads local file bytes to the chat as-is, so it always asks a human. `send-file` only sends files from the session workspace or this session's own delivery directory under the system temp directory (`dutydeck-artifacts/<session>`), and refuses `.env` files, private keys, credential files, Agent transcripts, instance data (database, secrets, attachments and so on) and hard links. high-risk guards and write confirmation cards remain in effect. Other terminal CLIs do not support this exact approval. Web and Lark approvals use the same final execution receipt. The original approval card shows the accepted decision, while genuinely expired requests retain their expiry state. A request temporarily hidden during decision submission is not marked expired, and persisted decisions repair cards after restart.
- **Help**: `dutydeck agent --help` starts with a quick guide for the Agent; every subcommand's `--help` has a `Risk` line (`read`, `write-confirm` posts a confirm card, `write` takes effect at once) and examples. Help needs no service or credentials.
- **Output**: stdout carries exactly one JSON. Success is `{"ok":true,"data":...}`; failure is `{"ok":false,"error":{"code","message","hint"?,"params"?:[{"name","reason"}]}}` with a non-zero exit code. `params` names the wrong parameter, with allowed values in `reason` when there are any.
- **External systems**: `credential list` shows the external systems available here and whose identity each uses. `credential run <system> [--write] -- <command> <args>` runs one command with this turn's identity; `--write` is required when it changes data, and the `--` before the command cannot be omitted. `credential revoke <system>` withdraws the requester's own authorization. Once the command starts, stdout, stderr and the exit code are its own, credentials in output become `[REDACTED]`, and background processes it leaves are terminated. If it does not start, the JSON error above is printed with exit code 1. Because it can run any command, it is excluded from automatic approval; approval and high-risk checks see the full command line. For systems listed as `hosted`, use `credential run <system> --hosted -- <command>`: the host parses and runs it and only performs operations an administrator opened, so it is approved automatically. The last stderr line, `[dutydeck] {...}`, names the requester and the identity used. `credential delegate <system> --resource <id>` asks the requester to let others write as them and takes effect after they confirm privately; `credential undelegate <id>` withdraws it. Windows is not supported yet. Identity rules are in the [Lark guide](lark.md#requester-credentials).
- **Read**: `status`, `agents`, `tasks [--page]`, `queue`, `schedules`, `ci`, plus the read commands under `group`, `history`, `memory`, `work` and `collaborate`. Results go back to the Agent without posting a card; permissions are the same as the turn's requester sending that command in the original topic. To check progress with `/btw`, the person who started the turn must send it in the original Lark topic.
- **Write**: `session new/resume/fork`, `retry`, `plan --task`, `schedule create/update/transfer/enable/disable`, `queue cancel/top`, `access grant/revoke --member`, `topic mute/unmute`, `pr open`, `ci wait/fix/cancel` and `repair` post a confirm card under the turn's request message; after 确认 they run the same way as the matching slash command. `group send`, `memory add` and the like still take effect directly. `schedule create/update` cannot set a plan's pre-check command (`--condition-command`); only the Web plan panel or the local `dutydeck schedule` can, see [Scheduled tasks](web-console.md). Every write command accepts `--dry-run`, which returns what would happen, whether it needs confirmation and what the card says, without running anything or posting a card.
- **Revising a goal plan**: `work revise <goal id> --file revision.json`, where the JSON is `{"expectedRevision":<revision from show>,"plan":{complete new plan},"reason":"why"}`. `--dry-run` asks the service for the impact (keep, rerun, stop first, remove, add) without changing the goal. Narrowing revisions apply at once; widening revisions, or any revision of a goal that required confirmation, stay pending until the user chooses 确认修订, and the goal keeps running on its current plan meanwhile. See [Goal plan revisions](web-console.md#work-plan-revision); the legacy `dutydeck work revise` entry works the same way.
- **Task ownership**: reads, writes, final delivery and handoffs validate the execution-specific `--turn`. Missing credentials, old tasks and earlier attempts of the same task are rejected. Late requests cannot acquire a new task or requester. Help remains available offline.
- **Existing sessions after upgrading**: credential-free tool calls from old prompts are no longer accepted. Use the new command prefix supplied by the host for this turn; never reuse a previous turn’s prefix. Legacy group, history and memory commands accept a top-level credential, for example `dutydeck --agent-turn "$TURN" group self`.

To continue after an event, use `schedule create --wait`; see [Waiting for events](lark.md#schedule-wait) for the rules:

```bash
dutydeck agent schedule create --wait reply --max-wait 1d --prompt 'Continue the proposal based on the reply'
dutydeck agent schedule create --wait reply --target om_xxx --from ou_xxx --max-wait 8h --prompt 'Update the conclusion from the reply'
dutydeck agent schedule create --wait ci --result success --max-wait 2h --on-timeout notify --prompt 'Post the release notes here'
dutydeck agent schedule create --wait pr --target 123 --result merged --max-wait 3d --prompt 'Write the change summary after the merge'
dutydeck agent schedule create --cron '0 9 * * 1-5' --prompt "Summarize yesterday's alerts" --group    # owned by this group
dutydeck agent schedule transfer schedule_xxx --to group                              # hand an existing one to the group; both sides confirm
```

`--wait` takes `reply`, `session`, `task`, `ci`, `pr` or `lark-task`. It cannot be combined with `--every`, `--cron` or `--at` and requires `--max-wait` (for example `90m`, `8h`, `3d`). `--repeat` fires every time, limited by `--max-fires`. The local `dutydeck schedule create` can set the same wait with `--input '{"wait":{"kind":"task_end","taskId":"task_xxx"}}'` plus `--at`; the JSON from `dutydeck schedule list/show` includes `wait` and `ownership`.

---

`dutydeck agent --turn "$TURN" settings show` reads common bot settings. `dutydeck agent --turn "$TURN" settings set defaultAgentId=codex notifyQuietHours=22:00-08:00` sends a confirmation card and saves only after a bot admin confirms. Users can simply ask “use codex by default” or “mute notifications from 10 pm to 8 am”. The whitelist contains only `defaultAgentId`, `defaultModel`, `defaultReasoningEffort`, `p2pMode`, `groupReplyMode`, `notifyQuietHours`, `notifyMentionAction`, `notifyMentionDone`, `busyTriage`, `steerOwnMessages`, and `botLoopGuard`. Permissions, allowlists and credentials are excluded. An empty quiet-hours value clears the window. Choosing "automatic" (or setting `groupReplyMode=auto`) clears an explicit override and restores default routing; omitted fields in an update patch keep their values. `show` returns bot defaults even when a group has overrides; a `null` group reply mode means no explicit setting and preserves legacy routing.

Confirmation requires bot settings management permission (`channel_bot.update`) in managed groups; high-risk operation permission alone is insufficient. In private chats and unmanaged groups, only [administrators](lark.md#bot-admins) can confirm once the bot has any; with no administrator, an explicit deployment member/email allowlist is required and an empty allowlist cannot confirm. "使用这个验证命令" (use this verification command) on result cards follows the same administrator rule. Cards bind the configuration revision when proposed. A later Web edit makes an old card fail instead of overwriting newer settings.

### Inspect and revoke personal authorizations (`credential-grant`) <a id="credential-grant"></a>

After requesters authorize an external system, the installation administrator can inspect and revoke on this machine, with the same effect as 插件与技能 (Plugins and skills) in the Web console:

```bash
dutydeck credential-grant list          # who authorized which system under which bot
dutydeck credential-grant uses          # latest 100 uses: who, which system, whose identity, read or write, which turn, result
dutydeck credential-grant delegations   # who lets others write which resources as them, and until when
dutydeck credential-grant revoke <id>   # revoke one entry from list or delegations; that person has to authorize again
```

Output contains no credentials or command content. Authorizations left behind by a disabled or uninstalled plugin can still be revoked here. The latest 5,000 use records are kept and older ones are cleaned up hourly; records still in use or belonging to an unfinished task are not deleted. These commands are refused in a shell inside an Agent session.

## Automatic read-only checks

Each instance checks health about five minutes after startup and hourly thereafter: Lark connections, unconfirmed result deliveries, blocked queues, unknown results, overdue schedules, and background memory jobs. New findings are summarized in one direct message. An issue is reported once until recovery, with no recovery message. Checks never modify or retry tasks, and Web instances send no direct messages. A failed direct message is resent (same deduplication key) about every 5 minutes until the 55-minute deduplication window runs out; notifications whose outcome is still unknown are not resent after that; doctor shows this status. When Lark rejects the direct message for a missing permission, it is not recorded as unknown: it is retried at most once a day, doctor shows the missing permission, and the message is resent within 24 hours after the permission is granted on the open platform. If an earlier attempt of the same message had an unknown outcome, it stays unknown and is not resent. Doctor drops the warning once 24 hours pass with nothing left to send, when the bot stops listening, or when no direct-message receiver is found. Run `dutydeck doctor` to see unresolved findings and their first observation times.

Bot management and `dutydeck doctor` flag missing recipients and permission errors. Check the app's allowlist, creation record and bot administrators. If Lark rejects a `user_id`, check the displayed scope or use an authorized `open_id` for this app. Editing the allowlist also changes who can use the bot. Changing the recipient never resends an old notification whose delivery is uncertain. Successful memory consolidation does not clear an extraction backlog.

Recovered findings are retained for seven days, capped at the latest 1,000 per scope; active findings and records referenced by pending notifications are protected.

Read-only checks also flag latest uncleared waiting/blocked reports older than 24 hours and unaccepted intake or still-pending decisions/confirmations older than one hour. Rejected, silent, handled, cancelled, and expired confirmations are excluded. These thresholds are fixed. Checks only notify the recipient and never decide or resubmit tasks.

Unknown results are judged by whether the current execution attempt is settled: settled ones are no longer reported, and earlier findings recover on the next check. Bot messages that group participation never judges do not count as intake backlog. Checks also report a schedule whose latest trigger failed, a session whose stop is unverified (messages to it will fail), a terminal that is gone while its record still says live, and a schedule left disabled more than 24 hours after creation; all go into the same hourly direct message. When a blocked run holds up the next scheduled run for more than 10 minutes past its due time, the check reports that the previous run is blocking the schedule. A long run still executing normally does not trigger this warning.

The check tries the first allowlisted user who can receive a direct message, then the app creator, then the first active bot administrator who can receive a direct message in this app. Registration through a group request alone does not qualify. A fallback administrator receives only issue names and counts, with a reminder to run `dutydeck doctor` for locations. The recipient is checked again before sending. If the recipient changed, the old summary is withheld. If no recipient qualifies, `dutydeck doctor` shows “巡检无人接收” and the log warns at most once a day. Adding someone to the allowlist restricts who can use the bot, so do not do it only to receive check messages.

Lark card reconciliation treats a settled unknown-result card as done. While cards are still open, queued or running tasks keep the 5-second cadence; when only cards waiting for a person or a resend remain, the interval doubles each round up to 1 minute and only those cards are re-read. A new message or task state change returns to 5 seconds with a full re-read.

## Commands for external programs

Closing a task with an unknown result keeps that outcome in history and clears its review request from the inbox. The task list allows another message and shows the status of the new turn.

`dutydeck session import` lists and imports Claude Code and Codex sessions from your local terminals. Add `--json` for JSON output; failures write `code` and `message` to stderr. It also connects as the local installation owner. See [Import terminal sessions](agents.md#import-terminal-sessions).

The `task` commands below connect as the local installation owner using the same instance discovery and authentication as `session list`. Each `task` command accepts `--url http://127.0.0.1:4310 --database /path/to/runtime.db` to select an exact instance. The database is opened only to read its access token; the URL must be local HTTP. Lists use the Web visibility filter. Origin enrichment runs at concurrency four with a shared three-second budget; tasks still return with known origin information when enrichment times out. Writes retain the existing authorization checks.

```bash
dutydeck task list --json --limit 50
dutydeck task list --recent --limit 200 --json
dutydeck task read <session-id> --json --limit 40
dutydeck task send <session-id> --text 'Additional requirements' --mode queue --client phone --json
printf '%s' 'Additional requirements' | dutydeck task send <session-id> --stdin --json
dutydeck task interrupt <session-id> --client phone --json
dutydeck task archive <session-id> --client rovetap --json
dutydeck task decide <session-id> --waiting <request-id> --option allow --client phone --json
dutydeck task decide <session-id> --waiting <request-id> --option deny --text 'Use a test directory' --json
dutydeck task decide <session-id> --waiting <ask-id> --option <choice-value> --json
dutydeck task decide <session-id> --waiting <ask-id> --option answer --text 'Custom answer' --json
```

Task IDs are session IDs. `list` excludes archived sessions before returning up to 50 sessions by default, newest updated first. Completed or stopped sessions remain in the list until archived. `read` returns the latest 40 conversation entries, and archived history remains readable by session ID. Both accept `--limit` from 1 to 200. `send` requires exactly one of `--text` or `--stdin`. Its mode is `queue` (default) or `steer`; unsupported sessions reject steering. `interrupt` returns `interrupting` when accepted but the original turn has not yet been confirmed finished, `interrupted` only when the execution ledger confirms that turn has ended, or `idle` when there is no active turn. Approvals accept `allow` or `deny`, with optional rejection text. Questions accept a choice value or `answer --text` for free text.

`list --recent` uses `GET /api/tasks?recent=true&limit=200` in the example above. It keeps visible, unarchived running, queued and waiting tasks, plus tasks completed within the last 24 hours, including the exact boundary. Future or invalid completion timestamps are excluded. Completion time and `updated_at` use the latest completed task’s `updatedAt`, falling back to the session update time only when no task records exist. Filtering precedes the limit; running, queued and waiting tasks come before completed tasks, newest updated first within each group. Origin enrichment reads only the selected tasks. This mode returns `data` as `{"tasks":[...],"archivable":["ses_example"]}`. `archivable` contains only returned sessions that permit `run.interrupt` and can be archived; managed background steps do not offer archival. Plain `list` still returns only `{"tasks":[...]}`, and the existing `actions` enum is unchanged.

`archive` calls the existing session archive route to stop execution, cancel queued work and permanently archive the session. Success returns `{"archived":true}`. Existing `run.interrupt` authorization still applies; the client name is audit metadata only. Success requires a matching session ID and valid archive timestamp in the receipt. A 5xx, connection loss or damaged receipt returns `unknown_outcome`; never retry automatically, read again to reconcile. When archiving a currently submitted turn, the installation owner’s termination decision ends execution while preserving an unknown historical outcome, never marking it completed. Archival is refused without proven physical exit and does not automatically settle results that were already unknown before the request. A failed archive is never reported as successful.

With `--json`, stdout contains exactly one JSON object. Success exits 0 and returns `{"ok":true,"data":...}`. Examples of `data` (optional fields are omitted when no source evidence exists):

```json
{"tasks":[{"id":"ses_example","title":"Check project","status":"waiting","updated_at":"2026-11-11T00:00:00Z","agent":"codex","agent_label":"Example Agent","cwd":"/path/to/project","origin":{"kind":"web","label":"web"},"waiting":[{"id":"request_example","kind":"approval","prompt":"Run tests","detail":"pnpm test","options":[{"id":"allow","label":"允许","kind":"allow"},{"id":"deny","label":"拒绝","kind":"deny"}],"free_text":false}],"verification":{"state":"none","summary":""},"actions":["send","interrupt","decide"]}]}
{"items":[{"role":"user","text":"Check project","at":"2026-11-11T00:00:00Z"},{"role":"assistant","text":"Findings","at":"2026-11-11T00:01:00Z"}],"truncated":false}
{"task_id":"ses_example","accepted":true}
{"state":"interrupted"}
{"resolved":true}
{"archived":true}
```

Status is `running|waiting|queued|done|failed|stopped|unknown`; pending approvals/questions take precedence as `waiting`, while unreconciled results are `unknown`. Agent family is `claude|codex|other`. Origin is `lark|schedule|web|trigger|other`, with `origin.url` when known. A `question` option retains `id`, `label` and `kind=answer`; its optional `description` is display-only, is not appended to `prompt`, and does not change the option value submitted as the answer. `free_text` indicates whether arbitrary text is accepted. Prompts are limited to 500 characters, operation details to 2000 and verification summaries to 200. Verification state is `passed|failed|none`; stale or absent evidence yields `none`. Actions contain only currently available, authorized operations. Conversation entries are chronological, with roles `user|assistant|tool|system`. Tool calls and results merge into a summary; thinking is excluded. Text over 4000 characters is clipped with `…`; clipped text or omitted older entries set `truncated=true`.

Failures return `{"ok":false,"error":{"code":"already_resolved","message":"This request has already been handled"}}`:

| Exit | Code and meaning |
|---|---|
| 2 | `invalid_argument`: invalid input or unsupported action |
| 3 | `unavailable`: runtime unreachable during a read, or a write proven unsubmitted, such as a refused connection before submission |
| 4 | `not_found`: missing object; `already_resolved`: already handled or submitting, never execute twice |
| 5 | `unknown_outcome`: a submitted write received a 5xx, damaged response or connection loss without proof it was unexecuted; read again to reconcile, never automatically retry |
| 1 | `forbidden`: insufficient authority; `conflict`: incompatible current state |

Writes accept `--client <name>`, matching `[a-z0-9-]{1,32}`. This adds an audit label without granting authority. Decisions from Web or CLI close the original Lark approval/question card in place, showing “已处理（经 Web or client name）” and removing controls. Failed card updates use the existing persistent retries. Questions reject duplicate actions while an answer is being submitted and close only after the answered receipt is persisted. If persistence fails and the question returns to pending, the original card remains actionable.

### Archive cards and extra links

```bash
dutydeck lark send '## Archive summary' --app <app-id> --chat-id <chat-id> --json
dutydeck lark send '## Archive summary' --app <app-id> --reply-to <message-id> --in-thread --json
dutydeck settings bot set <app-id> 'cardLinks=[{"label":"Open task","url":"https://client.example.test/tasks/{sessionId}","android_url":"client://tasks/{sessionId}"}]'
dutydeck settings bot set <app-id> cardLinks=
```

`lark send --json` returns `{"ok":true,"data":{"message_id":"om_example","url":"https://client.example.test/message"}}`. `--app` selects a saved bot from the local database; optionally pass `--database /path/to/runtime.db`. Omitting it preserves existing `LARK_*` environment behavior. `--reply-to` replies to a message, and `--in-thread` places the reply in its thread. All sending retries within one invocation share a fixed idempotency UUID. Once an attempt has an uncertain outcome, a later rejection cannot prove the earlier attempt was unexecuted; only a confirmed success clears uncertainty for that invocation. An uncertain delivery caused by a connection loss or response read failure, or a sent message whose link cannot be retrieved, returns `unknown_outcome` (exit 5); do not resend automatically.

The bot's `cardLinks` setting is a JSON array of at most two entries. Omission preserves the value; `cardLinks=` or `[]` clears it. Each entry requires a 1–12 character `label` and an HTTPS `url`; every URL is limited to 2048 characters. Optional `android_url`, `ios_url` and `pc_url` accept application schemes, excluding `javascript:`, `vbscript:` and `data:`. `{sessionId}` expands to the URL-encoded session ID. If any expanded URL exceeds 2048 characters, that link is omitted. Progress and result cards render these links at the bottom using Lark `multi_url`. Links are omitted if adding them would exceed the complete card budget; existing body handling is preserved.

### Idle CPU policy

The service startup option `--driver-idle-cpu-action off|diagnose|retire` maps to `DUTYDECK_DRIVER_IDLE_CPU_ACTION` and defaults to `diagnose`. Diagnosis only logs candidates; `retire` permits early release of idle PTY CLIs with verified safety and recovery evidence. For example:

```sh
dutydeck --driver-idle-cpu-action retire
```

Use `--driver-idle-cpu-action diagnose` to restore diagnosis or `--driver-idle-cpu-action off` to disable the check. This is a service startup setting; an existing background service needs the environment variable in its startup configuration and its usual restart procedure. The general idle timeout remains independent; see [Agent configuration](agents.md#sustained-cpu-use-by-idle-clis).
