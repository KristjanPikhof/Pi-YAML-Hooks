import type {
  HookAction,
  HookConfig,
  HookEvent,
  HookMap,
  HookPolicy,
  HookPolicyDiagnostics,
} from "../core/types.js"
import { setActiveHookPolicy } from "../core/load-hooks.js"

/**
 * Host compatibility diagnostics for hook configurations loaded from
 * OpenCode-compatible hooks.yaml files. Some YAML features are unsupported by
 * the PI-compatible extension API (or behave differently), while tool-name
 * availability depends on the selected host.
 */

export type UnsupportedDiagnostics = HookPolicyDiagnostics

export type UnsupportedDiagnosticsHost = "pi" | "omp"

const COMMAND_ACTION_ERROR =
  "command: actions are not supported on PI. PI exposes no API to invoke slash commands from event handlers. Remove this action or use bash instead."

const TOOL_ACTION_ADVISORY =
  "tool: actions run as current-session prompts via pi.sendUserMessage. Cross-session targeting is not supported."

const RUN_IN_MAIN_NON_BASH_ERROR =
  "runIn: main is only supported for bash actions on PI. Remove runIn or switch to bash."

// Include optional built-ins: hook validation and completion can run before
// the host activates a tool. Custom names remain valid on either host.
export const HOST_TOOL_NAMES: Readonly<Record<UnsupportedDiagnosticsHost, readonly string[]>> = {
  pi: [
    "bash", "powershell", "read", "edit", "write", "grep", "find", "ls", "codemode", "tool_search",
    "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
  ],
  omp: [
    "read", "bash", "edit", "ast_grep", "ast_edit", "ask", "debug", "eval", "github", "gitlab", "glob",
    "grep", "find", "lsp", "checkpoint", "rewind", "context_notes", "new_context", "security_scan", "task",
    "wait", "todo", "web_search", "write", "memory_edit", "retain", "recall", "reflect", "learn",
    "manage_skill", "yield", "goal", "think", "video_read",
    // OMP can expose these directly when the Bash command transport is off.
    "resolve", "reject", "propose", "report_issue",
    // The SDK registers media and autoresearch tools separately from the factory list.
    "generate_image", "tts", "init_experiment", "run_experiment", "log_experiment", "update_notes",
  ],
}

function prefixWithSource(hook: HookConfig, message: string): string {
  const src = hook.source
  return `[${src.filePath}#hooks[${src.index}]] ${message}`
}

function isCommandAction(action: HookAction): boolean {
  return typeof action === "object" && action !== null && "command" in action
}

function isToolAction(action: HookAction): boolean {
  return typeof action === "object" && action !== null && "tool" in action
}

function isBashAction(action: HookAction): boolean {
  return typeof action === "object" && action !== null && "bash" in action
}

/**
 * command: actions → hard error. PI has no slash-command API.
 */
export function diagnoseCommandActions(hook: HookConfig): string[] {
  const errors: string[] = []
  for (const action of hook.actions) {
    if (isCommandAction(action)) {
      errors.push(prefixWithSource(hook, COMMAND_ACTION_ERROR))
    }
  }
  return errors
}

/**
 * tool: actions → advisory. They work but are scoped to the current session.
 */
export function diagnoseToolActions(hook: HookConfig): string[] {
  const advisories: string[] = []
  for (const action of hook.actions) {
    if (isToolAction(action)) {
      advisories.push(prefixWithSource(hook, TOOL_ACTION_ADVISORY))
    }
  }
  return advisories
}

/**
 * runIn: main on any non-bash action → hard error.
 * Only bash actions can currently be routed to the main session on PI.
 */
export function diagnoseRunInMainNonBash(hook: HookConfig): string[] {
  if (hook.runIn !== "main") {
    return []
  }
  const errors: string[] = []
  for (const action of hook.actions) {
    if (!isBashAction(action)) {
      errors.push(prefixWithSource(hook, RUN_IN_MAIN_NON_BASH_ERROR))
    }
  }
  return errors
}

export function diagnoseScopeChild(hook: HookConfig, host: UnsupportedDiagnosticsHost = "pi"): string[] {
  if (hook.scope !== "child") return []
  const message = host === "omp"
    ? "scope: child matches linked sessions and events OMP identifies as subagent events."
    : "scope: child filters via session ancestry. A separate Pi process without a parent link matches main."
  return [prefixWithSource(hook, message)]
}

/**
 * tool.before.<name> / tool.after.<name> where <name> is outside the active
 * host's built-in allow-list (and not the "*" wildcard) → advisory. Custom
 * tools remain possible, so this is deliberately advisory rather than an error.
 *
 * The host is explicit instead of treating OMP's larger tool set as valid on
 * PI, where those names would never match without a custom tool.
 */
export function diagnoseUnsupportedToolNameEvents(
  hook: HookConfig,
  host: UnsupportedDiagnosticsHost = "pi",
): string[] {
  const event: HookEvent = hook.event
  if (typeof event !== "string") {
    return []
  }
  const match = /^tool\.(before|after)\.(.+)$/.exec(event)
  if (!match) {
    return []
  }
  const toolName = match[2]
  if (toolName === "*") {
    return []
  }
  const builtins = HOST_TOOL_NAMES[host]
  // Older supported OMP versions used hub for background jobs.
  if (builtins.includes(toolName) || (host === "omp" && toolName === "hub")) {
    return []
  }
  const label = host === "omp" ? "OMP built-ins include" : "PI built-ins are"
  return [prefixWithSource(hook, `${label} ${builtins.join(", ")}. This tool name will never match unless you install a matching custom tool.`)]
}

/**
 * Collect compatibility diagnostics across every hook in the given map.
 * Errors are intended to be appended to ParsedHooksFile.errors (load-blocking).
 * Advisories are intended to be surfaced via console.info and/or a new
 * `advisories` field on ParsedHooksFile (load succeeds).
 *
 * Importing this module installs PI's policy for the default entry point. OMP's
 * entry point explicitly selects ompHookPolicy after successful host
 * registration, keeping OMP-only tool names out of PI's allow-list.
 */
export function createUnsupportedHookPolicy(host: UnsupportedDiagnosticsHost): HookPolicy {
  return {
    diagnose: (hookMap: HookMap): HookPolicyDiagnostics => collectUnsupportedDiagnostics(hookMap, host),
  }
}

export const piHookPolicy: HookPolicy = createUnsupportedHookPolicy("pi")
export const ompHookPolicy: HookPolicy = createUnsupportedHookPolicy("omp")

setActiveHookPolicy(piHookPolicy)

export function collectUnsupportedDiagnostics(
  hookMap: HookMap,
  host: UnsupportedDiagnosticsHost = "pi",
): UnsupportedDiagnostics {
  const errors: string[] = []
  const advisories: string[] = []
  const invalidHooks = new Set<HookConfig>()

  for (const hooks of hookMap.values()) {
    for (const hook of hooks) {
      const hookErrors: string[] = []
      hookErrors.push(...diagnoseCommandActions(hook))
      hookErrors.push(...diagnoseRunInMainNonBash(hook))
      if (hookErrors.length > 0) {
        invalidHooks.add(hook)
        errors.push(...hookErrors)
      }

      if (!hookErrors.length && !hook.event.startsWith("tool.before.") &&
          hook.actions.some(action => "confirm" in action)) {
        advisories.push(prefixWithSource(hook,
          `${hook.event} has a confirm: action. Only tool.before.* can prevent a tool call. ` +
          "Declining here skips the remaining actions in this hook."))
      }
      advisories.push(...diagnoseToolActions(hook))
      advisories.push(...diagnoseScopeChild(hook, host))
      advisories.push(...diagnoseUnsupportedToolNameEvents(hook, host))
    }
  }

  return { errors, advisories, invalidHooks }
}
