# Pre-tool developer guards

These guards are opt-in. The [four hooks](./hooks.yaml) pass the proposed tool call to [pre-tool-policy.mjs](./pre-tool-policy.mjs). The script reads [JSON from stdin](../../docs/hooks-reference.md#bash-input). Exit `0` allows the call. Exit `1` warns and allows it. Exit `2` [blocks the call](../../docs/hooks-reference.md#blocking) and explains why on stderr.

| Hook | What it checks |
|---|---|
| `guard-risky-bash` | Hard resets, destructive Git cleans, broad `rm -rf` targets, recursive `chmod 777` and pipe-to-shell installs |
| `guard-protected-write` and `guard-protected-edit` | Declared paths, including `.env.local`, `credentials.json`, key files and files under `.ssh/` or `secrets/` |
| `guard-package-install` | Common dependency commands for JavaScript, Python, Rust and Go, using `--package-install-only` |

An edit to `src/app.ts` passes. If the same batch also edits `.env`, the guard blocks the whole call. It checks both ends of a recognized move. A protected path wins even if another entry is unreadable.

The guard reads path fields, edit arrays and common OMP headers such as `@@:open`, patch file headers and hashline paths. If the guard detects missing paths or truncated edit input and finds no protected path, it warns and lets the call proceed.

## Test without running a command

Run these checks in this pack's directory. The script reads the command as text and never executes it. The first input should pass silently. Each of the others should print a reason and return `2`.

```bash
node pre-tool-policy.mjs <<<'{"tool_name":"bash","tool_args":{"command":"pwd"}}'
node pre-tool-policy.mjs <<<'{"tool_name":"bash","tool_args":{"command":"git reset --hard"}}'
node pre-tool-policy.mjs <<<'{"tool_name":"edit","tool_args":{"path":"config/.env.local"}}'
node pre-tool-policy.mjs --package-install-only <<<'{"tool_name":"bash","tool_args":{"command":"npm install"}}'
```

Try an edit with no recognizable path. Expect `Allowed edit without complete inspection` and exit `1`.

```bash
node pre-tool-policy.mjs <<<'{"tool_name":"edit","tool_args":{"unknown":true}}'
```

## Enable the guards

Follow the [pack installation steps](../README.md#install-a-pack). Ask the agent to run `pwd` and check `guard-risky-bash` in the [debug log](../../docs/debugging-hooks.md#trace-one-hook). Human `!` commands need a [separate opt-in](../../docs/hooks-reference.md#optional-human-bash-interception).

If you already copied this pack, compare both files with the shipped versions and update your copies. Keep any local rules and adjust script paths if needed. Run `/hooks-validate` from the project root and repeat the checks above.

These patterns catch common mistakes. Quoting, aliases, indirect execution, other tools and unrecognized batch formats can bypass them. A missing script or a timeout also lets the call proceed. Use operating-system isolation for untrusted code.
