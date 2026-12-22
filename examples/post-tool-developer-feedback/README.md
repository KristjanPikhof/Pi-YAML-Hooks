# Post-tool developer feedback

Use this pack to see what the agent wrote and request a check when dependencies change. The [hooks](./hooks.yaml) listen for `tool.after.write` and `tool.after.edit`.

| Matching path | Result |
|---|---|
| `src/**`, `test/**`, `tests/**` | The [logger](./post-tool-log.mjs) appends a timestamp, event, tool name, files and changes to `.pi-hook-logs/tool-events.ndjson`. |
| `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` | The hook sets **Dependency metadata changed** when the host supports status updates. It also asks the current matching session to run `npm test`. |

The [tool action](../../docs/hooks-reference.md#tool) sends a follow-up prompt. The agent decides whether to run the command. Change both `npm test` entries to your project's test command before [installing the pack](../README.md#install-a-pack). Keep `.pi-hook-logs/` out of Git.

## Test the logger

From the pack directory, send one sample event to a temporary directory:

```bash
scratch=$(mktemp -d)
logger="$PWD/post-tool-log.mjs"
(cd "$scratch" && node "$logger" <<<'{"event":"tool.after.edit","tool_name":"edit","files":["src/demo.ts"]}')
cat "$scratch/.pi-hook-logs/tool-events.ndjson"
```

Expect one JSON line with `tool` set to `edit` and `files` containing `src/demo.ts`. The logger leaves out tool arguments, which can include file contents.

## Check the installed hooks

In a scratch project, ask the agent to use `write` on `src/demo.ts`, then `edit` on the same file. Expect two lines in the project's log. A write to `docs/demo.md` should leave the count unchanged. An edit to the root `package.json` should trigger the status and test request. If a path misses, check the [working directory and filters](../../docs/hooks-reference.md#conditions).
