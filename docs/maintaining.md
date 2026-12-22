# Maintaining pi-yaml-hooks

Run checks from a repository checkout with Node.js 22.19.0 or later, npm, Git and Bash. Install dependencies with `npm ci`. For a problem with an installed hook, start with [debugging hooks](./debugging-hooks.md).

## Choose the checks

| Change | Minimum check |
|---|---|
| Guides or examples | Check links, run `/hooks-validate` on the examples, test one match and one non-match, then run `git diff --check` |
| TypeScript | `npm run typecheck`, then `npm run build` before running a compiled test such as `node dist/pi/adapter.test.js` |
| Runtime or adapter | `npm run test:internal` builds the code and runs every discovered test file |
| Pi SDK | `npm run compat:sdk-matrix` |
| Host paths, lifecycle, commands, UI or packaging | [Host matrix](#host-matrix) and the affected [native CLI checks](#runtime-smokes) |
| Release candidate | Full host matrix, both native CLIs and [package inspection](#package-checks) |

`npm test` exits successfully without running any tests. Use `npm run test:internal` for local verification.

## Host matrix

Each row pins the coding agent and TUI to the same exact version. The matrix runs typecheck and the internal suite for every pair.

| Host | Exact versions | Native CLI coverage in the matrix |
|---|---|---|
| Pi | `0.74.0`, `0.79.3`, `0.80.10`, `0.84.1`, `0.85.1`, `0.86.1`, `1.10.0`, `1.11.0` | Run the Pi smoke separately |
| OMP | `17.0.1`, `17.2.12`, `18.2.6`, `19.6.0`, `19.8.8`, `19.8.9` | The matrix runs the OMP smoke on each row |

Keep both early Pi rows (`0.74.0` and `0.79.3`). A passing row covers that pair only. To preview the plan without installing packages, then run it:

```bash
npm run compat:host-matrix -- --dry-run
npm run compat:host-matrix
```

The scripts use temporary copies and isolated home and npm directories. They check the package manifests, exports, packed files, OMP loading without Pi peers, cleanup and changes to the checkout's package files. Finish editing before you start: later rows can copy newer files from the checkout.

## Runtime smokes

The Pi check needs Python 3 and defaults to Pi `1.11.0`. The OMP check needs `tmux` and defaults to OMP `19.8.9` with Bun `>=1.4.4`. Use the CLIs from `npm ci` to keep your global installations unchanged. Leave the checkout and `dist/` unchanged during the checks.

```bash
PATH="$PWD/node_modules/.bin:$PATH" bash scripts/smoke/pi-runtime-smoke.sh --automated
PATH="$PWD/node_modules/.bin:$PATH" bash scripts/smoke/omp-runtime-smoke.sh
```

Both scripts install the packed extension through the host's package manager. At the default versions they exercise config and trust paths, commands, diagnostics, RPC and headless behavior, terminal completion, opt-in human Bash interception, logs and cleanup.

`scripts/smoke/tool-turn.mjs` serves scripted model responses on localhost. The real CLI uses its own tools in a temporary project. No provider key is needed. The default runs check:

- Context in the actual model request, a guard on a rewritten destination, blocked and allowed commands, headless confirmation denial, follow-ups and async actions.
- Files on disk against `file.changed` and `session.idle`, including path filters and a failed edit. OMP also previews a two-file AST edit and applies it through Bash.
- [Session scope](./hooks-reference.md#session-scope) and metadata in a parent, fork and resumed fork. OMP also runs a `task` with `--no-session`.

Pi 1.11 also checks `--agent-dir` precedence, `--no-builtin-tools` and a cancelled session switch followed by a successful one. The OMP matrix sets `OMP_EXPECTED_VERSION` for each installed CLI and checks terminal completion without linking a Pi TUI package. Both OMP 19.8.8 and 19.8.9 run the scripted tool turns.

### Older Pi releases

Put the exact older CLI on `PATH`, check `pi --version`, then select it explicitly. For example:

```bash
PI_TARGET_VERSION=0.74.0 bash scripts/smoke/pi-runtime-smoke.sh --automated
```

Pi 0.x runs a smaller print-mode check for prompt delivery, tool events, idle, cleanup, fork and resume. It skips modern RPC and terminal UI checks. Early Pi releases can install through global npm. Keep the script's isolated npm prefix and `npm root -g` check in place. It pins the installed package version in the temporary settings so older CLIs can find it offline.

## Widen compatibility claims

Read the [Pi releases](https://github.com/earendil-works/pi/releases) and [OMP releases](https://github.com/can1357/oh-my-pi/releases) for changes to extension APIs, tool arguments, session events and installation. For each new version:

1. Pin the host, coding-agent SDK, and TUI SDK in an isolated matrix row.
2. Pass typecheck and every internal test.
3. Pack the same artifact and install it through native discovery.
4. Verify global, project, profile, trust, and log paths.
5. Exercise lifecycle, tool, prompt, diagnostics, RPC, headless behavior, terminal autocomplete and cleanup. Record any checks the host cannot run.
6. Record exact versions and results with the release or pull request.

`npm run compat:sdk-matrix:future` adds the npm `latest` tag to the Pi rows. It is advisory, even when `latest` resolves to a newer version than the development pins.

## Package checks

Inspect the package before publishing. `npm pack` runs a clean publish build through `prepack`, so rebuild with `npm run build` before running compiled tests again.

```bash
npm run build:publish
npm pack --dry-run
```

Check both host entries, exported JavaScript and declarations, source files, docs, the log helper and the two [shipped example packs](../examples/README.md). Exclude tests, TypeScript build info, stale files and the repository-only snapshot worker. If the inventory changes, update `package.json#files` and the verifier in `scripts/check-host-matrix.sh` together.

## Timed-hook flake policy

The POSIX descendant-cleanup test is timing-sensitive but is not an allowed failure. If it is the only failing test, retain the first output and rerun that exact matrix stage once. A second failure fails the gate. A passing rerun must still be reported as the known timed-hook flake.

## Evidence to keep

Keep exact commands, exit codes, host and SDK versions, test counts, selected paths, representative event traces, package inventory, cleanup assertions, and drift results. Do not copy dated evidence into this guide; attach it to the release or pull request where it can stay tied to the tested revision.
