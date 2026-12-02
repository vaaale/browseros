// Service daemon types — framework-free (no server-only import), shared between
// server-side registry/manager code, worker entrypoints, and the Settings UI.
// See user-specs/002-service-daemons/spec.md for the full architecture.

import type { Worker } from "node:worker_threads";
import type { DeploymentMode, ToolDeclaration, ToolGroupDeclaration, ToolInvocation, ToolInvocationResult } from "./serviceToolTypes";
import type { EventRecord } from "@/lib/events/types";
import type { EventEmitDeclaration } from "@/os/types";

// Re-exported so worker-facing code (ServiceManager, worker entrypoints, test
// fixtures) can import the tool declaration shape from the same module as the
// rest of the service protocol (039-service-tool-exposure T001).
export type { ToolDeclaration, ToolGroupDeclaration } from "./serviceToolTypes";

// ── Manifest (services/<id>/service.json) ──────────────────────────────────

export interface ServiceSettingsRegistration {
  label: string;
  icon?: string;
  order?: number;
  /** If set, the Settings UI renders this custom config app instead of the
   *  default JSON-Schema-driven config panel. */
  configApp?: string;
}

export interface ServiceManifest {
  /** Unique service identifier — must match the containing directory name. */
  id: string;
  name: string;
  /** Semver version string. */
  version: string;
  description?: string;
  /** Path to the entrypoint (JS/TS file), relative to the services/<id>/ dir. */
  entry: string;
  /** Optional JSON Schema describing the service's user-configurable settings. */
  configSchema?: Record<string, unknown>;
  /** Keys of `<id>.json` (the file `configSchema` describes) whose values are
   *  secrets — as an item settings panel's `secretFields`: masked in every
   *  answer of `/api/services/<id>/config`, kept by a blank save, and redacted
   *  from the log wherever they appear (src/lib/config/mask.ts,
   *  src/lib/config/secret-values.ts). */
  secretFields?: string[];
  /** Service IDs that must be running before this service starts. */
  dependencies?: string[];
  settingsRegistration?: ServiceSettingsRegistration;
  /** Opt-in to native tool exposure (039-service-tool-exposure, ADR-002).
   *  Absent ⇒ `"default"` (no tools; pre-existing behavior, unchanged). */
  deploymentMode?: DeploymentMode;
  /** The tool group(s) this item contributes (041-tool-groups, ADR-5).
   *  REQUIRED when `deploymentMode === "tools"` — its tools appear under these
   *  headings in the assistant's prompt and in Settings → Tools, replacing the
   *  old catch-all "Service Tools" bucket. Validated at install. */
  toolGroups?: ToolGroupDeclaration[];
  /** 034-event-notification-system: event-type namespace prefixes (each a
   *  "prefix.*" pattern or exact type) this service is interested in.
   *  **Advisory only since 037 (Event Namespace Relaxation)** — registration
   *  is no longer namespace-gated, so this documents intent rather than
   *  granting access. Any service may register a handler for any type. */
  eventNamespaces?: string[];
  /** 086: the event types this service emits (type, displayName, description,
   *  and the payload field that holds a VFS path) — what Settings → Associations
   *  lists before one has ever been emitted. */
  emits?: EventEmitDeclaration[];
}

// ── Runtime state ────────────────────────────────────────────────────────────

export type ServiceState = "stopped" | "running" | "restarting" | "crashed" | "corrupted";

export interface ServiceDefinition {
  id: string;
  manifest: ServiceManifest;
  state: ServiceState;
  /** The live worker thread, present only while state is "running"/"restarting". */
  worker: Worker | null;
  /** Absolute path to dataDir()/config/<id> (symlink to the item's config/). */
  configDirPath: string;
  /** Absolute path to dataDir()/logs/services/<id>.log. */
  logsPath: string;
  /** Consecutive crash count since the last clean start; resets on `initialized`. */
  restartCount: number;
  /** Discovered from the worker's `bound` message, if the service binds a port. */
  boundPort: number | null;
  boundHost: string | null;
  /** True once dataDir()/system/services/<id> symlink exists (installed vs source). */
  installed: boolean;
  /** Absolute path to the source item directory (one of the user's marketplaces, or a marketplace clone). */
  itemPath: string;
  /** Set when service.json could not be (re-)loaded after install (FR error handling). */
  corruptedReason?: string;
  /** Human-readable reason the most recent start/crash failed (port conflict,
   *  reserved-port collision, startup timeout, crash). Cleared on the next
   *  successful start. Distinct from corruptedReason: this is a transient,
   *  retryable condition (state stays "stopped"/"crashed"), not a structural
   *  manifest problem that blocks Start entirely. */
  lastError?: string;
}

export interface CrashRecoveryPolicy {
  /** Maximum number of restart attempts before stopping permanently. Default 5. */
  maxRestarts: number;
  /** Initial backoff in milliseconds. Default 1000. */
  backoffMs: number;
  /** Exponential backoff multiplier. Default 2. */
  backoffMultiplier: number;
}

export const DEFAULT_CRASH_RECOVERY_POLICY: CrashRecoveryPolicy = {
  maxRestarts: 5,
  backoffMs: 1000,
  backoffMultiplier: 2,
};

/** CH-015 — configurable start/stop timeouts. 0 disables waiting. */
export interface ServiceTimeouts {
  startupTimeoutMs: number;
  shutdownTimeoutMs: number;
}

export const DEFAULT_SERVICE_TIMEOUTS: ServiceTimeouts = {
  startupTimeoutMs: 30_000,
  shutdownTimeoutMs: 30_000,
};

// ── Worker IPC protocol ──────────────────────────────────────────────────────

/** 034-event-notification-system: payload of a Main→Worker `event_dispatch`
 *  message — the kernel's dispatch engine invoking one of the service's
 *  headless handlers. `callId` is the exactly-once-settle guard: the worker
 *  should echo it back on its eventual ack (`POST /api/events/:id/ack`,
 *  optional `callId` field) so a late/duplicate ack for a since-superseded
 *  attempt can be told apart from the one currently outstanding. */
export interface EventDispatchPayload {
  callId: string;
  eventId: string;
  handlerId: string;
  record: EventRecord;
}

/** 034-event-notification-system: payload of a Worker→Main `handler_declare`
 *  message — a service declares a headless handler it wants the kernel to
 *  invoke on emission (ADR-3: runtime-declared, not manifest-declared).
 *  Mirrors `tool_declare`'s shape. */
export interface HandlerDeclarePayload {
  callId: string;
  handlerId: string;
  eventType: string;
  displayName: string;
  description?: string;
  icon?: string;
  timeoutMs?: number;
}

export type MainToWorkerMessage =
  | { type: "initialize"; configDirPath: string; logsPath: string; serviceId: string }
  | { type: "dispose" }
  | { type: "restart"; reason: string }
  // 039-service-tool-exposure: dispatch a tool invocation to the worker;
  // callId (on the payload) correlates the eventual tool_result/tool_error.
  | { type: "tool_call"; payload: ToolInvocation }
  // 034-event-notification-system: invoke one of the worker's declared
  // headless handlers. The worker acks asynchronously over loopback HTTP
  // (design.md §3.5/R1) — there is no `event_dispatch_result` reply message.
  | { type: "event_dispatch"; payload: EventDispatchPayload };

export type WorkerToMainMessage =
  | { type: "initialized" }
  | { type: "bound"; port: number; host: string }
  | { type: "error"; message: string; stack?: string }
  | { type: "disposed" }
  | { type: "log"; level: "info" | "warn" | "error"; message: string }
  | { type: "crash"; error: string; stack?: string }
  // 039-service-tool-exposure: a service (deploymentMode: "tools") declares a
  // tool it wants exposed; callId lets ServiceManager ack/log the specific
  // declaration even though tool_declare itself has no response message.
  | { type: "tool_declare"; payload: { declaration: ToolDeclaration; callId: string } }
  | { type: "tool_result"; payload: ToolInvocationResult }
  | { type: "tool_error"; payload: ToolInvocationResult }
  // 034-event-notification-system: a service declares a headless handler at
  // startup (ADR-3). Re-declaring the same handlerId is an idempotent upsert.
  | { type: "handler_declare"; payload: HandlerDeclarePayload };

// ── Runtime state file (dataDir()/system/config/<id>/runtime.json) ──────────
// Written by the service manager after a `bound` message, and removed whenever
// the service is not bound — a start, a stop, a crash. It exists ONLY while the
// worker is bound: the Supervisor forwards the service's socket to its port.
// Separate from the item's own user config files — never user-edited, and never
// shipped in an item's config/ defaults (install does not seed it).

export const RUNTIME_STATE_FILE = "runtime.json";

export interface RuntimeState {
  port: number;
  host: string;
}

// ── Settings UI status shape (served over /api/services + /api/services/events) ─

export interface ServiceStatusView {
  id: string;
  manifest: ServiceManifest;
  state: ServiceState;
  installed: boolean;
  restartCount: number;
  boundPort: number | null;
  boundHost: string | null;
  corruptedReason?: string;
  lastError?: string;
}

/** Shared mapper from internal runtime state to the shape served over
 *  /api/services + /api/services/[id] + /api/services/events. */
export function toServiceStatusView(def: ServiceDefinition): ServiceStatusView {
  return {
    id: def.id,
    manifest: def.manifest,
    state: def.state,
    installed: def.installed,
    restartCount: def.restartCount,
    boundPort: def.boundPort,
    boundHost: def.boundHost,
    corruptedReason: def.corruptedReason,
    lastError: def.lastError,
  };
}

export type ServiceRegistryEvent =
  | { type: "service:status:changed"; id: string; state: ServiceState; error?: string }
  | { type: "service:crash"; id: string; error: string; stack?: string; restartCount: number }
  | { type: "service:bound"; id: string; port: number; host: string }
  | { type: "service:unbound"; id: string }
  | { type: "service:installed"; id: string }
  | { type: "service:uninstalled"; id: string };
