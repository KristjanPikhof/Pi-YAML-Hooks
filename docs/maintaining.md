# Maintaining pi-yaml-hooks

This page is for release work and host-sensitive changes. Users can skip it.

## Verification levels

| Change | Minimum check |
|---|---|
| Documentation only | Link check, example validation, `git diff --check` |
| TypeScript source | `npm run typecheck` and focused tests |
| Runtime or adapter behavior | `npm run test:internal` |
| Pi SDK compatibility | `npm run compat:sdk-matrix` |
| Host paths, manifests, lifecycle, UI, commands, or packaging | `npm run compat:host-matrix` |
| Release candidate | Both runtime smokes and package inspection |

`npm test` is a consumer no-op. It is not a validation command.

## Host matrix

Preview the isolated workflow without installing dependencies:

```bash
npm run compat:host-matrix -- --dry-run
```

Run the full gate:

```bash
npm run compat:host-matrix
```

The matrix verifies:

- exact Pi SDK pairs `0.74.0`, `0.79.3`, `0.80.10`, `0.84.1`, `0.85.1`, `0.86.1`, `1.10.0`, and `1.11.0`
- exact OMP SDK pairs `17.0.1`, `17.2.12`, `18.2.6`, `19.6.0`, and `19.8.8`
- typecheck and all discovered internal tests for each row
- OMP runtime smoke on every supported row
- native package manifests, exports, packed files, cleanup, and lockfile drift

Keep Pi `0.74.0` and `0.79.3` as the supported floor. The rows verify exact pairs, not every intervening version. The workflow uses temporary copies and isolated home and npm state. A pass does not mutate the working checkout's package files.

## Runtime smokes

Run both from the repository root:

```bash
bash scripts/smoke/pi-runtime-smoke.sh --automated
bash scripts/smoke/omp-runtime-smoke.sh
```

These scripts verify native package discovery instead of manual extension paths. Together they cover config and trust paths, tool and lifecycle events, prompt behavior, diagnostics, UI degradation, TUI autocomplete, opt-in human bash interception, logs, package state, and cleanup.

At the default versions, both scripts also run `scripts/smoke/tool-turn.mjs`. A local server supplies the model responses. The installed CLI runs its own tools in a temporary project. The test checks prompt context, argument rewriting, blocked and allowed commands, headless confirmation denial, follow-up delivery, async actions and path filters. It compares writes and edits on disk with `file.changed` and `session.idle`, including a failed edit. It then forks the session and resumes the fork to check `scope` and session metadata. OMP also runs a `task` with `--no-session` to check subagent hooks. These tests need no provider credentials.

The Pi smoke defaults to `1.11.0`. It runs with a non-default agent directory, checks `--agent-dir` precedence on Pi `1.7` and later, and starts an isolated `--no-builtin-tools` process. It finds the package root from the CLI entry for npm-global and Homebrew installs. To check a different row, put the matching Pi CLI on `PATH` and set `PI_TARGET_VERSION`.

The OMP smoke defaults to `19.8.8` (Bun `>=1.4.4`). The host matrix selects each OMP row with `OMP_EXPECTED_VERSION`. The isolated TUI skips onboarding and checks hook completion and refresh without linking a Pi TUI package.

## Widen compatibility claims

Do not widen a host claim from typecheck alone. For each new exact host line:

1. Pin the host, coding-agent SDK, and TUI SDK in an isolated matrix row.
2. Pass typecheck and every internal test.
3. Pack the same artifact and install it through native discovery.
4. Verify global, project, profile, trust, and log paths.
5. Exercise lifecycle, tool, prompt, diagnostics, RPC, headless behavior, TUI autocomplete, and cleanup.
6. Record exact versions and results with the release or pull request.

`npm run compat:sdk-matrix:future` adds the npm `latest` tag to the Pi rows. It is advisory, even when `latest` resolves to a newer version than the development pins.

## Package checks

The packed artifact must contain both host entries, public exports, source declarations, and declared examples. It must not contain tests, TypeScript build info, or undeclared build debris.

```bash
npm run build:publish
npm pack --dry-run
```

If an intentional change alters package contents, update `package.json#files` and the package verifier in the same commit.

## Timed-hook flake policy

The POSIX descendant-cleanup test is timing-sensitive but is not an allowed failure. If it is the only failing test, retain the first output and rerun that exact matrix stage once. A second failure fails the gate. A passing rerun must still be reported as the known timed-hook flake.

## Evidence to keep

Keep exact commands, exit codes, host and SDK versions, test counts, selected paths, representative event traces, package inventory, cleanup assertions, and drift results. Do not copy dated evidence into this guide; attach it to the release or pull request where it can stay tied to the tested revision.
