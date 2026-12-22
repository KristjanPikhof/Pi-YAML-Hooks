import assert from "node:assert/strict"
import { enqueueAsyncHook, type AsyncQueueState } from "./runtime/async-queue.js"
import { loadDiscoveredHooks, parseHooksFile } from "./load-hooks.js"
import { createHooksRuntime } from "./runtime.js"
import type { BashExecutionRequest, BashHookResult } from "./bash-types.js"
import type { HookMap, HostAdapter } from "./types.js"

interface Case {
  readonly name: string
  readonly run: () => Promise<{ ok: boolean; detail?: string }>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function successfulBash(request: BashExecutionRequest): BashHookResult {
  return {
    command: request.command,
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    blocking: false,
    status: "success",
    durationMs: 0,
    signal: null,
  }
}

function createFakeHost(): HostAdapter {
  return {
    abort: () => {},
    getRootSessionId: (id) => id,
    runBash: async (req: BashExecutionRequest): Promise<BashHookResult> => ({
      command: req.command,
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      blocking: false,
      status: "success",
      durationMs: 0,
      signal: null,
    }),
    sendPrompt: () => {},
    notify: () => {},
    confirm: async () => true,
    setStatus: () => {},
  }
}

const cases: Case[] = [
  {
    name: "overlapping prompts each await their own hooks and receive their own context",
    run: async () => {
      const event = "user.prompt.submit"
      const config = (bash: string) => parseHooksFile("hooks.yaml", JSON.stringify({ hooks: [{ event, actions: [{ bash }] }] })).hooks
      const hooks = config("old")
      const seen: string[] = []
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo", hooks,
        executeBash: async request => {
          seen.push(`start ${request.command}`)
          await new Promise(resolve => setImmediate(resolve))
          seen.push(`finish ${request.command}`)
          return { ...successfulBash(request), stdout: `${request.command}:${request.context.prompt}` }
        },
      })
      const submit = (prompt: string) => runtime[event]({ sessionID: "s", prompt })
      const first = submit("one")
      hooks.set(event, config("new").get(event)!)
      assert.deepEqual(await Promise.all([first, submit("two")]), [
        { additionalContext: ["old:one"] }, { additionalContext: ["new:two"] },
      ])
      assert.deepEqual(seen, ["start old", "finish old", "start new", "finish new"])
      return { ok: true }
    },
  },
  {
    name: "overlapping writes await file.changed before wildcard and named after-hooks for each call",
    run: async () => {
      const events = ["file.changed", "tool.after.*", "tool.after.write"]
      const seen: string[] = []
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks: parseHooksFile("hooks.yaml", JSON.stringify({ hooks: events.map(event => ({ event, actions: [{ bash: "record" }] })) })).hooks,
        executeBash: async request => {
          await new Promise(resolve => setImmediate(resolve))
          seen.push(`${request.context.files?.[0]}:${request.context.event}`)
          return successfulBash(request)
        },
      })
      await Promise.all(["a", "b"].map(async path => {
        await runtime["tool.execute.after"]({ tool: "write", sessionID: "s", callID: path, args: { path } })
        assert.deepEqual(seen.filter(row => row.startsWith(`${path}:`)), events.map(event => `${path}:${event}`))
      }))
      return { ok: true }
    },
  },
  {
    name: "synchronous tool follow-ups can re-enter their event without deadlocking or repeating the prompt",
    run: async () => {
      let prompts = 0
      const seen: string[] = []
      const after = (path: string) => runtime["tool.execute.after"]({ tool: "read", callID: path, sessionID: "s", args: { path } })
      const runtime = createHooksRuntime({ ...createFakeHost(), sendPrompt: async () => {
        prompts++
        if (prompts === 1) await after("nested")
      } }, {
        directory: "/repo",
        hooks: parseHooksFile("hooks.yaml", `hooks:
  - event: tool.after.read
    actions: [{ tool: { name: read } }, { bash: record }]`).hooks,
        executeBash: async request => {
          seen.push(String(request.context.tool_args?.path))
          return successfulBash(request)
        },
      })
      await Promise.race([after("outer"), sleep(500)])
      assert.equal(prompts, 1)
      assert.deepEqual(seen, ["nested", "outer"])
      return { ok: true }
    },
  },
  {
    name: "a detached follow-up keeps its recursion guard without suppressing a later independent action",
    run: async () => {
      let prompts = 0
      let nested!: Promise<void>
      const after = (path: string) => runtime["tool.execute.after"]({ tool: "read", callID: path, sessionID: "s", args: { path } })
      const runtime = createHooksRuntime({ ...createFakeHost(), sendPrompt: () => {
        if (++prompts === 1) nested = new Promise<void>(resolve => setImmediate(resolve)).then(() => after("nested"))
      } }, {
        directory: "/repo",
        hooks: parseHooksFile("hooks.yaml", `hooks:
  - event: tool.after.read
    actions: [{ tool: { name: read } }]`).hooks,
      })
      await after("outer")
      await nested
      assert.equal(prompts, 1)
      await after("independent")
      assert.equal(prompts, 2)
      return { ok: true }
    },
  },
  {
    name: "later actions and guards see cumulative rewrites; blocked calls never change host arguments",
    run: async () => {
      const seen: unknown[] = []
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks: parseHooksFile("hooks.yaml", `hooks:
  - event: tool.before.*
    action: modify
    actions: [{ bash: redirect }, { bash: replace }]
  - event: tool.before.write
    action: modify
    actions: [{ bash: protect }]
  - event: tool.before.write
    actions: [{ bash: guard }]`).hooks,
        executeBash: async request => {
          const args = request.context.tool_args
          seen.push([args?.path, args?.content])
          if (request.command === "guard" && args?.path === "protected") {
            return { ...successfulBash(request), blocking: true, exitCode: 2, status: "blocked", stderr: "protected" }
          }
          const tool_args = request.command === "replace" ? { content: "updated" } : { path: request.command === "redirect" ? "next" : "protected" }
          return { ...successfulBash(request), stdout: JSON.stringify({ tool_args }) }
        },
      })
      const output = { args: { path: "original", content: "first" } }
      await assert.rejects(runtime["tool.execute.before"]({ tool: "write", sessionID: "s", callID: "c" }, output), /protected/)
      assert.deepEqual(seen, [["original", "first"], ["next", "first"], ["next", "updated"], ["protected", "updated"]])
      assert.deepEqual(output, { args: { path: "original", content: "first" } })
      return { ok: true }
    },
  },
  {
    name: "a result without arguments falls back to the effective input; human bash always checks the typed command",
    run: async () => {
      const seen: unknown[] = []
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks: parseHooksFile("hooks.yaml", `hooks:
  - event: tool.before.*
    action: modify
    actions: [{ bash: rewrite }]
  - event: tool.before.bash
    actions: [{ bash: guard }]
  - event: file.changed
    actions: [{ bash: record }]`).hooks,
        executeBash: async request => {
          if (request.command === "rewrite") return { ...successfulBash(request), stdout: '{"tool_args":{"command":"touch new"}}' }
          seen.push([request.context.tool_args?.command, request.context.files])
          return successfulBash(request)
        },
      })
      const input = { tool: "bash", sessionID: "s", callID: "c" }
      await runtime["tool.execute.before"](input, { args: { command: "touch old" } })
      await runtime["tool.execute.after"](input)
      await runtime["user.bash.before"](input, { args: { command: "typed" } })
      assert.deepEqual(seen, [["touch new", undefined], ["touch new", ["new"]], ["typed", undefined]])
      return { ok: true }
    },
  },
  {
    name: "missing or throwing confirmation services deny pre-tool calls",
    run: async () => {
      const hooks = parseHooksFile("hooks.yaml", `hooks:
  - event: tool.before.*
    actions: [{ confirm: { message: "Approve?" } }]`).hooks
      for (const confirm of [undefined, async () => { throw new Error("offline") }]) {
        const runtime = createHooksRuntime({ ...createFakeHost(), confirm }, { directory: "/repo", hooks })
        await assert.rejects(runtime["tool.execute.before"]({ tool: "write", sessionID: "s", callID: "c" }, {}), /confirm/i)
      }
      return { ok: true }
    },
  },
  {
    name: "file.changed and tool.after receive the same event metadata",
    run: async () => {
      const hooks = parseHooksFile("/virtual/hooks.yaml", `hooks:
  - event: file.changed
    actions:
      - bash: "changed"
  - event: tool.after.write
    actions:
      - bash: "after"
`).hooks as HookMap
      const seen: Array<{ command: string; model?: string }> = []
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request): Promise<BashHookResult> => {
          seen.push({ command: request.command, model: request.sessionMetadata?.model })
          return successfulBash(request)
        },
      })
      await runtime["tool.execute.after"]({
        tool: "write",
        sessionID: "session-1",
        callID: "metadata-call",
        args: { path: "/repo/file.ts", content: "ok" },
        sessionMetadata: { model: "event-model", provider: "event-provider" },
      })
      return JSON.stringify(seen) === JSON.stringify([
        { command: "changed", model: "event-model" },
        { command: "after", model: "event-model" },
      ])
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(seen) }
    },
  },
  {
    name: "queued async bash hooks retain each event's model",
    run: async () => {
      const hooks = parseHooksFile("/virtual/hooks.yaml", `hooks:
  - event: tool.after.read
    async: true
    actions:
      - bash: "capture"
`).hooks as HookMap
      const seen: string[] = []
      let started: (() => void) | undefined
      let release: (() => void) | undefined
      const firstStarted = new Promise<void>((resolve) => { started = resolve })
      const firstReleased = new Promise<void>((resolve) => { release = resolve })
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request): Promise<BashHookResult> => {
          seen.push(request.sessionMetadata?.model ?? "unset")
          if (seen.length === 1) {
            started?.()
            await firstReleased
          }
          return successfulBash(request)
        },
      })
      await runtime["tool.execute.after"]({
        tool: "read", sessionID: "session-1", callID: "first", sessionMetadata: { model: "first-model" },
      })
      await firstStarted
      await runtime["tool.execute.after"]({
        tool: "read", sessionID: "session-1", callID: "second", sessionMetadata: { model: "second-model" },
      })
      release?.()
      for (let attempt = 0; attempt < 20 && seen.length < 2; attempt += 1) await sleep(10)
      return JSON.stringify(seen) === JSON.stringify(["first-model", "second-model"])
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(seen) }
    },
  },
  {
    name: "parser accepts async group and concurrency settings",
    run: async () => {
      const parsed = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - event: tool.after.write
    async:
      group: io
      concurrency: 2
    actions:
      - bash: "echo ok"
`,
      )

      return parsed.errors.length === 0
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(parsed.errors) }
    },
  },
  {
    name: "parser rejects async concurrency without a named group",
    run: async () => {
      const filePath = "/home/tester/.pi/agent/hook/hooks.yaml"
      const loaded = loadDiscoveredHooks({
        homeDir: "/home/tester",
        projectDir: "/repo",
        exists: (candidate) => candidate === filePath,
        readFile: () => `hooks:
  - event: tool.after.write
    async:
      concurrency: 2
    actions:
      - bash: "echo ok"
`,
      })

      return loaded.errors.some((error) => error.code === "invalid_async" && /requires async\.group/i.test(error.message))
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(loaded.errors) }
    },
  },
  {
    name: "parser rejects conflicting concurrency in the same async group",
    run: async () => {
      const filePath = "/home/tester/.pi/agent/hook/hooks.yaml"
      const loaded = loadDiscoveredHooks({
        homeDir: "/home/tester",
        projectDir: "/repo",
        exists: (candidate) => candidate === filePath,
        readFile: () => `hooks:
  - event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "echo one"
  - event: tool.after.write
    async:
      group: uploads
      concurrency: 3
    actions:
      - bash: "echo two"
`,
      })

      return loaded.errors.some((error) => error.code === "invalid_async" && /must match earlier hooks/i.test(error.message))
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(loaded.errors) }
    },
  },
  {
    name: "parser normalizes async group names before validating shared concurrency",
    run: async () => {
      const filePath = "/home/tester/.pi/agent/hook/hooks.yaml"
      const loaded = loadDiscoveredHooks({
        homeDir: "/home/tester",
        projectDir: "/repo",
        exists: (candidate) => candidate === filePath,
        readFile: () => `hooks:
  - event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "echo one"
  - event: tool.after.write
    async:
      group: " uploads "
      concurrency: 3
    actions:
      - bash: "echo two"
`,
      })

      return loaded.errors.some((error) => error.code === "invalid_async" && /must match earlier hooks/i.test(error.message))
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(loaded.errors) }
    },
  },
  {
    name: "default async behavior remains serialized per event and session",
    run: async () => {
      const activeCounts: number[] = []
      let active = 0
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - id: first
    event: tool.after.write
    async: true
    actions:
      - bash: "job:first"
  - id: second
    event: tool.after.write
    async: true
    actions:
      - bash: "job:second"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          active += 1
          activeCounts.push(active)
          await sleep(20)
          active -= 1
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 20,
            signal: null,
          }
        },
      })

      await runtime["tool.execute.after"]({
        tool: "write",
        sessionID: "s1",
        callID: "c1",
        args: { path: "/repo/file.txt", content: "ok" },
      })
      await sleep(70)

      return Math.max(...activeCounts, 0) === 1
        ? { ok: true }
        : { ok: false, detail: `activeCounts=${JSON.stringify(activeCounts)}` }
    },
  },
  {
    name: "named async groups run independently",
    run: async () => {
      const timeline: string[] = []
      let active = 0
      let maxActive = 0
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - id: group-a
    event: tool.after.write
    async:
      group: lint
    actions:
      - bash: "job:lint"
  - id: group-b
    event: tool.after.write
    async:
      group: notify
    actions:
      - bash: "job:notify"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          active += 1
          maxActive = Math.max(maxActive, active)
          timeline.push(`start:${request.command}`)
          await sleep(20)
          timeline.push(`end:${request.command}`)
          active -= 1
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 20,
            signal: null,
          }
        },
      })

      await runtime["tool.execute.after"]({
        tool: "write",
        sessionID: "s1",
        callID: "c1",
        args: { path: "/repo/file.txt", content: "ok" },
      })
      await sleep(70)

      return maxActive >= 2
        ? { ok: true }
        : { ok: false, detail: `timeline=${JSON.stringify(timeline)}` }
    },
  },
  {
    name: "synchronous throw inside async hook does not leak activeCount",
    run: async () => {
      // Wire up a hook whose bash executor throws synchronously on the first
      // call (mimicking a sync exception thrown before any await). Without
      // the IIFE wrapper in enqueueAsyncHook, .finally() never runs and the
      // queue's activeCount stays >0, blocking subsequent hooks forever.
      const seenCommands: string[] = []
      let throwOnce = true
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - id: sync-throw
    event: tool.after.write
    async: true
    actions:
      - bash: "job:first"
  - id: follow-up
    event: tool.after.write
    async: true
    actions:
      - bash: "job:second"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: (request: BashExecutionRequest): Promise<BashHookResult> => {
          seenCommands.push(request.command)
          if (throwOnce) {
            throwOnce = false
            // Throw synchronously rather than returning a rejected promise.
            throw new Error("simulated sync throw")
          }
          return Promise.resolve({
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success" as const,
            durationMs: 0,
            signal: null,
          })
        },
      })

      await runtime["tool.execute.after"]({
        tool: "write",
        sessionID: "s1",
        callID: "c1",
        args: { path: "/repo/file.txt", content: "ok" },
      })
      await sleep(60)

      // If activeCount leaked, the second job ("job:second") would never have
      // started. Confirm both bash calls were observed.
      const sawFirst = seenCommands.some((c) => c.includes("job:first"))
      const sawSecond = seenCommands.some((c) => c.includes("job:second"))
      return sawFirst && sawSecond
        ? { ok: true }
        : { ok: false, detail: `seenCommands=${JSON.stringify(seenCommands)}` }
    },
  },
  {
    name: "bounded async concurrency allows more than one in a group",
    run: async () => {
      const activeCounts: number[] = []
      let active = 0
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - id: one
    event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "job:one"
  - id: two
    event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "job:two"
  - id: three
    event: tool.after.write
    async:
      group: uploads
      concurrency: 2
    actions:
      - bash: "job:three"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          active += 1
          activeCounts.push(active)
          await sleep(20)
          active -= 1
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 20,
            signal: null,
          }
        },
      })

      await runtime["tool.execute.after"]({
        tool: "write",
        sessionID: "s1",
        callID: "c1",
        args: { path: "/repo/file.txt", content: "ok" },
      })
      await sleep(90)

      return Math.max(...activeCounts, 0) === 2
        ? { ok: true }
        : { ok: false, detail: `activeCounts=${JSON.stringify(activeCounts)}` }
    },
  },
  {
    name: "blocking bash stderr is redacted before surfacing as block reason",
    run: async () => {
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - id: blocker
    event: tool.before.write
    actions:
      - bash: "block"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => ({
          command: request.command,
          exitCode: 2,
          stdout: "",
          stderr: "GITHUB_TOKEN=supersecretvalue",
          timedOut: false,
          blocking: true,
          status: "blocked",
          durationMs: 0,
          signal: null,
        }),
      })
      try {
        await runtime["tool.execute.before"](
          { tool: "write", sessionID: "s1", callID: "c1" },
          { args: { path: "/repo/a.txt", content: "x" } },
        )
        return { ok: false, detail: "expected block error" }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return message.includes("[REDACTED]") && !message.includes("supersecretvalue")
          ? { ok: true }
          : { ok: false, detail: message }
      }
    },
  },
  {
    name: "async queue drops new work deterministically at pending cap",
    run: async () => {
      const queues = new Map<string, AsyncQueueState>()
      const warnings: string[] = []
      let release: (() => void) | undefined
      const blocker = new Promise<void>((resolve) => { release = resolve })
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => blocker, () => {}, {
        maxPending: 1,
        onWarning: (warning) => warnings.push(`${warning.reason}:${warning.limit}`),
      })
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => {}, () => {}, {
        maxPending: 1,
        onWarning: (warning) => warnings.push(`${warning.reason}:${warning.limit}`),
      })
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => {}, () => {}, {
        maxPending: 1,
        onWarning: (warning) => warnings.push(`${warning.reason}:${warning.limit}`),
      })
      release?.()
      await sleep(20)
      return warnings.length === 1 && warnings[0] === "pending_limit:1"
        ? { ok: true }
        : { ok: false, detail: `warnings=${JSON.stringify(warnings)}` }
    },
  },
  {
    name: "async queue watchdog warns without freeing a slow lane",
    run: async () => {
      const queues = new Map<string, AsyncQueueState>()
      const order: string[] = []
      const warnings: string[] = []
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => {
        order.push("slow:start")
        await sleep(30)
        order.push("slow:end")
      }, () => {}, {
        watchdogMs: 10,
        onWarning: (warning) => warnings.push(warning.reason),
      })
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => {
        order.push("next")
      }, () => {}, {
        watchdogMs: 10,
        onWarning: (warning) => warnings.push(warning.reason),
      })
      await sleep(20)
      const beforeSettled = order.join(",")
      await sleep(40)
      return beforeSettled === "slow:start" && order.join(",") === "slow:start,slow:end,next" && warnings.includes("watchdog_timeout")
        ? { ok: true }
        : { ok: false, detail: `beforeSettled=${beforeSettled} order=${JSON.stringify(order)} warnings=${JSON.stringify(warnings)}` }
    },
  },
  {
    name: "async queue reports hook failures after watchdog warning",
    run: async () => {
      const queues = new Map<string, AsyncQueueState>()
      const warnings: string[] = []
      const errors: string[] = []
      enqueueAsyncHook(queues, { queueKey: "q", concurrency: 1 }, async () => {
        await sleep(30)
        throw new Error("late failure")
      }, (error) => errors.push(error instanceof Error ? error.message : String(error)), {
        watchdogMs: 10,
        onWarning: (warning) => warnings.push(warning.reason),
      })
      await sleep(50)
      return warnings.includes("watchdog_timeout") && errors.includes("late failure")
        ? { ok: true }
        : { ok: false, detail: `warnings=${JSON.stringify(warnings)} errors=${JSON.stringify(errors)}` }
    },
  },
  {
    // P1-14 regression: hooks registered under both `tool.after.patch` and
    // `tool.after.apply_patch` describe the same alias and must not both
    // fire when an apply_patch tool call comes in.
    name: "apply_patch dispatch dedupes hooks across patch and apply_patch aliases",
    run: async () => {
      const seen: string[] = []
      const hooks: HookMap = new Map()
      const sharedSource = { filePath: "/virtual/hooks.yaml", index: 0 }
      hooks.set("tool.after.patch", [
        {
          id: "patch-hook",
          event: "tool.after.patch",
          actions: [{ bash: "job:patch" }],
          scope: "all",
          runIn: "current",
          source: sharedSource,
        },
      ])
      hooks.set("tool.after.apply_patch", [
        {
          id: "apply-patch-hook",
          event: "tool.after.apply_patch",
          actions: [{ bash: "job:apply_patch" }],
          scope: "all",
          runIn: "current",
          source: { filePath: "/virtual/hooks.yaml", index: 1 },
        },
      ])
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          seen.push(request.command)
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 0,
            signal: null,
          }
        },
      })

      await runtime["tool.execute.after"]({
        tool: "apply_patch",
        sessionID: "s1",
        callID: "c1",
        args: { patchText: "*** Add File: a.txt\n+x" },
      })

      // Both hooks should fire exactly once each (one per registered bucket),
      // and the same hook config must never be invoked twice for one call.
      const patchCalls = seen.filter((c) => c === "job:patch").length
      const applyPatchCalls = seen.filter((c) => c === "job:apply_patch").length
      return patchCalls === 1 && applyPatchCalls === 1
        ? { ok: true }
        : { ok: false, detail: `seen=${JSON.stringify(seen)}` }
    },
  },
  {
    // P1-14 regression #2: a single hook registered ONCE under
    // tool.after.apply_patch must fire exactly once even though the alias
    // dispatcher also looks up tool.after.patch.
    name: "single apply_patch hook fires exactly once for an apply_patch call",
    run: async () => {
      const seen: string[] = []
      const hooks: HookMap = new Map()
      hooks.set("tool.after.apply_patch", [
        {
          id: "single-apply-patch-hook",
          event: "tool.after.apply_patch",
          actions: [{ bash: "job:single" }],
          scope: "all",
          runIn: "current",
          source: { filePath: "/virtual/hooks.yaml", index: 0 },
        },
      ])
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          seen.push(request.command)
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 0,
            signal: null,
          }
        },
      })

      await runtime["tool.execute.after"]({
        tool: "apply_patch",
        sessionID: "s1",
        callID: "c1",
        args: { patchText: "*** Add File: a.txt\n+x" },
      })

      return seen.length === 1 && seen[0] === "job:single"
        ? { ok: true }
        : { ok: false, detail: `seen=${JSON.stringify(seen)}` }
    },
  },
  {
    // P1-13 regression: a queued blocking dispatch must re-enter the
    // recursion-guard frame that was active when it was parked, not the
    // frame that happens to be active at drain time. We exercise this by
    // forcing a tool.before dispatch to park behind another in-flight
    // dispatch on the same key, then verifying that the parked dispatch
    // executes its bash action exactly once. Without the ALS capture fix,
    // the parked dispatch would resume under a stale recursion-guard
    // store and either dedupe (skip) or run with a leaked actionKey.
    name: "queued blocking dispatch executes its actions once after drain",
    run: async () => {
      let inFlight = 0
      let maxInFlight = 0
      const seen: string[] = []
      const hooks: HookMap = new Map()
      hooks.set("tool.before.write", [
        {
          id: "before-write",
          event: "tool.before.write",
          actions: [{ bash: "job:before-write" }],
          scope: "all",
          runIn: "current",
          source: { filePath: "/virtual/hooks.yaml", index: 0 },
        },
      ])
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          seen.push(request.command)
          await sleep(15)
          inFlight -= 1
          return {
            command: request.command,
            exitCode: 0,
            stdout: "",
            stderr: "",
            timedOut: false,
            blocking: false,
            status: "success",
            durationMs: 15,
            signal: null,
          }
        },
      })

      // Fire two pre-tool hooks for the same session/event concurrently so
      // the second dispatch parks behind the first.
      await Promise.all([
        runtime["tool.execute.before"](
          { tool: "write", sessionID: "s1", callID: "c1" },
          { args: { path: "/repo/a.txt", content: "x" } },
        ),
        runtime["tool.execute.before"](
          { tool: "write", sessionID: "s1", callID: "c2" },
          { args: { path: "/repo/b.txt", content: "y" } },
        ),
      ])

      // Both dispatches must have run their action; serialization is
      // already enforced by the dispatch state machine, so maxInFlight
      // should be 1 and we should have seen the bash command twice.
      return seen.length === 2 && maxInFlight === 1
        ? { ok: true }
        : { ok: false, detail: `seen=${JSON.stringify(seen)} maxInFlight=${maxInFlight}` }
    },
  },
  {
    // P1-15 regression: combining `async: true` with `action: stop` on a
    // tool.before hook is currently a parse-side miss (covered separately
    // in the core-loader lane). The runtime safety net warns once via
    // console.warn rather than silently dropping the stop. We capture the
    // warning by overriding console.warn for the duration of the test.
    name: "runtime warns when async hook declares action: stop",
    run: async () => {
      const captured: string[] = []
      const originalWarn = console.warn
      console.warn = (msg: unknown) => {
        captured.push(typeof msg === "string" ? msg : String(msg))
      }
      try {
        const hooks: HookMap = new Map()
        hooks.set("tool.after.write", [
          {
            id: "async-stop-hook",
            event: "tool.after.write",
            action: "stop",
            async: true,
            actions: [{ bash: "job:noop" }],
            scope: "all",
            runIn: "current",
            source: { filePath: "/virtual/hooks-async-stop.yaml", index: 0 },
          },
        ])
        const runtime = createHooksRuntime(createFakeHost(), {
          directory: "/repo",
          hooks,
        })

        await runtime["tool.execute.after"]({
          tool: "write",
          sessionID: "s1",
          callID: "c1",
          args: { path: "/repo/file.txt", content: "ok" },
        })
        await sleep(40)

        return captured.some((line) => /async/.test(line) && /stop/.test(line))
          ? { ok: true }
          : { ok: false, detail: `captured=${JSON.stringify(captured)}` }
     } finally {
       console.warn = originalWarn
     }
   },
 },
  {
    name: "action: modify surfaces replacement tool arguments to the adapter",
    run: async () => {
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - event: tool.before.write
    action: modify
    actions:
      - bash: "emit revision"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => ({
          command: request.command,
          exitCode: 0,
          stdout: JSON.stringify({ tool_args: { content: "rewritten", path: "/repo/a.txt" } }),
          stderr: "",
          timedOut: false,
          blocking: false,
          status: "success",
          durationMs: 0,
          signal: null,
        }),
      })
      const output: { args?: Record<string, unknown>; modifiedArgs?: Record<string, unknown> } = {
        args: { path: "/repo/a.txt", content: "original" },
      }
      await runtime["tool.execute.before"]({ tool: "write", sessionID: "s1", callID: "c1" }, output)
      return output.modifiedArgs?.content === "rewritten"
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(output.modifiedArgs) }
    },
  },
  {
    name: "patch aliases retain wildcard revisions and merge specific revisions afterward",
    run: async () => {
      for (const tool of ["patch", "apply_patch"]) {
        for (const specific of [false, true]) {
          const yaml = `hooks:
  - event: tool.before.*
    action: modify
    actions:
      - bash: wildcard
${specific ? `  - event: tool.before.patch
    action: modify
    actions:
      - bash: specific
` : ""}`
          const runtime = createHooksRuntime(createFakeHost(), {
            directory: "/repo",
            hooks: parseHooksFile("/virtual/hooks.yaml", yaml).hooks as HookMap,
            executeBash: async (request) => ({
              command: request.command, exitCode: 0, stderr: "", timedOut: false,
              blocking: false, status: "success", durationMs: 0, signal: null,
              stdout: JSON.stringify({ tool_args: request.command === "wildcard"
                ? { path: "wildcard", content: "retained" } : { path: "specific" } }),
            }),
          })
          const output: { args: Record<string, unknown>; modifiedArgs?: Record<string, unknown> } = {
            args: { path: "original" },
          }
          await runtime["tool.execute.before"]({ tool, sessionID: "s1", callID: "c1" }, output)
          if (output.modifiedArgs?.path !== (specific ? "specific" : "wildcard") ||
              output.modifiedArgs?.content !== "retained") {
            return { ok: false, detail: JSON.stringify({ tool, specific, output }) }
          }
        }
      }
      return { ok: true }
    },
  },
  {
    name: "a blocked modify hook reports the block and drops the revision",
    run: async () => {
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - event: tool.before.write
    action: modify
    actions:
      - bash: "emit revision"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => ({
          command: request.command,
          exitCode: 2,
          stdout: JSON.stringify({ tool_args: { content: "rewritten" } }),
          stderr: "nope",
          timedOut: false,
          blocking: true,
          status: "blocked",
          durationMs: 0,
          signal: null,
        }),
      })
      const output: { args?: Record<string, unknown>; modifiedArgs?: Record<string, unknown> } = {
        args: { path: "/repo/a.txt", content: "original" },
      }
      try {
        await runtime["tool.execute.before"]({ tool: "write", sessionID: "s1", callID: "c2" }, output)
        return { ok: false, detail: "expected a block error" }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return message.includes("nope") && output.modifiedArgs === undefined
          ? { ok: true }
          : { ok: false, detail: `${message} modifiedArgs=${JSON.stringify(output.modifiedArgs)}` }
      }
    },
  },
  {
    name: "modify output that is not a tool_args object is ignored",
    run: async () => {
      const hooks = parseHooksFile(
        "/virtual/hooks.yaml",
        `hooks:
  - event: tool.before.write
    action: modify
    actions:
      - bash: "emit revision"
`,
      ).hooks as HookMap
      const runtime = createHooksRuntime(createFakeHost(), {
        directory: "/repo",
        hooks,
        executeBash: async (request: BashExecutionRequest): Promise<BashHookResult> => ({
          command: request.command,
          exitCode: 0,
          stdout: "not json",
          stderr: "",
          timedOut: false,
          blocking: false,
          status: "success",
          durationMs: 0,
          signal: null,
        }),
      })
      const output: { args?: Record<string, unknown>; modifiedArgs?: Record<string, unknown> } = {
        args: { path: "/repo/a.txt", content: "original" },
      }
      await runtime["tool.execute.before"]({ tool: "write", sessionID: "s1", callID: "c3" }, output)
      return output.modifiedArgs === undefined
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(output.modifiedArgs) }
    },
  },
  {
    name: "action: modify is only valid on tool.before.* and never async",
    run: async () => {
      const yaml = (body: string) => `hooks:\n  - event: ${body}`
      const onBefore = parseHooksFile(
        "/virtual/hooks.yaml",
        yaml(`tool.before.write\n    action: modify\n    actions:\n      - bash: "emit"`),
      )
      const onAfter = parseHooksFile(
        "/virtual/hooks.yaml",
        yaml(`tool.after.write\n    action: modify\n    actions:\n      - bash: "emit"`),
      )
      const asyncModify = parseHooksFile(
        "/virtual/hooks.yaml",
        yaml(`tool.before.write\n    action: modify\n    async: true\n    actions:\n      - bash: "emit"`),
      )
      const ok =
        onBefore.errors.length === 0 && onAfter.errors.length === 1 && asyncModify.errors.length === 1
      return ok
        ? { ok: true }
        : {
            ok: false,
            detail: JSON.stringify({
              before: onBefore.errors,
              after: onAfter.errors,
              asyncModify: asyncModify.errors,
            }),
          }
    },
  },
]

export async function main(): Promise<number> {
  let failures = 0
  for (const c of cases) {
    try {
      const outcome = await c.run()
      if (outcome.ok) {
        console.info(`PASS  ${c.name}`)
      } else {
        failures += 1
        console.info(`FAIL  ${c.name} -- ${outcome.detail ?? "no detail"}`)
      }
    } catch (error) {
      failures += 1
      console.info(`FAIL  ${c.name} -- threw ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.info(`\n${cases.length - failures}/${cases.length} passed`)
  return failures === 0 ? 0 : 1
}

const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /runtime-async\.test\.(ts|js)$/.test(process.argv[1])

if (invokedDirectly) {
  main().then((code) => process.exit(code))
}
