import { getPiHooksLogger } from "../logger.js"
import {
  type HookConfig,
  type HookMap,
  type HookOverrideEntry,
  type HookPolicy,
  type HookValidationError,
  type ParsedHooksFile,
} from "../types.js"
import {
  defaultReadFile,
  formatHookReadError,
  parseHooksFileEnvelope,
} from "./yaml-envelope.js"
import { createError, parseHookDefinition } from "./schema.js"

// P2 #22 fix: the core loader no longer imports from `src/pi/*`. Host runtimes
// inject their own `HookPolicy` via `setActiveHookPolicy`; the production PI
// path registers itself from `src/pi/unsupported.ts` (which is loaded by
// `src/index.ts`). When no policy is registered, the loader runs with a no-op
// policy so non-PI embedders (and isolated unit tests) parse cleanly.
const NOOP_POLICY: HookPolicy = {
  diagnose: () => ({ errors: [], advisories: [], invalidHooks: new Set<HookConfig>() }),
}
let activeHookPolicy: HookPolicy = NOOP_POLICY

export function setActiveHookPolicy(policy: HookPolicy | undefined): void {
  activeHookPolicy = policy ?? NOOP_POLICY
}

export function getActiveHookPolicy(): HookPolicy {
  return activeHookPolicy
}

export type ParsedHooksFileResult = ParsedHooksFile & { readonly files: string[] }

export interface ParseHooksOptions {
  readonly policy?: HookPolicy
}

export function parseHooksFile(
  filePath: string,
  content: string,
  options: ParseHooksOptions = {},
): ParsedHooksFileResult {
  const envelope = parseHooksFileEnvelope(filePath, content)
  if (envelope.errors.length > 0 || !envelope.body) {
    return {
      hooks: new Map(),
      overrides: [],
      errors: envelope.errors,
      files: [filePath],
    }
  }

  return parseHooksObject(filePath, envelope.body, options.policy)
}

export function parseHooksObject(
  filePath: string,
  parsed: Record<string, unknown>,
  policy: HookPolicy = activeHookPolicy,
): ParsedHooksFileResult {
  if (!Object.prototype.hasOwnProperty.call(parsed, "hooks")) {
    return {
      hooks: new Map(),
      overrides: [],
      errors: [{ code: "missing_hooks", filePath, message: "hooks.yaml must define a hooks list.", path: "hooks" }],
      files: [filePath],
    }
  }

  if (!Array.isArray(parsed.hooks)) {
    return {
      hooks: new Map(),
      overrides: [],
      errors: [{ code: "invalid_hooks", filePath, message: "hooks must be an array.", path: "hooks" }],
      files: [filePath],
    }
  }

  const hooks = new Map<HookConfig["event"], HookConfig[]>()
  const overrides: HookOverrideEntry[] = []
  const errors: HookValidationError[] = []
  const seenIds = new Set<string>()

  parsed.hooks.forEach((hookDefinition, index) => {
    const parsedHook = parseHookDefinition(filePath, hookDefinition, index, seenIds)
    errors.push(...parsedHook.errors)
    if (parsedHook.override) {
      overrides.push(parsedHook.override)
    }
    if (!parsedHook.hook) return

    const existing = hooks.get(parsedHook.hook.event) ?? []
    hooks.set(parsedHook.hook.event, [...existing, parsedHook.hook])
  })

  errors.push(...validateAsyncQueueConfigs(hooks))

  // Diagnose replacements alongside ordinary hooks, but only compose accepted
  // replacements later, once their targets are known.
  const replacements = overrides.flatMap(({ replacement }) => replacement ? [replacement] : [])
  const policyDiagnostics = policy.diagnose(
    replacements.length ? mergeHookMaps(hooks, toHookMap(replacements)) : hooks,
  )
  for (const message of policyDiagnostics.errors) {
    errors.push({ code: "unsupported_on_pi", filePath, message })
  }

  // P1 #2 fix: drop hooks that produced unsupported_on_pi errors so the
  // runtime never executes them. The errors above remain so operators see
  // why their hook was skipped.
  if (policyDiagnostics.invalidHooks.size > 0) {
    for (const [event, hookList] of hooks) {
      const filtered = hookList.filter((hook) => !policyDiagnostics.invalidHooks.has(hook))
      if (filtered.length === 0) {
        hooks.delete(event)
      } else if (filtered.length !== hookList.length) {
        hooks.set(event, filtered)
      }
    }
  }

  // P2 #20 fix: previously this branch dumped policy advisories to
  // `console.info` from inside the parser. The surface used to receive a
  // `[pi-yaml-hooks]` line on every parse, including from background
  // dispatcher calls and per-file imports — noisy and a hidden side effect.
  // Advisories are now surfaced exclusively via `ParsedHooksFile.advisories`
  // and the structured logger; embedders that want a console mirror can
  // subscribe to the logger or read the field directly.
  if (policyDiagnostics.advisories.length > 0) {
    const logger = getPiHooksLogger()
    for (const advisory of policyDiagnostics.advisories) {
      logger.debug("hook_policy_advisory", advisory, { details: { filePath } })
    }
  }

  return {
    hooks,
    overrides: overrides.filter(({ replacement }) => !replacement || !policyDiagnostics.invalidHooks.has(replacement)),
    errors: dedupeValidationErrors(errors),
    ...(policyDiagnostics.advisories.length > 0 ? { advisories: policyDiagnostics.advisories } : {}),
    files: [filePath],
  }
}

export function loadHooksFile(
  filePath: string,
  readFile: (filePath: string) => string = defaultReadFile,
): ParsedHooksFileResult {
  try {
    return parseHooksFile(filePath, readFile(filePath))
  } catch (error) {
    return {
      hooks: new Map(),
      overrides: [],
      errors: [{ code: "invalid_frontmatter", filePath, message: formatHookReadError(error) }],
      files: [filePath],
    }
  }
}

export function mergeHookMaps(...hookMaps: HookMap[]): HookMap {
  const merged = new Map<HookConfig["event"], HookConfig[]>()
  for (const hookMap of hookMaps) {
    mergeHookMapsInto(merged, hookMap)
  }
  return merged
}

export function mergeHookMapsInto(target: HookMap, source: HookMap): void {
  for (const [event, configs] of source) {
    target.set(event, [...(target.get(event) ?? []), ...configs])
  }
}

export function resolveOverrides(
  hooks: HookMap,
  overrides: HookOverrideEntry[],
  additions?: HookMap,
): { hooks: HookMap; errors: HookValidationError[] } {
  const orderedHooks: HookConfig[] = []
  const errors: HookValidationError[] = []
  const idIndex = new Map<string, number>()

  function hasCollision(hook: HookConfig, targetIndex?: number): boolean {
    if (!hook.id) return false
    const existing = idIndex.get(hook.id)
    if (existing === undefined || existing === targetIndex) return false
    const first = orderedHooks[existing]!.source
    const path = `hooks[${hook.source.index}].id`
    errors.push(createError(
      hook.source.filePath,
      "duplicate_hook_id",
      `${path} duplicates hook id "${hook.id}" already defined at ${first.filePath}#hooks[${first.index}].`,
      path,
    ))
    return true
  }

  function append(hook: HookConfig): void {
    if (hasCollision(hook)) return
    if (hook.id) idIndex.set(hook.id, orderedHooks.length)
    orderedHooks.push(hook)
  }

  flattenHookMap(hooks).forEach(append)

  for (const override of overrides) {
    const targetIndex = idIndex.get(override.targetId)
    if (targetIndex === undefined) {
      errors.push(
        createError(
          override.source.filePath,
          "override_target_not_found",
          `hooks[${override.source.index}].override targets unknown hook id \"${override.targetId}\".`,
          `hooks[${override.source.index}].override`,
        ),
      )
      continue
    }

    if (override.disable) {
      orderedHooks.splice(targetIndex, 1)
      idIndex.delete(override.targetId)
      // Reindex anything past the splice point so subsequent overrides hit
      // the right slot.
      for (const [id, idx] of idIndex) {
        if (idx > targetIndex) {
          idIndex.set(id, idx - 1)
        }
      }
      continue
    }

    if (override.replacement) {
      if (hasCollision(override.replacement, targetIndex)) continue
      orderedHooks.splice(targetIndex, 1, override.replacement)
      // Replacement keeps the same index. The overridden id no longer owns
      // that slot; if the replacement carries an id, the new id owns it.
      idIndex.delete(override.targetId)
      if (override.replacement.id) {
        idIndex.set(override.replacement.id, targetIndex)
      }
    }
  }

  // Only prior files are override targets. Check this file's additions against
  // the surviving IDs now, even when there is no subsequent file.
  if (additions) flattenHookMap(additions).forEach(append)
  return { hooks: toHookMap(orderedHooks), errors }
}

export function dedupeValidationErrors(
  errors: readonly HookValidationError[],
): HookValidationError[] {
  const seen = new Set<string>()
  const deduped: HookValidationError[] = []
  for (const error of errors) {
    const key = `${error.code}\0${error.filePath}\0${error.path ?? ""}\0${error.message}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    deduped.push(error)
  }
  return deduped
}

export function validateAsyncQueueConfigs(hooks: HookMap): HookValidationError[] {
  const errors: HookValidationError[] = []
  const concurrencyByGroup = new Map<string, number>()

  for (const hook of flattenHookMap(hooks)) {
    if (!hook.async || hook.async === true) {
      continue
    }

    const pathBase = `hooks[${hook.source.index}].async`
    if (hook.async.concurrency !== undefined && hook.async.group === undefined) {
      errors.push(
        createError(
          hook.source.filePath,
          "invalid_async",
          `${pathBase}.concurrency requires async.group so legacy per-event async queues stay serialized by default.`,
          `${pathBase}.concurrency`,
        ),
      )
    }

    if (!hook.async.group) {
      continue
    }

    const expected = concurrencyByGroup.get(hook.async.group)
    const actual = hook.async.concurrency ?? 1
    if (expected !== undefined && expected !== actual) {
      errors.push(
        createError(
          hook.source.filePath,
          "invalid_async",
          `${pathBase}.concurrency for group ${JSON.stringify(hook.async.group)} must match earlier hooks in that group (${expected}).`,
          `${pathBase}.concurrency`,
        ),
      )
      continue
    }

    concurrencyByGroup.set(hook.async.group, actual)
  }

  return errors
}

export function flattenHookMap(hooks: HookMap): HookConfig[] {
  return Array.from(hooks.values()).flat()
}

export function countHookConfigs(hooks: HookMap): number {
  return flattenHookMap(hooks).length
}

function toHookMap(hooks: HookConfig[]): HookMap {
  const hookMap = new Map<HookConfig["event"], HookConfig[]>()
  for (const hook of hooks) {
    const existing = hookMap.get(hook.event) ?? []
    hookMap.set(hook.event, [...existing, hook])
  }

  return hookMap
}
