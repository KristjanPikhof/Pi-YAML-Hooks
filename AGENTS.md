# AGENTS.md

Agent contract for `pi-yaml-hooks`. Facts only; tutorials in `docs/`.

## Facts

- Runtime: one `pi-yaml-hooks` package with native Pi and OMP extension entries. Type-only `pi-yaml-hooks/types` exports `HookConfig`, `HookEvent`, `BashHookContext`, `BashSessionMetadata`, `SessionDeletedReason`; smoke: `src/public-types-smoke.test.ts`.
- Package engine: Node `>=22.19.0`; macOS/Linux only (`src/pi/register-adapter.ts` guards win32). OMP `19.8.9` requires Bun `>=1.4.4`; runtime smokes verified with Bun `1.4.5`.
- Pi host peers: `@earendil-works/pi-coding-agent` + `@earendil-works/pi-tui` as optional `*`; dev-pinned at `1.11.0`. Exact SDK rows: `0.74.0`, `0.79.3`, `0.80.10`, `0.84.1`, `0.85.1`, `0.86.1`, `1.10.0`, `1.11.0`. Keep `0.74.0`/`0.79.3` as the supported floor. Native smoke target: `1.11.0`, including `--agent-dir` and `--no-builtin-tools`.
- OMP host peers: `@oh-my-pi/pi-coding-agent` + `@oh-my-pi/pi-tui` as optional `*`; dev-pinned at `19.8.9`. Exact compile and runtime rows: `17.0.1`, `17.2.12`, `18.2.6`, `19.6.0`, `19.8.8`, `19.8.9`.
- No direct `@mariozechner/*` host deps. Transitive `@mariozechner/clipboard` may appear under Pi SDK packages in `package-lock.json`.
- `package-lock.json` is canonical; no bun.lock.

## Structure

- `src/index.ts`: shared registration plus the default Pi factory; registers profile, policy, adapter, commands, autocomplete, diagnostics, and prompt support.
- `src/omp/index.ts`: OMP factory; gets and validates the active OMP agent directory before shared registration.
- `src/core/`: host-agnostic. `runtime.ts` owns state; `load-hooks.ts` is a barrel; hook loading is in `core/hooks/*`; dispatch/actions/path/async are in `core/runtime/*`. Never import `src/pi/*` or host SDK types from core.
- `src/pi/`: shared Pi-compatible adapter/register/lifecycle/registry, host event mappers, commands, autocomplete, diagnostics, prompt, `user_bash`, session lineage, unsupported policy; `adapter.ts` is a barrel.
- `extensions/`: native TS entrypoints. `extensions/pi-yaml-hooks/index.ts` reads Pi's active agent directory at registration; `extensions/omp-yaml-hooks/index.ts` selects OMP; generic `extensions/index.ts` remains Pi-compatible.
- `examples/`: shipped: `pre-tool-developer-guards`, `post-tool-developer-feedback`, `README.md`. Repo-only: `atomic-commit-snapshot-worker`, snapshot helpers; not built-ins.
- `docs/`: `README.md` is the router; `setup.md` owns paths, trust, imports, and environment variables; `hooks-reference.md` owns the runtime contract; `examples.md` owns copyable YAML; `debugging-hooks.md` and `maintaining.md` cover operations.
- `scripts/`: test runner, SDK/host matrices, tail-log, Pi/OMP smoke helpers.
- `dist/`: generated; do not edit. `build`/`build:publish` regenerate extension stubs.

## Runtime contracts

- Built-ins: events `user.prompt.submit`, `tool.before.*`, `tool.after.*`, `file.changed`, `session.{created,idle,deleted}`; actions `bash`, `tool`, `notify`, `confirm`, `setStatus`; commands `/hooks-{status,validate,trust,reload,tail-log}`.
- Native entries pass the running host version to shared registration. `action: modify` needs Pi `>=0.84` or OMP `>=18`; OMP `>=18` delivers `tool:` follow-ups as `aside`.
- Diagnostics use host custom messages when available. Prompt awareness runs at agent start; Pi custom turns without a prompt skip `user.prompt.submit`.
- `command:` actions rejected. `tool:` gives the current matching Pi or OMP session a follow-up prompt; it does not execute tools or target other sessions.
- `runIn: main` rejected for non-`bash`; for bash it does not change process/session context. Prefer `scope` for main-vs-child routing.
- `scope: child` matches linked sessions (Pi parent files, OMP files or IDs) and OMP events with `ctx.agent.kind === "sub"`. Keep agent identity local to the event: advisor tools can share a session ID with the main agent.
- `action: stop` only affects `tool.before.*`; `async: true` + `action: stop` rejected at parse time and runtime warns once per source/runtime.
- `session.deleted` is best-effort; optional host `reason` is an opaque string forwarded to the internal envelope/debug telemetry, not a closed enum or matching field.
- UI actions gate on `ctx.hasUI` + method. RPC may expose UI; no-UI/headless degrades and `confirm` fails closed.
- `/hooks` autocomplete is TUI-only: register only when `ctx.mode === "tui"` or older SDKs omit `mode`, and `ctx.ui.addAutocompleteProvider` exists.
- `user_bash` opt-in: `PI_YAML_HOOKS_ENABLE_USER_BASH=1`.
- `tool_args` redacted by `sanitizeToolArgsForSerialization` before bash stdin (`src/core/runtime/actions.ts`).

## Paths, trust, imports

- Conditions: `matchesCodeFiles` legacy single-file; `matchesAnyPath` / `matchesAllPaths` only on `file.changed`, `session.idle`, `tool.after.*` when paths exist; pathless/non-mutating tools never match.
- `src/core/tool-paths.ts` infers mutations for `write|edit|multiedit|patch|apply_patch|bash`. `src/pi/event-mappers.ts` handles reported results, including OMP `ast_edit` applied directly, by `resolve` or through Bash. Previews and discarded edits are pathless.
- On hosts with rewrite support, later Bash actions see earlier revisions before the adapter commits them. A block discards all revisions. Human `user_bash` commands always retain their typed input.
- One global root config + one project root config; project discovery is repo/worktree-aware, not exact-cwd-only.
- Hook trust is separate from host package/project trust. Persistent trust uses the active Pi or OMP agent directory; OMP legacy `.pi` project fallback requires OMP trust and never inherits Pi trust. Entries are absolute canonical repo/worktree anchors.
- Shortcuts: `/hooks-trust`, or the opt-in per-process `PI_YAML_HOOKS_TRUST_PROJECT=1`.
- Imports: global-root needs `PI_YAML_HOOKS_ALLOW_GLOBAL_IMPORTS=1`; package needs `PI_YAML_HOOKS_ALLOW_PACKAGE_IMPORTS=1`; project imports must stay inside the trusted repo/worktree anchor unless `PI_YAML_HOOKS_ALLOW_PROJECT_IMPORTS_OUTSIDE_TRUST_ANCHOR=1`.

## Commands

- Setup/deps: `npm install`.
- TS: `npm run typecheck` after TS changes.
- Build: `npm run build` before direct `dist/**/*.test.js`; emits `dist/extensions/*`.
- Full tests: `npm run test:internal` = build + `node scripts/run-tests.mjs`; known timed-hook flake policy is in `docs/maintaining.md`.
- `npm test` is consumer no-op; not validation. No lint script exists.
- Pi SDK matrix: `npm run compat:sdk-matrix` checks the exact Pi rows above; `:future` adds npm `latest` as an advisory check.
- Dual-host gate: `npm run compat:host-matrix -- --dry-run` previews; `npm run compat:host-matrix` runs Pi/OMP compile, tests, OMP smoke, package checks, cleanup, and drift assertions.
- Runtime smokes: `bash scripts/smoke/pi-runtime-smoke.sh --automated` and `bash scripts/smoke/omp-runtime-smoke.sh`; both use isolated native package discovery. Default versions also run `scripts/smoke/tool-turn.mjs` with real tools and a local model stub.

## Limits, publish, docs

- Key caps: YAML 1 MiB; import/canonicalize depth 32; snapshot LRU 16; runtime registry LRU 8; recursion depth 32; glob LRU 256; pending tool calls 1000 / 5 min TTL/FIFO; `tool_args` 64 KiB; session lineage 64 / depth 64 / header 64 KiB. Check constants/docs before changing limits.
- `prepack` runs clean `build:publish` via `tsconfig.publish.json`. Package contents follow `package.json#files`; update it when adding shipped examples/scripts. `scripts/tail-hook-log.sh` backs `/hooks-tail-log` and is packaged.
- Env vars canonical source: [`docs/setup.md#environment-variables`](docs/setup.md#environment-variables); do not duplicate env tables here.
- Doc rules: keep the README short and route details to `docs/`; do not duplicate the environment table outside `docs/setup.md`; examples are not built-ins; say `action: stop`; mark opt-in features; use cwd/project-root/repo-worktree trust-anchor terminology; `tool:` means the current matching Pi or OMP session receives a follow-up prompt.
- Keep both runtime smokes and matrix/SDK-widening evidence with release notes or SDK-widening PRs.

## Pitfalls

- Local atomic-commit hook may auto-commit per Edit/Write; expect one commit per edit in this environment.
- OMP 19.6.0 rejects even type-only Pi TUI imports in shared extension code. Preserve native provider methods when wrapping autocomplete.
- Future SDK pass is advisory; widening support also needs exact-version runtime smoke evidence for install discovery, paths/trust, slash commands, custom messages, RPC/TUI UI actions, TUI autocomplete, lifecycle hooks, and no-builtin-tools behavior.
- Future Pi matrix may fail on stale session-bound regex wording; inspect `scripts/check-sdk-matrix.sh` before broadening claims.
