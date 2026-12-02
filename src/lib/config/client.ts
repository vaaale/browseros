// Reading and writing one settings namespace from the browser — THE way, beside which
// eleven components picked theirs out of GET /api/config by hand and read a
// refused request, an unlisted namespace and unreadable stored settings
// (`loadError`) alike as "nothing stored": defaults drawn as the user's
// settings, which Save then wrote over the real ones (057 T059). Each is an
// error here. Framework-free; no server code.

import { responseError } from "@/lib/http/response-error";
import type { ConfigSchemaView } from "./types";

export type ConfigNamespaceView = Pick<ConfigSchemaView, "values" | "secretsSet">;

/** One namespace's schema and values — for a form drawn from its fields. */
export async function readConfigSchema(namespace: string): Promise<ConfigSchemaView> {
  const res = await fetch("/api/config");
  if (!res.ok) throw new Error(await responseError(res));
  const { schemas } = (await res.json()) as { schemas?: ConfigSchemaView[] };
  const schema = (schemas ?? []).find((s) => s.namespace === namespace);
  if (!schema) throw new Error(`the server lists no "${namespace}" settings`);
  if (schema.loadError) throw new Error(schema.loadError);
  return schema;
}

export async function readConfigNamespace(namespace: string): Promise<ConfigNamespaceView> {
  const schema = await readConfigSchema(namespace);
  return { values: schema.values ?? {}, secretsSet: schema.secretsSet ?? {} };
}

/** Save some of a namespace's values. A refusal is an error with the server's
 *  reason — a tab that did not check said "Saved" for a save that never landed. */
export async function writeConfigNamespace(namespace: string, values: Record<string, unknown>): Promise<ConfigNamespaceView> {
  const res = await fetch("/api/config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ namespace, values }),
  });
  if (!res.ok) throw new Error(await responseError(res));
  // What is stored now, secrets masked — the server's merge, not the patch.
  return (await res.json()) as ConfigNamespaceView;
}
