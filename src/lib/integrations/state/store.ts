import "server-only";
import { writeFileAtomic } from "@/os/atomic-write";
import { ensureIntegrationDir, stateFile } from "../paths";
import { getIntegration } from "../registry";
import type { IntegrationState } from "../types";
import { readJsonFile } from "@/os/json-file";

// Per-integration state.json store. State is non-sensitive metadata (connect
// status, per-service config, scope overrides, oauth metadata) — actual
// access/refresh tokens live in SecretsStore under `tokens:<id>`.
//
// Read-modify-write is serialised by a per-integration mutex so two parallel
// PATCHes don't clobber each other; writes go through atomic-write.

function defaultState(): IntegrationState {
  return {
    connected: false,
    services: {},
    scopeOverrides: {},
  };
}

const locks = new Map<string, Promise<void>>();

async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((res) => (release = res));
  locks.set(id, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(id) === next) locks.delete(id);
  }
}

/**
 * An `authless` integration (one with no OAuth flow — a webhook-only receiver
 * like `gitlab`) is connected as soon as it is registered: there is no connect
 * step that could ever flip the flag, and both the webhook receiver and the
 * panel's Enable button gate on it.
 *
 * DERIVED on every read rather than written at registration time, so the flag
 * is always in step with the manifest — flipping `authless` off would
 * otherwise leave a stale `connected: true` persisted in state.json.
 */
function withDerivedConnected(integrationId: string, state: IntegrationState): IntegrationState {
  if (state.connected) return state;
  return getIntegration(integrationId)?.authless ? { ...state, connected: true } : state;
}

export async function readState(integrationId: string): Promise<IntegrationState> {
  // No file: not connected yet. A damaged one THROWS — read as "no state",
  // the next mutateState would write a fresh state over the user's connection.
  const parsed = ((await readJsonFile(stateFile(integrationId), `integration state file ${integrationId}/state.json`)) ??
    {}) as Partial<IntegrationState>;
  return withDerivedConnected(integrationId, {
    ...defaultState(),
    ...parsed,
    services: parsed.services ?? {},
    scopeOverrides: parsed.scopeOverrides ?? {},
  });
}

export async function writeState(integrationId: string, state: IntegrationState): Promise<void> {
  await ensureIntegrationDir(integrationId);
  await writeFileAtomic(stateFile(integrationId), JSON.stringify(state, null, 2));
}

export async function mutateState(
  integrationId: string,
  updater: (prev: IntegrationState) => IntegrationState,
): Promise<IntegrationState> {
  return withLock(integrationId, async () => {
    const prev = await readState(integrationId);
    const next = updater(prev);
    await writeState(integrationId, next);
    return next;
  });
}
