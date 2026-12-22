import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { getActiveHookPolicy, setActiveHookPolicy } from "../core/load-hooks.js"
import { __resetTrustListCacheForTests } from "../core/config-paths.js"
import {
  __resetHookHostProfileForTests,
  getConfiguredHookHostProfile,
} from "../core/host-profile.js"
import { getPiHooksLogFilePath, resetPiHooksLoggerForTests } from "../core/logger.js"
import piHooksExtension from "../index.js"
import { resetHookAutocompleteForTests } from "../pi/autocomplete.js"
import { _resetUserBashWarningForTests } from "../pi/user-bash.js"
import { ompHookPolicy, piHookPolicy } from "../pi/unsupported.js"
import ompHooksExtension from "./index.js"

interface Case {
  readonly name: string
  readonly run: () => Promise<{ ok: boolean; detail?: string }>
}

type OmpHandler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown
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
}
type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider

const evidence = {
  profilePaths: new Set<string>(),
  trust: [] as string[],
  traces: [] as string[],
}

class FakeOmpHarness {
  readonly notifications: string[] = []
  readonly confirms: Array<{ title: string; message: string }> = []
  readonly statusUpdates: Array<{ hookId: string; text?: string }> = []
  readonly userMessages: Array<{ text: string; options?: unknown }> = []
  readonly customMessages: Array<{ customType: string; content: unknown; display: boolean; details?: unknown }> = []
  readonly handlers = new Map<string, OmpHandler[]>()
  readonly commands = new Map<string, CommandHandler>()
  readonly messageRenderers = new Map<string, unknown>()
  readonly autocompleteProviders: AutocompleteProviderFactory[] = []
  sessionId = "session-1"
  agent?: { kind: "main" | "sub"; depth: number }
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
  private sessionGeneration = 0

  constructor(
    readonly projectDir: string,
    readonly agentDir: string,
  ) {}

  createApi(getAgentDir: () => unknown = () => this.agentDir): Record<string, unknown> {
    const apiGeneration = this.sessionGeneration
    return {
      pi: { getAgentDir },
      on: (event: string, handler: OmpHandler) => {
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
        if (apiGeneration !== this.sessionGeneration) throw new Error("stale OMP ExtensionAPI")
        this.userMessages.push({ text, options })
      },
      sendMessage: (message: { customType: string; content: unknown; display: boolean; details?: unknown }) => {
        this.customMessages.push(message)
      },
      getThinkingLevel: () => this.reasoningLevel,
    }
  }

  register(getAgentDir?: () => unknown): void {
    ompHooksExtension(this.createApi(getAgentDir ?? (() => this.agentDir)))
  }

  createContext(): unknown {
    const contextGeneration = this.sessionGeneration
    const assertFresh = () => {
      if (contextGeneration !== this.sessionGeneration) throw new Error("stale OMP ExtensionContext")
    }
    return {
      cwd: this.projectDir,
      agent: this.agent,
      hasUI: this.hasUI,
      ui: this.hasUI
        ? {
            notify: (text: string) => {
              assertFresh()
              this.notifications.push(text)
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
          return { id: this.sessionId }
        },
        getSessionFile: () => {
          assertFresh()
          return this.sessionFile
        },
      },
      model: this.modelId && this.provider ? { id: this.modelId, provider: this.provider } : undefined,
      isIdle: () => this.idle,
      hasPendingMessages: () => this.pendingMessages,
      reload: async () => {
        this.reloads += 1
      },
    } as never
  }

  replaceSession(sessionId: string): void {
    this.sessionId = sessionId
    this.sessionGeneration += 1
  }

  async emit(eventName: string, event: unknown = {}): Promise<unknown> {
    const handlers = this.handlers.get(eventName)
    if (!handlers || handlers.length === 0) throw new Error(`${eventName} handler was not registered`)
    let result: unknown
    for (const handler of handlers) {
      const next = await handler(event, this.createContext())
      if (next !== undefined) result = next
    }
    return result
  }

  async sessionStart(reason?: "new" | "startup" | "resume" | "fork"): Promise<void> {
    await this.emit("session_start", reason ? { type: "session_start", reason } : { type: "session_start" })
  }

  async sessionBeforeSwitch(reason?: "new" | "resume"): Promise<void> {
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

  async agentStart(): Promise<void> {
    await this.emit("agent_start", { type: "agent_start" })
  }

  async agentEnd(): Promise<void> {
    await this.emit("agent_end", { type: "agent_end", messages: [] })
  }

  async beforeAgentStart(
    prompt = "inspect OMP hooks",
    systemPrompt: string[] = ["base system prompt"],
  ): Promise<unknown> {
    return await this.emit("before_agent_start", {
      type: "before_agent_start",
      prompt,
      systemPrompt,
    })
  }

  async toolCall(toolName: string, toolCallId: string, input: Record<string, unknown> = {}): Promise<unknown> {
    return await this.emit("tool_call", { toolName, toolCallId, input })
  }

  async toolResult(toolName: string, toolCallId: string, input: Record<string, unknown> = {}): Promise<void> {
    await this.emit("tool_result", { toolName, toolCallId, input })
  }

  async userBash(command: string): Promise<unknown> {
    return await this.emit("user_bash", {
      type: "user_bash",
      command,
      excludeFromContext: false,
      cwd: this.projectDir,
    })
  }

  async command(name: string, args = ""): Promise<void> {
    const handler = this.commands.get(name)
    if (!handler) throw new Error(`${name} command was not registered`)
    await handler(args, this.createContext())
  }
}

interface Sandbox {
  readonly projectDir: string
  readonly homeDir: string
  readonly defaultAgentDir: string
  readonly namedAgentDir: string
}

async function withSandbox<T>(run: (sandbox: Sandbox) => Promise<T>): Promise<T> {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "pi-yaml-hooks-omp-project-"))
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "pi-yaml-hooks-omp-home-"))
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_YAML_HOOKS_TRUST_PROJECT: process.env.PI_YAML_HOOKS_TRUST_PROJECT,
    PI_YAML_HOOKS_ENABLE_USER_BASH: process.env.PI_YAML_HOOKS_ENABLE_USER_BASH,
    PI_YAML_HOOKS_DEBUG: process.env.PI_YAML_HOOKS_DEBUG,
    PI_YAML_HOOKS_LOG_FILE: process.env.PI_YAML_HOOKS_LOG_FILE,
  }
  const previousWarn = console.warn
  const previousError = console.error
  const previousInfo = console.info
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  delete process.env.PI_YAML_HOOKS_TRUST_PROJECT
  delete process.env.PI_YAML_HOOKS_ENABLE_USER_BASH
  delete process.env.PI_YAML_HOOKS_DEBUG
  delete process.env.PI_YAML_HOOKS_LOG_FILE
  console.warn = () => {}
  console.error = () => {}
  console.info = () => {}
  resetState()

  try {
    return await run({
      projectDir,
      homeDir,
      defaultAgentDir: path.join(homeDir, ".omp", "agent"),
      namedAgentDir: path.join(homeDir, ".omp", "profiles", "work", "agent"),
    })
  } finally {
    resetState()
    console.warn = previousWarn
    console.error = previousError
    console.info = previousInfo
    restoreEnv("HOME", previous.HOME)
    restoreEnv("USERPROFILE", previous.USERPROFILE)
    restoreEnv("PI_YAML_HOOKS_TRUST_PROJECT", previous.PI_YAML_HOOKS_TRUST_PROJECT)
    restoreEnv("PI_YAML_HOOKS_ENABLE_USER_BASH", previous.PI_YAML_HOOKS_ENABLE_USER_BASH)
    restoreEnv("PI_YAML_HOOKS_DEBUG", previous.PI_YAML_HOOKS_DEBUG)
    restoreEnv("PI_YAML_HOOKS_LOG_FILE", previous.PI_YAML_HOOKS_LOG_FILE)
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(homeDir, { recursive: true, force: true })
  }
}

function resetState(): void {
  resetPiHooksLoggerForTests()
  resetHookAutocompleteForTests()
  _resetUserBashWarningForTests()
  __resetTrustListCacheForTests()
  __resetHookHostProfileForTests()
  setActiveHookPolicy(piHookPolicy)
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function writeHooks(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, "utf8")
}

function writeOmpProjectHooks(projectDir: string, content: string): string {
  const filePath = path.join(projectDir, ".omp", "hook", "hooks.yaml")
  writeHooks(filePath, content)
  return filePath
}

function writePiFallbackHooks(projectDir: string, content: string): string {
  const filePath = path.join(projectDir, ".pi", "hook", "hooks.yaml")
  writeHooks(filePath, content)
  return filePath
}

function writeTrust(agentDir: string, projectDir: string): string {
  const trustFile = path.join(agentDir, "trusted-projects.json")
  mkdirSync(path.dirname(trustFile), { recursive: true })
  writeFileSync(trustFile, `${JSON.stringify([realpathSync.native(projectDir)], null, 2)}\n`, "utf8")
  return trustFile
}

function allMessages(harness: FakeOmpHarness): string {
  return harness.customMessages.map((message) => String(message.content)).join("\n")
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

const cases: Case[] = [
  {
    name: "the running OMP version controls argument rewriting and follow-up delivery even with a different SDK on disk",
    run: async () => {
      for (const [version, supportsRevision] of [["17.2.12", false], ["19.8.8", true]] as const) {
        const result = await withSandbox(async ({ projectDir, defaultAgentDir }) => {
          writeOmpProjectHooks(projectDir, `hooks:
  - event: tool.before.write
    action: modify
    actions:
      - bash: echo '{"tool_args":{"path":"target.ts"}}'
  - event: tool.after.read
    actions:
      - tool: { name: read, args: { path: target.ts } }
`)
          writeTrust(defaultAgentDir, projectDir)
          const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
          ompHooksExtension({ ...harness.createApi(), pi: { getAgentDir: () => defaultAgentDir, VERSION: version } })
          await harness.sessionStart()
          const revision = await harness.toolCall("write", "write-1", { path: "original.ts", content: "keep" })
          await harness.toolResult("read", "read-1", { path: "target.ts" })
          const expected = supportsRevision ? { input: { path: "target.ts", content: "keep" } } : undefined
          const options = harness.userMessages[0]?.options
          return JSON.stringify(revision) === JSON.stringify(expected) &&
            JSON.stringify(options) === JSON.stringify({ deliverAs: supportsRevision ? "aside" : "followUp" })
            ? { ok: true }
            : { ok: false, detail: JSON.stringify({ version, revision, options }) }
        })
        if (!result.ok) return result
      }
      return { ok: true }
    },
  },
  ...["branch", "fork"].map(reason => ({
    name: `OMP ${reason} cleans up the original session before child shutdown`,
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - event: session.deleted
    actions:
      - bash: echo "$PI_SESSION_ID|$PI_MODEL|$PI_SESSION_FILE" >> cleanup
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.modelId = "first"
      harness.provider = "provider"
      harness.sessionFile = "/sessions/parent.jsonl"
      harness.register()
      await harness.sessionStart()
      await harness.emit("session_before_branch", { reason, entryId: "entry" })
      harness.replaceSession("child")
      harness.modelId = "second"
      harness.sessionFile = "/sessions/child.jsonl"
      await harness.emit("session_branch", { reason, previousSessionFile: "/sessions/parent.jsonl" })
      const cleanup = () => readFileSync(path.join(projectDir, "cleanup"), "utf8").trim()
      const parent = "session-1|first|/sessions/parent.jsonl"
      if (cleanup() !== parent) return { ok: false, detail: cleanup() }
      await harness.sessionShutdown("quit")
      return cleanup() === parent + "\nchild|second|/sessions/child.jsonl"
        ? { ok: true } : { ok: false, detail: cleanup() }
    }),
  })),
  {
    name: "OMP bash hooks keep old metadata through a session switch",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        const output = path.join(projectDir, "session-metadata.txt")
        const print = (label: string) =>
          `printf '%s|%s|%s|%s|%s|%s\\n' '${label}' "$PI_SESSION_ID" "${"${PI_MODEL-unset}"}" "${"${PI_PROVIDER-unset}"}" "${"${PI_REASONING_LEVEL-unset}"}" "${"${PI_SESSION_FILE-unset}"}" >> ${JSON.stringify(output)}`
        writeOmpProjectHooks(projectDir, `hooks:
  - event: session.created
    actions:
      - bash: |
          ${print("created")}
  - event: session.deleted
    actions:
      - bash: |
          ${print("deleted")}
`)
        writeTrust(defaultAgentDir, projectDir)
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.modelId = "omp-first"
        harness.provider = "provider-first"
        harness.reasoningLevel = "low"
        harness.sessionFile = "/sessions/omp-first.jsonl"
        harness.register()
        await harness.sessionStart()
        await harness.sessionBeforeSwitch("new")
        harness.replaceSession("session-2")
        harness.modelId = undefined
        harness.provider = undefined
        harness.reasoningLevel = undefined
        harness.sessionFile = undefined
        await harness.sessionSwitch("new")
        const lines = readFileSync(output, "utf8").trim().split("\n")
        const expected = [
          "created|session-1|omp-first|provider-first|low|/sessions/omp-first.jsonl",
          "deleted|session-1|omp-first|provider-first|low|/sessions/omp-first.jsonl",
          "created|session-2|unset|unset|unset|unset",
        ]
        return JSON.stringify(lines) === JSON.stringify(expected)
          ? { ok: true }
          : { ok: false, detail: JSON.stringify(lines) }
      }),
  },
  {
    name: "default OMP factory configures its agent root before logger and registration",
    run: async () =>
      await withSandbox(async ({ projectDir, homeDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_DEBUG = "1"
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        const agentDirExistedBeforeRegistration = existsSync(defaultAgentDir)
        harness.register()
        const profile = getConfiguredHookHostProfile()
        const logPath = getPiHooksLogFilePath()
        const expectedAgentDir = path.join(realpathSync.native(homeDir), ".omp", "agent")
        const expectedLog = path.join(expectedAgentDir, "logs", "pi-yaml-hooks.ndjson")
        const piLog = path.join(realpathSync.native(homeDir), ".pi", "agent", "logs", "pi-yaml-hooks.ndjson")
        evidence.profilePaths.add(expectedAgentDir)
        return !agentDirExistedBeforeRegistration &&
            profile?.kind === "omp" &&
            profile.agentDir === expectedAgentDir &&
            getActiveHookPolicy() === ompHookPolicy &&
            logPath === expectedLog &&
            existsSync(expectedLog) &&
            !existsSync(piLog) &&
            harness.commands.has("hooks-status") &&
            harness.messageRenderers.has("pi-yaml-hooks-diagnostics")
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ profile, logPath, expectedLog, piLog }) }
      }),
  },
  {
    name: "named OMP profile drives commands, prompt, autocomplete, and user_bash paths",
    run: async () =>
      await withSandbox(async ({ projectDir, namedAgentDir }) => {
        process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = "1"
        const globalPath = path.join(namedAgentDir, "hook", "hooks.yaml")
        const projectPath = writeOmpProjectHooks(
          projectDir,
          `hooks:\n  - id: profile-created\n    event: session.created\n    actions:\n      - notify: "profile-created"\n  - id: profile-bash\n    event: tool.before.bash\n    actions:\n      - notify: "profile-bash"\n`,
        )
        writeHooks(globalPath, "hooks: []\n")
        const trustPath = writeTrust(namedAgentDir, projectDir)
        const harness = new FakeOmpHarness(projectDir, namedAgentDir)
        harness.register()
        await harness.sessionStart()
        const bashResult = await harness.userBash("echo omp")
        await harness.command("hooks-status")
        const promptResult = await harness.beforeAgentStart()
        const promptBlocks = (promptResult as { systemPrompt?: string[] } | undefined)?.systemPrompt ?? []
        const prompt = promptBlocks.join("\n")
        const factory = harness.autocompleteProviders[0]
        const suggestions = factory
          ? await factory(createNoopAutocompleteProvider()).getSuggestions(["/hooks-status "], 0, 14, {
              signal: new AbortController().signal,
              force: true,
            })
          : null
        const suggestionText = JSON.stringify(suggestions)
        const messages = allMessages(harness)
        const expectedLog = path.join(namedAgentDir, "logs", "pi-yaml-hooks.ndjson")
        evidence.profilePaths.add(namedAgentDir)
        evidence.trust.push(`named:${trustPath}`)
        const ok =
          bashResult === undefined &&
          harness.notifications.includes("profile-created") &&
          harness.notifications.includes("profile-bash") &&
          messages.includes(globalPath) &&
          messages.includes(projectPath) &&
          messages.includes(trustPath) &&
          messages.includes(expectedLog) &&
          prompt.includes(globalPath) &&
          prompt.includes(projectPath) &&
          prompt.includes(trustPath) &&
          suggestionText.includes(globalPath) &&
          suggestionText.includes(projectPath)
        return ok
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ notifications: harness.notifications, messages, prompt, suggestions }) }
      }),
  },
  {
    name: "OMP appends prompt context without mutating host system prompts",
    run: async () =>
      await withSandbox(async ({ projectDir, namedAgentDir }) => {
        const projectPath = writeOmpProjectHooks(
          projectDir,
          `hooks:
  - event: user.prompt.submit
    actions:
      - bash: printf 'OMP prompt context'
`,
        )
        writeTrust(namedAgentDir, projectDir)
        const harness = new FakeOmpHarness(projectDir, namedAgentDir)
        harness.register()
        const hostPrompt = ["base system prompt", "project instructions"]
        const original = [...hostPrompt]
        const result = await harness.beforeAgentStart("expanded OMP prompt", hostPrompt)
        const systemPrompt = (result as { systemPrompt?: string[] } | undefined)?.systemPrompt
        return Array.isArray(systemPrompt) &&
          systemPrompt !== hostPrompt &&
          JSON.stringify(hostPrompt) === JSON.stringify(original) &&
          systemPrompt.includes("Context from pi-yaml-hooks user.prompt.submit:\nOMP prompt context") &&
          systemPrompt.join("\n").includes(projectPath)
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ hostPrompt, systemPrompt }) }
      }),
  },
  {
    name: "missing pi.pi.getAgentDir capability fails before registration",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        const missingPi = harness.createApi()
        delete missingPi.pi
        const missingMethod = harness.createApi()
        missingMethod.pi = {}
        const errors: string[] = []
        for (const input of [missingPi, missingMethod, null]) {
          try {
            ompHooksExtension(input)
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error))
          }
        }
        return errors.length === 3 && errors.every((message) => message.includes("pi.pi.getAgentDir")) &&
            getConfiguredHookHostProfile() === undefined
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ errors, profile: getConfiguredHookHostProfile() }) }
      }),
  },
  {
    name: "invalid or throwing getAgentDir fails clearly before registration",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        const nonStringOrBlankResults: unknown[] = [undefined, null, 42, "", "   "]
        const relativeResults: unknown[] = [".", "relative/agent"]
        const invalidHarnesses: FakeOmpHarness[] = []
        const errors: string[] = []
        for (const result of [...nonStringOrBlankResults, ...relativeResults]) {
          const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
          invalidHarnesses.push(harness)
          try {
            harness.register(() => result)
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error))
          }
        }
        const throwingHarness = new FakeOmpHarness(projectDir, defaultAgentDir)
        invalidHarnesses.push(throwingHarness)
        try {
          throwingHarness.register(() => {
            throw new Error("profile unavailable")
          })
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
        const blankErrors = errors.slice(0, nonStringOrBlankResults.length)
        const relativeErrors = errors.slice(
          nonStringOrBlankResults.length,
          nonStringOrBlankResults.length + relativeResults.length,
        )
        const noRegistrationSideEffects = invalidHarnesses.every(
          (harness) =>
            harness.handlers.size === 0 &&
            harness.commands.size === 0 &&
            harness.messageRenderers.size === 0 &&
            harness.autocompleteProviders.length === 0,
        )
        return blankErrors.length === nonStringOrBlankResults.length &&
            blankErrors.every((message) => message.includes("non-empty string")) &&
            relativeErrors.length === relativeResults.length &&
            relativeErrors.every((message) => message.includes("absolute agentDir path")) &&
            errors.at(-1)?.includes("could not resolve the active agentDir") === true &&
            noRegistrationSideEffects &&
            getConfiguredHookHostProfile() === undefined &&
            getActiveHookPolicy() === piHookPolicy
          ? { ok: true }
          : {
              ok: false,
              detail: JSON.stringify({
                errors,
                profile: getConfiguredHookHostProfile(),
                activePolicyIsPi: getActiveHookPolicy() === piHookPolicy,
                noRegistrationSideEffects,
              }),
            }
      }),
  },
  {
    name: "same OMP profile reload is allowed after canonicalization",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        mkdirSync(defaultAgentDir, { recursive: true })
        const first = new FakeOmpHarness(projectDir, defaultAgentDir)
        const second = new FakeOmpHarness(projectDir, path.join(defaultAgentDir, "."))
        first.register()
        const configured = getConfiguredHookHostProfile()
        second.register()
        return configured === getConfiguredHookHostProfile() && configured?.agentDir === realpathSync.native(defaultAgentDir)
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ configured, reloaded: getConfiguredHookHostProfile() }) }
      }),
  },
  {
    name: "Pi-configured process rejects later OMP registration",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        piHooksExtension(harness.createApi() as never)
        let message = ""
        try {
          harness.register()
        } catch (error) {
          message = error instanceof Error ? error.message : String(error)
        }
        return message.includes("already configured for pi") && message.includes("cannot reconfigure for omp")
          ? { ok: true }
          : { ok: false, detail: `message=${message}` }
      }),
  },
  {
    name: "Pi-only trust cannot authorize OMP legacy .pi fallback hooks or user_bash",
    run: async () =>
      await withSandbox(async ({ projectDir, homeDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = "1"
        const fallbackPath = writePiFallbackHooks(
          projectDir,
          `hooks:\n  - event: session.created\n    actions:\n      - notify: "legacy-created"\n  - event: tool.before.bash\n    actions:\n      - confirm:\n          title: "legacy approval"\n          message: "allow?"\n`,
        )
        const piTrust = writeTrust(path.join(homeDir, ".pi", "agent"), projectDir)
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.hasUI = false
        harness.register()
        await harness.sessionStart()
        const bashResult = await harness.userBash("rm -rf .")
        await harness.command("hooks-status")
        const messages = allMessages(harness)
        const ompTrust = path.join(defaultAgentDir, "trusted-projects.json")
        evidence.trust.push(`isolated:pi=${piTrust};omp=${ompTrust}`)
        const ok =
          harness.notifications.length === 0 &&
          bashResult === undefined &&
          messages.includes(fallbackPath) &&
          messages.includes(ompTrust) &&
          messages.includes("Project trusted: no") &&
          !messages.includes(piTrust)
        return ok
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ notifications: harness.notifications, bashResult, messages, piTrust, ompTrust }) }
      }),
  },
  {
    name: "active OMP trust authorizes legacy fallback and typed shell interception",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_ENABLE_USER_BASH = "1"
        writePiFallbackHooks(
          projectDir,
          `hooks:\n  - event: session.created\n    actions:\n      - notify: "legacy-created"\n  - event: tool.before.bash\n    actions:\n      - confirm:\n          title: "legacy approval"\n          message: "allow?"\n`,
        )
        writeTrust(defaultAgentDir, projectDir)
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.confirmResult = false
        harness.register()
        await harness.sessionStart()
        const result = await harness.userBash("rm -rf .")
        const blocked = result as { result?: { cancelled?: boolean; output?: string } } | undefined
        return harness.notifications.includes("legacy-created") &&
            blocked?.result?.cancelled === true &&
            blocked.result.output?.includes("user_bash blocked") === true
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ notifications: harness.notifications, result }) }
      }),
  },
  {
    name: "OMP tool before blocks and tool after dispatches",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
        writeOmpProjectHooks(
          projectDir,
          `hooks:\n  - event: tool.before.bash\n    actions:\n      - confirm:\n          title: "Approval required"\n          message: "Run command?"\n  - event: tool.after.write\n    actions:\n      - notify: "after-write"\n`,
        )
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.confirmResult = false
        harness.register()
        const before = await harness.toolCall("bash", "call-before", { command: "echo hi" })
        await harness.toolResult("write", "call-after", { path: path.join(projectDir, "file.ts"), content: "ok" })
        const blocked = before as { block?: boolean; reason?: string } | undefined
        const trace = `tool.before.bash=${blocked?.block === true ? "blocked" : "allowed"};tool.after.write=${harness.notifications.join(",")}`
        evidence.traces.push(trace)
        return blocked?.block === true && blocked.reason?.includes("confirm") === true && harness.notifications.join(",") === "after-write"
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ before, notifications: harness.notifications }) }
      }),
  },
  {
    name: "OMP startup, new, resume, and fork map session.created exactly once",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
        writeOmpProjectHooks(projectDir, "hooks:\n  - event: session.created\n    actions:\n      - notify: \"created\"\n")
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.register()
        await harness.sessionStart()
        await harness.sessionStart()
        await harness.sessionStart("resume")
        await harness.sessionStart("fork")
        harness.replaceSession("session-2")
        await harness.sessionSwitch("new")
        await harness.sessionSwitch("new")
        harness.replaceSession("session-3")
        await harness.sessionSwitch("resume")
        harness.replaceSession("session-4")
        await harness.sessionSwitch("fork")
        const trace = harness.notifications.join(",")
        evidence.traces.push(`created(startup,new,resume,fork)=${trace}`)
        return trace === "created,created"
          ? { ok: true }
          : { ok: false, detail: `notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP deleted sequence preserves reasons and deduplicates replacement pairs",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
        process.env.PI_YAML_HOOKS_DEBUG = "1"
        const logFile = path.join(projectDir, "lifecycle.ndjson")
        process.env.PI_YAML_HOOKS_LOG_FILE = logFile
        writeOmpProjectHooks(projectDir, "hooks:\n  - event: session.deleted\n    actions:\n      - notify: \"deleted\"\n")
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.register()
        await harness.sessionBeforeSwitch("new")
        await harness.sessionShutdown("new")
        harness.replaceSession("session-2")
        await harness.sessionShutdown("quit")
        const reasons = readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { kind?: string; event?: string; details?: { reason?: string } })
          .filter((entry) => entry.kind === "dispatch_start" && entry.event === "session.deleted")
          .map((entry) => entry.details?.reason)
        evidence.traces.push(`deleted=${reasons.join(",")}`)
        return harness.notifications.join(",") === "deleted,deleted" && JSON.stringify(reasons) === JSON.stringify(["new", "quit"])
          ? { ok: true }
          : { ok: false, detail: JSON.stringify({ notifications: harness.notifications, reasons }) }
      }),
  },
  {
    name: "OMP subagent events use child scope without a session file, including terminal idle",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      const events = ["session.created", "tool.before.write", "file.changed", "tool.after.write", "session.idle", "session.deleted"]
      const hooks = events.flatMap(event => ["main", "child", "all"].map(scope => ({
        event, scope, actions: [{ notify: `${scope}:${event}` }],
      })))
      writeOmpProjectHooks(projectDir, JSON.stringify({ hooks }))
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.agent = { kind: "sub", depth: 1 }
      harness.register()
      await harness.sessionStart()
      await harness.agentStart()
      await harness.toolCall("write", "sub-write", { path: "test.ts" })
      await harness.toolResult("write", "sub-write", { path: "test.ts" })
      await harness.emit("agent_end", { type: "agent_end", willContinue: true })
      const earlyIdle = harness.notifications.some(message => message.endsWith("session.idle"))
      await harness.agentEnd()
      await harness.agentEnd()
      await harness.sessionShutdown("quit")
      const expected = events.flatMap(event => [`child:${event}`, `all:${event}`])
      return !earlyIdle && harness.notifications.join() === expected.join()
        ? { ok: true } : { ok: false, detail: JSON.stringify({ earlyIdle, notifications: harness.notifications }) }
    }),
  },
  {
    name: "OMP depth-zero subagent calls do not change the main session's cached scope",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - { event: tool.before.read, scope: main, actions: [{ notify: main }] }
  - { event: tool.before.read, scope: child, actions: [{ notify: child }] }
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.register()
      for (const [index, kind] of (["main", "sub", "main"] as const).entries()) {
        harness.agent = { kind, depth: 0 }
        await harness.toolCall("read", `read-${index}`)
      }
      const actual = harness.notifications.join()
      return actual === "main,child,main" ? { ok: true } : { ok: false, detail: actual }
    }),
  },
  {
    name: "cancelled, paired and repeated OMP transitions clean up once per visit after idle",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - { event: session.created, actions: [{ notify: created }] }
  - { event: session.idle, actions: [{ bash: "sleep 0.1" }, { notify: idle }] }
  - { event: session.deleted, actions: [{ bash: 'echo "$PI_SESSION_ID" >> visits' }, { notify: deleted }] }
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.register()
      await harness.sessionStart()
      await harness.emit("session_before_branch", { reason: "fork" })
      await harness.agentStart() // cancelled
      await harness.sessionStop()
      const ending = harness.agentEnd()
      await harness.sessionBeforeSwitch("resume")
      await harness.emit("session_before_branch", { reason: "branch" })
      harness.replaceSession("child")
      await harness.emit("session_branch", { reason: "branch" })
      await harness.sessionSwitch("fork")
      await harness.sessionStart()
      await ending
      await harness.sessionBeforeSwitch("resume")
      harness.replaceSession("session-1")
      await harness.sessionSwitch("resume")
      await harness.sessionStart()
      await harness.emit("session_before_branch", { reason: "fork" })
      await harness.sessionShutdown("quit")
      await harness.sessionShutdown("quit")
      const visits = readFileSync(path.join(projectDir, "visits"), "utf8").trim()
      const order = harness.notifications.join()
      return visits === "session-1\nchild\nsession-1" && order === "created,idle,deleted,deleted,deleted"
        ? { ok: true } : { ok: false, detail: JSON.stringify({ visits, order }) }
    }),
  },
  {
    name: "OMP shutdown waits for an in-flight idle hook before session.deleted",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - event: session.idle
    actions: [{ bash: "sleep 0.1" }, { notify: idle }]
  - event: session.deleted
    actions: [{ notify: deleted }]
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.register()
      await harness.agentStart()
      await harness.sessionStop()
      const ending = harness.agentEnd()
      await harness.sessionShutdown("quit")
      const atShutdown = harness.notifications.join(",")
      await ending
      return atShutdown === "idle,deleted" ? { ok: true } : { ok: false, detail: atShutdown }
    }),
  },
  ...[false, true].map(writeAgain => ({
    name: `OMP child abort consumes only its own snapshot before ${writeAgain ? "another write" : "a no-op"}`,
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - event: session.idle
    scope: child
    actions:
      - bash: sleep 0.1 && echo "$(cat)" >> snapshots
  - { event: session.idle, conditions: [{ matchesAnyPath: a.ts }], actions: [{ notify: once }] }
  - { event: session.deleted, actions: [{ notify: closed }] }
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.agent = { kind: "sub", depth: 1 }
      harness.register()
      await harness.agentStart()
      await harness.toolResult("write", "first", { path: "a.ts" })
      const abort = harness.emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] })
      await harness.agentStart()
      if (writeAgain) await harness.toolResult("write", "second", { path: "b.ts" })
      const done = harness.agentEnd()
      await harness.sessionShutdown("quit")
      const rows = readFileSync(path.join(projectDir, "snapshots"), "utf8").trim().split("\n")
      const files = rows.map(line => JSON.parse(line).files ?? [])
      await Promise.all([abort, done])
      return JSON.stringify(files) === JSON.stringify([["a.ts"], writeAgain ? ["b.ts"] : []]) &&
        harness.notifications.join() === "once,closed" ? { ok: true } : { ok: false, detail: JSON.stringify(files) }
    }),
  })),
  {
    name: "only a terminal OMP abort can substitute for session_stop on the main agent",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, `hooks:
  - { event: session.idle, scope: main, actions: [{ notify: idle }] }
  - { event: session.idle, conditions: [{ matchesAnyPath: a.ts }], actions: [{ notify: changed }] }
`)
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.register()
      await harness.agentStart()
      await harness.toolResult("write", "a", { path: "a.ts" })
      const aborted = { messages: [{ role: "assistant", stopReason: "aborted" }] }
      await harness.emit("agent_end", { ...aborted, willContinue: true })
      await harness.emit("agent_end", { ...aborted, awaitingAsyncWork: true })
      await harness.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] })
      if (harness.notifications.length) return { ok: false, detail: "premature idle" }
      await harness.emit("agent_end", aborted)
      if (harness.notifications.join() !== "idle,changed") return { ok: false, detail: "missed abort" }
      await harness.emit("agent_end", aborted)
      await harness.sessionStop()
      await harness.agentEnd()
      await harness.agentStart()
      await harness.emit("agent_end", aborted)
      const order = harness.notifications.join()
      return order === "idle,changed,idle" ? { ok: true } : { ok: false, detail: order }
    }),
  },
  {
    name: "OMP agent_end with willContinue is a pause even when the queue is empty",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, "hooks:\n  - { event: session.idle, actions: [{ notify: idle }] }\n")
      writeTrust(defaultAgentDir, projectDir)
      const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
      harness.register()
      await harness.agentStart()
      await harness.sessionStop()
      await harness.emit("agent_end", { type: "agent_end", willContinue: true, awaitingAsyncWork: true })
      const paused = harness.notifications.length
      await harness.agentEnd()
      return paused === 0 && harness.notifications.join(",") === "idle"
        ? { ok: true } : { ok: false, detail: JSON.stringify({ paused, notifications: harness.notifications }) }
    }),
  },
  {
    name: "OMP before 18.21 reports busy at the final assistant stop, after session_stop",
    run: () => withSandbox(async ({ projectDir, defaultAgentDir }) => {
      writeOmpProjectHooks(projectDir, "hooks:\n  - { event: session.idle, actions: [{ notify: idle }] }\n")
      writeTrust(defaultAgentDir, projectDir)
      for (const [version, legacy] of [["17.0.1", true], ["18.2.6", true], ["18.20.3", true], ["18.21.0", false], ["19.8.8", false]] as const) {
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        ompHooksExtension({ ...harness.createApi(), pi: { getAgentDir: () => defaultAgentDir, VERSION: version } })
        harness.idle = false
        const end = (stopReason: string) => harness.emit("agent_end", { messages: [{ role: "assistant", stopReason }] })
        await harness.agentStart()
        await end("stop")
        await harness.sessionStop()
        await end("error")
        harness.pendingMessages = true
        await harness.sessionStop()
        await end("stop")
        if (harness.notifications.length) return { ok: false, detail: `${version}: premature idle` }
        harness.pendingMessages = false
        await harness.sessionStop()
        await end("stop")
        if (harness.notifications.length !== (legacy ? 1 : 0)) return { ok: false, detail: `${version}: wrong idle timing` }
      }
      return { ok: true }
    }),
  },
  {
    name: "OMP agent_end evaluates idle after session_stop continuations and dispatches once",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
        writeOmpProjectHooks(projectDir, "hooks:\n  - event: session.idle\n    actions:\n      - notify: \"idle\"\n")
        const harness = new FakeOmpHarness(projectDir, defaultAgentDir)
        harness.register()
        const order: string[] = []
        let requestContinuation = true
        const sessionStopHandlers = harness.handlers.get("session_stop") ?? []
        sessionStopHandlers.push(async () => {
          await Promise.resolve()
          if (requestContinuation) {
            requestContinuation = false
            harness.pendingMessages = true
          }
          order.push("session_stop:settled")
        })
        harness.handlers.set("session_stop", sessionStopHandlers)

        await harness.agentStart()
        await harness.sessionStop()
        const noEarlyIdle =
          harness.notifications.length === 0 && order.join(",") === "session_stop:settled"
        await harness.agentEnd()
        const continuationSuppressed = harness.notifications.length === 0

        harness.pendingMessages = false
        harness.idle = false
        await harness.sessionStop()
        await harness.agentEnd()
        const busySuppressed = harness.notifications.length === 0

        harness.idle = true
        await harness.sessionStop()
        await harness.agentEnd()
        await harness.agentEnd()
        const oneShot = harness.notifications.join(",") === "idle"

        await harness.agentStart()
        await harness.sessionStop()
        await harness.agentEnd()
        const rearmed = harness.notifications.join(",") === "idle,idle"
        const trace =
          `noEarly=${noEarlyIdle};continuation=${continuationSuppressed};busy=${busySuppressed};` +
          `oneShot=${oneShot};rearmed=${rearmed};order=${order.join(",")}`
        evidence.traces.push(`idle:${trace}`)
        return noEarlyIdle && continuationSuppressed && busySuppressed && oneShot && rearmed
          ? { ok: true }
          : { ok: false, detail: `${trace};notifications=${JSON.stringify(harness.notifications)}` }
      }),
  },
  {
    name: "OMP UI permits confirm while headless mode blocks and degrades capabilities",
    run: async () =>
      await withSandbox(async ({ projectDir, defaultAgentDir }) => {
        process.env.PI_YAML_HOOKS_TRUST_PROJECT = "1"
        writeOmpProjectHooks(
          projectDir,
          `hooks:\n  - event: tool.before.bash\n    actions:\n      - confirm:\n          title: "Approval required"\n          message: "Run command?"\n`,
        )
        const uiHarness = new FakeOmpHarness(projectDir, defaultAgentDir)
        uiHarness.register()
        const uiResult = await uiHarness.toolCall("bash", "ui-call", { command: "echo ui" })

        const headlessHarness = new FakeOmpHarness(projectDir, defaultAgentDir)
        headlessHarness.hasUI = false
        headlessHarness.register()
        await headlessHarness.sessionStart()
        const headlessResult = await headlessHarness.toolCall("bash", "headless-call", { command: "echo headless" })
        const promptResult = await headlessHarness.beforeAgentStart()
        const promptBlocks = (promptResult as { systemPrompt?: string[] } | undefined)?.systemPrompt ?? []
        const prompt = promptBlocks.join("\n")
        const blocked = headlessResult as { block?: boolean } | undefined
        return uiResult === undefined &&
            uiHarness.confirms.length === 1 &&
            blocked?.block === true &&
            headlessHarness.confirms.length === 0 &&
            headlessHarness.autocompleteProviders.length === 0 &&
            prompt.includes("UI is unavailable in this mode")
          ? { ok: true }
          : {
              ok: false,
              detail: JSON.stringify({ uiResult, uiConfirms: uiHarness.confirms, headlessResult, prompt }),
            }
      }),
  },
]

export async function main(): Promise<number> {
  let failures = 0
  for (const testCase of cases) {
    try {
      const outcome = await testCase.run()
      if (outcome.ok) console.info(`PASS  ${testCase.name}`)
      else {
        failures += 1
        console.info(`FAIL  ${testCase.name} -- ${outcome.detail ?? "no detail"}`)
      }
    } catch (error) {
      failures += 1
      console.info(`FAIL  ${testCase.name} -- threw ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.info(`\n${cases.length - failures}/${cases.length} passed`)
  if (failures === 0) {
    console.info(`EVIDENCE profile roots: ${Array.from(evidence.profilePaths).join(" | ")}`)
    console.info(`EVIDENCE trust: ${evidence.trust.join(" | ")}`)
    console.info(`EVIDENCE traces: ${evidence.traces.join(" | ")}`)
  }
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
