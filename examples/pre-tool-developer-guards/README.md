# Pre-tool developer guards

The [four hooks](./hooks.yaml) pass the proposed tool call to [pre-tool-policy.mjs](./pre-tool-policy.mjs). The script reads [JSON from stdin](../../docs/hooks-reference.md#bash-input). Exit `0` allows the call. Exit `2` [blocks it](../../docs/hooks-reference.md#blocking) and explains why on stderr.

| Hook | What it checks |
|---|---|
| `guard-risky-bash` | Hard resets, destructive Git cleans, broad `rm -rf` targets, recursive `chmod 777` and pipe-to-shell installs |
| `guard-protected-write` and `guard-protected-edit` | A single target path such as `.env.local`, `credentials.json`, a key file or a file under `.ssh/` or `secrets/` |
| `guard-package-install` | Common dependency commands for JavaScript, Python, Rust and Go, using `--package-install-only` |

## Test without running a command

Run these checks in this pack's directory. The script reads the command as text and never executes it. The first input should pass silently. Each of the others should print a reason and return `2`.

```bash
node pre-tool-policy.mjs <<<'{"tool_name":"bash","tool_args":{"command":"pwd"}}'
node pre-tool-policy.mjs <<<'{"tool_name":"bash","tool_args":{"command":"git reset --hard"}}'
node pre-tool-policy.mjs <<<'{"tool_name":"edit","tool_args":{"path":"config/.env.local"}}'
node pre-tool-policy.mjs --package-install-only <<<'{"tool_name":"bash","tool_args":{"command":"npm install"}}'
```

## Enable the guards

Follow the [pack installation steps](../README.md#install-a-pack). Ask the agent to run `pwd` and check `guard-risky-bash` in the [debug log](../../docs/debugging-hooks.md#trace-one-hook). Human `!` commands need a [separate opt-in](../../docs/hooks-reference.md#optional-human-bash-interception).

Update the path if you place the pack elsewhere.

These patterns catch common mistakes. Quoting, aliases, indirect execution, other tools and multi-file edits can bypass them. A missing script or a timeout also lets the call proceed. Use operating-system isolation for untrusted code.
