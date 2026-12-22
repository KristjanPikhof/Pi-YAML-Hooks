import type { AsyncLocalStorage } from "node:async_hooks"

import { getPiHooksLogger } from "../logger.js"

export const RECURSION_DEPTH_CAP = 32
const warnedAtLimit = new WeakSet<Set<string>>()

export async function withActionRecursionGuard<T>(
  actionRecursionGuards: AsyncLocalStorage<Set<string>>,
  actionKey: string,
  execute: () => Promise<T>,
): Promise<T | undefined> {
  const activeKeys = actionRecursionGuards.getStore()
  if (activeKeys?.has(actionKey)) {
    return undefined
  }

  if (activeKeys && activeKeys.size >= RECURSION_DEPTH_CAP) {
    if (!warnedAtLimit.has(activeKeys)) {
      warnedAtLimit.add(activeKeys)
      getPiHooksLogger().warn(
        "hook_recursion_cap",
        `Hook action recursion depth exceeded ${RECURSION_DEPTH_CAP}; skipping further nested actions.`,
        // The recursion key contains the full, unredacted tool arguments.
        { details: { depth: activeKeys.size, cap: RECURSION_DEPTH_CAP } },
      )
    }
    return undefined
  }

  // The host can start a turn after sendPrompt returns. Give each branch its
  // own ancestry so detached work retains the guard and siblings stay independent.
  return actionRecursionGuards.run(new Set(activeKeys).add(actionKey), execute)
}
