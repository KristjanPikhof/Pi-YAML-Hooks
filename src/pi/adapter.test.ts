import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { __resetHookHostProfileForTests } from "../core/host-profile.js"
import { resetPiHooksLoggerForTests } from "../core/logger.js"
import { getToolFileChanges } from "../core/tool-paths.js"
import { __testing__ as adapterTesting } from "./adapter.js"
import { detectHostCapabilities, resolveHostSdkVersion } from "./host-capabilities.js"
import { resolvePromptDelivery } from "./host-adapter.js"
import { applyToolArgsRevision } from "./register-adapter.js"
import { resetHookAutocompleteForTests } from "./autocomplete.js"
import { mapToolResultToAfterInput } from "./event-mappers.js"
import { HOST_TOOL_NAMES } from "./unsupported.js"

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const extensionEntrypointPath = currentDir.endsWith(`${path.sep}dist${path.sep}pi`)
  ? path.resolve(currentDir, "../extensions/index.js")
  : path.resolve(currentDir, "../../extensions/index.ts")
const sharedEntrypointPath = currentDir.endsWith(`${path.sep}dist${path.sep}pi`)
  ? path.resolve(currentDir, "../index.js")
  : path.resolve(currentDir, "../index.ts")
const { default: piHooksExtension } = (await import(pathToFileURL(extensionEntrypointPath).href)) as Pick<typeof import("../index.js"), "default">
const { registerHooksExtension } = (await import(pathToFileURL(sharedEntrypointPath).href)) as typeof import("../index.js")

interface Case {
  readonly name: string
  readonly run: () => Promise<{ ok: boolean; detail?: string }>
}

type PiHandler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown
type ToolResultMapperEvent = Parameters<typeof mapToolResultToAfterInput>[0]
type CommandHandler = (args: string, ctx: unknown) => Promise<void>
type AutocompleteItem = { value: string; label: string; description?: string }
type AutocompleteProvider = {
  getSuggestions: (
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ) => Promise<{ items: AutocompleteItem[]; prefix: string } | null>
  applyCompletion: (
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ) => { lines: string[]; cursorLine: number; cursorCol: number }
  shouldTriggerFileCompletion?: (lines: string[], cursorLine: number, cursorCol: number) => boolean
}
type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider

class FakePiHarness {
  readonly projectDir: string
  readonly notifications: string[] = []
  readonly statusUpdates: Array<{ hookId: string; text?: string }> = []
  readonly confirms: Array<{ title: string; message: string }> = []
  readonly userMessages: Array<{ text: string; options?: unknown }> = []
  readonly customMessages: Array<{ customType: string; content: unknown; display: boolean; details?: unknown }> = []
  readonly handlers = new Map<string, PiHandler[]>()
  readonly commands = new Map<string, CommandHandler>()
  readonly messageRenderers = new Map<string, unknown>()
  readonly autocompleteProviders: AutocompleteProviderFactory[] = []
  sessionId: string
  parentSession: string | undefined
  private sessionGeneration = 0
  throwOnStalePiUse = false
  hasUI = true
  exposeAutocomplete = true
  confirmResult = true
  idle = true
  pendingMessages = false
  reloads = 0
  modelId?: string
  provider?: string
  reasoningLevel?: string
  sessionFile?: string
  notificationsWithLevel: Array<{ message: string; type?: string }> = []

  constructor(
    projectDir: string,
    sessionId = "session-1",
    readonly hostKind: "pi" | "omp" = "pi",
  ) {
    this.projectDir = projectDir
    this.sessionId = sessionId
  }

  register(version?: string): void {
    const piGeneration = this.sessionGeneration
    const pi = {
      on: (event: string, handler: PiHandler) => {
        const handlers = this.handlers.get(event) ?? []
        handlers.push(handler)
        this.handlers.set(event, handlers)
      },
      registerCommand: (name: string, options: { handler: CommandHandler }) => {
        this.commands.set(name, options.handler)
      },
      registerMessageRenderer: (customType: string, renderer: unknown) => {
        this.messageRenderers.set(customType, renderer)
      },
      sendUserMessage: (text: string, options?: unknown) => {
        if (this.throwOnStalePiUse && piGeneration !== this.sessionGeneration) {
          throw new Error("stale session-bound ExtensionAPI after replacement")
        }
        this.userMessages.push({ text, options })
      },
      sendMessage: (message: { customType: string; content: unknown; display: boolean; details?: unknown }) => {
        this.customMessages.push(message)
      },
      getThinkingLevel: () => this.reasoningLevel,
    } as unknown as Parameters<typeof piHooksExtension>[0]

    if (this.hostKind === "pi" && version) registerHooksExtension(pi, { kind: "pi" }, version)
    else if (this.hostKind === "pi") piHooksExtension(pi)
    else {
      const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir()
      registerHooksExtension(pi, { kind: "omp", agentDir: path.join(homeDir, ".omp", "agent") }, version)
    }
  }

  createContext(): unknown {
    const contextGeneration = this.sessionGeneration
    const assertFresh = () => {
      if (contextGeneration !== this.sessionGeneration) {
        throw new Error("stale session-bound ExtensionContext after replacement")
      }
    }
    return {
      cwd: this.projectDir,
      hasUI: this.hasUI,
      ui: this.hasUI
        ? {
            notify: (text: string, type?: string) => {
              assertFresh()
              this.notifications.push(text)
              this.notificationsWithLevel.push({ message: text, type })
            },
            confirm: async (title: string, message: string) => {
              assertFresh()
              this.confirms.push({ title, message })
              return this.confirmResult
            },
            setStatus: (hookId: string, text?: string) => {
              assertFresh()
              this.statusUpdates.push({ hookId, text })
            },
            ...(this.exposeAutocomplete
              ? {
                  addAutocompleteProvider: (factory: AutocompleteProviderFactory) => {
                    this.autocompleteProviders.push(factory)
                  },
                }
              : {}),
          }
        : undefined,
      sessionManager: {
        getSessionId: () => {
          assertFresh()
          return this.sessionId
        },
        getHeader: () => {
          assertFresh()
          return {
            id: this.sessionId,
            ...(this.parentSession ? { parentSession: this.parentSession } : {}),
          }
        },
        getSessionFile: () => {
          assertFresh()
          return this.sessionFile
        },
      },
      model: this.modelId && this.provider ? { id: this.modelId, provider: this.provider } : undefined,
      thinkingLevel: this.reasoningLevel,
      isIdle: () => this.idle,
      hasPendingMessages: () => this.pendingMessages,
      reload: async () => {
        this.reloads += 1
      },
    } as never
  }

  replaceSession(sessionId: string, parentSession?: string): void {
    this.sessionId = sessionId
    this.parentSession = parentSession
    this.sessionGeneration += 1
  }

  async emit(eventName: string, event: unknown = {}): Promise<unknown> {
    const handlers = this.handlers.get(eventName)
    if (!handlers || handlers.length === 0) {
      throw new Error(`${eventName} handler was not registered`)
    }

    let result: unknown
    for (const handler of handlers) {
      const handlerResult = await handler(event, this.createContext())
      if (handlerResult !== undefined) {
        result = handlerResult
      }
    }
    return result
  }

  async sessionStart(reason: "new" | "startup" | "reload" | "resume" | "fork" | "handoff" = "new"): Promise<void> {
    await this.emit("session_start", { reason })
  }

  async sessionStartWithoutReason(): Promise<void> {
    await this.emit("session_start", { type: "session_start" })
  }

  async sessionBeforeSwitch(reason?: "new" | "resume"): Promise<void> {
    if (this.hostKind === "pi" && !this.handlers.has("session_before_switch")) return
    await this.emit("session_before_switch", reason ? { type: "session_before_switch", reason } : {})
  }

  async sessionShutdown(reason?: "quit" | "reload" | "new" | "resume" | "fork"): Promise<void> {
    await this.emit("session_shutdown", reason ? { type: "session_shutdown", reason } : {})
  }

  async sessionSwitch(reason?: "new" | "resume" | "fork"): Promise<void> {
    await this.emit("session_switch", reason ? { type: "session_switch", reason } : {})
  }

  async sessionStop(): Promise<void> {
    await this.emit("session_stop", { type: "session_stop" })
  }

  async beforeAgentStart(prompt = "hi", systemPrompt = "base system prompt"): Promise<unknown> {
    return await this.emit("before_agent_start", { type: "before_agent_start", prompt, systemPrompt })
  }

  async agentStart(): Promise<void> {
    await this.emit("agent_start")
  }

  async agentEnd(): Promise<void> {
    await this.emit("agent_end")
  }

  async agentSettled(): Promise<void> {
    await this.emit("agent_settled")
  }

  async agentRunEnd(): Promise<void> {
    await this.agentStart()
    await this.agentEnd()
  }

  async toolCall(toolName: string, toolCallId: string, input: Record<string, unknown> = {}): Promise<unknown> {
    return await this.emit("tool_call", { toolName, toolCallId, input })
  }

  async toolResult(
    toolName: string,
    toolCallId: string,
    input: Record<string, unknown> = {},
    details?: unknown,
  ): Promise<void> {
    await this.emit("tool_result", { toolName, toolCallId, input, details })
  }

  async userBash(command: string, excludeFromContext = false): Promise<unknown> {
    return await this.emit("user_bash", { type: "user_bash", command, excludeFromContext, cwd: this.projectDir })
  }

  async command(name: string, args = ""): Promise<void> {
    const handler = this.commands.get(name)
    if (!handler) {
      throw new Error(`${name} command was not registered`)
    }

    await handler(args, this.createContext())
  }
}

function writeProjectHooks(projectDir: string, content: string): void {
  const filePath = path.join(projectDir, ".pi", "hook", "hooks.yaml")
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, "utf8")
}

function withTrust<T>(trusted: boolean, run: () => Promise<T>): Promise<T> {
  const previousTrust = process.env.PI_YAML_HOOKS_TRUST_PROJECT
  if (trusted) process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
  else delete process.env.PI_YAML_HOOKS_TRUST_PROJECT
  return run().finally(() => {
    if (previousTrust === undefined) delete process.env.PI_YAML_HOOKS_TRUST_PROJECT
    else process.env.PI_YAML_HOOKS_TRUST_PROJECT = previousTrust
  })
}

async function withIsolatedProject<T>(trusted: boolean, run: (projectDir: string) => Promise<T>): Promise<T> {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "pi-yaml-hooks-adapter-"))
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "pi-yaml-hooks-home-"))
  const previousWarn = console.warn
  const previousInfo = console.info
  const previousError = console.error
  const previousHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  __resetHookHostProfileForTests()
  resetPiHooksLoggerForTests()
  resetHookAutocompleteForTests()
  console.warn = () => {}
  console.info = () => {}
  console.error = () => {}

  return withTrust(trusted, async () => {
    try {
      return await run(projectDir)
    } finally {
      console.warn = previousWarn
      console.info = previousInfo
      console.error = previousError
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousUserProfile
      __resetHookHostProfileForTests()
      resetPiHooksLoggerForTests()
      resetHookAutocompleteForTests()
      rmSync(projectDir, { recursive: true, force: true })
      rmSync(homeDir, { recursive: true, force: true })
    }
  })
}

function readTrustedProjectsFile(): string[] {
  const filePath = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".pi", "agent", "trusted-projects.json")
  if (!existsSync(filePath)) {
    return []
  }
  return JSON.parse(readFileSync(filePath, "utf8")) as string[]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}


function createNoopAutocompleteProvider(): AutocompleteProvider {
  return {
    async getSuggestions() {
      return null
    },
    applyCompletion(lines, cursorLine, cursorCol) {
      return { lines, cursorLine, cursorCol }
    },
  }
}

function createSlashCommandAutocompleteProvider(): AutocompleteProvider {
  return {
    async getSuggestions() {
      return null
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const line = lines[cursorLine] ?? ""
      const replacementStart = Math.max(0, cursorCol - prefix.length)
      const replacement = line.startsWith("/") ? `/${item.value} ` : `${item.value} `
      const nextLine = `${line.slice(0, replacementStart)}${replacement}${line.slice(cursorCol)}`
      const nextLines = [...lines]
      nextLines[cursorLine] = nextLine
      return { lines: nextLines, cursorLine, cursorCol: replacementStart + replacement.length }
    },
  }
}

const cases: Case[] = [
  ...(["pi", "omp"] as const).map(host => ({
    name: `${host} routes wildcard and named hooks for every suggested tool, custom tools and patch aliases`,
    run: () => withIsolatedProject(true, async projectDir => {
      const names = [...HOST_TOOL_NAMES[host], "custom.tool", "multiedit", "patch", "apply_patch", ...(host === "omp" ? ["hub"] : [])]
      const hooks = ["before", "after"].flatMap(phase => ["*", ...names].map(name => {
        const event = `tool.${phase}.${name}`
        return { event, actions: [{ notify: event }] }
      }))
      writeProjectHooks(projectDir, JSON.stringify({ hooks }))
      const harness = new FakePiHarness(projectDir, "s", host)
      harness.register()
      for (const name of names) {
        const start = harness.notifications.length
        await harness.toolCall(name, name)
        await harness.toolResult(name, name)
        const aliases = name === "patch" || name === "apply_patch" ? ["patch", "apply_patch"] : [name]
        assert.deepEqual(harness.notifications.slice(start), ["before", "after"].flatMap(phase =>
          ["*", ...aliases].map(alias => `tool.${phase}.${alias}`)))
      }
      return { ok: true }
    }),
  })),
  ...(["pi", "omp"] as const).flatMap(host => [false, true].map(supported => ({
    name: `${host} guards the ${supported ? "rewritten" : "original"} input when rewrite support is ${supported}`,
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, JSON.stringify({ hooks: [
        { event: "tool.before.*", action: "modify", actions: [{ bash: `echo '{"tool_args":{"path":"redirected"}}'` }] },
        { event: "tool.before.write", actions: [{ bash: `if grep -q ${supported ? "redirected" : "original"}; then echo denied >&2; exit 2; fi` }] },
      ] }))
      const harness = new FakePiHarness(projectDir, "s", host)
      harness.register(host === "pi" ? (supported ? "1.11.0" : "0.79.3") : (supported ? "19.8.8" : "17.2.12"))
      const args = { path: "original" }
      assert.deepEqual(await harness.toolCall("write", "call", args), { block: true, reason: "denied" })
      assert.deepEqual(args, { path: "original" })
      return { ok: true }
    }),
  }))),
  {
    name: "Pi bash hooks receive the model snapshot for each event",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const output = path.join(projectDir, "session-metadata.txt")
        const print = (label: string) =>
          `printf '%s|%s|%s|%s|%s|%s\\n' '${label}' "$PI_SESSION_ID" "${"${PI_MODEL-unset}"}" "${"${PI_PROVIDER-unset}"}" "${"${PI_REASONING_LEVEL-unset}"}" "${"${PI_SESSION_FILE-unset}"}" >> ${JSON.stringify(output)}`
        writeProjectHooks(projectDir, `hooks:
  - event: session.created
    actions:
      - bash: |
          ${print("created")}
  - event: tool.after.read
    actions:
      - bash: |
          ${print("after")}
`)
        const harness = new FakePiHarness(projectDir)
        harness.modelId = "pi-first"
        harness.provider = "provider-first"
        harness.reasoningLevel = "low"
        harness.sessionFile = "/sessions/pi-first.jsonl"
        harness.register()
        await harness.sessionStart("new")
        await harness.toolCall("read", "model-call")
        harness.modelId = "pi-second"
        harness.provider = "provider-second"
        harness.reasoningLevel = "high"
        harness.sessionFile = "/sessions/pi-second.jsonl"
        await harness.toolResult("read", "model-call")
        const lines = readFileSync(output, "utf8").trim().split("\n")
        const expected = [
          "created|session-1|pi-first|provider-first|low|/sessions/pi-first.jsonl",
          "after|session-1|pi-second|provider-second|high|/sessions/pi-second.jsonl",
        ]
        return JSON.stringify(lines) === JSON.stringify(expected)
          ? { ok: true }
          : { ok: false, detail: JSON.stringify(lines) }
      }),
  },
  {
    name: "late tool results keep the source session's model metadata",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const output = path.join(projectDir, "late-result.txt")
        writeProjectHooks(projectDir, `hooks:
  - event: tool.after.read
    actions:
      - bash: |
          printf '%s|%s|%s\\n' "$PI_SESSION_ID" "$PI_MODEL" "$PI_REASONING_LEVEL" > ${JSON.stringify(output)}
`)
        const harness = new FakePiHarness(projectDir, "old-session")
        harness.modelId = "old-model"
        harness.provider = "old-provider"
        harness.reasoningLevel = "low"
        harness.register()
        await harness.toolCall("read", "late-model-call")
        harness.replaceSession("new-session")
        harness.modelId = "new-model"
        harness.provider = "new-provider"
        harness.reasoningLevel = "high"
        await harness.toolResult("read", "late-model-call")
        const actual = readFileSync(output, "utf8").trim()
        return actual === "old-session|old-model|low"
          ? { ok: true }
          : { ok: false, detail: actual }
      }),
  },
  {
    name: "trusted project hooks load through PI session lifecycle events",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "trusted-created"
  - event: session.idle
    actions:
      - notify: "trusted-idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.sessionStart("new")
        await harness.agentRunEnd()

        const expected = JSON.stringify(["trusted-created", "trusted-idle"])
        return JSON.stringify(harness.notifications) === expected
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "Pi before 0.80.4 stays busy inside its last agent_end but has no agent_settled",
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, "hooks:\n  - { event: session.idle, actions: [{ notify: idle }] }\n")
      for (const version of ["0.74.0", "0.79.3", "0.80.4", "1.11.0"]) {
        const harness = new FakePiHarness(projectDir)
        harness.register(version)
        harness.idle = false
        const end = (stopReason: string) => harness.emit("agent_end", { messages: [{ role: "assistant", stopReason }] })
        await harness.agentStart()
        await end("error")
        harness.pendingMessages = true
        await end("stop")
        if (harness.notifications.length) return { ok: false, detail: `${version}: premature idle` }
        harness.pendingMessages = false
        await end("stop")
        const legacy = version === "0.74.0" || version === "0.79.3"
        if (harness.notifications.length !== (legacy ? 1 : 0)) return { ok: false, detail: `${version}: wrong idle timing` }
        harness.idle = true
        await harness.agentSettled()
        if (harness.notifications.join() !== "idle") return { ok: false, detail: `${version}: expected exactly one idle` }
      }
      return { ok: true }
    }),
  },
  {
    name: "Pi 0.74 shutdown waits for idle work even when the host does not await agent_end",
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: session.idle, actions: [{ bash: "sleep 0.1" }, { notify: idle }] }
  - { event: session.deleted, actions: [{ notify: deleted }] }
`)
      const harness = new FakePiHarness(projectDir)
      harness.register("0.74.0")
      harness.idle = false
      await harness.agentStart()
      const ending = harness.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] })
      harness.idle = true
      await harness.sessionShutdown("quit")
      const atShutdown = harness.notifications.join()
      await ending
      return atShutdown === "idle,deleted" ? { ok: true } : { ok: false, detail: atShutdown }
    }),
  },
  ...(["pi", "omp"] as const).map(host => ({
    name: `${host} overlapping turns consume idle changes once and finish before a switch or shutdown`,
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - event: session.idle
    conditions: [{ matchesAnyPath: first.ts }]
    actions: [{ bash: "sleep 0.1" }, { notify: first }]
  - event: session.idle
    conditions: [{ matchesAnyPath: second.ts }]
    actions: [{ notify: second }]
  - { event: session.deleted, actions: [{ notify: deleted }] }
`)
      const harness = new FakePiHarness(projectDir, "overlap", host)
      harness.register()
      const turn = async (path: string) => {
        await harness.agentStart()
        await harness.toolResult("write", path, { path })
        if (host === "omp") await harness.sessionStop()
      }
      await turn("first.ts")
      const first = harness.agentEnd()
      await turn("second.ts")
      const second = harness.agentEnd()
      await harness.sessionShutdown(host === "pi" ? "new" : "quit")
      const actual = harness.notifications.join()
      await Promise.all([first, second])
      return actual === "first,second,deleted" ? { ok: true } : { ok: false, detail: actual }
    }),
  })),
  {
    name: "session.idle waits for agent_settled when agent_end is not yet idle",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "settled-idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.agentStart()
        harness.idle = false
        await harness.agentEnd()
        const notificationsAtAgentEnd = harness.notifications.length
        harness.idle = true
        await harness.agentSettled()

        return notificationsAtAgentEnd === 0 && harness.notifications.join(",") === "settled-idle"
          ? { ok: true }
          : {
              ok: false,
              detail: `atAgentEnd=${notificationsAtAgentEnd}, notifications=${JSON.stringify(harness.notifications)}`,
            }
      }),
  },
  {
    name: "session.idle deduplicates agent_end and agent_settled and re-arms on agent_start",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.agentStart()
        await harness.agentEnd()
        await harness.agentSettled()
        await harness.agentStart()
        await harness.agentEnd()
        await harness.agentSettled()

        return harness.notifications.join(",") === "idle,idle"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "session.idle suppresses pending messages until the continuation settles",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.agentStart()
        harness.pendingMessages = true
        await harness.agentEnd()
        await harness.agentSettled()
        harness.pendingMessages = false
        await harness.agentStart()
        await harness.agentEnd()

        return harness.notifications.join(",") === "idle"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP session.created fires once for startup and ignores duplicate and reload starts",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "created"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        await harness.sessionStartWithoutReason()
        await harness.sessionStartWithoutReason()
        await harness.sessionStart("reload")
        await harness.sessionStartWithoutReason()

        return harness.notifications.join(",") === "created"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP new session_switch creates once and the following reasonless start deduplicates",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "created"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        await harness.sessionStartWithoutReason()
        harness.replaceSession("session-2")
        await harness.sessionSwitch("new")
        await harness.sessionStartWithoutReason()

        return harness.notifications.join(",") === "created,created"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP resume session_switch and following reasonless start never create",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "created"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        await harness.sessionStartWithoutReason()
        harness.replaceSession("resumed-session")
        await harness.sessionSwitch("resume")
        await harness.sessionStartWithoutReason()

        return harness.notifications.join(",") === "created"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP 18 fork and resume session_switch plus reasonless starts never create",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "created"
`,
        )

        // OMP 18 removed the "handoff" switch reason, so a handoff now shows
        // up as one of new|resume|fork. Non-new switches must stay mapped to
        // "no session.created" for every remaining reason.
        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        await harness.sessionStartWithoutReason()
        harness.replaceSession("forked-session")
        await harness.sessionSwitch("fork")
        await harness.sessionStartWithoutReason()
        harness.replaceSession("resumed-session")
        await harness.sessionSwitch("resume")
        await harness.sessionStartWithoutReason()

        return harness.notifications.join(",") === "created"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  ...(["pi", "omp"] as const).map(host => ({
    name: `${host} session.deleted uses the confirmed shutdown reason and runs once`,
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.deleted
    actions:
      - notify: "deleted"
`,
        )
        const logFile = path.join(projectDir, "lifecycle.ndjson")
        const previousDebug = process.env.PI_YAML_HOOKS_DEBUG
        const previousLogFile = process.env.PI_YAML_HOOKS_LOG_FILE
        process.env.PI_YAML_HOOKS_DEBUG = "1"
        process.env.PI_YAML_HOOKS_LOG_FILE = logFile
        try {
          const harness = new FakePiHarness(projectDir, "session-1", host)
          harness.register()
          await harness.sessionBeforeSwitch("resume")
          assert.deepEqual(harness.notifications, [], "a switch can still be cancelled")
          await harness.sessionShutdown("new")
          await harness.sessionShutdown("new")
          harness.replaceSession("session-2")
          await harness.sessionShutdown("quit")

          const entries = readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as {
              kind?: string
              event?: string
              details?: { reason?: string }
            })
          const reasons = entries
            .filter((entry) => entry.kind === "dispatch_start" && entry.event === "session.deleted")
            .map((entry) => entry.details?.reason)
          const expectedReasons = JSON.stringify(["new", "quit"])
          return harness.notifications.join(",") === "deleted,deleted" &&
              JSON.stringify(reasons) === expectedReasons
            ? { ok: true }
            : {
                ok: false,
                detail: `notifications=${JSON.stringify(harness.notifications)}, reasons=${JSON.stringify(reasons)}`,
              }
        } finally {
          if (previousDebug === undefined) delete process.env.PI_YAML_HOOKS_DEBUG
          else process.env.PI_YAML_HOOKS_DEBUG = previousDebug
          if (previousLogFile === undefined) delete process.env.PI_YAML_HOOKS_LOG_FILE
          else process.env.PI_YAML_HOOKS_LOG_FILE = previousLogFile
        }
      }),
  })),
  {
    name: "OMP cancelled before_switch defers deletion until a successful session_switch",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.deleted
    actions:
      - notify: "deleted"
`,
        )
        const logFile = path.join(projectDir, "cancelled-switch.ndjson")
        const previousDebug = process.env.PI_YAML_HOOKS_DEBUG
        const previousLogFile = process.env.PI_YAML_HOOKS_LOG_FILE
        process.env.PI_YAML_HOOKS_DEBUG = "1"
        process.env.PI_YAML_HOOKS_LOG_FILE = logFile
        try {
          const harness = new FakePiHarness(projectDir, "old-session", "omp")
          harness.register()
          await harness.sessionBeforeSwitch("resume")
          const cancelledDidNotDelete = harness.notifications.length === 0

          harness.replaceSession("resumed-session")
          await harness.sessionSwitch("resume")

          const deletedDispatches = readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as {
              kind?: string
              event?: string
              sessionId?: string
              details?: { reason?: string }
            })
            .filter((entry) => entry.kind === "dispatch_start" && entry.event === "session.deleted")
          const captured = deletedDispatches[0]
          return cancelledDidNotDelete &&
              harness.notifications.join(",") === "deleted" &&
              deletedDispatches.length === 1 &&
              captured?.sessionId === "old-session" &&
              captured.details?.reason === "resume"
            ? { ok: true }
            : {
                ok: false,
                detail:
                  `cancelledDidNotDelete=${cancelledDidNotDelete}, notifications=${JSON.stringify(harness.notifications)}, ` +
                  `deletedDispatches=${JSON.stringify(deletedDispatches)}`,
              }
        } finally {
          if (previousDebug === undefined) delete process.env.PI_YAML_HOOKS_DEBUG
          else process.env.PI_YAML_HOOKS_DEBUG = previousDebug
          if (previousLogFile === undefined) delete process.env.PI_YAML_HOOKS_LOG_FILE
          else process.env.PI_YAML_HOOKS_LOG_FILE = previousLogFile
        }
      }),
  },
  {
    name: "OMP retry agent_end does not dispatch idle while session_stop-armed agent_end does",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()

        await harness.agentStart()
        await harness.agentEnd()
        const retrySuppressed = harness.notifications.length === 0

        await harness.sessionStop()
        const waitsForFollowingAgentEnd = harness.notifications.length === 0
        await harness.agentEnd()
        const genuineStopDispatched = harness.notifications.join(",") === "idle"

        return retrySuppressed && waitsForFollowingAgentEnd && genuineStopDispatched
          ? { ok: true }
          : {
              ok: false,
              detail:
                `retrySuppressed=${retrySuppressed}, waitsForFollowingAgentEnd=${waitsForFollowingAgentEnd}, ` +
                `genuineStopDispatched=${genuineStopDispatched}, notifications=${JSON.stringify(harness.notifications)}`,
            }
      }),
  },
  {
    name: "OMP idle waits for later async session_stop handlers and suppresses continuation or restart",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        let queueContinuation = true
        const sessionStopHandlers = harness.handlers.get("session_stop") ?? []
        sessionStopHandlers.push(async () => {
          await sleep(10)
          if (queueContinuation) harness.pendingMessages = true
        })
        harness.handlers.set("session_stop", sessionStopHandlers)

        await harness.agentStart()
        const stopping = harness.sessionStop()
        await sleep(0)
        const asyncHandlerDidNotRace = harness.notifications.length === 0
        await stopping
        await harness.agentEnd()
        const continuationSuppressed = harness.notifications.length === 0

        queueContinuation = false
        harness.pendingMessages = false
        await harness.agentStart()
        await harness.sessionStop()
        await harness.agentStart()
        await harness.agentEnd()
        const restartedSuppressed = harness.notifications.length === 0

        await harness.sessionStop()
        await harness.agentEnd()
        const laterStopDispatched = harness.notifications.join(",") === "idle"

        return asyncHandlerDidNotRace && continuationSuppressed && restartedSuppressed && laterStopDispatched
          ? { ok: true }
          : {
              ok: false,
              detail:
                `asyncHandlerDidNotRace=${asyncHandlerDidNotRace}, continuationSuppressed=${continuationSuppressed}, ` +
                `restartedSuppressed=${restartedSuppressed}, laterStopDispatched=${laterStopDispatched}, ` +
                `notifications=${JSON.stringify(harness.notifications)}`,
            }
      }),
  },
  {
    name: "OMP 18 blocking session_stop keeps the session running and idles once on the continuation settle",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        // OMP 18 lets a session_stop handler request one continuation turn
        // (continue / decision: "block"), which keeps the session running
        // instead of settling. The armed candidate must survive to the
        // continuation turn and still dispatch session.idle exactly once.
        const sessionStopHandlers = harness.handlers.get("session_stop") ?? []
        sessionStopHandlers.push(async () => ({ continue: true, additionalContext: "carry on" }))
        harness.handlers.set("session_stop", sessionStopHandlers)

        await harness.agentStart()
        await harness.sessionStop()
        const armedOnly = harness.notifications.length === 0
        // The continuation turn settles; its agent_end is the idle candidate.
        await harness.agentEnd()
        const idledOnce = harness.notifications.join(",") === "idle"
        // A second agent_end for the same armed stop must not re-dispatch.
        await harness.agentEnd()
        const deduped = harness.notifications.join(",") === "idle"

        return armedOnly && idledOnce && deduped
          ? { ok: true }
          : {
              ok: false,
              detail:
                `armedOnly=${armedOnly}, idledOnce=${idledOnce}, deduped=${deduped}, ` +
                `notifications=${JSON.stringify(harness.notifications)}`,
            }
      }),
  },
  {
    name: "OMP reports applied AST files on the tool that applied them, including partial Bash resolutions",
    run: () => withIsolatedProject(true, async projectDir => {
      const events = ["file.changed", "tool.after.ast_edit", "tool.after.resolve", "tool.after.bash", "session.idle"]
      writeProjectHooks(projectDir, JSON.stringify({ hooks: events.map(event => ({
        event, actions: [{ bash: `printf '%s\\n' "$(cat)" >> results.ndjson` }],
      })) }))
      const harness = new FakePiHarness(projectDir, "s", "omp")
      harness.register()
      await harness.agentStart()
      const applied = { applied: true, totalReplacements: 2, files: ["a.ts", "b.ts", "a.ts", "", 42, "xd://internal", "bad\0path"] }
      const resolution = { action: "apply", sourceToolName: "ast_edit", sourceResultDetails: applied }
      const command = { tool: "resolve", mode: "execute", exitCode: 1, inner: resolution }
      await harness.toolResult("ast_edit", "preview", { paths: ["*.ts"] }, { ...applied, applied: false })
      await harness.toolResult("resolve", "reject", {}, { ...resolution, action: "discard" })
      await harness.toolResult("resolve", "other", {}, { ...resolution, sourceToolName: "other" })
      await harness.toolResult("ast_edit", "stale", {}, { ...applied, totalReplacements: 0 })
      await harness.toolResult("bash", "help", {}, { toolCommands: [null, { ...command, mode: "help" }] })
      await harness.emit("tool_result", { toolName: "bash", toolCallId: "partial", isError: true,
        input: { command: "touch c.ts; resolve 'apply'" }, details: { toolCommands: [command] } })
      await harness.toolResult("ast_edit", "direct", {}, { ...applied, files: ["d.ts"] })
      await harness.toolResult("resolve", "resolve", {}, { ...resolution, sourceResultDetails: { ...applied, files: ["e.ts"] } })
      await harness.sessionStop()
      await harness.agentEnd()
      const rows = readFileSync(path.join(projectDir, "results.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      assert.deepEqual(rows.map(row => [row.event, row.tool_name, row.files]), [
        ["tool.after.ast_edit", "ast_edit", undefined], ["tool.after.resolve", "resolve", undefined],
        ["tool.after.resolve", "resolve", undefined], ["tool.after.ast_edit", "ast_edit", undefined],
        ["tool.after.bash", "bash", undefined],
        ["file.changed", "bash", ["c.ts", "a.ts", "b.ts"]], ["tool.after.bash", "bash", ["c.ts", "a.ts", "b.ts"]],
        ["file.changed", "ast_edit", ["d.ts"]], ["tool.after.ast_edit", "ast_edit", ["d.ts"]],
        ["file.changed", "resolve", ["e.ts"]], ["tool.after.resolve", "resolve", ["e.ts"]],
        ["session.idle", undefined, ["c.ts", "a.ts", "b.ts", "d.ts", "e.ts"]],
      ])
      assert.deepEqual(rows[5].changes, [{ operation: "create", path: "c.ts" }, { operation: "modify", path: "a.ts" }, { operation: "modify", path: "b.ts" }])
      return { ok: true }
    }),
  },
  ...(["pi", "omp"] as const).map(host => ({
    name: `${host} failed custom mutation tools still emit after-hooks but no inferred changes`,
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: file.changed, actions: [{ notify: changed }] }
  - { event: tool.after.*, actions: [{ notify: after }] }
  - { event: tool.after.*, conditions: [{ matchesAnyPath: "**/*.ts" }], actions: [{ notify: path }] }`)
      const harness = new FakePiHarness(projectDir, "s", host)
      harness.register()
      for (const toolName of ["multiedit", "patch", "apply_patch"]) {
        const input = { patchText: "*** Begin Patch\n*** Add File: src/a.ts\n*** End Patch", edits: [{ path: "src/b.ts" }] }
        await harness.toolCall(toolName, toolName, input)
        await harness.emit("tool_result", { toolName, toolCallId: toolName, input, isError: true })
        await harness.toolResult(toolName, `ok-${toolName}`, input)
      }
      assert.deepEqual(harness.notifications, Array(3).fill(["after", "changed", "after", "path"]).flat())
      return { ok: true }
    }),
  })),
  {
    name: "OMP rejected edits never reach path filters or idle via the pending request",
    run: () => withIsolatedProject(true, async projectDir => {
      const events = ["file.changed", "tool.after.*", "tool.after.edit", "session.idle"]
      writeProjectHooks(projectDir, JSON.stringify({ hooks: events.flatMap(event => [
        { event, actions: [{ bash: `printf '%s\\n' "$(cat)" >> results.ndjson` }] },
        ...["a.ts", "b.ts"].map(file => ({
          event, conditions: [{ matchesAnyPath: file }], actions: [{ notify: file }],
        })),
      ]) }))
      const harness = new FakePiHarness(projectDir, "s", "omp")
      harness.register()
      await harness.agentStart()
      const input = { edits: [{ path: "a.ts" }, { path: "b.ts" }] }
      const rejected = { path: "b.ts", diff: "", rejected: "No match", oldText: "b", newText: "b" }
      for (const toolCallId of ["mixed", "failed"]) {
        await harness.toolCall("edit", toolCallId, input)
        const a = toolCallId === "mixed" ? { path: "a.ts", diff: "+1|new" } : { ...rejected, path: "a.ts" }
        await harness.emit("tool_result", { toolName: "edit", toolCallId, isError: true, input,
          details: { perFileResults: [a, rejected] } })
      }
      await harness.sessionStop()
      await harness.agentEnd()
      const rows = readFileSync(path.join(projectDir, "results.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      const changed = (event: string) => [event, ["a.ts"], [{ operation: "modify", path: "a.ts" }]]
      assert.deepEqual(rows.map(row => [row.event, row.files, row.changes]), [
        ...events.slice(0, 3).map(changed), ["tool.after.*", undefined, []],
        ["tool.after.edit", undefined, []], changed("session.idle"),
      ])
      assert.deepEqual(harness.notifications, Array(4).fill("a.ts"))
      return { ok: true }
    }),
  },
  {
    name: "OMP edit result details drive hashline and apply_patch file.changed paths",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: file.changed
    conditions:
      - matchesAnyPath: "src/hashline.ts"
    actions:
      - notify: "hashline-changed"
  - event: file.changed
    conditions:
      - matchesAnyPath: "src/patched.ts"
    actions:
      - notify: "apply-patch-changed"
`,
        )

        const harness = new FakePiHarness(projectDir, "session-1", "omp")
        harness.register()
        const hashlineInput = { input: "[src/stale.ts#A1B2]\nSWAP 1.=1:\n+updated" }
        await harness.toolCall("edit", "omp-hashline", hashlineInput)
        await harness.toolResult("edit", "omp-hashline", hashlineInput, {
          diff: "",
          path: path.join(projectDir, "src", "hashline.ts"),
          op: "update",
        })

        const applyPatchInput = {
          input: "*** Begin Patch\n*** Update File: src/stale.ts\n@@\n*** End Patch",
        }
        await harness.toolCall("edit", "omp-apply-patch", applyPatchInput)
        await harness.toolResult("edit", "omp-apply-patch", applyPatchInput, {
          diff: "",
          perFileResults: [
            {
              path: path.join(projectDir, "src", "patched.ts"),
              op: "update",
              diff: "",
            },
          ],
        })

        const expected = JSON.stringify(["hashline-changed", "apply-patch-changed"])
        return JSON.stringify(harness.notifications) === expected
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP remembers an unused fork's ancestry before switching to another session",
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: session.deleted, scope: main, actions: [{ notify: main }] }
  - { event: session.deleted, scope: child, actions: [{ notify: child }] }
`)
      const harness = new FakePiHarness(projectDir, "unused-fork", "omp")
      harness.parentSession = "00000000-0000-7000-8000-000000000004"
      harness.register()
      await harness.sessionStart("resume")
      await harness.sessionBeforeSwitch("resume")
      harness.replaceSession("other-session")
      await harness.sessionSwitch("resume")
      const actual = harness.notifications.join()
      return actual === "child" ? { ok: true } : { ok: false, detail: actual }
    }),
  },
  {
    name: "OMP fork with a parent UUID runs only child hooks, even for a late result",
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: tool.before.read, scope: main, actions: [{ notify: main-before }] }
  - { event: tool.before.read, scope: child, actions: [{ notify: child-before }] }
  - { event: tool.after.read, scope: main, actions: [{ notify: main-after }] }
  - { event: tool.after.read, scope: child, actions: [{ notify: child-after }] }
`)
      const harness = new FakePiHarness(projectDir, "omp-fork", "omp")
      harness.parentSession = "00000000-0000-7000-8000-000000000003"
      harness.register()
      await harness.toolCall("read", "fork-read", { path: "test.ts" })
      harness.replaceSession("another-session")
      await harness.sessionSwitch("resume")
      await harness.toolResult("read", "fork-read", { path: "test.ts" })
      const actual = harness.notifications.join(",")
      return actual === "child-before,child-after" ? { ok: true } : { ok: false, detail: actual }
    }),
  },
  {
    name: "late child tool_result keeps source lineage after the manager switches",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: tool.after.read
    scope: child
    actions:
      - notify: "child-matched"
  - event: tool.after.read
    scope: main
    actions:
      - notify: "main-matched"
`,
        )
        const rootSessionFile = path.join(projectDir, "root-session.jsonl")
        writeFileSync(
          rootSessionFile,
          `${JSON.stringify({ type: "session", id: "root-session", timestamp: "", cwd: projectDir })}\n`,
          "utf8",
        )

        const harness = new FakePiHarness(projectDir, "child-session", "omp")
        harness.parentSession = rootSessionFile
        harness.register()
        await harness.toolCall("read", "late-child-read", { path: path.join(projectDir, "src", "file.ts") })

        harness.replaceSession("replacement-session")
        await harness.sessionSwitch("resume")
        await harness.toolResult("read", "late-child-read", { path: path.join(projectDir, "src", "file.ts") })

        return harness.notifications.join(",") === "child-matched"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "legacy Pi tool_result input is preserved unchanged",
    run: async () => {
      const input = { path: "/repo/src/pi.ts", oldText: "before", newText: "after" }
      const mapped = mapToolResultToAfterInput(
        { toolName: "edit", toolCallId: "pi-1", input } as unknown as ToolResultMapperEvent,
        "session-pi",
      )
      return mapped.tool === "edit" &&
          mapped.callID === "pi-1" &&
          mapped.sessionID === "session-pi" &&
          mapped.args === input
        ? { ok: true }
        : { ok: false, detail: JSON.stringify(mapped) }
    },
  },
  {
    name: "OMP single-file edit details authoritatively override hashline payload path",
    run: async () => {
      const mapped = mapToolResultToAfterInput(
        {
          toolName: "edit",
          toolCallId: "omp-hashline-mapper",
          input: { input: "[stale.ts#A1B2]\nSWAP 1.=1:\n+updated" },
          details: { diff: "", path: "/repo/src/actual.ts", op: "update" },
        } as unknown as ToolResultMapperEvent,
        "session-omp",
      )
      const changes = getToolFileChanges(mapped.tool, mapped.args ?? {})
      return changes.length === 1 && changes[0].operation === "modify" && changes[0].path === "/repo/src/actual.ts"
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ mapped, changes }) }
    },
  },
  {
    name: "OMP multi-file apply_patch details preserve successful result operations",
    run: async () => {
      const mapped = mapToolResultToAfterInput(
        {
          toolName: "edit",
          toolCallId: "omp-apply-patch-mapper",
          input: { input: "*** Begin Patch\n*** Update File: stale.ts\n@@\n*** End Patch" },
          details: {
            diff: "",
            perFileResults: [
              { path: "/repo/src/new.ts", op: "create", diff: "" },
              {
                path: "/repo/src/to.ts",
                sourcePath: "/repo/src/from.ts",
                op: "update",
                move: "/repo/src/to.ts",
                diff: "",
              },
              { path: "/repo/src/failed.ts", op: "update", diff: "", isError: true },
            ],
          },
        } as unknown as ToolResultMapperEvent,
        "session-omp",
      )
      const changes = getToolFileChanges(mapped.tool, mapped.args ?? {})
      const summary = changes.map((change) =>
        change.operation === "rename"
          ? `rename:${change.fromPath}->${change.toPath}`
          : `${change.operation}:${change.path}`,
      )
      const expected = ["create:/repo/src/new.ts", "rename:/repo/src/from.ts->/repo/src/to.ts"]
      return JSON.stringify(summary) === JSON.stringify(expected)
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ mapped, summary }) }
    },
  },
  {
    name: "registers the hook diagnostics message renderer",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        return harness.messageRenderers.has("pi-yaml-hooks-diagnostics")
          ? { ok: true }
          : { ok: false, detail: `renderers=${JSON.stringify(Array.from(harness.messageRenderers.keys()))}` }
      }),
  },
  {
    name: "before_agent_start injects concise hook awareness into the system prompt",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        const result = await harness.beforeAgentStart("help me write hooks", "base system prompt")

        return result &&
            typeof result === "object" &&
            "systemPrompt" in result &&
            typeof result.systemPrompt === "string" &&
            result.systemPrompt.includes("Hook-awareness for this session:") &&
            result.systemPrompt.includes("pi-yaml-hooks loaded 1 hooks")
          ? { ok: true }
          : { ok: false, detail: `result=${JSON.stringify(result)}` }
      }),
  },
  {
    name: "before_agent_start injects trusted prompt context and reloads changes",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: user.prompt.submit
    actions:
      - bash: printf 'first context'
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        const first = await harness.beforeAgentStart("expanded prompt", "base system prompt")
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: user.prompt.submit
    actions:
      - bash: printf 'reloaded context'
`,
        )
        const second = await harness.beforeAgentStart("expanded prompt", "base system prompt")
        const firstPrompt = (first as { systemPrompt?: string } | undefined)?.systemPrompt
        const secondPrompt = (second as { systemPrompt?: string } | undefined)?.systemPrompt
        return firstPrompt?.includes("Context from pi-yaml-hooks user.prompt.submit:\nfirst context") === true &&
          secondPrompt?.includes("Context from pi-yaml-hooks user.prompt.submit:\nreloaded context") === true &&
          !secondPrompt.includes("first context")
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ firstPrompt, secondPrompt }) }
      }),
  },
  {
    name: "before_agent_start excludes untrusted prompt hooks",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: user.prompt.submit
    actions:
      - bash: printf 'untrusted context'
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        const result = await harness.beforeAgentStart("sensitive prompt", "base system prompt")
        const systemPrompt = (result as { systemPrompt?: string } | undefined)?.systemPrompt
        return typeof systemPrompt === "string" &&
          !systemPrompt.includes("Context from pi-yaml-hooks user.prompt.submit:") &&
          !systemPrompt.includes("untrusted context")
          ? { ok: true }
          : { ok: false, detail: JSON.stringify(result) }
      }),
  },
  {
    name: "before_agent_start mentions UI degradation in headless mode",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.hasUI = false
        harness.register()
        const result = await harness.beforeAgentStart()

        return result &&
            typeof result === "object" &&
            "systemPrompt" in result &&
            typeof result.systemPrompt === "string" &&
            result.systemPrompt.includes("UI is unavailable in this mode")
          ? { ok: true }
          : { ok: false, detail: `result=${JSON.stringify(result)}` }
      }),
  },
  {
    name: "before_agent_start warns when current hook files are invalid",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify:
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        const result = await harness.beforeAgentStart()

        return result &&
            typeof result === "object" &&
            "systemPrompt" in result &&
            typeof result.systemPrompt === "string" &&
            result.systemPrompt.includes("validation issue") &&
            result.systemPrompt.includes("/hooks-validate")
          ? { ok: true }
          : { ok: false, detail: `result=${JSON.stringify(result)}` }
      }),
  },
  {
    name: "before_agent_start can be disabled by environment variable",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const previous = process.env.PI_YAML_HOOKS_PROMPT_AWARENESS
        process.env.PI_YAML_HOOKS_PROMPT_AWARENESS = "0"
        try {
          writeProjectHooks(
            projectDir,
            `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
          )

          const harness = new FakePiHarness(projectDir)
          harness.register()
          const result = await harness.beforeAgentStart()

          return result === undefined
            ? { ok: true }
            : { ok: false, detail: `result=${JSON.stringify(result)}` }
        } finally {
          if (previous === undefined) delete process.env.PI_YAML_HOOKS_PROMPT_AWARENESS
          else process.env.PI_YAML_HOOKS_PROMPT_AWARENESS = previous
        }
      }),
  },
  {
    name: "untrusted project hooks do not load through the lifecycle harness",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "should-not-run"
  - event: session.idle
    actions:
      - notify: "should-not-run"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.sessionStart("new")
        await harness.agentRunEnd()

        return harness.notifications.length === 0
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "session.created only fires for new/startup, not resume or fork",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.created
    actions:
      - notify: "created"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.sessionStart("new")
        await harness.sessionStart("startup")
        await harness.sessionStart("resume")
        await harness.sessionStart("fork")

        const expected = JSON.stringify(["created", "created"])
        return JSON.stringify(harness.notifications) === expected
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP resumes follow-ups and runs cleanup again after an immediate switch back",
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: session.deleted, actions: [{ notify: deleted }] }
  - { event: tool.before.read, actions: [{ tool: { name: read } }] }
`)
      const harness = new FakePiHarness(projectDir, "one", "omp")
      harness.register()
      for (const id of ["two", "one"]) {
        await harness.sessionBeforeSwitch("resume")
        harness.replaceSession(id)
        await harness.sessionSwitch("resume")
      }
      await harness.toolCall("read", "resumed-read", { path: "test.ts" })
      assert.equal(harness.userMessages.length, 1)
      await harness.sessionShutdown("quit")
      assert.deepEqual(harness.notifications, ["deleted", "deleted", "deleted"])
      return { ok: true }
    }),
  },
  ...(["pi", "omp"] as const).map(host => ({
    name: `${host} scoped cleanup cannot send a follow-up to a closing session`,
    run: () => withIsolatedProject(true, async projectDir => {
      writeProjectHooks(projectDir, `hooks:
  - { event: session.deleted, scope: main, actions: [{ notify: closing }, { tool: { name: read } }] }
`)
      const harness = new FakePiHarness(projectDir, "closing", host)
      harness.register()
      await harness.sessionShutdown("quit")
      assert.deepEqual(harness.notifications, ["closing"])
      assert.deepEqual(harness.userMessages, [])
      return { ok: true }
    }),
  })),
  {
    name: "opt-in user_bash interception blocks destructive commands via pre-bash hooks",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const previous = process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
        process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = "1"
        try {
          writeProjectHooks(
            projectDir,
            `hooks:
  - event: tool.before.bash
    actions:
      - confirm:
          title: "Dangerous command"
          message: "Run user bash command?"
`,
          )

          const harness = new FakePiHarness(projectDir)
          harness.hasUI = false
          harness.register()
          const result = await harness.userBash("rm -rf .")

          return result &&
              typeof result === "object" &&
              "result" in result &&
              typeof result.result === "object" &&
              result.result !== null &&
              "cancelled" in result.result &&
              result.result.cancelled === true &&
              "output" in result.result &&
              typeof result.result.output === "string" &&
              result.result.output.includes("user_bash blocked")
            ? { ok: true }
            : { ok: false, detail: `result=${JSON.stringify(result)}` }
        } finally {
          if (previous === undefined) delete process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
          else process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = previous
        }
      }),
  },
  {
    name: "user_bash interception is disabled by default",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        delete process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: tool.before.bash
    actions:
      - confirm:
          title: "Dangerous command"
          message: "Run user bash command?"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.hasUI = false
        harness.register()
        const result = await harness.userBash("rm -rf .")

        return result === undefined
          ? { ok: true }
          : { ok: false, detail: `result=${JSON.stringify(result)}` }
      }),
  },
  {
    name: "allowed user_bash commands can run repeatedly without stale pre-hook state",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const previous = process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
        process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = "1"
        try {
          writeProjectHooks(
            projectDir,
            `hooks:
  - event: tool.before.bash
    actions:
      - notify: "checking user bash"
`,
          )

          const harness = new FakePiHarness(projectDir)
          harness.register()
          const first = await harness.userBash("echo one")
          const second = await harness.userBash("echo two")

          const hookNotifications = harness.notifications.filter((message) => message === "checking user bash")
          const uiWarning = harness.notifications.some((message) => message.includes("PI_YAML_HOOKS_ENABLE_USER_BASH=1"))
          return first === undefined && second === undefined && hookNotifications.length === 2 && uiWarning
            ? { ok: true }
            : {
                ok: false,
                detail: `first=${JSON.stringify(first)}, second=${JSON.stringify(second)}, notifications=${JSON.stringify(harness.notifications)}`,
              }
        } finally {
          if (previous === undefined) delete process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
          else process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = previous
        }
      }),
  },
  {
    name: "tool actions queue PI follow-up prompts through sendUserMessage",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: tool.after.write
    actions:
      - tool:
          name: grep
          args:
            pattern: TODO
            path: src
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.toolResult("write", "call-1", { path: path.join(projectDir, "src", "file.ts"), content: "ok" })

        if (harness.userMessages.length !== 1) {
          return { ok: false, detail: `userMessages=${JSON.stringify(harness.userMessages)}` }
        }

        const [{ text, options }] = harness.userMessages
        return text.includes("Use the grep tool") && JSON.stringify(options) === JSON.stringify({ deliverAs: "followUp" })
          ? { ok: true }
          : { ok: false, detail: `userMessages=${JSON.stringify(harness.userMessages)}` }
      }),
  },
  {
    name: "delayed async follow-up prompt degrades instead of throwing after session replacement",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: tool.after.write
    async: true
    actions:
      - bash: "sleep 0.05"
      - tool:
          name: grep
          args:
            pattern: TODO
            path: src
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.throwOnStalePiUse = true
        harness.register()
        await harness.toolResult("write", "call-stale-prompt", { path: path.join(projectDir, "src", "file.ts"), content: "ok" })
        harness.replaceSession("session-2")
        await sleep(150)

        return harness.userMessages.length === 0
          ? { ok: true }
          : { ok: false, detail: `userMessages=${JSON.stringify(harness.userMessages)}` }
      }),
  },
  {
    name: "headless confirm denies tool execution by default",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: tool.before.bash
    actions:
      - confirm:
          title: "Approval required"
          message: "Run command?"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.hasUI = false
        harness.register()
        const result = await harness.toolCall("bash", "call-2", { command: "echo hi" })

        return result &&
            typeof result === "object" &&
            "block" in result &&
            result.block === true &&
            "reason" in result &&
            typeof result.reason === "string" &&
            /confirm/i.test(result.reason) &&
            harness.confirms.length === 0
          ? { ok: true }
          : { ok: false, detail: `result=${JSON.stringify(result)}, confirms=${JSON.stringify(harness.confirms)}` }
      }),
  },
  {
    name: "edited hooks reload through PI events and invalid edits keep last known good config",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle-v1"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()

        await harness.agentRunEnd()

        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle-v2"
`,
        )
        await harness.toolResult("edit", "call-3", { path: path.join(projectDir, ".pi", "hook", "hooks.yaml") })
        await harness.agentRunEnd()

        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify:
`,
        )
        await harness.toolResult("edit", "call-4", { path: path.join(projectDir, ".pi", "hook", "hooks.yaml") })
        await harness.agentRunEnd()

        const expected = JSON.stringify(["idle-v1", "idle-v2", "idle-v2"])
        return JSON.stringify(harness.notifications) === expected
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "edited imported hooks reload through PI events and invalid imported edits keep last known good config",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const importedPath = path.join(projectDir, ".pi", "hook", "imports", "session-idle.yaml")
        mkdirSync(path.dirname(importedPath), { recursive: true })
        writeFileSync(
          path.join(projectDir, ".pi", "hook", "hooks.yaml"),
          `imports:
  - ./imports/session-idle.yaml
hooks: []
`,
          "utf8",
        )
        writeFileSync(
          importedPath,
          `hooks:
  - event: session.idle
    actions:
      - notify: "import-v1"
`,
          "utf8",
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()

        await harness.agentRunEnd()

        writeFileSync(
          importedPath,
          `hooks:
  - event: session.idle
    actions:
      - notify: "import-v2"
`,
          "utf8",
        )
        await harness.toolResult("edit", "call-import-1", { path: importedPath })
        await harness.agentRunEnd()

        writeFileSync(
          importedPath,
          `hooks:
  - event: session.idle
    actions:
      - notify:
`,
          "utf8",
        )
        await harness.toolResult("edit", "call-import-2", { path: importedPath })
        await harness.agentRunEnd()

        const expected = JSON.stringify(["import-v1", "import-v2", "import-v2"])
        return JSON.stringify(harness.notifications) === expected
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "hooks-status command reports active hooks and trust state",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-status")

        return harness.customMessages.some((message) => message.customType === "pi-yaml-hooks-diagnostics") &&
            harness.customMessages.some((message) => JSON.stringify(message.content).includes("Project trusted: yes"))
          ? { ok: true }
          : { ok: false, detail: `messages=${JSON.stringify(harness.customMessages)}` }
      }),
  },
  {
    name: "hooks-status does not claim project hooks exist when no project file is present",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-status")

        return harness.customMessages.some((message) => JSON.stringify(message.content).includes(`Project config: ${projectDir}/.pi/hook/hooks.yaml (missing)`)) &&
            harness.customMessages.every((message) => !JSON.stringify(message.content).includes("Project hooks exist but are not active"))
          ? { ok: true }
          : { ok: false, detail: `messages=${JSON.stringify(harness.customMessages)}` }
      }),
  },
  {
    name: "hooks-validate command explains untrusted project hooks",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-validate")

        return harness.customMessages.some((message) => JSON.stringify(message.content).includes("valid but untrusted")) &&
            harness.customMessages.some((message) => JSON.stringify(message.content).includes("/hooks-trust"))
          ? { ok: true }
          : { ok: false, detail: `messages=${JSON.stringify(harness.customMessages)}` }
      }),
  },
  {
    name: "hooks-trust command writes the current project to trusted-projects.json",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-trust")

        const trustedProjects = readTrustedProjectsFile()
        return trustedProjects.includes(realpathSync.native(projectDir))
          ? { ok: true }
          : { ok: false, detail: `trustedProjects=${JSON.stringify(trustedProjects)}` }
      }),
  },
  {
    name: "hooks-trust warns when no project hook file exists",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-trust")

        return harness.notifications.some((message) => message.includes("No project hook file was found")) &&
            readTrustedProjectsFile().length === 0
          ? { ok: true }
          : {
              ok: false,
              detail: `notifications=${JSON.stringify(harness.notifications)}, trusted=${JSON.stringify(readTrustedProjectsFile())}`,
            }
      }),
  },
  {
    name: "hooks-trust refuses to overwrite malformed trusted-projects.json",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )
        const trustFile = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".pi", "agent", "trusted-projects.json")
        mkdirSync(path.dirname(trustFile), { recursive: true })
        writeFileSync(trustFile, "{not-json", "utf8")

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-trust")

        return harness.notifications.some((message) => message.includes("not valid JSON")) &&
            readFileSync(trustFile, "utf8") === "{not-json"
          ? { ok: true }
          : {
              ok: false,
              detail: `notifications=${JSON.stringify(harness.notifications)}, trustFile=${JSON.stringify(readFileSync(trustFile, "utf8"))}`,
            }
      }),
  },
  {
    name: "hooks-trust dedupes an existing symlinked trust anchor",
    run: async () =>
      await withIsolatedProject(false, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify: "idle"
`,
        )
        const symlinkDir = `${projectDir}-alias`
        symlinkSync(projectDir, symlinkDir)
        const trustFile = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".pi", "agent", "trusted-projects.json")
        mkdirSync(path.dirname(trustFile), { recursive: true })
        writeFileSync(trustFile, JSON.stringify([symlinkDir], null, 2) + "\n", "utf8")

        try {
          const harness = new FakePiHarness(projectDir)
          harness.register()
          await harness.command("hooks-trust")

          const trustedProjects = readTrustedProjectsFile()
          return trustedProjects.length === 1 && trustedProjects[0] === symlinkDir
            ? { ok: true }
            : { ok: false, detail: `trustedProjects=${JSON.stringify(trustedProjects)}` }
        } finally {
          rmSync(symlinkDir, { force: true, recursive: true })
        }
      }),
  },
  {
    name: "hooks-reload command triggers PI extension reload",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-reload")

        return harness.reloads === 1
          ? { ok: true }
          : { ok: false, detail: `reloads=${harness.reloads}` }
      }),
  },
  {
    name: "hooks-tail-log command shows the tail command",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.command("hooks-tail-log")

        return harness.notifications.some((message) => message.includes("tail -F"))
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "hook load validation errors emit a structured diagnostics message",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - event: session.idle
    actions:
      - notify:
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.agentRunEnd()

        return harness.customMessages.some((message) => message.customType === "pi-yaml-hooks-diagnostics") &&
            harness.customMessages.some((message) => JSON.stringify(message.content).includes("validation issue"))
          ? { ok: true }
          : { ok: false, detail: `messages=${JSON.stringify(harness.customMessages)}` }
      }),
  },
  {
    name: "registers guarded /hooks autocomplete when the UI capability exists",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        writeProjectHooks(
          projectDir,
          `hooks:
  - id: audit-write
    event: tool.after.write
    actions:
      - notify: ok
`,
        )

        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.sessionStart("new")

        const factory = harness.autocompleteProviders[0]
        if (!factory) {
          return { ok: false, detail: "autocomplete provider was not registered" }
        }

        const provider = factory(createNoopAutocompleteProvider())
        const commandSuggestions = await provider.getSuggestions(["/hooks-st"], 0, "/hooks-st".length, {
          signal: new AbortController().signal,
        })
        const argumentSuggestions = await provider.getSuggestions(["/hooks-status audit"], 0, "/hooks-status audit".length, {
          signal: new AbortController().signal,
        })
        const eventSuggestions = await provider.getSuggestions(["/hooks-validate tool.after"], 0, "/hooks-validate tool.after".length, {
          signal: new AbortController().signal,
        })
        const logSuggestions = await provider.getSuggestions(["/hooks-tail-log --"], 0, "/hooks-tail-log --".length, {
          signal: new AbortController().signal,
        })

        const commandValues = commandSuggestions?.items.map((item) => item.value) ?? []
        const commandLabels = commandSuggestions?.items.map((item) => item.label) ?? []
        const argumentValues = argumentSuggestions?.items.map((item) => item.value) ?? []
        const eventValues = eventSuggestions?.items.map((item) => item.value) ?? []
        const logValues = logSuggestions?.items.map((item) => item.value) ?? []
        const ok =
          commandValues.includes("hooks-status") &&
          commandLabels.includes("/hooks-status") &&
          argumentValues.includes("audit-write") &&
          eventValues.includes("tool.after.write") &&
          logValues.includes("--follow")

        return ok
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ commandValues, commandLabels, argumentValues, eventValues, logValues }) }
      }),
  },
  {
    name: "applies /hooks command autocomplete with a single leading slash",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.register()
        await harness.sessionStart("new")

        const factory = harness.autocompleteProviders[0]
        if (!factory) {
          return { ok: false, detail: "autocomplete provider was not registered" }
        }

        const provider = factory(createSlashCommandAutocompleteProvider())
        const input = "/hooks-st"
        const suggestions = await provider.getSuggestions([input], 0, input.length, {
          signal: new AbortController().signal,
        })
        const hooksStatus = suggestions?.items.find((item) => item.label === "/hooks-status")
        if (!hooksStatus) {
          return { ok: false, detail: `suggestions=${JSON.stringify(suggestions)}` }
        }

        const applied = provider.applyCompletion([input], 0, input.length, hooksStatus, suggestions?.prefix ?? input)
        const ok = applied.lines[0] === "/hooks-status " && applied.cursorLine === 0 && applied.cursorCol === "/hooks-status ".length
        return ok ? { ok: true } : { ok: false, detail: JSON.stringify(applied) }
      }),
  },
  {
    name: "skips /hooks autocomplete registration when addAutocompleteProvider is absent",
    run: async () =>
      await withIsolatedProject(true, async (projectDir) => {
        const harness = new FakePiHarness(projectDir)
        harness.exposeAutocomplete = false
        harness.register()
        await harness.sessionStart("new")
        return harness.autocompleteProviders.length === 0
          ? { ok: true }
          : { ok: false, detail: `providers=${harness.autocompleteProviders.length}` }
      }),
  },
  {
    name: "LRU touch promotes existing key to most recent insertion order",
    run: async () => {
      const map = new Map<string, number>()
      map.set("a", 1)
      map.set("b", 2)
      map.set("c", 3)
      adapterTesting.touchLruEntry(map, "a")
      const order = Array.from(map.keys())
      // After promotion, 'a' is most recent (last); 'b' is now oldest.
      return order.join(",") === "b,c,a"
        ? { ok: true }
        : { ok: false, detail: `order=${order.join(",")}` }
    },
  },
  {
    name: "LRU eviction drops oldest entries beyond cap and mirrors a companion map",
    run: async () => {
      const runtimes = new Map<string, string>()
      const ctxs = new Map<string, string>()
      for (let i = 0; i < 10; i += 1) {
        runtimes.set(`/cwd-${i}`, `runtime-${i}`)
        ctxs.set(`/cwd-${i}`, `ctx-${i}`)
      }
      const evicted = adapterTesting.evictLruEntries(runtimes, 8, ctxs)
      // First two cwds (oldest) should have been evicted from both maps.
      const sizesOk = runtimes.size === 8 && ctxs.size === 8
      const evictedOk = evicted.length === 2 && evicted[0] === "/cwd-0" && evicted[1] === "/cwd-1"
      const companionDropped = !ctxs.has("/cwd-0") && !ctxs.has("/cwd-1")
      const newest = Array.from(runtimes.keys()).pop()
      return sizesOk && evictedOk && companionDropped && newest === "/cwd-9"
        ? { ok: true }
        : { ok: false, detail: `runtimes=${runtimes.size} ctxs=${ctxs.size} evicted=${evicted.join(",")} newest=${newest}` }
    },
  },
  {
    name: "LRU touch is a no-op when the key is missing",
    run: async () => {
      const map = new Map<string, number>([["a", 1], ["b", 2]])
      adapterTesting.touchLruEntry(map, "missing")
      const order = Array.from(map.keys()).join(",")
      return order === "a,b" ? { ok: true } : { ok: false, detail: order }
    },
  },
  {
    // P2-9: regression — pin known SDK-emitted stale-context messages so the
    // brittle isStaleSessionBoundError regex does not silently drift if the
    // SDK rewrites the wording. Update this list when widening the peer
    // range (`npm run compat:sdk-matrix:future`) reveals new shapes.
    name: "isStaleSessionBoundError matches known SDK error messages",
    run: async () => {
      const knownStaleMessages = [
        // Verbatim from @earendil-works/pi-coding-agent ExtensionRuntime
        // invalidate() default at 0.74.0 (dist/core/extensions/runner.js).
        "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
        // Shorter shapes that have appeared historically in the SDK / fakes.
        "stale session-bound ExtensionAPI after replacement",
        "stale session-bound ExtensionContext after replacement",
        "extension runtime invalidated",
        "replaced session: ctx is stale",
      ]
      const knownNonStaleMessages = [
        "ENOENT: no such file or directory",
        "RangeError: Maximum call stack size exceeded",
        "TypeError: Cannot read properties of undefined",
      ]
      const failures: string[] = []
      for (const message of knownStaleMessages) {
        if (!adapterTesting.isStaleSessionBoundError(new Error(message))) {
          failures.push(`stale-positive miss: ${message.slice(0, 60)}…`)
        }
      }
      for (const message of knownNonStaleMessages) {
        if (adapterTesting.isStaleSessionBoundError(new Error(message))) {
          failures.push(`stale-negative match: ${message}`)
        }
      }
      return failures.length === 0
        ? { ok: true }
        : { ok: false, detail: failures.join("; ") }
    },
  },
  {
    name: "applyToolArgsRevision mutates Pi event.input in place",
    run: async () => {
      const event = { toolName: "write", toolCallId: "t1", input: { path: "/a", content: "x" } }
      const executionArgs = event.input
      const result = applyToolArgsRevision(event as never, { content: "rewritten" }, "pi", {
        toolArgsRewrite: true,
        asideDelivery: false,
      })
      const input = event.input as Record<string, unknown>
      const ok = result === undefined && input === executionArgs && executionArgs.content === "rewritten" && input.path === "/a"
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify({ result, input }) }
    },
  },
  {
    name: "applyToolArgsRevision returns the OMP tool_call input revision",
    run: async () => {
      const event = { toolName: "write", toolCallId: "t2", input: { path: "/a", content: "x" } }
      const result = applyToolArgsRevision(event as never, { content: "rewritten" }, "omp", {
        toolArgsRewrite: true,
        asideDelivery: true,
      })
      const revised = (result as { input?: Record<string, unknown> } | undefined)?.input
      const ok =
        revised?.content === "rewritten" &&
        (event.input as Record<string, unknown>).content === "x"
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify({ result, input: event.input }) }
    },
  },
  {
    name: "applyToolArgsRevision degrades to a logged no-op without the capability",
    run: async () => {
      const warnings: string[] = []
      const event = { toolName: "write", toolCallId: "t3", input: { path: "/a", content: "x" } }
      const result = applyToolArgsRevision(
        event as never,
        { content: "rewritten" },
        "pi",
        { toolArgsRewrite: false, asideDelivery: false },
        (message) => warnings.push(message),
      )
      const ok =
        result === undefined &&
        (event.input as Record<string, unknown>).content === "x" &&
        warnings.length === 1 &&
        warnings[0].includes("no tool-argument rewriting")
      return ok ? { ok: true } : { ok: false, detail: JSON.stringify({ result, warnings }) }
    },
  },
  {
    name: "applyToolArgsRevision ignores an empty revision without warning",
    run: async () => {
      const warnings: string[] = []
      const event = { toolName: "write", toolCallId: "t4", input: { content: "x" } }
      const result = applyToolArgsRevision(
        event as never,
        {},
        "pi",
        { toolArgsRewrite: false, asideDelivery: false },
        (message) => warnings.push(message),
      )
      return result === undefined && warnings.length === 0
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ result, warnings }) }
    },
  },
  {
    name: "host capabilities resolve the installed ESM SDK packages",
    run: async () => {
      for (const [kind, scope] of [["pi", "@earendil-works"], ["omp", "@oh-my-pi"]] as const) {
        const manifestPath = path.resolve(currentDir, `../../node_modules/${scope}/pi-coding-agent/package.json`)
        const expected = JSON.parse(readFileSync(manifestPath, "utf8")).version as string
        const actual = resolveHostSdkVersion(kind)
        if (actual !== expected) return { ok: false, detail: `${kind}: expected ${expected}, got ${actual}` }
        if (JSON.stringify(detectHostCapabilities(kind)) !== JSON.stringify(detectHostCapabilities(kind, expected))) {
          return { ok: false, detail: `${kind}: automatic capabilities differ from the installed version` }
        }
      }
      return { ok: true }
    },
  },
  {
    name: "host capabilities and prompt delivery follow the verified SDK versions",
    run: async () => {
      const checks: Array<[string, boolean]> = [
        ["pi 0.79.3 argsRewrite", detectHostCapabilities("pi", "0.79.3").toolArgsRewrite === false],
        ["pi 0.80.10 argsRewrite", detectHostCapabilities("pi", "0.80.10").toolArgsRewrite === false],
        ["pi 0.84.1 argsRewrite", detectHostCapabilities("pi", "0.84.1").toolArgsRewrite === true],
        ["pi 0.86.1 argsRewrite", detectHostCapabilities("pi", "0.86.1").toolArgsRewrite === true],
        ["pi never aside", detectHostCapabilities("pi", "0.86.1").asideDelivery === false],
        ["omp 17.2.12 argsRewrite", detectHostCapabilities("omp", "17.2.12").toolArgsRewrite === false],
        ["omp 18.2.6 argsRewrite", detectHostCapabilities("omp", "18.2.6").toolArgsRewrite === true],
        ["omp 18.2.6 aside", detectHostCapabilities("omp", "18.2.6").asideDelivery === true],
        [
          "omp aside delivery",
          resolvePromptDelivery("omp", { toolArgsRewrite: true, asideDelivery: true }) === "aside",
        ],
        [
          "omp pre-18 followUp",
          resolvePromptDelivery("omp", { toolArgsRewrite: false, asideDelivery: false }) === "followUp",
        ],
        [
          "pi followUp",
          resolvePromptDelivery("pi", { toolArgsRewrite: true, asideDelivery: true }) === "followUp",
        ],
      ]
      const failed = checks.filter(([, ok]) => !ok).map(([name]) => name)
      return failed.length === 0 ? { ok: true } : { ok: false, detail: failed.join("; ") }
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
  /adapter\.test\.(ts|js)$/.test(process.argv[1])

if (invokedDirectly) {
  main().then((code) => process.exit(code))
}
