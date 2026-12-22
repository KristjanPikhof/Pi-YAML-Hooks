# pi-yaml-hooks

Use the same YAML hooks in [Pi](https://github.com/earendil-works/pi) and [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi). You can ask for approval before a shell command, add project rules to a prompt, or run a check after the agent edits a file.

## Try an idle notification

Choose your host. You need macOS or Linux, Node.js 22.19.0 or later, and `bash` on `PATH`. OMP 19.8.9 also requires Bun 1.4.4 or later.

| Host | Install | Create this file |
|---|---|---|
| Pi | `pi install npm:pi-yaml-hooks` | `~/.pi/agent/hook/hooks.yaml` |
| OMP | `omp plugin install pi-yaml-hooks` | `~/.omp/agent/hook/hooks.yaml` |

Create the parent directory if needed. If you already have a `hooks:` list, append the entry to it.

```yaml
hooks:
  - id: idle-notify
    event: session.idle
    actions:
      - notify: "Agent is idle"
```

Start a fresh interactive session. Run `/hooks-status` to check the file path, then `/hooks-validate` to check the YAML. Send a short prompt. When the turn finishes, you should see **Agent is idle**. If it stays quiet, [trace the hook](./docs/debugging-hooks.md).

## Use hooks in a project

Save project hooks in `.pi/hook/hooks.yaml` or `.omp/hook/hooks.yaml`. Review the YAML, imports and scripts before running `/hooks-trust` in that project. Hooks can run commands with your permissions. Pi and each OMP profile keep separate trust lists.

Use the default `scope: all` for guards that should apply everywhere. A fork with a known parent matches `child`; a separate Pi process without a parent link matches `main`. [How scope works](./docs/hooks-reference.md#session-scope)

## What to read next

| I want to… | Guide |
|---|---|
| Update, use a named profile or share hook files | [Setup](./docs/setup.md) |
| Block or change a tool call, log edits or add prompt context | [Copyable examples](./docs/examples.md) and [script packs](./examples/README.md) |
| Check an event, condition, action or JSON field | [Hooks reference](./docs/hooks-reference.md) |
| Diagnose a missing action or invalid config | [Debugging hooks](./docs/debugging-hooks.md) |
| Check tested Pi and OMP versions or run the tests | [Compatibility and maintenance](./docs/maintaining.md#host-matrix) |

## License

MIT
