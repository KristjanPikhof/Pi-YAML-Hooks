/**
 * PI HostAdapter implementation. Provides the runtime-facing surface that the
 * core hooks runtime calls into for bash execution, follow-up prompts, UI
 * notifications, confirmations, and status updates.
 *
 * Extracted from the original `adapter.ts` as part of the P0/P1 refactor; the
 * behaviour is unchanged and the public symbol (`createHostAdapter`) is still
 * re-exported through `./adapter.ts` so existing import sites continue to work.
 */

import type { Readable } from "node:stream";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { executeBashHook } from "../core/bash-executor.js";
import type { BashExecutionRequest, BashHookResult } from "../core/bash-types.js";
import { getHookHostProfile } from "../core/host-profile.js";
import type { HookHostKind } from "../core/host-profile.js";
import { detectHostCapabilities, type HostCapabilities } from "./host-capabilities.js";
import { getPiHooksLogger } from "../core/logger.js";
import { OMP_SYNCHRONOUS_BASH_BUDGET_MS } from "../core/runtime.js";
import type { HookNotifyLevel, HostAdapter, HostDeliveryResult } from "../core/types.js";
import { getRootSessionId } from "./session-lineage.js";

/**
 * P3-2: prefer the SDK's `ReadonlySessionManager` shape via the canonical
 * accessor on `ExtensionContext`. The SDK defines `ReadonlySessionManager`
 * in `core/session-manager.ts` but does not re-export it from the package
 * root, and `package.json#exports` blocks deep subpath imports under
 * `moduleResolution: "NodeNext"`. Indexing `ExtensionContext["sessionManager"]`
 * is the SDK's only public surface for this type, so we use it directly
 * rather than maintain a hand-rolled `Pick<SessionManager, ...>` mirror.
 */
export type ReadonlySessionManager = ExtensionContext["sessionManager"];

export interface HostAdapterOptions {
  readonly capabilities?: HostCapabilities;
  readonly rpcInput?: Readable;
  readonly scheduleDeadline?: (callback: () => void, delayMs: number) => () => void;
}

interface OmpConfirmationUi {
  confirm(
    title: string,
    message: string,
    options: { readonly timeout: number; readonly signal: AbortSignal },
  ): boolean | Promise<boolean>;
}

export function createHostAdapter(
  pi: ExtensionAPI,
  projectDir: string,
  getSessionManager: () => ReadonlySessionManager | undefined,
  getContext: () => ExtensionContext | undefined,
  options: HostAdapterOptions = {},
): HostAdapter {
  const logger = getPiHooksLogger();
  const isOmp = getHookHostProfile().kind === "omp";
  const hostKind: HookHostKind = isOmp ? "omp" : "pi";
  const capabilities = options.capabilities ?? detectHostCapabilities(hostKind);
  const scheduleDeadline = options.scheduleDeadline ?? ((callback: () => void, delayMs: number): (() => void) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  });
  // Once-per-missing-capability warning flags. We log a single warning per
  // process lifetime instead of spamming on every hook invocation when the
  // host's UI surface is absent (ctx.hasUI is false) or ctx has not yet been
  // captured before the first event. RPC mode can expose UI in Pi >=0.79, so
  // UI actions are capability-gated by ctx.hasUI/ctx.ui methods, not mode.
  const warnedPromptSkips = new Set<string>();
  let warnedNoNotify = false;
  let warnedNoConfirm = false;
  let warnedNoSetStatus = false;

  return {
    // PI only exposes abort on the current ExtensionContext; we do not have
    // a cross-session abort channel. When the runtime asks us to abort a
    // session that isn't the currently-active one, the call is a no-op.
    // The runtime's `action: stop` handling triggers this from inside a handler,
    // at which point the current ctx IS the right session, so the common
    // case works.
    abort: (sessionId: string) => {
      // P2 #20: surface a debug line so operators relying on `action: stop`
      // for tool.after.* / session.idle hooks can see why the session
      // wasn't aborted (PI has no extension-side abort outside tool_call).
      debugLog(
        `abort requested for session ${sessionId}: handled via tool_call block result for pre-tool hooks; ` +
          `action: stop on tool.after.* or session.idle is a no-op on PI.`,
      );
    },
    getRootSessionId: (sessionId: string): string => getRootSessionId(sessionId, getSessionManager(), hostKind),
    runBash: (request: BashExecutionRequest): Promise<BashHookResult> =>
      executeBashHook({ ...request, projectDir: request.projectDir || projectDir }),
    sendPrompt: (sessionId, text, event) => {
      // sendUserMessage always targets the live session. Check before sending.
      const currentSessionId = safeGetSessionId(getSessionManager());
      if (!currentSessionId || currentSessionId !== sessionId) {
        const details = {
          requestedSessionId: sessionId,
          ...(currentSessionId ? { currentSessionId } : {}),
        };
        logger.debug("host_send_prompt", "The current session changed before delivery.", { cwd: projectDir, sessionId, details });
        return { status: "degraded", reason: "current_session_only", details };
      }

      const mode = (getContext() as { mode?: unknown } | undefined)?.mode;
      if ((mode === "print" || mode === "json") &&
          (event === "session.created" || (isOmp && event === "session.idle"))) {
        if (!warnedPromptSkips.has(event)) {
          const advice = event === "session.created"
            ? "Use user.prompt.submit for initial context."
            : "Use tool.after.* for in-turn prompts or bash: for direct work.";
          console.warn(`[pi-yaml-hooks] Skipped tool: on ${event} in ${mode} mode. ${advice}`);
          warnedPromptSkips.add(event);
        }
        return { status: "degraded", reason: "one_shot_mode" };
      }

      const deliverAs = resolvePromptDelivery(hostKind, capabilities);
      const fields = { cwd: projectDir, sessionId, details: { deliverAs } };
      // The prompt and host errors can contain the original, unredacted arguments.
      const reportFailure = (error: unknown) => {
        const stale = isStaleSessionBoundError(error);
        const dropped = error instanceof Error && error.name === "PromptDroppedError";
        logger.error("host_send_prompt", "sendUserMessage failed.", {
          ...fields, details: { deliverAs, staleSessionContext: stale, error: dropped ? "PromptDroppedError" : "send_failed" },
        });
        return stale;
      };
      try {
        const send = (pi as unknown as PromptDeliveryApi).sendUserMessage(text, { deliverAs });
        if (send) {
          // An idle OMP aside runs a whole turn. Waiting here can block that
          // turn's own idle hook. Retrying a failed send can duplicate it.
          void send.then(
            () => logger.info("host_send_prompt", "Host accepted the follow-up prompt.", fields),
            reportFailure,
          );
          return { status: "pending" };
        }
        return { status: "accepted" };
      } catch (error) {
        if (reportFailure(error)) return { status: "degraded", reason: "stale_session_context" };
        throw new Error("sendUserMessage failed.", { cause: error });
      }
    },
    notify: (text: string, level?: HookNotifyLevel): HostDeliveryResult => {
      // PI's ctx.ui.notify only supports "info" | "warning" | "error".
      // We collapse our "success" level into "info" so the YAML schema
      // stays aligned with common notification systems; if PI adds a
      // native success level in the future we'll forward it verbatim.
      const ctx = getContext();
      if (!ctx?.hasUI || typeof ctx.ui?.notify !== "function") {
        if (!warnedNoNotify) {
          // eslint-disable-next-line no-console
          console.warn(
            "[pi-yaml-hooks] notify action skipped: PI UI surface unavailable for this context.",
          );
          logger.warn("host_notify", "notify action skipped because PI UI surface is unavailable.", {
            cwd: projectDir,
          });
          warnedNoNotify = true;
        }
        return {
          status: "degraded",
          reason: "ui_unavailable",
          details: { text, level: level ?? "info" },
        };
      }
      const piLevel: "info" | "warning" | "error" =
        level === "warning" || level === "error" ? level : "info";
      try {
        ctx.ui.notify(text, piLevel);
        logger.info("host_notify", "Delivered UI notification.", {
          cwd: projectDir,
          details: { text, level: piLevel },
        });
        return { status: "accepted" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error("host_notify", "UI notification failed.", {
          cwd: projectDir,
          details: { text, level: piLevel, error: message, staleSessionContext: isStaleSessionBoundError(error) },
        });
        if (isStaleSessionBoundError(error)) {
          return {
            status: "degraded",
            reason: "stale_session_context",
            details: { text, level: piLevel, error: message },
          };
        }
        throw new Error(`ui.notify failed: ${message}`);
      }
    },
    confirm: async (request): Promise<boolean> => {
      const ctx = getContext();
      const rpc = (ctx as { mode?: unknown } | undefined)?.mode === "rpc";
      // Pi binds before attaching RPC input. Neither host can answer after EOF.
      if (rpc && !request.liveTransition &&
          (request.event === "session.deleted" || (!isOmp && request.event === "session.created"))) {
        console.warn(`[pi-yaml-hooks] Cannot confirm ${request.event} at this RPC boundary. Skipping the rest of this hook.`);
        return false;
      }
      if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
        const autoApprove = !rpc && !ctx?.hasUI && process.env.PI_YAML_HOOKS_CONFIRM_AUTO_APPROVE === "1" &&
          (!request.event || request.event.startsWith("tool.before."));
        if (!warnedNoConfirm) {
          const outcome = autoApprove ? "auto-approved by headless opt-in" : "denied";
          console.warn(`[pi-yaml-hooks] Confirmation ${outcome}. No usable confirmation UI.`);
          logger.warn("host_confirm", "No usable confirmation UI.", {
            cwd: projectDir,
            details: { autoApprove },
          });
          warnedNoConfirm = true;
        }
        return autoApprove;
      }
      try {
        const title = request.title ?? "Confirm";
        // Pi's confirm ABI remains the original two positional arguments.
        // OMP 17 accepts a structural third options argument; its signal
        // closes the dialog when our deadline wins, while the local race
        // guarantees a fail-closed result even if the host ignores it.
        const ompTimeout = Math.min(
          request.timeout ?? OMP_SYNCHRONOUS_BASH_BUDGET_MS,
          OMP_SYNCHRONOUS_BASH_BUDGET_MS,
        );
        let approved: boolean;
        if (!isOmp) {
          const ask = () => ctx.ui.confirm(title, request.message);
          approved = rpc ? await confirmWhileConnected(options.rpcInput ?? process.stdin, ask) : await ask();
        } else if (ompTimeout <= 0) {
          approved = false;
        } else {
          approved = await confirmOmpWithDeadline(
            ctx.ui as unknown as OmpConfirmationUi,
            title,
            request.message,
            ompTimeout,
            scheduleDeadline,
          );
        }
        logger.info("host_confirm", "Completed UI confirmation request.", {
          cwd: projectDir,
          details: { title, message: request.message, approved, ...(isOmp ? { timeout: ompTimeout } : {}) },
        });
        return approved;
      } catch (error) {
        logger.error("host_confirm", "UI confirmation failed.", {
          cwd: projectDir,
          details: { title: request.title ?? "Confirm", message: request.message, error: error instanceof Error ? error.message : String(error) },
        });
        debugLog(`ui.confirm failed: ${error instanceof Error ? error.message : String(error)}`);
        // Errors from the UI surface (dismissed, aborted) fall through as
        // "not approved" so the runtime's block semantics still fire when
        // the hook is pre-tool.
        return false;
      }
    },
    setStatus: (hookId: string, text: string): HostDeliveryResult => {
      const ctx = getContext();
      if (!ctx?.hasUI || typeof ctx.ui?.setStatus !== "function") {
        if (!warnedNoSetStatus) {
          // eslint-disable-next-line no-console
          console.warn(
            "[pi-yaml-hooks] setStatus action skipped: PI UI surface unavailable for this context.",
          );
          logger.warn("host_set_status", "setStatus action skipped because PI UI surface is unavailable.", {
            cwd: projectDir,
          });
          warnedNoSetStatus = true;
        }
        return {
          status: "degraded",
          reason: "ui_unavailable",
          details: { hookId, text },
        };
      }
      try {
        // PI clears a status slot when text is undefined. We expose a plain
        // string-only API at the hook layer and collapse empty strings to
        // "clear" so YAML authors can write `setStatus: ""` to reset.
        ctx.ui.setStatus(hookId, text.length > 0 ? text : undefined);
        logger.info("host_set_status", "Updated PI status surface.", {
          cwd: projectDir,
          details: { hookId, text },
        });
        return { status: "accepted" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error("host_set_status", "Updating PI status surface failed.", {
          cwd: projectDir,
          details: { hookId, text, error: message, staleSessionContext: isStaleSessionBoundError(error) },
        });
        if (isStaleSessionBoundError(error)) {
          return {
            status: "degraded",
            reason: "stale_session_context",
            details: { hookId, text, error: message },
          };
        }
        throw new Error(`ui.setStatus failed: ${message}`);
      }
    },
  };
}

// Pi waits for pending handlers before session_shutdown. Its two-argument
// dialog may still be waiting for input after the RPC client goes away.
async function confirmWhileConnected(input: Readable, ask: () => Promise<boolean>): Promise<boolean> {
  if (input.readableEnded || input.destroyed) return false;
  let disconnected!: () => void;
  const closed = new Promise<boolean>(resolve => { disconnected = () => resolve(false); });
  input.once("end", disconnected);
  input.once("close", disconnected);
  try {
    return await Promise.race([ask(), closed]);
  } finally {
    input.off("end", disconnected);
    input.off("close", disconnected);
  }
}

async function confirmOmpWithDeadline(
  ui: OmpConfirmationUi,
  title: string,
  message: string,
  timeout: number,
  scheduleDeadline: NonNullable<HostAdapterOptions["scheduleDeadline"]>,
): Promise<boolean> {
  const abortController = new AbortController();
  const confirmation = Promise.resolve().then(() =>
    ui.confirm(title, message, {
      timeout,
      signal: abortController.signal,
    }),
  );
  let cancelDeadline = (): void => {};
  const deadline = new Promise<boolean>((resolve) => {
    cancelDeadline = scheduleDeadline(() => {
      abortController.abort();
      resolve(false);
    }, timeout);
  });

  try {
    // Promise.race installs fulfillment and rejection handlers on the
    // confirmation promise, so a host that settles after the deadline cannot
    // create an unhandled rejection or change the already-denied result.
    return await Promise.race([confirmation, deadline]);
  } finally {
    cancelDeadline();
  }
}

/**
 * Read a session id from a (possibly missing) PI `ReadonlySessionManager`,
 * tolerating both throws and empty strings. Used by the adapter handlers and
 * the host adapter's `sendPrompt` to detect session replacement.
 */
export function safeGetSessionId(sessionManager: ReadonlySessionManager | undefined): string | undefined {
  if (!sessionManager) return undefined;
  try {
    const id = sessionManager.getSessionId();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Heuristic detection of stale-session errors emitted by the PI SDK when an
 * extension uses a captured `ctx`/`pi` after `newSession`/`fork`/`switchSession`/`reload`.
 * Pinned by `adapter.test.ts` against known SDK error messages so it does not
 * silently drift if the SDK rewrites the wording (P2-9).
 */
export function isStaleSessionBoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /stale|invalidated|replaced session|session-bound/i.test(message);
}

export function debugLog(message: string): void {
  if (process.env.PI_YAML_HOOKS_DEBUG) {
    getPiHooksLogger().debug("adapter_debug", message);
    // eslint-disable-next-line no-console
    console.warn(`[pi-yaml-hooks] ${message}`);
  }
}

/** Narrow view of the message API so both Pi and OMP option unions type-check. */
interface PromptDeliveryApi {
  sendUserMessage(content: string, options?: { deliverAs?: string }): void | Promise<void>;
}

/**
 * `tool:` actions queue a follow-up prompt in the current session. OMP >= 18
 * adds the non-interrupting `aside` delivery mode (injected at the next step
 * boundary, and it still starts a turn when idle); older OMP and Pi keep the
 * long-standing `followUp` queueing.
 */
export function resolvePromptDelivery(
  kind: HookHostKind,
  capabilities: HostCapabilities,
): "followUp" | "aside" {
  return kind === "omp" && capabilities.asideDelivery ? "aside" : "followUp";
}
