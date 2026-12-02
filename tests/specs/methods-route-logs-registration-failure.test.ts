// GET /api/methods logs a failed registration pass with its cause.
//
//   npm run test:unit -- tests/specs/methods-route-logs-registration-failure.test.ts
//
// The reproduction (src/app/api/methods/route.ts):
//
//     await ensureInstalledMethodPacks().catch(() => {});
//
// When the installed packs could not be registered, the method list came back
// with spec-kit alone and nothing anywhere said why — every pack "missing",
// with no cause. Listing what IS registered is still right (the picker must
// open), so the route contains the failure — but it logs it, with the error.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";

test("a registration pass that fails is logged by the route with its cause, and the built-in still lists", async () => {
  const env = useTestDataDir("methods-route-logs");
  try {
    __resetMethodsForTest();
    // `system/` is a FILE: listing installed items fails (ENOTDIR), so no
    // installed pack can register.
    writeFileSync(join(env.dir, "system"), "not a directory\n");
    const { GET } = await import("../../src/app/api/methods/route");
    const { result: res, records } = await captureLogs(() => GET());
    expect(res.status).toBe(200);
    const ids = ((await res.json()) as { methods: { id: string }[] }).methods.map((m) => m.id);
    expect(ids).toContain("spec-kit");
    const logged = records.find((r) => r.component === "api.methods" && r.level === "error");
    expect(logged, "the route says the pass failed").toBeTruthy();
    expect(String((logged!.err as Error | undefined)?.message ?? "")).toMatch(/ENOTDIR/);
  } finally {
    __resetMethodsForTest();
    await env.cleanup();
  }
});
