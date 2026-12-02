// A service's config is answered with its secret fields masked, and a damaged
// config file is an error — never "nothing there" (003-item-services FR-023;
// the one masking policy of 002-configuration-system FR-008/FR-014).
//
//   npm run test:unit -- tests/services/service-config-secrets.test.ts
//
// The reproduction. `GET /api/services/<id>/config` — reachable from an app for
// its own service (`services:read`) and from Settings → Services — answered
// every config file as it was stored, a token or password included, and the
// PATCH answered the merged file the same way. A service had no way to say a
// value was secret. And the route read each file with
//
//   async function readJsonSafe(filePath) {
//     try { return JSON.parse(await fs.readFile(filePath, "utf8")) } catch { return null }
//   }
//
// so a damaged file was left out of the GET as if it did not exist, a damaged
// runtime.json read as "not bound", and a PATCH merged the patch into `{}` and
// wrote THAT over the damaged file — every other setting in it gone.
//
// A service declares its secret settings as an item panel does: `secretFields`,
// the keys of `<id>.json` (the file `configSchema` describes) whose values are
// secrets — masked as every secret field is, kept by a blank save, and redacted
// from the log (004-central-logging FR-005a).
import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir, resetServiceSingletons } from "./_test-env";
import { RESPONSIVE_WORKER, installFixtureService } from "./_worker-fixtures";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import { GET, PATCH } from "../../src/app/api/services/[id]/config/route";
import { validateManifest } from "../../src/core/service/manifestValidator";
import { logger } from "../../src/lib/logging";
import { _resetSecretValuesForTests } from "../../src/lib/config/secret-values";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("service-config-secrets");
  resetServiceSingletons();
});
test.afterEach(async () => {
  resetServiceSingletons();
  _resetSecretValuesForTests();
  await env.cleanup();
});

const TOKEN = "fixture-service-token-0001";

/** An installed service of the user's own marketplace whose `<id>.json`
 *  declares `token` secret. Answers its config directory. */
async function serviceWithSecret(): Promise<{ id: string; configDir: string }> {
  const id = `cfg-svc-${process.pid}-${++seq}`;
  installFixtureService(env.dir, id, {
    entrySource: RESPONSIVE_WORKER,
    manifest: {
      configSchema: { type: "object", properties: { port: { type: "number" }, token: { type: "string" } } },
      secretFields: ["token"],
    },
  });
  await serviceRegistry().initialize();
  const def = serviceRegistry().getService(id);
  expect(def, "the fixture service is registered").toBeTruthy();
  mkdirSync(def!.configDirPath, { recursive: true });
  return { id, configDir: def!.configDirPath };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id: string) => GET(new NextRequest(`http://bos.test/api/services/${id}/config`), ctx(id));
const patch = (id: string, body: unknown) =>
  PATCH(new NextRequest(`http://bos.test/api/services/${id}/config`, { method: "PATCH", body: JSON.stringify(body) }), ctx(id));

test("GET answers a declared secret blank, says it is set, and keeps every other value", async () => {
  const { id, configDir } = await serviceWithSecret();
  writeFileSync(join(configDir, `${id}.json`), JSON.stringify({ port: 0, token: TOKEN, extra: "kept" }));
  writeFileSync(join(configDir, "other.json"), JSON.stringify({ token: "fixture-other-file-0002" }));

  const res = await get(id);
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(TOKEN);
  const body = JSON.parse(text) as { configFiles: { name: string; values: Record<string, unknown>; secretsSet: Record<string, boolean> }[]; secretFields: string[] };
  expect(body.secretFields).toEqual(["token"]);
  const own = body.configFiles.find((f) => f.name === id)!;
  expect(own.values).toEqual({ port: 0, token: "", extra: "kept" });
  expect(own.secretsSet).toEqual({ token: true });
  // `secretFields` names keys of the file `configSchema` describes, and only it.
  expect(body.configFiles.find((f) => f.name === "other")!.values).toEqual({ token: "fixture-other-file-0002" });
});

test("PATCH answers masked, keeps a stored secret on a blank save, and replaces it on a new one", async () => {
  const { id, configDir } = await serviceWithSecret();
  const file = join(configDir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ port: 0, token: TOKEN }));

  const blank = await patch(id, { file: id, patch: { port: 4100, token: "" } });
  expect(blank.status).toBe(200);
  const blankText = await blank.text();
  expect(blankText).not.toContain(TOKEN);
  expect(JSON.parse(blankText)).toEqual({ ok: true, values: { port: 4100, token: "" }, secretsSet: { token: true } });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ port: 4100, token: TOKEN });

  const next = "fixture-service-token-0003";
  const replaced = await patch(id, { file: id, patch: { token: next } });
  expect(await replaced.text()).not.toContain(next);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ port: 4100, token: next });
});

test("a damaged config file is an error naming it — not left out of the answer", async () => {
  const { id, configDir } = await serviceWithSecret();
  writeFileSync(join(configDir, `${id}.json`), "{ damaged");

  const res = await get(id);
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toContain(`${id}.json`);
});

test("a damaged runtime.json is an error — not 'not bound'", async () => {
  const { id, configDir } = await serviceWithSecret();
  writeFileSync(join(configDir, "runtime.json"), "{ damaged");

  const res = await get(id);
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toContain("runtime.json");
});

test("a PATCH never writes the patch over a damaged file", async () => {
  const { id, configDir } = await serviceWithSecret();
  const file = join(configDir, `${id}.json`);
  writeFileSync(file, "{ damaged, but the user's");

  const res = await patch(id, { file: id, patch: { port: 1 } });
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toContain(`${id}.json`);
  expect(readFileSync(file, "utf8")).toBe("{ damaged, but the user's");
});

test("a file that is JSON but not an object is damaged too", async () => {
  const { id, configDir } = await serviceWithSecret();
  writeFileSync(join(configDir, `${id}.json`), "[1, 2]");

  expect((await get(id)).status).toBe(500);
  expect((await patch(id, { file: id, patch: { port: 1 } })).status).toBe(500);
});

test("absence is absence: no config directory lists no files, and a PATCH creates the file", async () => {
  const { id, configDir } = await serviceWithSecret();
  rmSync(configDir, { recursive: true, force: true });

  const res = await get(id);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { configFiles: unknown[]; runtime: unknown }).configFiles).toEqual([]);

  mkdirSync(configDir, { recursive: true });
  expect((await patch(id, { file: "fresh", patch: { a: 1 } })).status).toBe(200);
  expect(JSON.parse(readFileSync(join(configDir, "fresh.json"), "utf8"))).toEqual({ a: 1 });
});

test("a service's secret, saved through its config, is redacted from the log", async () => {
  const { id } = await serviceWithSecret();
  expect((await patch(id, { file: id, patch: { token: TOKEN } })).status).toBe(200);

  logger().info("fixture.service-secret", `worker said: auth ${TOKEN}`);
  await logger().flush();
  const dir = join(env.dir, "logs");
  const lines = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("") : "";
  expect(lines).toContain("fixture.service-secret");
  expect(lines).not.toContain(TOKEN);
});

test("a manifest's secretFields must be a list of the config's keys", async () => {
  const base = { id: "my-svc", name: "My Service", version: "1.0.0", entry: "index.js" };
  expect((await validateManifest({ ...base, secretFields: ["token"] })).valid).toBe(true);
  expect((await validateManifest({ ...base, secretFields: "token" })).errors).toContain("manifest.secretFields must be an array of config key strings");
  expect((await validateManifest({ ...base, secretFields: [1] })).errors).toContain("manifest.secretFields must be an array of config key strings");
});
