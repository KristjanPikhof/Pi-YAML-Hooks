# Setup

For a first run, try the [idle notification](../README.md#try-an-idle-notification). This guide covers installation, file selection, trust and configuration. See the [host matrix](./maintaining.md#host-matrix) for the exact versions we test.

## Requirements

- macOS or Linux
- Node.js `>=22.19.0`
- `bash` on `PATH`
- Pi or OMP (OMP `19.8.9` requires Bun `>=1.4.4`)

Windows is unsupported.

## Install

Run the command for your host, then restart it. For details on how each host loads extensions, see [Pi packages](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) and [OMP](https://github.com/can1357/oh-my-pi).

```bash
# Pi
pi install npm:pi-yaml-hooks

# OMP
omp plugin install pi-yaml-hooks
```

For a named OMP profile, use the same profile when installing and running:

```bash
omp --profile work plugin install pi-yaml-hooks
omp --profile work
```

| Task | Pi | OMP |
|---|---|---|
| Check installation | `pi list` | `omp plugin list` |
| Update | `pi update npm:pi-yaml-hooks` | `omp plugin install --force pi-yaml-hooks` |
| Remove | `pi uninstall npm:pi-yaml-hooks` | `omp plugin uninstall pi-yaml-hooks` |
| Local checkout | `pi install ./` | `omp plugin link .` |

Pi also supports a one-off run with `pi -e npm:pi-yaml-hooks`. Add `-l` to Pi install or uninstall commands to use the current project's `.pi/settings.json`.

## Create a hook file

Global hooks apply to every project in the active profile. Project hooks apply within a [trusted project](#trust-project-hooks). Choose a path and create its parent directory:

| Host and scope | Preferred path |
|---|---|
| Pi default global | `~/.pi/agent/hook/hooks.yaml` |
| Pi project | `<project>/.pi/hook/hooks.yaml` |
| OMP default global | `~/.omp/agent/hook/hooks.yaml` |
| OMP named-profile global | `~/.omp/profiles/<profile>/agent/hook/hooks.yaml` |
| OMP project | `<project>/.omp/hook/hooks.yaml` |

Add a small hook first:

```yaml
hooks:
  - id: idle-notify
    event: session.idle
    actions:
      - notify: "Agent is idle"
```

Run `/hooks-validate` and `/hooks-status` in Pi or OMP. Check that the selected file is the one you edited. For a project file, follow the trust steps below. Send a short prompt in the interactive terminal to see the notification.

## File discovery

The extension selects at most one global file and one project file. Both hosts check `<agent-dir>/hook/hooks.yaml` first, then `<agent-dir>/hooks.yaml`. Global hooks load first.

For project hooks, the search starts in the host's current working directory (cwd). It walks up to the Git repo or worktree root, or the filesystem root outside Git. The first directory with a candidate is the project root for hook discovery. Starting the host in a subdirectory can therefore change which file wins. Bash actions run in the event's cwd.

### Pi

The native extension uses Pi's active agent directory for global hooks, trust, and logs. It defaults to `~/.pi/agent`. On Pi `1.7` and later, `--agent-dir` takes precedence over `PI_CODING_AGENT_DIR`. Install the extension and run Pi with the same directory.

In each project directory Pi checks:

1. `<project>/.pi/hook/hooks.yaml`
2. `<project>/.pi/hooks.yaml`

### OMP

OMP uses its active profile for global hooks, trust and logs. In each project directory it checks:

1. `.omp/hook/hooks.yaml`
2. `.omp/hooks.yaml`
3. `.pi/hook/hooks.yaml`
4. `.pi/hooks.yaml`

The first directory containing a candidate wins. A nearby legacy `.pi` file can therefore win over a parent `.omp` file. OMP still requires OMP trust for a legacy `.pi` project file.

## Trust project hooks

Project hooks can run commands with your user permissions and read inherited environment variables. Review the selected file, its imports and any scripts they call. Before trust, `/hooks-validate` checks the project file itself. If you trust this project, authorize it and validate again to check the imported hooks too:

```text
/hooks-trust
/hooks-validate
```

The command saves the canonical absolute path of the repo or worktree in the active trust store. This path is the **trust anchor**. Outside Git, the extension uses the discovered project root, falling back to the cwd. Trust covers future edits within that anchor. Check `/hooks-status` again after switching worktrees or profiles.

| Host | Trust store |
|---|---|
| Pi | `<agent-dir>/trusted-projects.json` (default: `~/.pi/agent/trusted-projects.json`) |
| OMP default | `~/.omp/agent/trusted-projects.json` |
| OMP named profile | `~/.omp/profiles/<profile>/agent/trusted-projects.json` |

Pi and OMP keep hook trust separate from the host's own package or project approvals. To revoke persistent trust, remove the matching path from the JSON array in the listed store and restart the host. To trust only a single process, launch it with `PI_YAML_HOOKS_TRUST_PROJECT=1`. Avoid exporting this setting in your shell profile.

## Import hook files

For example, put reusable hooks in `hooks.d/` and `shared.yaml` next to a trusted project file. Create both before adding these imports:

```yaml
imports:
  - ./hooks.d
  - ./shared.yaml

hooks:
  - event: session.created
    actions:
      - notify: "Ready"
```

Use `./` or `../` for paths relative to the importing file. A bare name such as `shared.yaml` asks Node to resolve a package. A directory import reads its non-hidden `.yaml` and `.yml` files in lexical order. The loader visits each canonical path once and reports missing imports and cycles.

Imports inherit the root file's scope. The order is global imports, global hooks, trusted project imports, then project hooks. Use an explicit [override](./hooks-reference.md#overrides) to replace or disable a hook by ID.

Global imports, package imports and project imports outside the trust anchor each require a separate [opt-in](#environment-variables). A package imported by a global file requires both global and package permissions. Review the target before enabling either.

## Reload and commands

The runtime checks files on the next relevant event. On initial load, valid entries can run alongside validation errors. If an edit is invalid, the runtime keeps the last valid hooks from sources that are still authorized. In-flight hooks finish with their original settings.

| Command | Use |
|---|---|
| `/hooks-status` | Show selected files, hook counts, trust, and log path |
| `/hooks-validate` | Validate selected files and explain skipped project hooks |
| `/hooks-trust` | Trust the current repo or worktree anchor |
| `/hooks-reload` | Ask the host to reload extensions |
| `/hooks-tail-log` | Show the log location and a tail command. Use `--path` or `--follow` for [tracing](./debugging-hooks.md#trace-one-hook). |

## Environment variables

Set these in the shell that launches Pi or OMP. For example, `PI_YAML_HOOKS_DEBUG=1 omp` enables debug logs for one process. Variables passed **to** a Bash action are listed in the [hooks reference](./hooks-reference.md#bash-environment).

| Variable | Effect |
|---|---|
| `PI_YAML_HOOKS_ENABLE_USER_BASH=1` | Route human `!` and `!!` commands through `tool.before.bash` hooks |
| `PI_YAML_HOOKS_TRUST_PROJECT=1` | Trust the current project for this process |
| `PI_YAML_HOOKS_PROMPT_AWARENESS=0` | Disable the agent-start hook summary |
| `PI_YAML_HOOKS_BASH_EXECUTABLE` | Set the bash executable; default is `bash` |
| `PI_YAML_HOOKS_MAX_OUTPUT_BYTES` | Set each stdout and stderr capture cap; default is 1 MiB |
| `PI_YAML_HOOKS_MAX_STDIN_BYTES` | Set the bash stdin payload cap; default is 256 KiB |
| `PI_YAML_HOOKS_ENV_ALLOWLIST` | Comma-separated inherited names, for example `PATH,HOME,LANG`. Include `PATH` and `HOME` if your scripts need them. The extension adds hook context separately. |
| `PI_YAML_HOOKS_ASYNC_MAX_PENDING` | Set the pending limit per async queue; default is `1000` |
| `PI_YAML_HOOKS_ASYNC_WATCHDOG_MS` | Log a warning when an async run exceeds this time; it does not cancel the run |
| `PI_YAML_HOOKS_CONFIRM_AUTO_APPROVE=1` | Auto-approve `tool.before.*` confirmations in headless tests only. Never applies to RPC |
| `PI_YAML_HOOKS_ALLOW_GLOBAL_IMPORTS=1` | Allow imports from a global root file |
| `PI_YAML_HOOKS_ALLOW_PACKAGE_IMPORTS=1` | Allow package imports through Node resolution |
| `PI_YAML_HOOKS_ALLOW_PROJECT_IMPORTS_OUTSIDE_TRUST_ANCHOR=1` | Allow project imports outside the trusted anchor |
| `PI_YAML_HOOKS_DEBUG=1` | Enable debug-level persistent logging |
| `PI_YAML_HOOKS_LOG_LEVEL` | Enable persistent logging at `debug`, `info`, `warn`, or `error` |
| `PI_YAML_HOOKS_LOG_FILE` | Override the active profile's log path |
| `PI_YAML_HOOKS_LOG_MAX_BYTES` | Rotate the log at this size; default is 10 MiB |
| `PI_YAML_HOOKS_LOG_STDERR=1` | Mirror structured logs to stderr |

## Direct imports

When embedding a host, import its compiled entry. Use `import type` for the public types. Configure one host and agent directory per process.

```ts
import PiHooks from "pi-yaml-hooks"
import OmpHooks from "pi-yaml-hooks/extensions/omp-yaml-hooks"
import type { BashHookContext, HookConfig } from "pi-yaml-hooks/types"
```

Continue with [Examples](./examples.md) or the [Hooks reference](./hooks-reference.md).
