# Hook examples

Each YAML block is a complete file. To combine examples, keep one `hooks:` key and append the entries under it. Start with [one hook](./setup.md#create-a-hook-file) in a scratch project. Run `/hooks-validate` and `/hooks-status`, then try a matching and a non-matching event.

For a quick test, [show an idle notification](#notify-when-a-turn-settles). To control tools, [ask for approval](#confirm-every-bash-tool-call), [block a command](#block-a-destructive-command) or [rewrite an argument](#rewrite-a-read-path).

## Add context to the current prompt

This hook adds a database rule only when the expanded prompt mentions a database or migration:

```yaml
hooks:
  - id: database-prompt-context
    event: user.prompt.submit
    actions:
      - bash: |
          node -e '
            const { prompt = "" } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            if (/\b(database|migration)\b/i.test(prompt)) {
              console.log("Use a reversible migration and preserve existing data.");
            }
          '
```

Ask for a database migration, then try a question about CSS. Only the first gets the extra instruction. The script receives the expanded prompt, which can contain sensitive text. Keep it local and fast. See [prompt context](./hooks-reference.md#prompt-context) for limits and failure handling.

## Confirm every bash tool call

```yaml
hooks:
  - id: confirm-bash
    event: tool.before.bash
    actions:
      - confirm:
          title: "Run bash command?"
          message: "Approve this bash tool call."
```

Ask the agent to run `pwd` twice. Decline the first request and approve the second. Only the second runs. Reading a file with `read` needs no approval from this hook. Without a confirmation UI the call is denied by default. Human `!` commands need a [separate opt-in](./hooks-reference.md#optional-human-bash-interception).

For write approval, put `confirm:` on `tool.before.write`. On `tool.after.write`, declining skips later actions in that hook and leaves the file in place. See [confirmation and RPC limits](./hooks-reference.md#confirm).

## Block a destructive command

```yaml
hooks:
  - id: block-hard-reset
    event: tool.before.bash
    action: stop
    actions:
      - bash: |
          node -e '
            const { tool_args } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            if (/^\s*git\s+reset\s+--hard(?:\s|$)/.test(tool_args?.command ?? "")) {
              console.error("Blocked git reset --hard");
              process.exit(2);
            }
          '
```

Exit code `2` blocks that call even if you omit `action: stop`. The agent can still run `pwd` afterward. The pattern checks a literal command at the start of the input. It can miss aliases, compound commands and other shell syntax. Test guards with [sample JSON](../examples/pre-tool-developer-guards/README.md#test-without-running-a-command) so a missed match cannot run a destructive command.

## Rewrite a read path

With Pi 0.84 or later or OMP 18 or later, redirect a request for `guide.md` to an existing `README.md`:

```yaml
hooks:
  - id: read-guide
    event: tool.before.read
    action: modify
    actions:
      - bash: |
          node -e '
            const { tool_args } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            if (tool_args?.path === "guide.md") {
              console.log(JSON.stringify({ tool_args: { path: "README.md" } }));
            }
          '
```

Ask the agent to read `guide.md` using the `read` tool. Other paths pass through unchanged because the script prints nothing. Older hosts use the original path. See [argument rewriting](./hooks-reference.md#rewriting-tool-arguments).

## Log file changes

```yaml
hooks:
  - id: log-file-changes
    event: file.changed
    actions:
      - bash: |
          mkdir -p .pi-hook-logs || exit 1
          node -e '
            const { event, files, changes } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            console.log(JSON.stringify({ event, files, changes }));
          ' >> .pi-hook-logs/file-changed.ndjson
```

Ask the agent to write a scratch file and edit it once. Expect two JSON lines in `.pi-hook-logs/file-changed.ndjson` under the session's working directory. This example omits `tool_args`, which may contain the entire file. Keep the log out of Git.

## Filter by path

Run when any changed path is a TypeScript source file:

```yaml
hooks:
  - id: source-changed
    event: file.changed
    conditions:
      - matchesAnyPath:
          - "src/**/*.ts"
          - "src/**/*.tsx"
    actions:
      - notify: "Source changed"
```

Run only when every changed path is both under `src/` and TypeScript:

```yaml
hooks:
  - id: only-source-typescript
    event: session.idle
    conditions:
      - matchesAllPaths: "src/**"
      - matchesAllPaths: "**/*.ts"
    actions:
      - notify: "Only source TypeScript changed"
```

Try editing `src/main.ts` and `docs/notes.md` in one turn. The first hook matches the TypeScript edit. The second skips the mixed set at idle. [Path conditions](./hooks-reference.md#conditions) check the destination of a rename.

## Run work in the background

```yaml
hooks:
  - id: async-check
    event: tool.after.write
    async:
      group: checks
      concurrency: 2
    actions:
      - bash: "git diff --check"
```

This checks unstaged changes to tracked files in a Git project. Read the result in the [debug log](./debugging-hooks.md#trace-one-hook). Failure cannot undo the write. [Async hooks](./hooks-reference.md#async-hooks) accept only Bash actions and cannot run on pre-tool, idle or prompt events.

## Run only in main or child sessions

```yaml
hooks:
  - id: main-idle
    event: session.idle
    scope: main
    actions:
      - setStatus: "Main session idle"

  - id: child-idle
    event: session.idle
    scope: child
    actions:
      - notify: "Child session idle"
```

Finish a turn in the original session, then in a linked fork. Expect a status entry in the original and a notification in the fork. For guards that should apply to every session, use `all` or omit `scope`. A Bash hook with `runIn: main` still runs in the fork. Use `scope: main` to skip it there. See [how Pi and OMP identify child sessions](./hooks-reference.md#session-scope).

## Replace a global hook in one project

Define the global hook with an `id`:

```yaml
hooks:
  - id: idle-notify
    event: session.idle
    actions:
      - notify: "Global idle"
```

Replace it in the trusted project file:

```yaml
hooks:
  - override: idle-notify
    event: session.idle
    actions:
      - notify: "Project idle"
```

To remove it for the project:

```yaml
hooks:
  - override: idle-notify
    disable: true
```

## Ask the agent to follow up

```yaml
hooks:
  - id: test-after-package-change
    event: file.changed
    conditions:
      - matchesAnyPath:
          - "package.json"
          - "package-lock.json"
    actions:
      - tool:
          name: bash
          args:
            command: "npm test"
```

Changing `package.json` sends a prompt to the current matching Pi or OMP session asking it to run `npm test`. Editing only `README.md` sends nothing. The agent decides whether to do it. Replace the command with your project's test command. To execute it directly, use a [Bash action](./hooks-reference.md#bash).

## Notify when a turn settles

```yaml
hooks:
  - id: idle-notify
    event: session.idle
    actions:
      - notify: "Agent is idle"
```

Send a short prompt in the interactive terminal. Expect one notification when the turn settles. If your host runs headless, use the [log example](#log-file-changes) to check a visible side effect.

## Complete example packs

| Pack | Use |
|---|---|
| [Pre-tool developer guards](../examples/pre-tool-developer-guards/README.md) | Block risky shell commands, protected-file edits and dependency installs |
| [Post-tool developer feedback](../examples/post-tool-developer-feedback/README.md) | Log source changes, update status and request checks after dependency changes |
| [Snapshot autocommit worker](https://github.com/KristjanPikhof/Pi-YAML-Hooks/tree/main/examples/atomic-commit-snapshot-worker) | Queue snapshots for local Git commits in a disposable test repository |

All packs are opt-in. The first two ship in the npm package. The snapshot worker lives only in the repository. See [pack installation](../examples/README.md#install-a-pack).
