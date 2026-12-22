/**
 * PI adapter for pi-yaml-hooks — top-level orchestrator.
 *
 * Loads hooks.yaml via `core/load-hooks.ts`, constructs the core runtime via
 * `createHooksRuntime`, and forwards every relevant PI event into the
 * runtime's `tool.execute.before` / `tool.execute.after` / `event` dispatch
 * surface.
 *
 * file.changed is synthesized from `tool_result` events for the PI built-in
 * `write` and `edit` tools so that YAML-defined `file.changed` hooks fire on
 * file mutations.
 *
 * Windows guardrail: the bash executor depends on a POSIX bash on PATH. On
 * win32 we emit one warning and register nothing.
 *
 * Extracted from `adapter.ts` as part of the P0/P1 refactor; the public
 * `registerAdapter` symbol (and `registerPhase1Adapter` alias) are re-exported
 * through `./adapter.ts` so existing callers keep working.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import path from "node:path";
import type { BashSessionMetadata } from "../core/bash-types.js";
import { getPiHooksLogger } from "../core/logger.js";
import type { HookHostKind } from "../core/host-profile.js";
import {
  buildSessionIdleEvent,
  mapToolCallToBeforeInput,
  mapToolCallToBeforeOutput,
  mapToolResultToAfterInput,
  mergeToolArgs,
} from "./event-mappers.js";
import { detectHostCapabilities, type HostCapabilities } from "./host-capabilities.js";
import { debugLog, isStaleSessionBoundError, safeGetSessionId } from "./host-adapter.js";
import {
  createRuntimeRegistry,
  evictLruEntries,
  type RuntimeRegistry,
  touchLruEntry,
} from "./runtime-registry.js";
import { installSessionLifecycleHandlers } from "./session-lifecycle.js";
import { getRootSessionId } from "./session-lineage.js";
import { captureSessionMetadata, isOmpSubagent } from "./session-metadata.js";
import { registerUserBashInterception } from "./user-bash.js";

/**
 * Register the PI adapter on the given extension API.
 *
 * Installs:
 * - `tool_call`    → runtime `tool.execute.before` (+ block-tool response)
 * - `tool_result`  → Phase 1 snapshot-hook + runtime `tool.execute.after`
 * - `agent_end` / `agent_settled` (PI), `session_stop`-armed `agent_end` (OMP)
 *                  → runtime `session.idle` (when idle + no pending messages)
 * - `session_start`→ runtime `session.created` (on new/startup)
 * - `session_shutdown` / `session_before_switch`
 *                  → Phase 1 worker flush + runtime `session.deleted`
 *                    (lossy compat shim: PI emits these on /new, /resume,
 *                    /fork too — we cannot distinguish them by source event,
 *                    but PI tags each with a `reason` field which we
 *                    forward verbatim on the envelope so hook authors can
 *                    tell graceful shutdowns from session-replacement)
 */
export function registerAdapter(
  pi: ExtensionAPI,
  hostKind: HookHostKind = "pi",
  runtimeRegistry?: RuntimeRegistry,
): void {
  const logger = getPiHooksLogger();

  if (process.platform === "win32") {
    // eslint-disable-next-line no-console
    console.warn(
      "[pi-yaml-hooks] bash hooks require a POSIX bash on PATH; Windows is unsupported. Extension is a no-op.",
    );
    logger.warn("adapter_disabled", "Windows is unsupported; extension registered as a no-op.", {
      details: { platform: process.platform },
    });
    return;
  }

  // P1 #8 fix: matchesAnyPath / matchesAllPaths conditions use node:path
  // matchesGlob, and Pi >=0.79 requires Node >=22.19.0. Older Node throws TypeError
  // inside shouldRunHook's catch block, silently making path-conditioned
  // hooks never match. Fail loudly at startup instead.
  if (typeof (path as { matchesGlob?: unknown }).matchesGlob !== "function") {
    // eslint-disable-next-line no-console
    console.error(
      `[pi-yaml-hooks] node:path.matchesGlob is unavailable on this Node runtime (${process.version}). ` +
        `pi-yaml-hooks requires Node >= 22.19.0 for current Pi compatibility and path conditions to work. Extension is a no-op.`,
    );
    logger.error("adapter_disabled", "node:path.matchesGlob is unavailable; extension registered as a no-op.", {
      details: { nodeVersion: process.version },
    });
    return;
  }

  logger.info("adapter_start", "PI hooks adapter initialized.", {
    details: { platform: process.platform, nodeVersion: process.version },
  });

  const { getRuntimeFor, rememberContext, capabilities } = runtimeRegistry ?? createRuntimeRegistry(pi, detectHostCapabilities(hostKind));

  const callIdsToSessionIds: ToolCallSessionMap = new Map();

  registerUserBashInterception(pi, {
    getRuntimeFor,
    rememberContext,
    getSessionId: (ctx) => safeGetSessionId(ctx.sessionManager),
  });

  // ---- tool_call ----
  // PI's tool_call handler may return { block: true, reason } to stop
  // execution before the tool runs (see dist/core/extensions/types.d.ts:
  // ToolCallEventResult). The core runtime throws on block; we translate.
  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | void> => {
    rememberContext(ctx.cwd, ctx);
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);

    // Resolve while this manager still owns sessionId. A tool_result can
    // arrive after a session switch, when the replacement manager can no
    // longer reveal the source session's parent chain; the lineage cache
    // preserves scope:main|child routing for that late result.
    getRootSessionId(sessionId, ctx.sessionManager, hostKind);

    const runtime = getRuntimeFor(ctx.cwd);
    rememberToolCallSession(callIdsToSessionIds, event.toolCallId, sessionId, sessionMetadata);

    const input = mapToolCallToBeforeInput(event, sessionId, sessionMetadata);
    const output = mapToolCallToBeforeOutput(event);

    try {
      await runtime["tool.execute.before"](input, output);
      // `action: modify` hooks surface replacement arguments instead of
      // blocking; the host adapter decides whether the SDK can apply them.
      return applyToolArgsRevision(event, output.modifiedArgs, hostKind, capabilities);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      debugLog(`tool.execute.before blocked ${event.toolName}: ${reason}`);
      // P2 #18 fix: blocked tool calls never produce a tool_result, so the
      // tool_result handler that normally cleans up callIdsToSessionIds will
      // never fire. Drop the entry here so the map does not leak.
      callIdsToSessionIds.delete(event.toolCallId);
      // The runtime calls host.abort() internally when a `stop` behaviour hook
      // fires; we also report the block back to PI so the tool doesn't run.
      return { block: true, reason };
    }
  });

  // ---- tool_result ----
  // Dispatch tool.after.* through the core runtime. The runtime emits
  // file.changed for mutation tools (write/edit) internally — see
  // src/core/runtime.ts:282 — so YAML file.changed hooks fire from this path.
  pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    // P2-7 fix: prefer the recorded callIdsToSessionIds entry over the live
    // ctx session id. The recorded entry is the session that was active
    // when the tool_call fired, which is authoritative for routing this
    // call's after-hooks. Falling back to the live ctx is only useful
    // when the call straddled a /new|/resume — and even then routing the
    // after-hook to the *new* session is incorrect, but it is at least a
    // session that exists. Live ctx is the fallback, not the primary.
    const sourceCall = lookupToolCallSession(callIdsToSessionIds, event.toolCallId);
    const currentSessionId = safeGetSessionId(ctx.sessionManager);
    const sessionId = sourceCall?.sessionId ?? currentSessionId;
    const sessionMetadata = sessionId === currentSessionId
      ? captureSessionMetadata(ctx, hostKind, pi)
      : sourceCall?.sessionMetadata;

    if (sessionId) {
      try {
        const runtime = getRuntimeFor(ctx.cwd);
        const input = mapToolResultToAfterInput(event, sessionId, sessionMetadata, hostKind);
        await runtime["tool.execute.after"](input);
      } catch (error) {
        reportDispatchFailure(logger, {
          cwd: ctx.cwd,
          event: `tool.after.${event.toolName}`,
          sessionId,
          details: { toolCallId: event.toolCallId },
        }, error);
      } finally {
        callIdsToSessionIds.delete(event.toolCallId);
      }
    } else {
      callIdsToSessionIds.delete(event.toolCallId);
    }
  });

  // ---- host-specific idle lifecycle ----
  // Pi <=0.79 is idle at agent_end. Pi >=0.80 emits agent_settled only after
  // retries, compaction, and queued continuations are exhausted. OMP 17 can
  // emit agent_end on retry and continuation paths before the session has
  // genuinely stopped, so top-level OMP sessions must first emit session_stop.
  let sessionIdleDispatched = false;
  let sessionIdleGeneration = 0;
  const pendingOmpIdle = new Map<string, Promise<void>>();

  pi.on("agent_start", () => {
    sessionIdleDispatched = false;
    sessionIdleGeneration += 1;
  });

  const dispatchSessionIdle = async (
    ctx: ExtensionContext,
    expectedSessionId?: string,
    expectedGeneration?: number,
  ): Promise<void> => {
    if (expectedGeneration !== undefined && expectedGeneration !== sessionIdleGeneration) return;
    if (sessionIdleDispatched) return;

    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId || (expectedSessionId !== undefined && sessionId !== expectedSessionId)) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
    if (!ctx.isIdle || !ctx.isIdle()) return;
    if (ctx.hasPendingMessages && ctx.hasPendingMessages()) return;

    rememberContext(ctx.cwd, ctx);
    sessionIdleDispatched = true;
    let pending: Promise<void> | undefined;
    try {
      const runtime = getRuntimeFor(ctx.cwd);
      pending = runtime.event(buildSessionIdleEvent(sessionId, sessionMetadata));
      // OMP can start shutdown without awaiting agent_end handlers.
      if (hostKind === "omp") pendingOmpIdle.set(sessionId, pending);
      await pending;
    } catch (error) {
      reportDispatchFailure(logger, { cwd: ctx.cwd, event: "session.idle", sessionId }, error);
    } finally {
      if (pending && pendingOmpIdle.get(sessionId) === pending) pendingOmpIdle.delete(sessionId);
    }
  };

  if (hostKind === "omp") {
    let idleCandidate: { sessionId: string; generation: number } | undefined;
    const sessionStopEventApi = pi as unknown as {
      on(event: "session_stop", handler: (_event: unknown, ctx: ExtensionContext) => void): void;
    };
    sessionStopEventApi.on("session_stop", (_event, ctx): void => {
      const sessionId = safeGetSessionId(ctx.sessionManager);
      idleCandidate = sessionId
        ? { sessionId, generation: sessionIdleGeneration }
        : undefined;
    });

    pi.on("agent_end", async (event, ctx: ExtensionContext): Promise<void> => {
      // OMP can pause for background work with an empty queue, then emit a
      // terminal agent_end without another session_stop.
      if ("willContinue" in event && event.willContinue === true) return;
      const candidate = idleCandidate;
      idleCandidate = undefined;
      // OMP skips session_stop for subagents. Their terminal agent_end still
      // goes through the idle, pending-message and duplicate checks above.
      if (!candidate && !isOmpSubagent(ctx)) return;
      await dispatchSessionIdle(ctx, candidate?.sessionId, candidate?.generation);
    });
  } else {
    pi.on("agent_end", async (_event, ctx: ExtensionContext): Promise<void> => {
      await dispatchSessionIdle(ctx);
    });

    const settledEventApi = pi as unknown as {
      on(event: "agent_settled", handler: (_event: unknown, ctx: ExtensionContext) => Promise<void>): void;
    };
    settledEventApi.on("agent_settled", async (_event, ctx): Promise<void> => {
      await dispatchSessionIdle(ctx);
    });
  }

  // ---- session creation/deletion lifecycle ----
  installSessionLifecycleHandlers(pi, {
    getRuntimeFor,
    rememberContext,
    pendingOmpIdle,
    logger,
    reportDispatchFailure,
  }, hostKind);
}

/** Backwards-compat alias for the Phase 1 export name. */
export const registerPhase1Adapter = registerAdapter;

/**
 * Test-only re-export of the production LRU helpers. Tests verify the
 * eviction policy via these functions; production code uses the same
 * implementations inline (see `runtime-registry.ts`).
 *
 * Also exposes `isStaleSessionBoundError` so unit tests can pin known
 * SDK-emitted error messages against the regex (P2-9).
 */
export const __testing__ = {
  touchLruEntry,
  evictLruEntries,
  isStaleSessionBoundError,
  rememberToolCallSession,
  lookupToolCallSession,
};

const TOOL_CALL_SESSION_TTL_MS = 5 * 60_000;
const TOOL_CALL_SESSION_MAX_ENTRIES = 1_000;

type ToolCallSession = { sessionId: string; sessionMetadata: BashSessionMetadata; expiresAt: number };
type ToolCallSessionMap = Map<string, ToolCallSession>;

function rememberToolCallSession(
  entries: ToolCallSessionMap,
  toolCallId: string,
  sessionId: string,
  sessionMetadata: BashSessionMetadata,
  now: number = Date.now(),
): void {
  pruneToolCallSessions(entries, now);
  entries.set(toolCallId, { sessionId, sessionMetadata, expiresAt: now + TOOL_CALL_SESSION_TTL_MS });
  while (entries.size > TOOL_CALL_SESSION_MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

function lookupToolCallSession(entries: ToolCallSessionMap, toolCallId: string, now: number = Date.now()): ToolCallSession | undefined {
  const entry = entries.get(toolCallId)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    entries.delete(toolCallId)
    return undefined
  }
  return entry
}

function pruneToolCallSessions(entries: ToolCallSessionMap, now: number): void {
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) {
      entries.delete(id)
    }
  }
}

/**
 * Apply replacement arguments a `tool.before.*` hook supplied through
 * `action: modify`. Pi mutates the live `event.input` in place; OMP returns the
 * revision as the `tool_call` result `input` field. On an SDK without the
 * capability the revision is dropped with a one-time warning so the original
 * arguments execute unchanged.
 */
export function applyToolArgsRevision(
  event: ToolCallEvent,
  modifiedArgs: Record<string, unknown> | undefined,
  kind: HookHostKind,
  capabilities: HostCapabilities,
  warn: (message: string) => void = warnMissingToolArgsRewriteCapability,
): ToolCallEventResult | void {
  if (!modifiedArgs || Object.keys(modifiedArgs).length === 0) {
    return;
  }

  if (!capabilities.toolArgsRewrite) {
    warn(
      `[pi-yaml-hooks] action: modify supplied replacement arguments for "${event.toolName}", but this ${kind} SDK exposes no tool-argument rewriting. Original arguments execute unchanged.`,
    );
    return;
  }

  // OMP treats the returned `input` as the raw execution input, while the
  // hook-facing `event.input` is a normalized view that may carry derived
  // gate-only fields (for example a hashline edit's `path`/`paths`). Merging over
  // it is the best source available here; a `modify` hook on such a tool should
  // be verified before it is trusted.
  if (kind === "omp") {
    // OMP >= 18 replaces the executed arguments when the handler returns `input`.
    return { input: mergeToolArgs(event.input, modifiedArgs) } as unknown as ToolCallEventResult;
  }

  // Pi retains the original input object for execution; preserve its identity.
  Object.assign(event.input, modifiedArgs);
  return;
}

const warnedMissingToolArgsRewrite = new Set<string>();

function warnMissingToolArgsRewriteCapability(message: string): void {
  if (warnedMissingToolArgsRewrite.has(message)) {
    return;
  }
  warnedMissingToolArgsRewrite.add(message);
  // eslint-disable-next-line no-console
  console.warn(message);
  getPiHooksLogger().warn("adapter_tool_args_rewrite_skipped", message, {});
}

export function reportDispatchFailure(
  logger: ReturnType<typeof getPiHooksLogger>,
  context: {
    cwd: string;
    event: string;
    sessionId?: string;
    details?: Record<string, unknown>;
  },
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  logger.error("adapter_dispatch", "PI adapter dispatch failed.", {
    cwd: context.cwd,
    event: context.event,
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    details: { ...(context.details ?? {}), error: message },
  });
  // eslint-disable-next-line no-console
  console.error(`[pi-yaml-hooks] ${context.event} dispatch failed: ${message}`);
}
