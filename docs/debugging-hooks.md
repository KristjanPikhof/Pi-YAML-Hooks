# Debugging hooks

## Check loading and trust

Run these commands in the session where you expected the hook to fire:

```text
/hooks-status
/hooks-validate
```

1. Check the selected file and trust store. If the file is missing, check the [directory search order](./setup.md#file-discovery). A nearer file can take precedence over a repository-wide one.
2. Read any validation errors. The location `#hooks[0]` means the first entry. On a bad reload, the runtime can keep using earlier valid hooks even while validation reports errors in the new file.
3. If the project is untrusted, review its scripts and imports. Run `/hooks-trust` only if you want to authorize that [repo or worktree](./setup.md#trust-project-hooks) in this profile.
4. Trigger the event again. Editing YAML alone won't trigger `file.changed`; ask the agent to use a recognized tool.

If the commands themselves are missing, check `pi list` or `omp plugin list` in the same profile. Restart the host after [installing or updating](./setup.md#install).

## Trace one hook

Give the hook an `id`. Start the host with debug logging enabled, then reproduce the problem once:

```bash
PI_YAML_HOOKS_DEBUG=1 pi
# Or, for the OMP profile named work:
PI_YAML_HOOKS_DEBUG=1 omp --profile work
```

`/hooks-tail-log` shows the log path and a shell command. Use `/hooks-tail-log --path` for the path alone or `/hooks-tail-log --follow` to follow the log. The default file is `logs/pi-yaml-hooks.ndjson` under the [active agent directory](./setup.md#create-a-hook-file). Setting `PI_YAML_HOOKS_LOG_FILE` overrides it.

Each line is one JSON record. Follow the event and session ID through these records:

| Record | What it tells you |
|---|---|
| `dispatch_event` | The runtime received the event. Check the exact tool name. |
| `hook_match` or `hook_skip` | The hook matched or a filter excluded it. Look for `scope_mismatch`, `matchesAnyPath_failed` or `matchesAllPaths_no_paths`. |
| `action_start` | The action started. If the next record is missing, check the timeout or whether the host exited. |
| `action_result` | The action succeeded, failed, blocked a call or lacked a required host feature. |
| `host_send_prompt` | When OMP reports delivery asynchronously, check this record for the outcome. `PromptDroppedError` means OMP declined the request, for example after an abort or a cost limit. The extension doesn't retry. |

From the package or repository root, use the [log helper](../scripts/tail-hook-log.sh) with the path from the running session. Run one command at a time and press Ctrl+C to stop.

```bash
log=/path/from/hooks-tail-log
bash scripts/tail-hook-log.sh --file "$log" --hook idle-notify
bash scripts/tail-hook-log.sh --file "$log" --event session.idle
bash scripts/tail-hook-log.sh --file "$log" --kind action_result --level info
bash scripts/tail-hook-log.sh --file "$log" --raw
```

Filtering and formatting require `jq`. Unfiltered `--raw` works without it. The helper waits for a missing file unless you pass `--no-wait`. Logs rotate at 10 MiB by default and keep one `.1` backup.

The logger masks [sensitive argument fields](./hooks-reference.md#bash-input). For `action: modify`, look for the revised field names in `dispatch_end`. The action log omits the raw rewrite output. Commands, paths and other output can still contain private data. Review logs before sharing and turn off debug logging when you're done. See [logging options](./setup.md#environment-variables).

## Common problems

| Symptom | What to check |
|---|---|
| The wrong hook runs in a fork | Check the [parent link or subagent identity](./hooks-reference.md#session-scope). A standalone Pi process can match `main`. |
| A path condition never matches | Check `files` and `changes` on the event. Path filters use the destination for a rename and skip events without paths. See [file changes](./hooks-reference.md#file-changes). |
| A guard lets a command through | Put the guard after any [rewrites](./hooks-reference.md#rewriting-tool-arguments). A pre-tool Bash guard must exit `2` to block. Test the script with [sample input](../examples/pre-tool-developer-guards/README.md#test-without-running-a-command). Human `!` commands require [opt-in](./hooks-reference.md#optional-human-bash-interception). |
| OMP previews an edit but no file hook runs | Wait for OMP to apply the edit. If it runs `resolve` through Bash, check `tool.after.bash` and [file changes](./hooks-reference.md#file-changes). |
| A rewrite has no effect | Check [host versions and the stdout format](./hooks-reference.md#rewriting-tool-arguments). Send diagnostics to stderr. |
| The model misses context | Check that the turn has a user prompt and the hook exits `0` with nonempty stdout. Check truncation and the [64 KiB limit](./hooks-reference.md#prompt-context). |
| Approval fails or a notification is missing | Check the [UI method](./hooks-reference.md#host-ui-and-diagnostics). Use [pre-tool approval](./hooks-reference.md#confirm) to prevent a call. Pi RPC startup and RPC shutdown cannot wait for an answer. |
| A follow-up never runs | Check [delivery by mode](./hooks-reference.md#tool). Print and JSON skip startup prompts and OMP also skips idle prompts in those modes. Use `user.prompt.submit` for first-request context. A queued prompt still leaves the decision to the agent. |
| Cleanup ran earlier than expected | A session switch can trigger `session.deleted`. Long work can outlast the [shutdown window](./hooks-reference.md#idle-and-shutdown). |
