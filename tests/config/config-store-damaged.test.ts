// A damaged settings file is reported — never read as "nothing saved" and then
// overwritten by the next save.
//
//   npm run test:unit -- tests/config/config-store-damaged.test.ts
//
// The bug (src/lib/config/store.ts) — the store behind EVERY Settings namespace:
//
//     export async function readNamespace(ns) {
//       try { return JSON.parse(await fs.readFile(…`${ns}.json`…)); }
//       catch { return {}; }
//     }
//
// A file it could not parse came back as `{}`. `patchNamespace` then merged
// the one changed field into `{}` and wrote it back — one Settings change wiped
// every other setting in that namespace. For plugins.json, `{}` means "no
// plugins configured", which ensureDefaultPlugins() rewrote on the next Settings
// load: the pipeline order and every plugin's config, gone.
//
// Driven through the routes Settings calls (/api/config, /api/plugins).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { GET as getConfig, PATCH as patchConfig } from "../../src/app/api/config/route";
import { GET as getPlugins } from "../../src/app/api/plugins/route";
import { readNamespace } from "../../src/lib/config/store";

const DAMAGED = '{"defaultMethod":"spec-kit","autoCommit":tr';

let env: ReturnType<typeof useTestDataDir>;
const file = (ns: string) => join(env.dir, "config", `${ns}.json`);

test.beforeEach(() => {
  env = useTestDataDir("config-store-damaged");
  mkdirSync(join(env.dir, "config"), { recursive: true });
});
test.afterEach(() => env.cleanup());

test("a namespace with no file yet reads as empty", async () => {
  expect(await readNamespace("never-saved")).toEqual({});
});

test("Settings still loads, and the damaged namespace carries its error", async () => {
  writeFileSync(file("build-studio"), DAMAGED);

  const res = await getConfig();
  expect(res.status).toBe(200);
  const { schemas } = (await res.json()) as { schemas: { namespace: string; loadError?: string }[] };

  expect(schemas.find((s) => s.namespace === "build-studio")?.loadError).toMatch(/build-studio\.json/);
  expect(schemas.find((s) => s.namespace === "tools")?.loadError).toBeUndefined();
});

test("saving one field into a damaged namespace is refused and the file is left alone", async () => {
  writeFileSync(file("build-studio"), DAMAGED);

  const res = await patchConfig(
    new NextRequest("http://local/api/config", {
      method: "PATCH",
      body: JSON.stringify({ namespace: "build-studio", values: { defaultMethod: "bmad" } }),
    }),
  );

  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/build-studio\.json/);
  expect(readFileSync(file("build-studio"), "utf8")).toBe(DAMAGED);
});

test("a damaged plugins.json is reported by Settings → Plugins, not reset to the defaults", async () => {
  const damagedPlugins = '{"active":["bos-memory","bos-compaction"],"config":{"bos-memory":{"fastLoopMinutes":5}';
  writeFileSync(file("plugins"), damagedPlugins);

  const res = await getPlugins();

  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/plugins\.json/);
  expect(readFileSync(file("plugins"), "utf8")).toBe(damagedPlugins);
});
