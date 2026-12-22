/** Map native session and turn signals to created, idle and deleted hooks. */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeSwitchEvent,
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

import type { getPiHooksLogger } from "../core/logger.js";
import type { BashSessionMetadata } from "../core/bash-types.js";
import type { HookHostKind } from "../core/host-profile.js";
import type { RuntimeRegistry } from "./runtime-registry.js";
import {
  buildSessionCreatedEvent,
  buildSessionDeletedEvent,
  buildSessionIdleEvent,
  extractReason,
} from "./event-mappers.js";
import { safeGetSessionId } from "./host-adapter.js";
import { getRootSessionId } from "./session-lineage.js";
import { captureSessionMetadata, isOmpSubagent } from "./session-metadata.js";

// Reserve at least 500 ms of OMP's two-second shutdown window for deletion hooks.
const IDLE_DRAIN_MS = 1_500;

export interface SessionLifecycleDeps extends Pick<RuntimeRegistry, "getRuntimeFor" | "rememberContext" | "capabilities"> {
  logger: ReturnType<typeof getPiHooksLogger>;
  /** Shared dispatch-failure reporter for adapter handlers. */
  reportDispatchFailure(
    logger: ReturnType<typeof getPiHooksLogger>,
    context: {
      cwd: string;
      event: string;
      sessionId?: string;
      details?: Record<string, unknown>;
    },
    error: unknown,
  ): void;
}

function installIdleHandlers(pi: ExtensionAPI, deps: SessionLifecycleDeps, hostKind: HookHostKind) {
  const { getRuntimeFor, rememberContext, capabilities, logger, reportDispatchFailure } = deps;
  const pendingIdle = new Map<string, Promise<void>>();
  let dispatched = false;
  let stoppedSessionId: string | undefined;

  pi.on("agent_start", () => {
    dispatched = false;
    stoppedSessionId = undefined;
  });

  async function dispatchIdle(ctx: ExtensionContext, expectedSessionId?: string, assistantStopped = false): Promise<void> {
    if (dispatched) return;
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId || (expectedSessionId && sessionId !== expectedSessionId)) return;
    const legacyStop = capabilities.busyAtAgentEnd && assistantStopped;
    if (!ctx.isIdle?.() && !legacyStop) return;
    if (ctx.hasPendingMessages?.()) return;

    const metadata = captureSessionMetadata(ctx, hostKind, pi);
    rememberContext(ctx.cwd, ctx);
    dispatched = true;
    let pending: Promise<void> | undefined;
    try {
      const runtime = getRuntimeFor(ctx.cwd);
      // OMP and older Pi can start another turn without awaiting agent_end.
      // Consume the prior snapshot first, even if its handler reported a failure.
      const previous = pendingIdle.get(sessionId);
      const dispatch = () => runtime.event(buildSessionIdleEvent(sessionId, metadata));
      pending = previous ? previous.then(dispatch, dispatch) : dispatch();
      pendingIdle.set(sessionId, pending);
      await pending;
    } catch (error) {
      reportDispatchFailure(logger, { cwd: ctx.cwd, event: "session.idle", sessionId }, error);
    } finally {
      if (pendingIdle.get(sessionId) === pending) pendingIdle.delete(sessionId);
    }
  }

  // Neither event exists in all supported SDKs. Pi settles after retries;
  // OMP signals a real stop before agent_end on top-level sessions.
  const events = pi as unknown as {
    on(event: "session_stop" | "agent_settled", handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
  };
  if (hostKind === "omp") {
    events.on("session_stop", (_event, ctx) => {
      stoppedSessionId = safeGetSessionId(ctx.sessionManager);
    });
  } else {
    events.on("agent_settled", (_event, ctx) => dispatchIdle(ctx));
  }

  pi.on("agent_end", async (event, ctx) => {
    // Keep the stop signal across pauses. Subagents skip session_stop.
    if ("willContinue" in event && event.willContinue === true) return;
    const candidate = stoppedSessionId;
    stoppedSessionId = undefined;
    if (hostKind === "omp" && !candidate && !isOmpSubagent(ctx)) return;

    const last = event.messages?.at(-1);
    await dispatchIdle(ctx, candidate, last?.role === "assistant" && last.stopReason === "stop");
  });
  return pendingIdle;
}

export function installSessionLifecycleHandlers(
  pi: ExtensionAPI,
  deps: SessionLifecycleDeps,
  hostKind: HookHostKind = "pi",
): void {
  const { getRuntimeFor, rememberContext, logger, reportDispatchFailure } = deps;
  const pendingIdle = installIdleHandlers(pi, deps, hostKind);

  // P1 #4 fix: PI emits both session_before_switch AND session_shutdown for
  // the same logical /new, /resume, /fork transition. Track which session
  // ids we have already fired session.deleted for so cleanup hooks do not
  // double-run. Entries are cleared shortly after to keep the set bounded.
  const deletedSessionIds = new Set<string>();
  let lastLifecycleHandledOmpSessionId: string | undefined;
  let pendingOmpSwitch:
    | { readonly cwd: string; readonly sessionId: string; readonly reason?: string; readonly sessionMetadata: BashSessionMetadata }
    | undefined;
  function markSessionDeleted(sessionId: string): boolean {
    if (deletedSessionIds.has(sessionId)) return false;
    deletedSessionIds.add(sessionId);
    if (lastLifecycleHandledOmpSessionId === sessionId) lastLifecycleHandledOmpSessionId = undefined;
    // Drop the marker after a few seconds — long enough to absorb the
    // before_switch/shutdown pair, short enough not to leak forever.
    setTimeout(() => deletedSessionIds.delete(sessionId), 5_000).unref?.();
    return true;
  }

  const dispatchSessionDeleted = async (
    cwd: string,
    sessionId: string,
    reason: string | undefined,
    sessionMetadata: BashSessionMetadata,
    details?: Record<string, unknown>,
  ): Promise<void> => {
    if (!markSessionDeleted(sessionId)) return;
    try {
      const idle = pendingIdle.get(sessionId);
      if (idle) await waitForIdle(idle);
      const runtime = getRuntimeFor(cwd);
      await runtime.event(buildSessionDeletedEvent(sessionId, reason, sessionMetadata));
    } catch (error) {
      reportDispatchFailure(
        logger,
        {
          cwd,
          event: "session.deleted",
          sessionId,
          ...(details ? { details } : reason ? { details: { reason } } : {}),
        },
        error,
      );
    }
  };

  const dispatchSessionCreated = async (ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
    if (hostKind === "omp") {
      if (lastLifecycleHandledOmpSessionId === sessionId) return;
      lastLifecycleHandledOmpSessionId = sessionId;
    }

    try {
      const runtime = getRuntimeFor(ctx.cwd);
      await runtime.event(buildSessionCreatedEvent(sessionId, sessionMetadata));
    } catch (error) {
      reportDispatchFailure(logger, { cwd: ctx.cwd, event: "session.created", sessionId }, error);
    }
  };

  // ---- session_start ----
  // Pi exposes explicit new/startup reasons. OMP's startup may be reasonless;
  // explicit non-create reasons are marked handled so a following reasonless
  // start cannot misclassify reload/resume/fork as startup.
  //
  // OMP 18 removed the "handoff" switch reason entirely (its shared
  // SessionBeforeSwitchEvent/SessionSwitchEvent reasons are now exactly
  // "new" | "resume" | "fork"). A handoff therefore arrives as one of those
  // values and is intentionally unmapped as a distinct lifecycle reason: it
  // never creates a session, and deletion still runs through the
  // before_switch/switch pair below.
  pi.on("session_start", async (event: SessionStartEvent, ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    const reason = extractReason(event);
    if (hostKind === "pi") {
      if (reason !== "new" && reason !== "startup") return;
    } else if (reason !== undefined && reason !== "new" && reason !== "startup") {
      const sessionId = safeGetSessionId(ctx.sessionManager);
      if (sessionId) lastLifecycleHandledOmpSessionId = sessionId;
      return;
    }
    await dispatchSessionCreated(ctx);
  });

  if (hostKind === "omp") {
    // OMP-only compatibility event; importing OMP runtime types here would
    // break the Pi 0.74/0.79 SDK matrix this shared adapter must preserve.
    const ompSessionEventApi = pi as unknown as {
      on(
        event: "session_switch",
        handler: (event: { reason?: unknown }, ctx: ExtensionContext) => Promise<void>,
      ): void;
    };
    ompSessionEventApi.on("session_switch", async (event, ctx): Promise<void> => {
      rememberContext(ctx.cwd, ctx);
      const completedSwitch = pendingOmpSwitch;
      pendingOmpSwitch = undefined;
      if (completedSwitch) {
        await dispatchSessionDeleted(
          completedSwitch.cwd,
          completedSwitch.sessionId,
          completedSwitch.reason,
          completedSwitch.sessionMetadata,
          {
            trigger: "session_before_switch",
            ...(completedSwitch.reason ? { reason: completedSwitch.reason } : {}),
          },
        );
      }
      const reason = extractReason(event);
      if (reason === "new") {
        await dispatchSessionCreated(ctx);
        return;
      }

      // OMP emits session_switch after replacing its authoritative manager.
      // Mark the replacement session handled for non-new transitions so the
      // reasonless session_start that follows cannot create it accidentally.
      const sessionId = safeGetSessionId(ctx.sessionManager);
      if (sessionId) lastLifecycleHandledOmpSessionId = sessionId;
    });
  }

  // ---- session_shutdown ----
  // P1-4 fix: forward the SDK's `reason` field on the envelope so hook
  // authors can distinguish a graceful shutdown ("quit") from PI internally
  // tearing down for /new, /resume, /fork, or /reload. session_shutdown
  // also fires on terminal exit; the runtime re-entry after the process
  // dies is harmless.
  pi.on("session_shutdown", async (event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
    if (pendingOmpSwitch?.sessionId === sessionId) pendingOmpSwitch = undefined;
    await dispatchSessionDeleted(ctx.cwd, sessionId, extractReason(event), sessionMetadata);
  });

  // ---- session_before_switch ----
  // Pi dispatches immediately and relies on the shutdown pair dedupe. OMP's
  // aggregate can still be cancelled after this handler returns, so capture
  // its old session and defer deletion until session_switch proves success.
  pi.on("session_before_switch", async (event: SessionBeforeSwitchEvent, ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
    const reason = extractReason(event);
    if (hostKind === "omp") {
      // session_switch has the replacement manager. Even an unused fork
      // needs the old manager's parent link for scoped deletion hooks.
      getRootSessionId(sessionId, ctx.sessionManager, hostKind);
      pendingOmpSwitch = { cwd: ctx.cwd, sessionId, sessionMetadata, ...(reason ? { reason } : {}) };
      return;
    }

    await dispatchSessionDeleted(
      ctx.cwd,
      sessionId,
      reason,
      sessionMetadata,
      { trigger: "session_before_switch", ...(reason ? { reason } : {}) },
    );
  });
}

async function waitForIdle(idle: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, IDLE_DRAIN_MS); });
  try {
    // The agent_end handler reports failures. Cleanup still has to run.
    await Promise.race([idle.catch(() => {}), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
