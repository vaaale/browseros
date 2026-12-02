import "server-only";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { regenerateHarnessConfigFiles } from "@/lib/devharness/generate-config";
import type { McpServerConfig } from "./types";
import { readJsonFile } from "@/os/json-file";
import { serverSettingsWritten } from "./sessions";
import { enqueuePerKey } from "@/lib/agent/write-queue";
// The rule that decides a value is a secret by its key's name (004 FR-005).
import { secretStrings } from "../../../tools/supervisor/redact.cjs";

// Resolved per call, never captured at module load: dataDir() is not a constant
// for the life of the process. Every Supervisor-managed preview runs with its
// own BOS_DATA_DIR, and a module-load capture binds whichever directory happened
// to be current when the module was first imported — so reads and writes land in
// a directory the caller has already left. Same defect, same fix as
// src/lib/agent/provider.ts.
function file(): string {
  return path.join(dataDir(), "mcp-servers.json");
}

function fromEnv(): McpServerConfig[] {
  const raw = process.env.BOS_MCP_SERVERS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((endpoint, i) => ({ name: `server-${i + 1}`, endpoint, transport: "http" as const }));
}

/**
 * Configured MCP servers. The on-disk file is the source of truth once it
 * exists; otherwise we fall back to the BOS_MCP_SERVERS environment variable.
 */
export async function listMcpServers(): Promise<McpServerConfig[]> {
  // Only a MISSING file falls back to the environment. A damaged one throws —
  // read as "use the env servers", the next add/remove would save the env list
  // over the user's own servers.
  const saved = (await readJsonFile(file(), "MCP servers file mcp-servers.json")) as McpServerConfig[] | undefined;
  return saved ?? fromEnv();
}

/** The file the servers are kept in — what the log's redaction of held
 *  secrets stamps to know they changed. */
export function mcpServersFile(): string {
  return file();
}

/** The secret values the MCP servers' settings hold — each `apiKey`, every
 *  header and environment variable whose NAME marks it a secret
 *  (`Authorization`, `Private-Token`, `GITHUB_TOKEN`, …) — for the log's
 *  redaction of held secrets (src/lib/config/secret-values.ts); never written
 *  anywhere. An `Accept` header or a `LOG_FORMAT` is not one. */
export async function mcpSecretValues(): Promise<string[]> {
  return secretStrings(await listMcpServers());
}

async function save(servers: McpServerConfig[]): Promise<void> {
  await writeFileAtomic(file(), JSON.stringify(servers, null, 2));
}

/** Every write of the file runs alone (062 A-11): two read-modify-writes at
 *  once both read the same list, and the second save dropped the first's
 *  server. Keyed by the file, so a preview's data dir is its own queue. The
 *  live-session hook runs inside, after the write it follows. */
function writing<T>(task: () => Promise<T>): Promise<T> {
  return enqueuePerKey(file(), task);
}

export async function addMcpServer(cfg: McpServerConfig): Promise<McpServerConfig[]> {
  const next = await writing(async () => {
    const servers = await listMcpServers();
    // Keyed by name (upsert): re-adding the same name replaces it.
    const updated = [...servers.filter((s) => s.name !== cfg.name), cfg];
    await save(updated);
    // A stdio server running the old settings ends when its calls do; the next
    // call starts it with these (062 FR-005).
    serverSettingsWritten(cfg.name, cfg);
    // A server's includeInDevHarness flag may have changed (029-settings-dev-harness).
    // Inside the queue, so the harness is generated from the list just written.
    await regenerateHarnessConfigFiles();
    return updated;
  });
  return next;
}

export async function removeMcpServer(name: string): Promise<McpServerConfig[]> {
  const next = await writing(async () => {
    const remaining = (await listMcpServers()).filter((s) => s.name !== name);
    await save(remaining);
    serverSettingsWritten(name);
    await regenerateHarnessConfigFiles();
    return remaining;
  });
  return next;
}
