import "server-only";
import Ajv, { type ValidateFunction } from "ajv";
import { logger } from "@/lib/logging";
import { LOG, type ToolDeclaration } from "@/core/service/serviceToolTypes";
import type { ToolInvocation, ToolInvocationResult } from "@/core/service/serviceToolTypes";
import type { ToolContext } from "@/lib/assistant/tools";
import type { ToolCallFailureCode } from "@/core/service/workerIpc";
import { listCapabilities, registerAdditionalCapabilities, unregisterCapabilities } from "@/lib/agent/capabilities-registry";
import { BUILTIN_TOOL_GROUPS, groupById, registerToolGroups, unregisterToolGroups } from "@/lib/agent/tool-groups";
import type { ToolGroupDeclaration } from "@/core/service/serviceToolTypes";
import { recordItemFailure } from "@/lib/plugins/status";

// The ONE tool bridge (039-service-tool-exposure, generalized by 062 ADR-5): the
// facade that turns a service's `tool_declare` messages — and an item's
// `sdk.registerTool` calls — into registered tools. Hot-reload-safe singleton,
// mirroring serviceRegistry()/serviceManager() (src/core/service/ServiceRegistry.ts,
// ServiceManager.ts).
//
// A tool's NAME is unique across BOS, services and items (062 FR-009): the
// model calls a tool by name, so two holders of one name were never both
// usable — 039 let the registry keep whichever came last. Registration refuses
// a name, or a group id, another owner holds, naming that owner.
//
// Registration validates each declaration's `inputSchema` with Ajv (compiled
// once, reused on every invocation). `invoke()` re-validates args before
// dispatch (FR-004) and, on a valid call, hands off to a dispatcher registered
// by ServiceManager (which owns the live `Worker` reference) — this indirection
// keeps the bridge free of any import on ServiceManager.ts, avoiding a module
// cycle (ServiceManager already imports THIS module to register/unregister
// tools on lifecycle transitions).

/** Registered by ServiceManager at module load: given a serviceId + a
 *  ToolInvocation, dispatch it (worker IPC) and resolve/reject with the
 *  worker's tool_result/tool_error. The bridge never talks to a Worker
 *  directly — see module comment above. `signal` (039-service-tool-exposure
 *  T033, R10) is the calling run's per-call abort signal — a dispatcher that
 *  forwards it to `waitForToolResult` lets a run-abort or the loop's own
 *  idle-timeout cancel the pending waiter instead of leaking it. */
export type ToolDispatcher = (
  serviceId: string,
  invocation: ToolInvocation,
  signal?: AbortSignal,
) => Promise<ToolInvocationResult>;

/** Who registered a tool: a service (its worker answers it over IPC) or an
 *  item (its plugin's in-process handler answers it). */
export type ToolOwner = { kind: "service"; id: string } | { kind: "item"; id: string };

/** What an item tool's handler is told about its call (062 FR-007). */
export interface ItemToolContext {
  /** Aborts when the run stops or the call's idle timeout fires. */
  signal: AbortSignal;
  /** Progress: shown as the run's tool_progress, and resets the call's idle timeout. */
  onEvent(e: unknown): void;
  conversationId: string;
  agentId: string;
  runId: string;
}

export type InProcessToolHandler = (input: unknown, ctx: Readonly<ItemToolContext>) => Promise<unknown>;

/** One registered tool. */
export interface BridgeTool {
  declaration: ToolDeclaration;
  owner: ToolOwner;
  /** The resolved tool-group id — kept so unregistration can drop a group once
   *  its last member goes (041). */
  groupId: string;
  dispatch: "worker-ipc" | "in-process";
}

export type ToolRefusalReason = "name-shape" | "description" | "name-taken" | "group" | "schema";

/** A registration the bridge refused — its message names the tool, the owner
 *  and why. */
export class ToolRegistrationRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: ToolRefusalReason,
  ) {
    super(message);
    this.name = "ToolRegistrationRefusedError";
  }
}

const ownerLabel = (o: ToolOwner) => `${o.kind} "${o.id}"`;
const ownerKey = (o: ToolOwner) => `${o.kind}:${o.id}`;
const sameOwner = (a: ToolOwner, b: ToolOwner) => a.kind === b.kind && a.id === b.id;

/** What every model provider accepts as a tool name — a name outside it fails
 *  every request that offers it. */
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A group id: a lowercase slug, as a service manifest's (manifestValidator). */
const GROUP_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;

const sameGroup = (a: { name: string; description: string; aliases?: string[] }, b: { name: string; description: string; aliases?: string[] }) =>
  a.name === b.name && a.description === b.description && JSON.stringify(a.aliases ?? []) === JSON.stringify(b.aliases ?? []);

let callCounter = 0;
function nextCallId(): string {
  callCounter += 1;
  return `tool-call-${Date.now()}-${callCounter}`;
}

export class ToolBridge {
  private tools = new Map<string, BridgeTool>();
  private validators = new Map<string, ValidateFunction>();
  private ajv = new Ajv({ strict: false });
  private dispatcher: ToolDispatcher | null = null;
  /** An item tool's in-process handler, by tool name. */
  private handlers = new Map<string, InProcessToolHandler>();
  /** In-process calls running now, by owner: what stops each when its item
   *  unloads. */
  private running = new Map<string, Set<(why: Error) => void>>();

  /** Bumped on every successful register/unregister so consumers (registry.ts's
   *  assistantTools() cache) can detect staleness without the bridge having to
   *  import back into src/lib/assistant. */
  private _version = 0;

  get version(): number {
    return this._version;
  }

  /** Read-only view of every currently-registered tool, by name. */
  get registry(): ReadonlyMap<string, BridgeTool> {
    return this.tools;
  }

  /** ServiceManager wires this once at module load — see the bottom of
   *  ServiceManager.ts. Tests may set their own stub dispatcher directly. */
  setDispatcher(dispatcher: ToolDispatcher | null): void {
    this.dispatcher = dispatcher;
  }

  /** Validates the declaration — a provider-safe name no one else holds, a
   *  description, a compilable `inputSchema`, a resolvable group no one else
   *  declared differently — and registers it with its capability and group.
   *  Throws ToolRegistrationRefusedError naming the tool, its owner and why.
   *
   *  A SERVICE resolves `declaration.group` against its manifest's groups
   *  (`toolGroups`, 041 ADR-5): a tool that does not resolve to one of them is
   *  REFUSED — never filed under a generic bucket, there is no fallback group
   *  (FR-041). Callers surface a refusal to the user (ServiceManager sets the
   *  service's `lastError`), not merely log it.
   *
   *  Async because BOS's own tool names live in the assistant registry, which
   *  imports this module: they are read with a dynamic import, not a cycle. */
  async register(owner: ToolOwner, declaration: ToolDeclaration, toolGroups: ToolGroupDeclaration[] = [], handler?: InProcessToolHandler): Promise<void> {
    const name = declaration?.name;
    const refuse = (reason: ToolRefusalReason, why: string, data: Record<string, unknown> = {}): never => {
      logger().warn(LOG, "tool:register-rejected", { owner: ownerLabel(owner), name, reason, why, ...data });
      throw new ToolRegistrationRefusedError(`tool ${JSON.stringify(name)} may not be registered by ${ownerLabel(owner)}: ${why}`, reason);
    };
    // A service's tools are answered by its worker; an item's by its plugin,
    // in process. Each owner has exactly its kind of dispatch.
    if (owner.kind === "item" && typeof handler !== "function") refuse("description", "an item's tool needs a handler function");
    if (owner.kind === "service" && handler) refuse("description", "a service's tools are answered by its worker, not a handler");

    // Read before any check, so every check below runs in one synchronous
    // stretch: two registrations of one name cannot both pass.
    const [{ builtinToolNames }, { ownerOfRegistration, BOS_OWNER }] = await Promise.all([
      import("@/lib/assistant/registry"),
      import("@/lib/bos-plugins/ledger"),
    ]);

    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) refuse("name-shape", `its name must match ${TOOL_NAME_RE} — the names model providers accept`);
    if (typeof declaration.description !== "string" || !declaration.description.trim()) refuse("description", "it has no description");

    const held = this.tools.get(name);
    if (held) refuse("name-taken", sameOwner(held.owner, owner) ? "it already registered a tool of that name" : `it belongs to ${ownerLabel(held.owner)}`);
    if (builtinToolNames().has(name)) refuse("name-taken", "it is BrowserOS's");
    if (listCapabilities().some((c) => c.id === name)) {
      const capOwner = ownerOfRegistration("capability", name);
      refuse("name-taken", !capOwner || capOwner === BOS_OWNER ? "it is BrowserOS's" : `it belongs to item ${JSON.stringify(capOwner)}`);
    }

    const group = this.resolveGroup(owner, declaration, toolGroups, refuse);

    let validate: ValidateFunction | undefined;
    try {
      validate = this.ajv.compile(declaration.inputSchema ?? {});
    } catch (err) {
      refuse("schema", `its inputSchema does not compile: ${(err as Error).message}`);
    }

    this.tools.set(name, { declaration, owner, dispatch: handler ? "in-process" : "worker-ipc", groupId: group.id });
    this.validators.set(name, validate!);
    if (handler) this.handlers.set(name, handler);
    this._version += 1;
    // FR-005/ADR-007: register a capability descriptor under the SAME id as the
    // tool's AssistantTool name (not a namespaced id) — gate.ts builds its
    // `registryIds` from listCapabilities().map(c => c.id) and gates by
    // comparing against the model-facing tool name, so the two must match
    // exactly: isToolOffered (src/lib/assistant/tools.ts) never offers an
    // unregistered server tool, so a mismatched id would make a live service
    // tool silently disappear from every agent.
    registerToolGroups([{ id: group.id, name: group.name, description: group.description, aliases: group.aliases ?? [], origin: owner.kind }]);
    registerAdditionalCapabilities([
      { id: name, group: group.id, context: "tool", description: declaration.description, ...(owner.kind === "item" ? { item: owner.id } : {}) },
    ]);
    logger().info(LOG, "tool:registered", { owner: ownerLabel(owner), name });
  }

  /** The group a tool is filed under (041), and the rules that keep group ids
   *  one owner's: BrowserOS's are never taken, and one id from two owners must
   *  be the same declaration — then it is shared. */
  private resolveGroup(
    owner: ToolOwner,
    declaration: ToolDeclaration,
    toolGroups: ToolGroupDeclaration[],
    refuse: (reason: ToolRefusalReason, why: string, data?: Record<string, unknown>) => never,
  ): ToolGroupDeclaration {
    // One declared group is implied; several and the tool must pick, because
    // guessing would silently file it under the wrong heading.
    const declared = toolGroups.map((g) => g.id);
    let group: ToolGroupDeclaration | undefined;
    if (owner.kind === "item") {
      // An item declares its tool's group in the call itself.
      const d = toolGroups[0] as Partial<ToolGroupDeclaration> | undefined;
      if (toolGroups.length !== 1 || !d || typeof d !== "object") refuse("group", "it needs a group: { id, name, description, aliases? }");
      if (typeof d!.id !== "string" || !GROUP_ID_RE.test(d!.id)) refuse("group", `its group id must be a lowercase slug, not ${JSON.stringify(d!.id)}`);
      if (typeof d!.name !== "string" || !d!.name.trim()) refuse("group", "its group has no name");
      if (typeof d!.description !== "string" || !d!.description.trim()) refuse("group", "its group has no description — it is what the assistant reads to decide whether the group is relevant");
      if (d!.aliases !== undefined && !(Array.isArray(d!.aliases) && d!.aliases.every((a) => typeof a === "string"))) refuse("group", "its group's aliases must be a list of strings");
      group = toolGroups[0];
    } else if (toolGroups.length === 0) {
      refuse("group", "its service declares no toolGroups in service.json. Add a toolGroups entry naming the group its tools belong to.");
    } else if (declaration.group) {
      group = toolGroups.find((g) => g.id === declaration.group);
      if (!group) refuse("group", `it does not resolve to one of its service's declared tool groups (${declared.join(", ")}).`, { group: declaration.group });
    } else if (toolGroups.length === 1) {
      group = toolGroups[0];
    } else {
      refuse("group", `it names no group, and its service declares several (${declared.join(", ")}).`);
    }
    const g = group!;
    if (BUILTIN_TOOL_GROUPS.some((b) => b.id === g.id)) refuse("group", `its group ${JSON.stringify(g.id)} is BrowserOS's`);
    const sharer = [...this.tools.values()].find((t) => t.groupId === g.id && !sameOwner(t.owner, owner));
    const live = groupById(g.id);
    if (sharer && live && !sameGroup(live, g)) {
      refuse("group", `its group ${JSON.stringify(g.id)} is declared differently by ${ownerLabel(sharer.owner)}`);
    }
    return g;
  }


  /** Drops a group once its last member tool is gone (041 FR-004), mirroring
   *  syncCapabilityAfterRemoval. The user's persisted override for that group
   *  is deliberately NOT touched — an absent group is not a deleted one
   *  (FR-049). */
  private syncGroupsAfterRemoval(groupIds: string[]): void {
    const live = new Set([...this.tools.values()].map((t) => t.groupId));
    const orphaned = [...new Set(groupIds)].filter((id) => !live.has(id));
    if (orphaned.length > 0) unregisterToolGroups(orphaned);
  }

  unregister(owner: ToolOwner, name: string): void {
    const removed = this.tools.get(name);
    if (!removed || !sameOwner(removed.owner, owner)) return;
    this.tools.delete(name);
    this.validators.delete(name);
    this.handlers.delete(name);
    this._version += 1;
    unregisterCapabilities([name]);
    this.syncGroupsAfterRemoval([removed.groupId]);
    logger().info(LOG, "tool:unregistered", { owner: ownerLabel(owner), name });
  }

  /** Every tool of one owner, gone — its service stopped, its item unloaded. */
  unregisterOwner(owner: ToolOwner): void {
    // Its calls still running end now: their signal aborts, and each run that
    // made one is told in-band why (ADR-6).
    const stops = this.running.get(ownerKey(owner));
    if (stops) {
      this.running.delete(ownerKey(owner));
      for (const stop of stops) stop(new Error(`${ownerLabel(owner)} was unloaded`));
    }
    const owned = this.toolsOf(owner);
    if (owned.length === 0) return;
    for (const tool of owned) {
      this.tools.delete(tool.declaration.name);
      this.validators.delete(tool.declaration.name);
      this.handlers.delete(tool.declaration.name);
      logger().info(LOG, "tool:unregistered", { owner: ownerLabel(owner), name: tool.declaration.name });
    }
    unregisterCapabilities(owned.map((t) => t.declaration.name));
    this.syncGroupsAfterRemoval(owned.map((t) => t.groupId));
    this._version += 1;
  }

  /** Every tool currently registered by one owner — lifecycle bookkeeping. */
  toolsOf(owner: ToolOwner): BridgeTool[] {
    return [...this.tools.values()].filter((t) => sameOwner(t.owner, owner));
  }

  /** Validates `args` against the tool's declared `inputSchema` (FR-004) and,
   *  only if valid, dispatches it: to the owning service's worker through the
   *  registered `ToolDispatcher`. Throws (never dispatches) on: unknown tool,
   *  schema-validation failure, or no dispatcher wired up — the agent loop's
   *  `runServerTool` already turns a thrown error into an in-band
   *  `Error: <tool>: …` string for the model. `ctx.signal` is `runServerTool`'s
   *  per-call abort signal — forwarded to the dispatcher so a run-abort or the
   *  loop's own idle-timeout cancels the pending IPC waiter instead of leaking it. */
  async invoke(name: string, args: unknown, ctx: Pick<ToolContext, "signal" | "runId" | "agentId"> & Partial<ToolContext>): Promise<string> {
    const tool = this.tools.get(name);
    const validate = this.validators.get(name);
    if (!tool || !validate) {
      throw new Error(`unknown tool "${name}"`);
    }
    const serviceId = tool.owner.id;

    if (!validate(args)) {
      const detail = this.ajv.errorsText(validate.errors ?? [], { separator: "; " });
      logger().warn(LOG, "tool_call:schema-rejected", { owner: ownerLabel(tool.owner), name, error: detail });
      throw new Error(detail);
    }

    if (tool.dispatch === "in-process") return this.invokeInProcess(tool, args, ctx);

    if (!this.dispatcher) {
      throw new Error(`service "${serviceId}" tool dispatch is not wired up — this is a BOS bug`);
    }

    const callId = nextCallId();
    const start = Date.now();
    logger().info(LOG, "tool_call:dispatch", { serviceId, name, callId });

    const caller = ctx.runId !== undefined && ctx.agentId !== undefined ? { caller: { runId: ctx.runId, agentId: ctx.agentId } } : {};
    let outcome: ToolInvocationResult;
    try {
      outcome = await this.dispatcher(serviceId, { callId, name, args, ...caller }, ctx.signal);
    } catch (err) {
      const durationMs = Date.now() - start;
      const code = (err as { code?: ToolCallFailureCode }).code;
      const message = (err as Error).message;
      // T035 — distinct warn/error records per failure kind, on top of the
      // catch-all `tool_call:resolved` (ok:false) below.
      if (code === "timeout") {
        logger().warn(LOG, "tool_call:timeout", { serviceId, name, callId });
      } else if (code === "cancelled") {
        logger().warn(LOG, "tool_call:cancelled", { serviceId, name, callId });
      } else {
        logger().error(LOG, "tool_call:error", undefined, { serviceId, name, callId, error: message });
      }
      logger().warn(LOG, "tool_call:resolved", { serviceId, name, callId, durationMs, ok: false, error: message });
      throw err;
    }

    const durationMs = Date.now() - start;
    if (outcome.error) {
      // A `tool_error` the worker itself reported (FR-007) — the service ran
      // and failed, as opposed to the IPC round-trip itself failing above.
      logger().error(LOG, "tool_call:error", undefined, { serviceId, name, callId, error: outcome.error.message });
      logger().warn(LOG, "tool_call:resolved", {
        serviceId,
        name,
        callId,
        durationMs,
        ok: false,
        error: outcome.error.message,
      });
      throw new Error(outcome.error.message);
    }

    logger().info(LOG, "tool_call:resolved", { serviceId, name, callId, durationMs, ok: true });
    return typeof outcome.result === "string" ? outcome.result : JSON.stringify(outcome.result ?? "");
  }

  /** An item's tool, answered by its plugin's handler in this process (ADR-6).
   *  The time budget is the RUN's — runServerTool's idle timeout, re-armed by
   *  every `onEvent` — so the bridge adds no timer of its own. The handler gets
   *  a frozen context: the call's signal (the run's stop, the call's timeout,
   *  or its item's unload), the progress sink, and who is calling. */
  private async invokeInProcess(tool: BridgeTool, args: unknown, ctx: Pick<ToolContext, "signal" | "runId" | "agentId"> & Partial<ToolContext>): Promise<string> {
    const name = tool.declaration.name;
    const handler = this.handlers.get(name);
    if (!handler) throw new Error(`tool "${name}" has no handler — this is a BOS bug`);
    if (ctx.conversationId === undefined || ctx.onEvent === undefined) {
      throw new Error(`tool "${name}" is ${ownerLabel(tool.owner)}'s and runs only in a run — it was called without a run's context`);
    }
    // The run gate already keeps it to the item's own agents in its own
    // conversations; asked again here so no `execute` path, present or
    // future, can run it anywhere else (062 ADR-7).
    const { itemToolScope } = await import("@/lib/assistant/item-tool-scope");
    if ((await itemToolScope({ conversationId: ctx.conversationId, agentId: ctx.agentId })) !== tool.owner.id) {
      throw new Error(
        `tool "${name}" is ${ownerLabel(tool.owner)}'s and runs only for its own agents in its own conversations — not for agent "${ctx.agentId}" in conversation "${ctx.conversationId}"`,
      );
    }

    const call = new AbortController();
    const onRunAbort = () => call.abort(ctx.signal.reason);
    if (ctx.signal.aborted) onRunAbort();
    else ctx.signal.addEventListener("abort", onRunAbort, { once: true });

    let unloaded!: (why: Error) => void;
    const unload = new Promise<never>((_, reject) => {
      unloaded = (why) => {
        call.abort(new DOMException(`${ownerLabel(tool.owner)}'s plugin was unloaded`, "AbortError"));
        reject(why);
      };
    });
    const key = ownerKey(tool.owner);
    const stops = this.running.get(key) ?? new Set();
    this.running.set(key, stops.add(unloaded));

    const frozen = Object.freeze({
      signal: call.signal,
      onEvent: ctx.onEvent,
      conversationId: ctx.conversationId,
      agentId: ctx.agentId,
      runId: ctx.runId,
    });
    const started = Date.now();
    logger().info(LOG, "tool_call:dispatch", { owner: ownerLabel(tool.owner), name });
    const answer = Promise.resolve().then(() => handler(args, frozen));
    this.watchForIgnoredStop(tool, answer, call.signal);
    try {
      const out = await Promise.race([answer, unload]);
      logger().info(LOG, "tool_call:resolved", { owner: ownerLabel(tool.owner), name, durationMs: Date.now() - started, ok: true });
      return typeof out === "string" ? out : JSON.stringify(out ?? "");
    } catch (err) {
      logger().warn(LOG, "tool_call:resolved", { owner: ownerLabel(tool.owner), name, durationMs: Date.now() - started, ok: false, error: (err as Error).message });
      throw err;
    } finally {
      ctx.signal.removeEventListener("abort", onRunAbort);
      stops.delete(unloaded);
      if (stops.size === 0 && this.running.get(key) === stops) this.running.delete(key);
    }
  }

  /** A handler that goes on after its call was stopped cannot hold the run —
   *  runServerTool already settled — but it is the item's bug to know about:
   *  settling after the stop with anything but an AbortError is reported, under
   *  the item's log and as its last error (Settings → Hooks, A-9). */
  private watchForIgnoredStop(tool: BridgeTool, answer: Promise<unknown>, signal: AbortSignal): void {
    if (tool.owner.kind !== "item") return;
    const itemId = tool.owner.id;
    const name = tool.declaration.name;
    const report = (cause?: unknown) => {
      if (!signal.aborted) return;
      if (cause instanceof Error && cause.name === "AbortError") return;
      const what = `tool ${name} settled after its call was stopped — it does not honour ctx.signal`;
      logger().warn(`bos-plugin.${itemId}`, what, cause === undefined ? undefined : { cause: (cause as Error)?.message ?? String(cause) });
      recordItemFailure(itemId, what, cause === undefined ? "it answered after the stop instead of aborting" : cause);
    };
    answer.then(
      () => report(),
      (err: unknown) => report(err),
    );
  }
}

// Hot-reload-safe singleton (same pattern as serviceManager()/serviceRegistry()).
const g = globalThis as unknown as { __bosServiceToolBridge?: ToolBridge };

export function toolBridge(): ToolBridge {
  if (!g.__bosServiceToolBridge) {
    g.__bosServiceToolBridge = new ToolBridge();
  }
  return g.__bosServiceToolBridge;
}
