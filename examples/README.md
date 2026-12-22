# Example hook packs

Each pack contains a `hooks.yaml` file and the scripts it calls. You choose which hooks to enable. For single hooks you can paste into an existing file, see [examples](../docs/examples.md).

| Pack | What it demonstrates | In npm package |
|---|---|---|
| [Pre-tool developer guards](./pre-tool-developer-guards/README.md) | Check commands and file paths before a tool runs | Yes |
| [Post-tool developer feedback](./post-tool-developer-feedback/README.md) | Log source edits and request a test run after dependency changes | Yes |
| [Snapshot autocommit worker](https://github.com/KristjanPikhof/Pi-YAML-Hooks/tree/main/examples/atomic-commit-snapshot-worker) | Create local Git commits from a Python queue | Repository only; follow its separate setup |

## Install a pack

1. Pick one shipped pack. Read its YAML and script, then copy the whole folder from the package or checkout into your project's `examples/` directory. Keep its name, for example `examples/pre-tool-developer-guards/`.
2. Start Pi or OMP in the project root. Script paths are relative to the session's working directory. If you also start in subdirectories, use quoted absolute paths to the scripts and check your path filters there.
3. Add an [import](../docs/setup.md#import-hook-files) to `.pi/hook/hooks.yaml` or `.omp/hook/hooks.yaml`. For a new file, use the example below. In an existing file, append the path to `imports:` and keep your own `hooks:` list.

```yaml
imports:
  - ../../examples/pre-tool-developer-guards/hooks.yaml
hooks: []
```

For the feedback pack, replace `pre-tool-developer-guards` with `post-tool-developer-feedback`. The import is relative to the YAML file. The scripts still run in the session's working directory.

After reviewing the scripts, use `/hooks-trust` to [authorize this project](../docs/setup.md#trust-project-hooks) in the active profile. Run `/hooks-validate` to check the imports, then `/hooks-status` to see the active hooks. Follow the pack's test steps. If a hook stays quiet, [trace it by ID](../docs/debugging-hooks.md#trace-one-hook).
