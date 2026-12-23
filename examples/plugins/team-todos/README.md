# Team todos followup provider

A self-contained example of `registerFollowupProvider`: the todos of a team and the signals that keep coming back, kept in one local JSON file. Use it to try the todo patrol without an external system, or as a starting point for your own.

```json
{
  "priorities": ["P0", "P1", "P2"],
  "items": [
    { "id": "todo_1", "title": "Add a retry to the import job", "status": "open", "owner": { "id": "alice", "name": "Alice" }, "dueDate": "2026-01-15", "priority": "P1", "updatedAt": "2026-01-02T03:04:05Z" },
    { "id": "todo_2", "title": "Raise the queue limit", "status": "done", "closedAt": "2026-01-03T00:00:00Z", "signalKeys": ["queue-full"], "conclusion": "The limit was too low for the nightly batch." }
  ],
  "signals": [
    { "key": "queue-full", "title": "Queue is full", "occurrences": ["2026-01-05T01:00:00Z", "2026-01-06T01:00:00Z"] }
  ]
}
```

Set up:

```bash
dutydeck plugin install ./examples/plugins/team-todos
dutydeck settings plugin-binding set team-todos --app <appId> --chat <chatId> enabled=true \
  'config={"file":"/absolute/path/todos.json"}' \
  'credentials={"todos":{"operations":{"create":"bot","update":"bot"}}}'
dutydeck settings followup set <chatId> --app <appId> source=team-todos/todos responsible=<open_id> 'owners={"alice":"<open_id>"}'
```

Without `credentials` the patrol only reminds people and shows no buttons that write.

## What to keep when you adapt it

- `list` returns every open item, the ones closed since `closedSince`, and every item with `signalKeys` however old it is. An added item keeps its `signalKey` in `signalKeys`; the host relies on that alone to avoid raising a signal twice. If you could not read all of them, return `complete: false`; throw when the read failed. Never return an empty list for a failure.
- Leave out what the source does not know. A made-up date or owner turns into a wrong reminder.
- `write.command` only describes the change. The host runs it through `resolveCommand`, with the identity the administrator chose, and records it. There is no delete.
- A claim arrives with `ownerRequired: true`: if your system cannot store that owner, fail and write nothing. This example always can, so it drops the flag.
- Writes are serialized with a lock in `<file>.lock.sqlite`. The operating system releases it when a write is killed, so nothing has to be cleaned up.
- Pass `expectedVersion` to the external system if it supports conditional writes. The host already reads the item again just before writing.
