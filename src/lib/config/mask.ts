// THE masking of secret settings (002-configuration-system FR-003, FR-008,
// FR-014) — one policy for every answer that carries settings: `/api/config`,
// the assistant's `config_list`, and a service's config
// (`/api/services/<id>/config`). A secret's value is answered blank, and
// `secretsSet` says whether one is stored; a secret sent blank in a save keeps
// the stored value. Framework-free: the rule must not differ by who asks.

import type { ConfigField } from "./types";

export interface MaskedValues {
  values: Record<string, unknown>;
  /** For each secret key: is a value stored? */
  secretsSet: Record<string, boolean>;
}

/** `stored` with every key in `secretKeys` answered blank. Every other key is
 *  kept as it is. */
export function maskSecrets(stored: Record<string, unknown>, secretKeys: Iterable<string>): MaskedValues {
  const secrets = new Set(secretKeys);
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stored)) values[k] = secrets.has(k) ? "" : v;
  const secretsSet: Record<string, boolean> = {};
  for (const k of secrets) secretsSet[k] = !!stored[k];
  return { values, secretsSet };
}

/** A config namespace's answer: its declared fields only, an unset one blank,
 *  its secret fields masked. */
export function maskConfigValues(fields: readonly ConfigField[], stored: Record<string, unknown>): MaskedValues {
  const declared: Record<string, unknown> = {};
  for (const f of fields) declared[f.key] = stored[f.key] ?? "";
  return maskSecrets(declared, fields.filter((f) => f.secret).map((f) => f.key));
}

/** Is this a secret sent blank — which keeps the stored value rather than
 *  clearing it (a masked answer sends the blank back)? */
export function isBlankSecret(value: unknown): boolean {
  return value === "" || value === null || value === undefined;
}
