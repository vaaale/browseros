// PATCH /api/voice answers a save that BOS failed as BOS's failure
// (spec 066 design §7).
//
//   npm run test:unit -- tests/voice/voice-config-patch.test.ts
//
// The route mapped EVERY error to 400 (`src/app/api/voice/route.ts`):
//
//   } catch (err) {
//     return NextResponse.json({ error: (err as Error).message }, { status: 400 });
//
// so a settings file that could not be read — or a disk write that failed —
// told the caller it had asked wrongly. Now a refused VALUE is 400 and
// anything else is a 500 with its cause.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { PATCH } from "../../src/app/api/voice/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("voice-config-patch");
});
test.afterEach(async () => {
  await env.cleanup();
});

const patch = (body: string) => PATCH(new NextRequest("http://localhost/api/voice", { method: "PATCH", body }));

test("a value the settings refuse is a 400 naming it", async () => {
  const res = await patch(JSON.stringify({ patch: { speak: "loudly" } }));
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/speak/);
});

test("a body that is not JSON is a 400", async () => {
  expect((await patch("{nope")).status).toBe(400);
});

test("a settings file that cannot be read is BOS's failure: 500 with the cause", async () => {
  writeFileSync(join(env.dir, "voice-config.json"), "{ damaged");
  const res = await patch(JSON.stringify({ patch: { voiceOutput: "audio" } }));
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/voice-config\.json/);
});

test("a save that fails on disk is a 500 with the cause", async () => {
  mkdirSync(join(env.dir, "voice-config.json"));
  const res = await patch(JSON.stringify({ patch: { voiceOutput: "audio" } }));
  expect(res.status).toBe(500);
});
