// A marketplace item's SERVICE is server code too: it starts only with the
// user's consent for the item, and when it may not start it says why (spec 057
// FR-005a, Q-2; design §3.4, §8 row 45).
//
//   npm run test:unit -- tests/services/service-consent.test.ts
//
// A service is a worker thread inside BOS's process, with the access BOS has.
// Before 057 a marketplace service started at install and at every boot with no
// question asked. The check sits in ServiceManager.startOnce, so the boot pass
// (startAll), a manual start and a crash restart are all gated alike.
//
// The item here is linked as an install made before 057 left it — no consent
// was recordable then — which is exactly the state the boot check meets.

import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir, resetServiceSingletons } from "./_test-env";
import { RESPONSIVE_WORKER, installFixtureService } from "./_worker-fixtures";
import { linkAsBefore057 } from "../apps/_item-fixture";
import { serviceManager } from "../../src/core/service/ServiceManager";
import { serviceRegistry } from "../../src/core/service/ServiceRegistry";
import { GET as getService, POST as postService } from "../../src/app/api/services/[id]/route";
import { recordOriginOptIn } from "../../src/system/items/origin-opt-in";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("service-consent");
  resetServiceSingletons();
});
test.afterEach(async () => {
  for (const def of serviceRegistry().getAllServices()) {
    if (def.state === "running") await serviceManager().stop(def.id);
  }
  resetServiceSingletons();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** A marketplace item with a service facet, as a pre-057 install left it. */
async function marketplaceService(): Promise<string> {
  const id = uid("mkt-svc");
  const itemDir = join(env.dir, "marketplace", "acme", "items", id);
  mkdirSync(join(itemDir, "services"), { recursive: true });
  writeFileSync(join(itemDir, "services", "service.json"), JSON.stringify({ id, name: id, version: "1.0.0", entry: "index.js" }));
  writeFileSync(join(itemDir, "services", "index.js"), RESPONSIVE_WORKER);
  await linkAsBefore057(itemDir, id);
  await serviceRegistry().initialize();
  return id;
}

async function statusOf(id: string): Promise<{ state: string; lastError?: string }> {
  const res = await getService(new NextRequest(`http://bos.test/api/services/${id}`), { params: Promise.resolve({ id }) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { service: { state: string; lastError?: string } }).service;
}

test("at boot, a marketplace service with no consent is not started, and Settings → Services says why", async () => {
  const id = await marketplaceService();

  await serviceManager().startAll();

  const status = await statusOf(id);
  expect(status.state).toBe("stopped");
  expect(status.lastError).toMatch(/consent/);
  expect(status.lastError).toContain(`"${id}"`);
});

test("a manual start is refused the same way", async () => {
  const id = await marketplaceService();

  await serviceManager().start(id, { startupTimeout: 5_000 });

  const status = await statusOf(id);
  expect(status.state).toBe("stopped");
  expect(status.lastError).toMatch(/consent/);
});

test("with consent for the item, it starts", async () => {
  const id = await marketplaceService();
  await recordOriginOptIn(id);

  await serviceManager().start(id, { startupTimeout: 5_000 });

  expect((await statusOf(id)).state).toBe("running");
});

test("a service in one of the user's own marketplaces needs no consent", async () => {
  const id = uid("own-svc");
  installFixtureService(env.dir, id, { entrySource: RESPONSIVE_WORKER });
  await serviceRegistry().initialize();

  await serviceManager().start(id, { startupTimeout: 5_000 });

  expect((await statusOf(id)).state).toBe("running");
});

// Settings → Services and the e2e suite start a service through the route, and
// the route answered `{ ok: true, state: "stopped" }` for a start the consent
// gate had refused: the reason was in the server log and the registry, and the
// caller was told it worked (found by e2e/service-socket-broker, triaging the
// suite for 058).
const startVia = (id: string) =>
  postService(
    new NextRequest(`http://bos.test/api/services/${id}`, { method: "POST", body: JSON.stringify({ action: "start", startupTimeout: 5_000 }) }),
    { params: Promise.resolve({ id }) },
  );

test("a start the consent gate refuses is a refused request, with the reason", async () => {
  const id = await marketplaceService();
  const res = await startVia(id);
  expect(res.status).toBe(409);
  const body = (await res.json()) as { ok?: boolean; state?: string; error?: string };
  expect(body.ok).toBe(false);
  expect(body.state).toBe("stopped");
  expect(body.error).toMatch(/consent/);
});

test("a start that runs answers ok, with the state", async () => {
  const id = await marketplaceService();
  await recordOriginOptIn(id);
  const res = await startVia(id);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, state: "running" });
});
