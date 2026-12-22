# Hooks reference

Choose an [event](#events), narrow it with [scope](#session-scope) or [conditions](#conditions), then list the [actions](#actions) to run. For working configurations, see [examples](./examples.md). For file locations and trust, see [setup](./setup.md).

## File shape

```yaml
hooks:
  - id: example
    event: file.changed
    scope: all
    conditions:
      - matchesAnyPath:
          - "src/**"
    actions:
      - notify: "Source changed"
```

Use one `hooks:` list per file. Each entry in `actions:` specifies one action. The singular `action:` field controls how a pre-tool hook handles the result. Add [imports](./setup.md#import-hook-files) at the top level to load other files first.

## Hook fields

| Field | Required | Values | Behavior |
|---|---|---|---|
| `event` | yes | Supported event name | Selects when the hook runs |
| `actions` | yes | Non-empty action array | Runs actions in order |
| `id` | no | Non-empty string | Gives overrides and logs a stable name |
| `scope` | no | `all`, `main`, `child` | Filters by session ancestry or host agent identity. Defaults to `all`. |
| `conditions` | no | Condition array | Requires every condition to pass |
| `action` | no | `stop`, `modify` | Accepted only on `tool.before.*` |
| `async` | no | boolean or queue object | Runs supported bash-only hooks in a background queue |
| `runIn` | no | `current`, `main` | Compatibility metadata; default is `current` |
| `override` | no | Earlier hook `id` | Replaces or disables an earlier hook |
| `disable` | no | boolean | Use with `override` to remove the earlier hook |

The `event` and `actions` fields are not required on `{ override: id, disable: true }` entries.

## Session scope

For a guard that should apply everywhere, omit `scope` or use `all`. Each process must load the extension and trust the project hooks. Use `scope: main` to exclude linked children. The legacy `runIn: main` setting works only with Bash actions. A child hook still runs in the current process with the child's `PI_SESSION_ID`.

| Source of the event | Matching scope besides `all` |
|---|---|
| New top-level session | `main` |
| Fork or resumed fork with a known parent | `child` |
| Separate Pi process without a parent link, including Pi's example subagent | `main` |
| OMP task or advisor identified by `ctx.agent.kind === "sub"`, even with `--no-session` | `child` for that event, even if the main session shares its ID |

Pi links to a parent session file. OMP can also store the parent's ID. If the only parent file is unreadable and no ancestry is cached, the session falls back to `main`. Older OMP versions without agent identity rely on the parent link. See [scope examples](./examples.md#run-only-in-main-or-child-sessions).

## Events

| Event | When it runs | Notes |
|---|---|---|
| `user.prompt.submit` | After text expansion, before the agent loop | Bash-only; successful stdout becomes same-turn system context |
| `tool.before.*` | Before every tool call | The only event family that can block a tool |
| `tool.before.<name>` | Before the named tool | Tool names come from the host |
| `tool.after.*` | After every tool result | Cannot block the completed tool |
| `tool.after.<name>` | After the named tool result | May include changed paths for recognized mutation tools |
| `file.changed` | After a recognized file mutation | Runs before `tool.after.*` and `tool.after.<name>` for that result |
| `session.created` | At startup or a new session | Starting a CLI on a saved session counts as startup. In-session resume and fork signals are excluded. |
| `session.idle` | After the turn settles with no queued continuation | Collected file changes are available here |
| `session.deleted` | When leaving a session, including a successful fork | Best effort, once per departure |

For a successful `write`, the order is `tool.before.*`, `tool.before.write`, `file.changed`, `tool.after.*`, then `tool.after.write`. Overlapping calls keep that order for each result. A blocked call may have no result. A failed call can still produce `tool.after.*` without any changed files.

Validation and terminal autocomplete use the host's built-in names, including optional tools such as Pi's `tool_search` and OMP's `video_read`. A suggested tool may be disabled in this session. Custom tools can match by name or wildcard even if validation warns about the name.

OMP can expose tools such as `resolve` and `reject` directly or run them as Bash commands. Check `tool_name` on `tool.before.*` to see which applies. For example, guard `tool.before.bash` when OMP runs `resolve` through Bash. In that case there's no separate `tool.before.resolve` event.

### Prompt context

`user.prompt.submit` runs Bash actions synchronously in config order. Keep the commands fast and local. The prompt may contain private text.

Each successful, non-empty stdout value becomes a system-context block for the current turn. Failed, timed-out, blocked, truncated, or empty output is ignored. The turn continues if a hook fails. Total accepted output is capped at 64 KiB per prompt; a block that does not fit is skipped in full.

The input contains expanded text only. Hooks cannot rewrite or reject the prompt, inspect attachments, or identify whether the prompt came from TUI, RPC, or another extension. A Pi custom message can start a turn without a user prompt. In that case, hook awareness still applies, but `user.prompt.submit` does not run.

Pi 0.86 and later supply a mutable prompt section for extensions. On older Pi versions, or when another extension forces the full system prompt, the hook appends text to that rendered prompt. OMP receives additional blocks in its system prompt array.

### File changes

`file.changed` comes from a tool result. Edits you make in another application won't trigger it.

- Pi 1.11 keeps a leading `@` and Unicode spaces. If `edit` finds the file under another spelling, the extension uses the filename in the applied patch. It decodes local `file://` URLs into filesystem paths.
- OMP can report the resolved path of a write or the operations it applied during an edit. If OMP applies `a.ts` and rejects `b.ts`, only `a.ts` reaches `file.changed`, `tool.after.*`, `tool.after.edit` and the next `session.idle`. A filter for `b.ts` misses all four. An edit with an error can still count if OMP reports an applied diff or changed contents.
- OMP's `ast_edit` preview and a discarded preview contribute no paths. The tool that applies the edit (`ast_edit`, `resolve` or `bash`) reports the files it changed. If the preview went stale, only the files OMP says it updated count.
- A failed `write` or `edit` without evidence of an applied change contributes no paths. The extension prefers reported results over conflicting request fields.

For `bash`, the extension infers changes from commands using `rm`, `git rm`, `mv`, `git mv`, `cp`, `git cp`, `touch` or `mkdir`. For example, `rm absent.ts` can report `absent.ts` even when the file never existed. `echo hi > redirected.ts` writes a file but supplies no inferred path. Shell scripts can also change files without a matching event.

For custom tools named `multiedit`, `patch`, or `apply_patch`, the extension uses successful entries in `details.perFileResults` when available. Otherwise it infers paths from successful calls only. Unknown and non-mutating tools are pathless.

### Idle and shutdown

Pi before `0.80.4` and OMP before `18.21.0` can still report a busy session during the final `agent_end`. On these versions, the extension treats a normal assistant stop with no queued messages as idle. Errors can trigger retries, so they do not count as a normal stop.

If you cancel a turn after writing `a.ts`, idle runs once with `a.ts`. The next turn starts with an empty list. A background pause or pending retry in OMP does not end the turn. For subagents that OMP identifies, it uses the final `agent_end` because OMP skips `session_stop`.

The runtime collects changes until idle. When turns overlap, idle hooks for the same session run in order so the next hook can read the remaining changes. Before cleanup on shutdown or a switch, the extension waits up to 1.5 seconds for pending idle hooks. OMP 19.8.8 and 19.8.9 allow two seconds for shutdown handlers. The host can interrupt longer actions.

`session.deleted` runs when the host leaves a session. The saved session may still exist. A successful fork or branch cleans up the parent once. Cancelling the transition keeps the parent active. If you resume the parent and leave again, it gets another cleanup. Quitting the child cleans up the child.

Pi can run cleanup when reloading extensions. OMP can refresh hook files in place. Neither a reload nor an in-session fork triggers `session.created`. A host-supplied reason appears only in debug logs and cannot be used as a filter.

Use `bash:` for cleanup work. The extension skips `tool:` follow-ups on `session.deleted` because the session is closing. A late tool result can still trigger `file.changed` and `tool.after.*` for the original session. Its changes stay out of the next idle event when you resume.

## Conditions

All conditions must pass. Use path filters on `file.changed`, `session.idle` or `tool.after.*` when the event supplies paths. A filter with no paths fails. For a rename, filters check the destination; the [Bash input](#bash-input) includes both paths.

### `matchesCodeFiles`

```yaml
conditions:
  - matchesCodeFiles
```

This passes when the event contains at least one known code or config extension. It fails on pathless events.

### `matchesAnyPath`

```yaml
conditions:
  - matchesAnyPath:
      - "src/**/*.ts"
      - "package.json"
```

This passes when any changed path matches any listed glob.

### `matchesAllPaths`

```yaml
conditions:
  - matchesAllPaths: "docs/**"
```

This passes when every changed path matches at least one listed glob. The patterns form an allowlist. Use separate conditions for an intersection:

```yaml
conditions:
  - matchesAllPaths: "src/**"
  - matchesAllPaths: "**/*.ts"
```

Globs use [Node's `path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern). The extension uses forward slashes and makes absolute paths under the event's cwd relative to that directory. Outside paths stay absolute. For example, when you start in `packages/app`, use `src/**` for `packages/app/src`.

## Actions

### `bash`

```yaml
actions:
  - bash:
      command: "./scripts/check.sh"
      timeout: 15000
```

The short form is `bash: "command"`. Commands run through `bash -c` in the event's cwd. The action receives [JSON on stdin](#bash-input). Write results to stdout and diagnostic messages to stderr.

`timeout` is in milliseconds. It defaults to 60,000. On OMP, synchronous Bash actions and confirmations share a 20-second deadline for the host event. A later action may have less time left. Shutdown has a [shorter deadline](#idle-and-shutdown).

On `tool.before.*`, exit code `2` blocks the tool. Other non-zero codes report a failed hook but do not block. Timeout uses code `124`; a spawn failure uses `127`.

### `tool`

```yaml
actions:
  - tool:
      name: bash
      args:
        command: "npm test"
```

The current matching Pi or OMP session receives a follow-up prompt asking it to use the named tool. The agent decides whether to run it. If you need a command to run directly, use `bash:`. A `tool:` action cannot target another session.

Pi and older OMP versions queue a normal follow-up. OMP `18` and later use `aside`: the message arrives at the next step boundary during a turn and can start a new turn when idle. Use a [path condition](#conditions) on idle follow-ups so an unchanged session doesn't keep requesting work.

In print and JSON modes, both hosts skip `tool:` at `session.created` so the user's request goes first. Use [`user.prompt.submit`](#prompt-context) to add context to that request. OMP also skips one-shot `session.idle` follow-ups. Pi can deliver them. The extension warns once for each skipped event.

Use `tool.after.*` for a follow-up during a turn. In the TUI and RPC, startup and idle follow-ups can also reach the model. The extension skips `tool:` during `session.deleted`.

The host receives the original `args`, including any secrets. Keep credentials out of prompts. The extension masks sensitive fields in its own [debug log](./debugging-hooks.md#trace-one-hook).

### `notify`

```yaml
actions:
  - notify:
      text: "Build finished"
      level: info
```

The short form is `notify: "message"`. Levels are `info`, `success`, `warning`, and `error`; hosts map `success` to `info`. Without the required UI method, the action logs a degradation and continues.

### `confirm`

```yaml
actions:
  - confirm:
      title: "Run command?"
      message: "Approve this bash call."
```

`message` is required. Put [approval before the tool](./examples.md#confirm-every-bash-tool-call) to prevent a call. A refusal, timeout, UI error or unavailable dialog blocks the call. The [headless test opt-in](./setup.md#environment-variables) applies only to pre-tool confirmation without UI in non-RPC sessions.

Other valid placements still load with an advisory. If you decline after a write, the file stays on disk. The rest of that hook is skipped, including any later Bash actions. Other hooks still run. A timeout or unavailable dialog has the same effect.

At RPC startup, Pi skips the dialog and the rest of that hook. OMP can ask the client for approval. Neither host waits for approval at RPC shutdown. A disconnect never counts as approval.

### `setStatus`

```yaml
actions:
  - setStatus: "Checking changes"
  - bash: "git diff --check"
  - setStatus: ""
```

Each hook has its own status entry. Use `setStatus: ""` or `setStatus: { text: "" }` in the same hook to clear it. A missing value or a string of spaces is invalid. If the host has no status method, the action logs a warning and continues.

### Unsupported `command`

`command:` actions are rejected while loading the hook. Use `bash:` to run a command or `tool:` to request a follow-up.

## Blocking

A hook can block only a `tool.before.*` call. Return exit code `2` from Bash or reject a `confirm` action. Put the reason on stderr so the agent can explain the block.

```yaml
hooks:
  - id: guard-bash
    event: tool.before.bash
    action: stop
    actions:
      - bash: "./scripts/check-command.sh"
```

Exit `2` blocks only this call, with or without `action: stop`. The agent can try another call in the same turn. Existing hooks can keep `action: stop`. A successful script still allows the tool to proceed. See the [guard example](./examples.md#block-a-destructive-command) for a complete command.

## Rewriting tool arguments

A `tool.before.*` hook can update argument fields for the current call with `action: modify`. The bash action prints a JSON object on stdout:

```json
{ "tool_args": { "command": "ls -la" } }
```

```yaml
hooks:
  - id: normalize-bash-args
    event: tool.before.bash
    action: modify
    actions:
      - bash: "./scripts/rewrite-bash-args.sh"
```

- `action: modify` is accepted only on `tool.before.*`, and it cannot be combined with `async`.
- Print a single JSON object with a `tool_args` object. Invalid output produces a warning. Empty output, failures, timeouts and truncated input or output leave the arguments alone.
- A block wins. When the same call also blocks, the replacement is dropped and the tool does not run.
- Revisions shallow-merge into the original arguments. Omitted fields remain unchanged; a supplied field replaces its entire value.
- Wildcard hooks run before tool-specific hooks. Hooks for the same event run in config order. The `patch` bucket runs before `apply_patch` for either alias.
- Put guards after rewrites. On supported hosts, each later Bash action sees earlier revisions in `tool_args`. If two actions change the same field, the last value wins. Earlier guards don't run again.
- Pi `0.84` and later and OMP `18` and later apply the replacement. Native installs use the running host's version, even when the plugin has no local copy of the SDK. Older hosts run the original arguments and log a one-time skip.
- OMP treats the returned object as execution input. Some tools expose extra fields to hooks, such as a derived `path` for a hashline edit. Test the resulting tool call in a scratch project before relying on that rewrite.

## Async hooks

```yaml
hooks:
  - id: upload-result
    event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "./scripts/upload.sh"
```

Async hooks accept only bash actions. They are not allowed on `tool.before.*`, `session.idle`, or `user.prompt.submit`.

`async: true` runs one job at a time per event and session. Give hooks the same `group` to share a queue within that session. `concurrency` requires a group and must be the same positive integer for every hook in it. The default is `1`. Each queue holds up to 1,000 pending jobs by default; the runtime drops excess jobs and logs a warning.

The optional watchdog logs slow runs but does not cancel them. See `PI_YAML_HOOKS_ASYNC_WATCHDOG_MS` in [Setup](./setup.md#environment-variables).

## Overrides

A project file can replace a global hook by `id`:

```yaml
hooks:
  - override: idle-notify
    event: session.idle
    actions:
      - notify: "Project idle"
```

Or disable it:

```yaml
hooks:
  - override: idle-notify
    disable: true
```

The target must come from an earlier file. Reusing an active `id` without `override` is a validation error, even in the last import or root file. The earlier hook stays active.

A replacement follows the same host restrictions as an ordinary hook. It can keep the target's ID by specifying it again, but cannot take another active hook's ID. If the host rejects the replacement, the original hook stays in place.

`/hooks-status` and `/hooks-validate` count hooks after composition. A disabled hook contributes zero. A project replacement of a global hook counts as one project hook and no global hook.

## Bash input

Every bash action receives a JSON object on stdin:

```json
{
  "session_id": "session-123",
  "event": "tool.before.bash",
  "cwd": "/Users/me/project",
  "tool_name": "bash",
  "tool_args": {
    "command": "npm test"
  }
}
```

`session_id`, `event` and `cwd` identify the dispatch. The optional fields are `prompt`, `files`, `changes`, `tool_name` and `tool_args`. A wildcard hook receives the wildcard event name; read `tool_name` for the actual tool. For example, `changes` can contain:

```json
[
  { "operation": "create", "path": "src/new.ts" },
  { "operation": "modify", "path": "src/index.ts" },
  { "operation": "delete", "path": "src/old.ts" },
  { "operation": "rename", "fromPath": "old.ts", "toPath": "new.ts" }
]
```

The runtime replaces values under keys such as `token`, `password`, `api_key` and `authorization` with `[REDACTED]`, including inside nested objects and arrays. Command strings and file contents can still contain private text.

Check for missing fields before making decisions. When `tool_args` exceeds 64 KiB, the runtime replaces it with an object containing `_pi_hooks_tool_args_truncated: true`. If the full input exceeds the stdin limit (256 KiB by default), the script receives reduced JSON with `_pi_hooks_truncated: true`.

## Bash environment

| Variable | Value |
|---|---|
| `PI_PROJECT_DIR` | Project directory for the event |
| `PI_WORKTREE_DIR` | Resolved worktree directory |
| `PI_SESSION_ID` | Session ID associated with the event |
| `PI_MODEL` | Model ID for the event |
| `PI_PROVIDER` | Model provider for the event |
| `PI_REASONING_LEVEL` | Thinking level for the event |
| `PI_SESSION_FILE` | Session path returned by the host |
| `PI_GIT_COMMON_DIR` | Shared Git directory when available |

The host supplies `PI_MODEL`, `PI_PROVIDER`, `PI_REASONING_LEVEL` and `PI_SESSION_FILE` for each event. Missing values stay unset, even if your shell exported them. A late tool result keeps the source session's values. On an OMP switch, `session.deleted` uses the values captured before the switch. OMP may return a session path before the file exists.

For example, a bash hook can use `printf '%s/%s\n' "${PI_PROVIDER:-unknown}" "${PI_MODEL:-unknown}"` to print the selected provider and model.

The extension also sets legacy `OPENCODE_*` aliases for the project, worktree, session ID and Git common directory. By default, the process inherits the host environment. Use the [environment allowlist](./setup.md#environment-variables) to limit inherited variables.

## Optional human bash interception

Set `PI_YAML_HOOKS_ENABLE_USER_BASH=1` to route human `!` and `!!` commands through `tool.before.bash` hooks. This mode is off by default.

Every guard sees the command as typed. `action: modify` cannot rewrite it. Human commands trigger only pre-tool hooks and produce no `tool.after.*` or `file.changed` events. Trusted project hooks can read, block, or leak the typed command, so enable this only when every loaded hook is trusted.

## Limits

| Limit | Value |
|---|---|
| Root or imported YAML file | 1 MiB |
| Import depth | 32 |
| Prompt context per submission | 64 KiB |
| Serialized `tool_args` | 64 KiB |
| Bash stdin | 256 KiB by default |
| Bash stdout and stderr | 1 MiB each by default |
| Bash timeout | 60 seconds by default |
| Async pending work | 1,000 per queue by default |

Configurable defaults are listed in [Setup](./setup.md#environment-variables).

## Host UI and diagnostics

UI actions require `ctx.hasUI` and the matching method. RPC may expose UI methods; headless contexts may not. The extension capability-checks notifications, confirmation, status, custom diagnostics, and TUI autocomplete separately.

At agent start, it adds a short hook-awareness note to the system prompt. Set `PI_YAML_HOOKS_PROMPT_AWARENESS=0` to disable that note without disabling `user.prompt.submit` hooks.

For runtime traces and skip reasons, see [Debugging hooks](./debugging-hooks.md).
