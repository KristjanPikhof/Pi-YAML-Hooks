/** Map native session and turn signals to created, idle and deleted hooks. */

import type {
  ExtensionAPI,
  ExtensionContext,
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
    if (hostKind === "omp" && "awaitingAsyncWork" in event && event.awaitingAsyncWork === true) return;
    const candidate = stoppedSessionId;
    stoppedSessionId = undefined;
    const last = event.messages?.at(-1);
    // OMP omits session_stop when an interrupted tool ends the turn.
    const aborted = last?.role === "assistant" && last.stopReason === "aborted";
    if (hostKind === "omp" && !candidate && !aborted && !isOmpSubagent(ctx)) return;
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

  // Deduplicate repeated shutdown signals without suppressing a later visit
  // to the same session, even if the user switches back immediately.
  let lastDeletedSessionId: string | undefined;
  let lastLifecycleHandledOmpSessionId: string | undefined;
  let pendingOmpSwitch:
    | { readonly cwd: string; readonly sessionId: string; readonly reason?: string; readonly sessionMetadata: BashSessionMetadata }
    | undefined;

  const dispatchSessionDeleted = async (
    cwd: string,
    sessionId: string,
    reason: string | undefined,
    sessionMetadata: BashSessionMetadata,
  ): Promise<void> => {
    if (lastDeletedSessionId === sessionId) return;
    lastDeletedSessionId = sessionId;
    if (lastLifecycleHandledOmpSessionId === sessionId) lastLifecycleHandledOmpSessionId = undefined;
    try {
      const idle = pendingIdle.get(sessionId);
      if (idle) await waitForIdle(idle);
      const runtime = getRuntimeFor(cwd);
      await runtime.event({
        ...buildSessionDeletedEvent(sessionId, reason, sessionMetadata),
        liveTransition: ["new", "resume", "fork", "branch", "reload"].includes(reason ?? ""),
      });
    } catch (error) {
      reportDispatchFailure(
        logger,
        {
          cwd,
          event: "session.deleted",
          sessionId,
          ...(reason ? { details: { reason } } : {}),
        },
        error,
      );
    }
  };

  const dispatchSessionCreated = async (ctx: ExtensionContext, liveTransition: boolean): Promise<void> => {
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
      await runtime.event({ ...buildSessionCreatedEvent(sessionId, sessionMetadata), liveTransition });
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
    lastDeletedSessionId = undefined;
    const reason = extractReason(event);
    if (hostKind === "pi") {
      if (reason !== "new" && reason !== "startup") return;
    } else if (reason !== undefined && reason !== "new" && reason !== "startup") {
      const sessionId = safeGetSessionId(ctx.sessionManager);
      if (sessionId) lastLifecycleHandledOmpSessionId = sessionId;
      return;
    }
    await dispatchSessionCreated(ctx, reason === "new");
  });

  if (hostKind === "omp") {
    // OMP replaces its manager before session_switch. Capture the old
    // metadata and ancestry now, but another extension can still cancel.
    // A new turn in the source session means a proposed departure was cancelled.
    pi.on("agent_start", (_event, ctx) => {
      if (pendingOmpSwitch?.sessionId === safeGetSessionId(ctx.sessionManager)) pendingOmpSwitch = undefined;
    });
    type Transition = { reason?: unknown };
    const captureSource = (event: Transition, ctx: ExtensionContext) => {
      rememberContext(ctx.cwd, ctx);
      const sessionId = safeGetSessionId(ctx.sessionManager);
      pendingOmpSwitch = undefined;
      if (!sessionId) return;
      getRootSessionId(sessionId, ctx.sessionManager, hostKind);
      const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
      const reason = extractReason(event);
      pendingOmpSwitch = { cwd: ctx.cwd, sessionId, sessionMetadata, ...(reason ? { reason } : {}) };
    };

    const completeTransition = async (event: Transition, ctx: ExtensionContext): Promise<void> => {
      rememberContext(ctx.cwd, ctx);
      const completedSwitch = pendingOmpSwitch;
      pendingOmpSwitch = undefined;
      const sessionId = safeGetSessionId(ctx.sessionManager);
      if (!sessionId || completedSwitch?.sessionId === sessionId) return;
      if (completedSwitch) {
        await dispatchSessionDeleted(
          completedSwitch.cwd,
          completedSwitch.sessionId,
          completedSwitch.reason ?? extractReason(event),
          completedSwitch.sessionMetadata,
        );
      }
      lastDeletedSessionId = undefined;
      const reason = extractReason(event);
      if (reason === "new") {
        await dispatchSessionCreated(ctx, true);
        return;
      }

      // OMP emits session_switch after replacing its authoritative manager.
      // Mark the replacement session handled for non-new transitions so the
      // reasonless session_start that follows cannot create it accidentally.
      lastLifecycleHandledOmpSessionId = sessionId;
    };

    // OMP forks can bypass the switch pair. Neither pair is portable to Pi.
    const omp = pi as unknown as {
      on(event: string, handler: (event: Transition, ctx: ExtensionContext) => void | Promise<void>): void;
    };
    omp.on("session_before_switch", captureSource);
    omp.on("session_before_branch", captureSource);
    omp.on("session_switch", completeTransition);
    omp.on("session_branch", completeTransition);
  }

  // Pi keeps the old manager alive through shutdown and only emits it
  // when replacement proceeds. A cancelled switch needs no cleanup.
  pi.on("session_shutdown", async (event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> => {
    rememberContext(ctx.cwd, ctx);
    const sessionId = safeGetSessionId(ctx.sessionManager);
    if (!sessionId) return;
    const sessionMetadata = captureSessionMetadata(ctx, hostKind, pi);
    pendingOmpSwitch = undefined;
    await dispatchSessionDeleted(ctx.cwd, sessionId, extractReason(event), sessionMetadata);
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
