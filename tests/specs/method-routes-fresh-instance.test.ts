// Every method route answers for an installed pack in a FRESH module instance.
//
//   npm run test:unit -- tests/specs/method-routes-fresh-instance.test.ts
//
// The reproduction: Next gives each route handler its own module instance, and
// a module instance starts with an empty method registry
// (`ensureInstalledMethodPacks`, install.ts). /api/methods, /api/workflows and
// the releases route register first; setup, modules, map, people, topology,
// home-workflows and customize asked `getMethod(pack)` straight away and
// answered 404 "No installed method" for a pack that is installed.
//
// The fresh instance is reproduced exactly: the pack is installed the way
// another process left it (its item link, nothing registered), the registry is
// empty, and this data root's registration pass has never run.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-routes-fresh");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  writeMethodPack(env.dir, { packId: "fx", modules: [{ id: "core", default: true }] });
  installPack(env.dir, "fx");
  expect(getMethod("fx"), "a fresh instance: nothing registered").toBeUndefined();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

const get = (route: string, query: string) => new NextRequest(`http://t/api/methods/${route}?${query}`);
const post = (route: string, body: unknown) => new NextRequest(`http://t/api/methods/${route}`, { method: "POST", body: JSON.stringify(body) });

async function notMissing(res: Response): Promise<void> {
  const body = (await res.json()) as { error?: string };
  expect(body.error ?? "", `answered ${res.status}`).not.toMatch(/No installed method/);
}

test("setup answers for the installed pack", async () => {
  const { GET } = await import("../../src/app/api/methods/setup/route");
  const res = await GET(get("setup", "pack=fx"));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { pack: string }).pack).toBe("fx");
});

test("modules answers for the installed pack", async () => {
  const { GET } = await import("../../src/app/api/methods/modules/route");
  const res = await GET(get("modules", "pack=fx"));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { declared: { id: string }[] }).declared.map((m) => m.id)).toEqual(["core"]);
});

test("map, people, topology and home-workflows do not call an installed pack missing", async () => {
  await notMissing(await (await import("../../src/app/api/methods/map/route")).GET(get("map", "pack=fx")));
  await notMissing(await (await import("../../src/app/api/methods/people/route")).GET(get("people", "pack=fx")));
  await notMissing(await (await import("../../src/app/api/methods/topology/route")).GET(get("topology", "pack=fx&skill=s")));
  await notMissing(await (await import("../../src/app/api/methods/home-workflows/route")).GET(get("home-workflows", "pack=fx&store=user-specs")));
});

test("customize does not call an installed pack missing", async () => {
  const { POST } = await import("../../src/app/api/methods/customize/route");
  await notMissing(await POST(post("customize", { pack: "fx", skill: "s", scope: "user", edit: { op: "reset", key: "k" }, store: "user-specs" })));
});
