# Snapshot autocommit worker

This example **creates local commits on the current branch**. Try it in a disposable repository with no secrets and no other automatic commit tools running. The worker uses `git commit-tree` and `git update-ref`, so ordinary `git commit` checks such as `pre-commit` won't protect you. It does not push.

The scripts live in the source repository only. [snapshot-hook.py](./snapshot-hook.py) reads a [file change](../../docs/hooks-reference.md#file-changes) and queues a snapshot in SQLite. [snapshot-worker.py](./snapshot-worker.py) commits queued changes after a quiet period. Keep both scripts beside [snapshot_shared.py](./snapshot_shared.py).

## Requirements

- macOS or Linux with Python 3, SQLite support and Git 2
- A named branch with an initial commit and a configured Git author name and email

Use a single worktree per branch. Detached HEAD and branches without commits are unsupported. Start the agent in the repository root because the capture script resolves relative paths from there.

## Configure

1. Copy the two entries from [hooks.yaml](./hooks.yaml) into the `hooks:` list in `.pi/hook/hooks.yaml` or `.omp/hook/hooks.yaml` in the disposable repository.
2. Replace both occurrences of `<snapshot-example-dir>` with the absolute path to this directory. Keep the quotes around the script paths.
3. Review the scripts and run `/hooks-validate`. If you want to enable automatic commits, [trust the project](../../docs/setup.md#trust-project-hooks) and check `/hooks-status`.

Capture runs in the background. The script reads the file as it exists when the job runs, so it can include other edits to the same file. It can also commit ignored files. Keep sensitive data out of the test repository.

## Verify a commit

Ask the agent to edit a tracked scratch file once. After a few seconds, run these commands from the disposable repository, replacing the example path:

```bash
worker=/absolute/path/to/atomic-commit-snapshot-worker/snapshot-worker.py
python3 "$worker" --status --repo .
git log -1 --stat
git status --short
```

Check that `published` increased, `pending` returned to zero and the latest commit contains only the intended change. Inspect `failed` and `blocked_conflict` even if the queue is empty.

## Operate the queue

```bash
# Try to drain the current branch's queue now.
python3 "$worker" --flush --repo .

# Run a worker in the foreground when no other worker holds the lock.
python3 "$worker" --repo .
```

`--flush` exits `0` when no events remain pending on this branch, `2` when work remains or another worker holds the lock, and `1` on errors such as detached HEAD. The [session cleanup hook](../../docs/hooks-reference.md#idle-and-shutdown) also tries to flush. A switch, shutdown deadline or busy worker can interrupt it. Check `--status` before changing branches.

Each worktree keeps its database, locks and logs under `ai-snapshotd/` in its Git directory. A shared registry tracks which worktree owns a branch and whether the branch history changed.

The worker checks the branch and base commit before replaying a snapshot. A reset, rebase or recreated branch can leave events in `blocked_conflict`. Review those manually. On startup the worker checks any interrupted `publishing` events before it processes more work.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `SNAPSHOTD_QUIET_SECONDS` | `1.0` | Wait after the last enqueue before replay |
| `SNAPSHOTD_IDLE_SECONDS` | `30.0` | Worker idle lifetime |
| `SNAPSHOTD_POLL_SECONDS` | `0.35` | Queue poll interval |
| `SNAPSHOTD_HEARTBEAT_STALE` | `15` | Age at which a heartbeat is stale |
| `SNAPSHOTD_RETENTION_SECONDS` | `604800` | Settled-row retention |
| `SNAPSHOTD_RECONCILE_RETRY_ATTEMPTS` | `3` | Deferred index-reset retry count |
| `SNAPSHOTD_RECONCILE_RETRY_SLEEP` | `0.2` | Delay between reconciliation retries |
| `SNAPSHOTD_DEBUG` | off | Write hook and worker debug logs |
| `SNAPSHOTD_LOG_MAX_BYTES` | 2 MiB | Log rotation size |
| `SNAPSHOTD_LOG_KEEP` | `3` | Rotated logs to retain |
| `SNAPSHOTD_WORKER_PATH` | sibling script | Override the worker path |
| `SNAPSHOTD_COMMIT_MESSAGE_CMD` | unset | Run a custom argv-style message command per event |
| `SNAPSHOTD_AI_ENABLE` | off | Enable OpenAI-compatible commit-message batching |
| `SNAPSHOTD_AI_MAX_QUEUE_DEPTH` | `2` | Skip AI generation above this backlog |
| `SNAPSHOTD_AI_CHUNK_SIZE` | `20` | Events per AI request, clamped to 1 through 100 |
| `SNAPSHOTD_SENSITIVE_GLOBS` | common secret files | Redact matching diffs before network requests |
| `OPENAI_API_KEY` | unset | Authorize AI message generation |
| `OPENAI_MODEL` | `gpt-5.4-mini` | Model for AI messages |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | HTTPS endpoint for AI messages |
| `OPENAI_API_TIMEOUT` | `15` | Request timeout in seconds |

AI generation requires both `SNAPSHOTD_AI_ENABLE=1` and `OPENAI_API_KEY`. Enabling it sends change information to the configured endpoint. Sensitive globs redact matching diffs for network requests only. They do not exclude files from commits. The worker can generate a local message if the external service or custom command fails.

## Debug

Start the host with `SNAPSHOTD_DEBUG=1` before the worker starts. From the test repository, inspect:

```bash
git_dir=$(git rev-parse --absolute-git-dir)
tail -n 200 "$git_dir/ai-snapshotd/logs/hook.log"
tail -n 200 "$git_dir/ai-snapshotd/logs/worker.log"
python3 "$worker" --status --repo .
```

To stop capturing changes, remove both hooks and check `/hooks-status`. The worker can still process snapshots already in the queue. Check its status and Git history again before reusing the repository.
