import "server-only";
import { createHash } from "crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { connectMcpClient } from "./client";
import type { BosStdioClientTransport } from "./stdio-transport";
import type { McpServerConfig } from "./types";
import { logger } from "@/lib/logging";

// How the gateway reaches an MCP server (062 FR-005, C-2; design ADR-2).
//
// A STDIO server is one live process per server configuration, per BOS
// process, shared by every caller: its first call starts it, its tool list is
// read once per session, and it ends when idle for MCP_STDIO_IDLE_MS, when its
// settings change, or when its process dies — the next call then starts it
// again. Before this, every call started the process anew: an image's five
// calls to comfy-mcp were five `uvx` start-ups and five tools/list.
//
// The pool is on globalThis: instrumentation and each route handler are
// separate module graphs in one process, and a module-level map would start
// one server per graph. Keyed by the server's NAME (the store's key) with a
// fingerprint of what makes the process — so editing a description restarts
// nothing, and a config changed under us (another process's write, a hand
// edit) is caught at the next open. Not keyed by agent: the allow-list is
// decided before a session is opened, and the process is the user's server.
//
// HTTP/SSE servers stay per call — connect, list, call, close — as before: a
// streamable-HTTP session is the server's own state with its own expiry.
// `probeMcpServer` (Settings → Test) is never pooled: it tests a config, maybe
// unsaved, and must start it fresh.

/** How long a stdio server's session stays open after its last call. */
export const MCP_STDIO_IDLE_MS = 5 * 60_000;

export interface McpSession {
  readonly client: Client;
  /** A pooled stdio session (shared, kept), or a per-call connection. */
  readonly pooled: boolean;
  /** The server's tools: a stdio session's are read once; a per-call
   *  connection lists them on this connection. */
  tools(): Promise<Tool[]>;
  /** How the server's process ended, once it has — a pooled stdio session's
   *  only. */
  exit(): { code: number | null; signal: string | null } | undefined;
  /** Ends this use of the session. A per-call connection closes; a pooled
   *  session's process stays for the next call, until idle. Call once. */
  release(): Promise<void>;
}

interface Entry {
  name: string;
  fingerprint: string;
  connecting: Promise<Client>;
  client?: Client;
  transport?: BosStdioClientTransport;
  toolsMemo?: Promise<Tool[]>;
  inFlight: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** No new call may use it; it closes when its calls end. */
  retired: boolean;
  closing?: Promise<void>;
}

const COMPONENT = "mcp.sessions";
const POOL_KEY = "__bosMcpStdioSessions" as const;
const IDLE_KEY = "__bosMcpStdioIdleMs" as const;

function pool(): Map<string, Entry> {
  const g = globalThis as Record<string, unknown>;
  if (!g[POOL_KEY]) g[POOL_KEY] = new Map<string, Entry>();
  return g[POOL_KEY] as Map<string, Entry>;
}

function idleMs(): number {
  const ms = (globalThis as Record<string, unknown>)[IDLE_KEY];
  return typeof ms === "number" ? ms : MCP_STDIO_IDLE_MS;
}

/** Close a client. Failing to close is a real fault — a leaked stdio child or
 *  socket — but not one the caller can act on, so it is contained here and
 *  reported with its cause rather than swallowed (§1.2). */
async function closeQuietly(client: { close(): Promise<void> }, name: string): Promise<void> {
  try {
    await client.close();
  } catch (err) {
    logger().warn(COMPONENT, `closing MCP server "${name}" failed`, { error: (err as Error).message });
  }
}

/** What makes the process: the command line, its directory and environment.
 *  Not the description, nor includeInDevHarness. Canonical, so key order in
 *  the file does not count. */
function fingerprintOf(cfg: McpServerConfig): string {
  const env = Object.fromEntries(Object.entries(cfg.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const what = { command: cfg.command ?? null, args: cfg.args ?? [], cwd: cfg.cwd || process.cwd(), env, endpoint: cfg.endpoint ?? null };
  return createHash("sha256").update(JSON.stringify(what)).digest("hex");
}

function closeEntry(entry: Entry, why: string): Promise<void> {
  entry.closing ??= (async () => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    logger().info(COMPONENT, `closing MCP server "${entry.name}": ${why}`);
    let client: Client;
    try {
      client = await entry.connecting;
    } catch (err) {
      // Its connect failed: there is nothing to close, and the connect's
      // failure already went to every call that waited on it.
      void err;
      return;
    }
    await closeQuietly(client, entry.name);
  })();
  return entry.closing;
}

/** Take the entry out of the pool, if it is still the one there. */
function drop(entry: Entry): void {
  if (pool().get(entry.name) === entry) pool().delete(entry.name);
}

function retire(entry: Entry, why: string): void {
  drop(entry);
  if (entry.retired) return;
  entry.retired = true;
  if (entry.inFlight === 0) void closeEntry(entry, why);
  else logger().info(COMPONENT, `MCP server "${entry.name}" retired (${why}) — it closes when its ${entry.inFlight} call(s) end`);
}

function startEntry(cfg: McpServerConfig, fingerprint: string): Entry {
  const entry: Entry = { name: cfg.name, fingerprint, inFlight: 0, retired: false, connecting: undefined as unknown as Promise<Client> };
  entry.connecting = (async () => {
    let client: Client;
    try {
      client = await connectMcpClient(cfg);
    } catch (err) {
      drop(entry);
      throw err;
    }
    entry.client = client;
    entry.transport = client.transport as BosStdioClientTransport | undefined;
    // The process ended — by our close or on its own: no call may use it again.
    client.onclose = () => {
      drop(entry);
      entry.retired = true;
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      const exit = entry.transport?.exit;
      if (!entry.closing) logger().warn(COMPONENT, `MCP server "${entry.name}" exited`, { ...exit });
    };
    // The server says its tools changed: read them again at the next call.
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      entry.toolsMemo = undefined;
    });
    return client;
  })();
  return entry;
}

function lease(entry: Entry): void {
  entry.inFlight += 1;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
}

function endLease(entry: Entry): void {
  entry.inFlight -= 1;
  if (entry.inFlight > 0) return;
  if (entry.retired) {
    void closeEntry(entry, "it was retired and its last call ended");
    return;
  }
  entry.idleTimer = setTimeout(() => {
    drop(entry);
    entry.retired = true;
    void closeEntry(entry, `idle for ${idleMs()} ms`);
  }, idleMs());
  entry.idleTimer.unref?.();
}

async function pooledSession(cfg: McpServerConfig): Promise<McpSession> {
  const fingerprint = fingerprintOf(cfg);
  let entry = pool().get(cfg.name);
  // Changed under us — a write this process did not make: start afresh.
  if (entry && entry.fingerprint !== fingerprint) {
    retire(entry, "its settings changed");
    entry = undefined;
  }
  if (!entry) {
    entry = startEntry(cfg, fingerprint);
    pool().set(cfg.name, entry);
  }
  const held = entry;
  lease(held);
  let client: Client;
  try {
    client = await held.connecting;
  } catch (err) {
    endLease(held);
    throw err;
  }
  let released = false;
  return {
    client,
    pooled: true,
    tools: async () => {
      if (held.toolsMemo) return held.toolsMemo;
      const listing = client.listTools().then((r) => r.tools);
      held.toolsMemo = listing;
      try {
        return await listing;
      } catch (err) {
        // A failed listing is not remembered: the next call asks again.
        if (held.toolsMemo === listing) held.toolsMemo = undefined;
        throw err;
      }
    },
    exit: () => held.transport?.exit,
    release: async () => {
      if (released) return;
      released = true;
      endLease(held);
    },
  };
}

export async function openSession(cfg: McpServerConfig): Promise<McpSession> {
  if (cfg.transport === "stdio") return pooledSession(cfg);
  const client = await connectMcpClient(cfg);
  return {
    client,
    pooled: false,
    tools: async () => (await client.listTools()).tools,
    exit: () => undefined,
    release: () => closeQuietly(client, cfg.name),
  };
}

/** Retire a stdio server's session — its settings were written: no new call
 *  uses it, and it closes when the calls it is running end. A call that was
 *  running finishes against the server it started on. No session: nothing. */
export function retireStdioSession(name: string, why: string): void {
  const entry = pool().get(name);
  if (entry) retire(entry, why);
}

// ── Discovery's short memory ────────────────────────────────────────────────
// find/list answer from a 60 s cache of each server's tools, so a search across
// servers does not reconnect to each one. Keyed by name WITH the fingerprint
// (a config changed under us is a miss), on globalThis like the pool, and
// dropped when the server's settings are written.

const DISCOVERY_TTL_MS = 60_000;
const DISCOVERY_KEY = "__bosMcpDiscoveryCache" as const;

function discovery(): Map<string, { at: number; fingerprint: string; tools: Tool[] }> {
  const g = globalThis as Record<string, unknown>;
  if (!g[DISCOVERY_KEY]) g[DISCOVERY_KEY] = new Map();
  return g[DISCOVERY_KEY] as Map<string, { at: number; fingerprint: string; tools: Tool[] }>;
}

/** A server's tools as discovery last read them, if fresh and still of this config. */
export function recentTools(cfg: McpServerConfig): Tool[] | undefined {
  const now = Date.now();
  // Evict expired entries so servers that are never queried again don't pin
  // their tool lists in memory forever.
  for (const [name, e] of discovery()) if (now - e.at >= DISCOVERY_TTL_MS) discovery().delete(name);
  const hit = discovery().get(cfg.name);
  return hit && hit.fingerprint === fingerprintOf(cfg) ? hit.tools : undefined;
}

export function rememberTools(cfg: McpServerConfig, tools: Tool[]): void {
  discovery().set(cfg.name, { at: Date.now(), fingerprint: fingerprintOf(cfg), tools });
}

/** A server's settings were written: discovery forgets its tools, and its
 *  stdio session retires — unless what was written still makes the same
 *  process (`now`, its new config, with only a description changed). `now`
 *  absent: it was removed. */
export function serverSettingsWritten(name: string, now?: McpServerConfig): void {
  discovery().delete(name);
  const entry = pool().get(name);
  if (!entry) return;
  if (now && now.transport === "stdio" && fingerprintOf(now) === entry.fingerprint) return;
  retire(entry, now ? "its settings changed" : "it was removed");
}

export function _stdioSessionsForTests(): { name: string; pid: number | undefined; inFlight: number }[] {
  // The process helper does not report a child's pid to its parent; a test
  // reads it from the server itself.
  return [...pool().values()].map((e) => ({ name: e.name, pid: undefined, inFlight: e.inFlight }));
}

export function _setStdioIdleMsForTests(ms: number | null): void {
  const g = globalThis as Record<string, unknown>;
  if (ms === null) delete g[IDLE_KEY];
  else g[IDLE_KEY] = ms;
}

export async function _closeAllMcpSessionsForTests(): Promise<void> {
  const entries = [...pool().values()];
  pool().clear();
  discovery().clear();
  await Promise.all(entries.map((e) => ((e.retired = true), closeEntry(e, "the test ended"))));
}
