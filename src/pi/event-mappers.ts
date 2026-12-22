/** Translate Pi and OMP events into host-independent runtime inputs. */

import { fileURLToPath } from "node:url";
import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { BashSessionMetadata } from "../core/bash-types.js";
import type { HookHostKind } from "../core/host-profile.js";
import { getDirectMutationPath, getToolFileChanges } from "../core/tool-paths.js";
import type { FileChange } from "../core/types.js";

import type {
  ToolExecuteAfterInput,
  ToolExecuteBeforeInput,
  ToolExecuteBeforeOutput,
} from "../core/runtime.js";

/** Build the `tool.execute.before` input envelope from a PI `tool_call`. */
export function mapToolCallToBeforeInput(
  event: ToolCallEvent,
  sessionId: string,
  sessionMetadata?: BashSessionMetadata,
): ToolExecuteBeforeInput {
  return {
    tool: event.toolName,
    sessionID: sessionId,
    callID: event.toolCallId,
    ...(sessionMetadata ? { sessionMetadata } : {}),
  };
}

/** Build the `tool.execute.before` output envelope (carries the live args). */
export function mapToolCallToBeforeOutput(event: ToolCallEvent): ToolExecuteBeforeOutput {
  return {
    args: (event.input ?? {}) as Record<string, unknown>,
  };
}

/**
 * Overlay replacement arguments from an `action: modify` hook on the live tool
 * input. Shallow merge: a replacement key wins, untouched keys survive, and an
 * empty revision is a no-op.
 */
export function mergeToolArgs(
  current: Record<string, unknown>,
  revision: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(revision).length === 0) {
    return current;
  }
  return { ...current, ...revision };
}

/**
 * Build the `tool.execute.after` input envelope from a PI `tool_result`.
 *
 * OMP 17's unified `edit` tool accepts hashline/apply-patch text under
 * `input`, while its successful result carries authoritative paths and
 * operations in `details`. Translate those details into the existing
 * direct/multi-edit argument shapes so the core path mapper can preserve
 * file.changed semantics. Pi 1.11 reports the actual spelling of an edited
 * path in the unified patch when it found the file under another name.
 */
export function mapToolResultToAfterInput(
  event: ToolResultEvent,
  sessionId: string,
  sessionMetadata?: BashSessionMetadata,
  hostKind: HookHostKind = "pi",
): ToolExecuteAfterInput {
  const args = normalizeToolResultArgs(event, hostKind);
  const changes = reportedChanges(event, hostKind, args);
  return {
    tool: event.toolName,
    sessionID: sessionId,
    callID: event.toolCallId,
    args,
    ...(changes ? { changes } : {}),
    ...(sessionMetadata ? { sessionMetadata } : {}),
  };
}

type OmpEditResultDetail = {
  readonly path?: unknown;
  readonly sourcePath?: unknown;
  readonly op?: unknown;
  readonly move?: unknown;
  readonly isError?: unknown;
  readonly rejected?: unknown;
  readonly diff?: unknown;
  readonly oldText?: unknown;
  readonly newText?: unknown;
};

type EditToolResult = ToolResultEvent & {
  readonly isError?: unknown;
  readonly details?: OmpEditResultDetail & {
    readonly patch?: unknown;
    readonly perFileResults?: unknown;
  };
};

type WriteToolResult = ToolResultEvent & {
  readonly isError?: unknown;
  readonly details?: {
    readonly resolvedPath?: unknown;
  };
};

const URI_LIKE_PATH_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function reportedChanges(event: ToolResultEvent, host: HookHostKind, args: Record<string, unknown>): FileChange[] | undefined {
  const { toolName, details, isError } = event;
  if (toolName === "patch" || toolName === "apply_patch" || toolName === "multiedit") {
    if (isRecord(details) && Array.isArray(details.perFileResults)) {
      return getToolFileChanges("multiedit", { edits: successfulEdits(details.perFileResults, toolName) });
    }
    return isError === true ? [] : undefined;
  }
  if (host !== "omp") return undefined;

  // A staged AST edit reports its actual files on resolve, sometimes nested
  // in Bash. A stale preview may partially apply and still return an error.
  const files = new Set<string>();
  function collect(tool: unknown, result: unknown): void {
    if (!isRecord(result)) return;
    if (tool === "resolve" && result.action === "apply" && result.sourceToolName === "ast_edit") {
      collect("ast_edit", result.sourceResultDetails);
    }
    if (tool !== "ast_edit" || result.applied !== true || result.totalReplacements === 0 || !Array.isArray(result.files)) return;
    for (const file of result.files) {
      if (typeof file === "string" && file.trim() && !file.includes("\0") && !URI_LIKE_PATH_RE.test(file)) files.add(file);
    }
  }
  if (toolName === "bash" && isRecord(details) && Array.isArray(details.toolCommands)) {
    for (const command of details.toolCommands) {
      if (isRecord(command) && command.mode === "execute") collect(command.tool, command.inner);
    }
  } else {
    collect(toolName, details);
  }
  if (!files.size) return undefined;
  const changes = getToolFileChanges(toolName, args);
  for (const path of files) changes.push({ operation: "modify", path });
  return changes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectedWithoutChanges(detail: OmpEditResultDetail, failed = false): boolean {
  if (!failed && detail.isError !== true && !detail.rejected) return false;
  const { diff, oldText, newText } = detail;
  return !(typeof diff === "string" && diff.length > 0) &&
    !(typeof oldText === "string" && typeof newText === "string" && oldText !== newText);
}

function successfulEdits(results: unknown[], toolName: string): Record<string, unknown>[] {
  return results.filter(isRecord)
    .filter(entry => toolName === "edit" ? !rejectedWithoutChanges(entry) : entry.isError !== true)
    .map(normalizeOmpEditDetail)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function normalizePiPath(args: Record<string, unknown>, path: string): Record<string, unknown> {
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch {
      return withAuthoritativeMutationArgs(args, { edits: [] });
    }
  }
  // Pi's replacements describe text within one file. A path or operation
  // inside an untrusted request entry must not override the patch header.
  const edits = args.edits;
  const textOnly = Array.isArray(edits) && edits.every(edit =>
    edit && typeof edit === "object" && Object.keys(edit).every(key => key === "oldText" || key === "newText"));
  return withAuthoritativeMutationArgs(args, textOnly ? { path, edits } : { path });
}

function normalizeToolResultArgs(event: ToolResultEvent, hostKind: HookHostKind): Record<string, unknown> {
  const args = (event.input ?? {}) as Record<string, unknown>;
  if (event.toolName === "write") {
    const write = event as WriteToolResult;
    const resolvedPath = write.details?.resolvedPath;
    if (
      typeof resolvedPath === "string" &&
      resolvedPath.trim().length > 0 &&
      !URI_LIKE_PATH_RE.test(resolvedPath)
    ) {
      return withAuthoritativeMutationArgs(args, { path: resolvedPath });
    }

    if (hostKind === "pi" && !write.isError && typeof args.path === "string" && args.path.startsWith("file://")) {
      return normalizePiPath(args, args.path);
    }

    const requestedPath = getDirectMutationPath(args);
    if (write.isError === true || (requestedPath !== undefined && URI_LIKE_PATH_RE.test(requestedPath))) {
      return withAuthoritativeMutationArgs(args, { edits: [] });
    }

    return args;
  }
  if (event.toolName !== "edit") return args;

  const edit = event as EditToolResult;
  const details = edit.details ?? {};

  if (Array.isArray(details.perFileResults)) {
    return withAuthoritativeMutationArgs(args, { edits: successfulEdits(details.perFileResults, event.toolName) });
  }

  if (rejectedWithoutChanges(details, edit.isError === true)) {
    return withAuthoritativeMutationArgs(args, { edits: [] });
  }

  const normalizedDetail = normalizeOmpEditDetail(details);
  if (normalizedDetail) return withAuthoritativeMutationArgs(args, normalizedDetail);
  if (hostKind === "pi" && typeof args.path === "string") {
    // Only trust Pi's single-file patch with identical old and new names.
    const patch = details.patch;
    const applied = typeof patch === "string" ? /^--- ([^\r\n]+)\r?\n\+\+\+ \1\r?\n@@ /.exec(patch)?.[1] : undefined;
    if (applied || args.path.startsWith("file://")) return normalizePiPath(args, applied ?? args.path);
  }
  return args;
}

/**
 * Host result details describe what actually reached disk, so requested
 * mutation paths must not survive alongside authoritative results. An empty
 * successful set must also remain a non-empty args envelope (`{ edits: [] }`)
 * so the runtime neither parses the raw request nor falls back to pending args.
 */
function withAuthoritativeMutationArgs(
  args: Record<string, unknown>,
  authoritativeArgs: Record<string, unknown>,
): Record<string, unknown> {
  const {
    edits: _requestedEdits,
    input: _input,
    file: _file,
    filePath: _filePath,
    file_path: _filePathSnake,
    path: _path,
    sourcePath: _sourcePath,
    fromPath: _fromPath,
    move: _move,
    rename: _rename,
    toPath: _toPath,
    op: _op,
    operation: _operation,
    ...safeArgs
  } = args;

  return { ...safeArgs, ...authoritativeArgs };
}

function normalizeOmpEditDetail(detail: OmpEditResultDetail): Record<string, unknown> | undefined {
  if (typeof detail.path !== "string" || detail.path.trim().length === 0) return undefined;

  return {
    path: detail.path,
    ...(typeof detail.sourcePath === "string" ? { sourcePath: detail.sourcePath } : {}),
    ...(typeof detail.op === "string" ? { op: detail.op } : {}),
    ...(typeof detail.move === "string" ? { move: detail.move } : {}),
  };
}

/** Envelope for the runtime `session.idle` dispatch. */
export function buildSessionIdleEvent(sessionId: string, sessionMetadata?: BashSessionMetadata): {
  event: { type: "session.idle"; properties: { sessionID: string } };
  sessionMetadata?: BashSessionMetadata;
} {
  return {
    event: { type: "session.idle", properties: { sessionID: sessionId } },
    ...(sessionMetadata ? { sessionMetadata } : {}),
  };
}

/** Envelope for the runtime `session.created` dispatch. */
export function buildSessionCreatedEvent(sessionId: string, sessionMetadata?: BashSessionMetadata): {
  event: { type: "session.created"; properties: { info: { id: string } } };
  sessionMetadata?: BashSessionMetadata;
} {
  // parentSession may be a path. Leave ID resolution to the lineage walker.
  return {
    event: { type: "session.created", properties: { info: { id: sessionId } } },
    ...(sessionMetadata ? { sessionMetadata } : {}),
  };
}

/**
 * Envelope for the runtime `session.deleted` dispatch. P1-4: we forward the
 * SDK's optional `reason` field on the envelope so hook authors can tell a
 * graceful shutdown apart from PI tearing the session down for /new, /resume,
 * /fork, or /reload.
 */
export function buildSessionDeletedEvent(
  sessionId: string,
  reason: string | undefined,
  sessionMetadata?: BashSessionMetadata,
): {
  event: { type: "session.deleted"; properties: { info: { id: string }; reason?: string } };
  sessionMetadata?: BashSessionMetadata;
} {
  return {
    event: {
      type: "session.deleted",
      properties: {
        info: { id: sessionId },
        ...(reason ? { reason } : {}),
      },
    },
    ...(sessionMetadata ? { sessionMetadata } : {}),
  };
}

/** Read a string `reason` field from any SDK session-lifecycle event, tolerating absence. */
export function extractReason(event: { reason?: unknown } | undefined): string | undefined {
  return typeof event?.reason === "string" ? event.reason : undefined;
}
