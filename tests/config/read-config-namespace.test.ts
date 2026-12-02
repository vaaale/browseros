// A client reads one settings namespace — and a namespace it could not read is
// an error, never a set of defaults (found by 057 T059).
//
//   npm run test:unit -- tests/config/read-config-namespace.test.ts
//
// Eleven components picked their namespace out of GET /api/config by hand:
//
//   const s = (d.schemas ?? []).find((x) => x.namespace === "dev-harness");
//   const vals = (s?.values ?? {}) as Partial<Values>;
//
// so a refused request, a namespace the server did not list, and one whose
// stored settings it could not read (`loadError`) all became "nothing stored":
// the tab drew its defaults as the user's settings, and Save wrote them over
// the real ones. Build Studio fetched /api/config/build-studio, which has never
// existed, so its configured agent never applied.

import { test, expect } from "@playwright/test";
import { readConfigNamespace, writeConfigNamespace } from "../../src/lib/config/client";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

function serve(status: number, body: unknown): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return asked;
}

const schema = (namespace: string, extra: Record<string, unknown> = {}) => ({ namespace, title: namespace, fields: [], values: {}, secretsSet: {}, ...extra });

test("returns the namespace's values and which secrets are set", async () => {
  const asked = serve(200, {
    schemas: [schema("logging"), schema("build-studio", { values: { agent: "my-agent" }, secretsSet: { token: true } })],
  });
  expect(await readConfigNamespace("build-studio")).toEqual({ values: { agent: "my-agent" }, secretsSet: { token: true } });
  expect(asked).toEqual(["/api/config"]);
});

test("a refused request is an error with the server's reason", async () => {
  serve(500, { error: "config store unreadable" });
  await expect(readConfigNamespace("build-studio")).rejects.toThrow("config store unreadable");
});

test("a namespace the server does not list is an error", async () => {
  serve(200, { schemas: [schema("logging")] });
  await expect(readConfigNamespace("build-studio")).rejects.toThrow(/lists no "build-studio" settings/);
});

test("a namespace whose stored settings could not be read is an error, not its defaults", async () => {
  serve(200, { schemas: [schema("build-studio", { loadError: "build-studio.json is not JSON" })] });
  await expect(readConfigNamespace("build-studio")).rejects.toThrow("build-studio.json is not JSON");
});

// The write: every settings tab PATCHed /api/config itself, and most never
// looked at the answer — a refused save still said "Saved".
test("a save sends the namespace's values, and a refused one is an error with the server's reason", async () => {
  const sent: { method?: string; body?: unknown }[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    sent.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(sent.length === 1 ? { ok: true } : { error: "namespace is read-only" }), { status: sent.length === 1 ? 200 : 403 });
  }) as typeof fetch;
  await writeConfigNamespace("compaction", { enabled: false });
  expect(sent[0]).toEqual({ method: "PATCH", body: { namespace: "compaction", values: { enabled: false } } });
  await expect(writeConfigNamespace("compaction", { enabled: true })).rejects.toThrow("namespace is read-only");
});
