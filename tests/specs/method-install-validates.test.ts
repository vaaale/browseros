// A pack's descriptor is validated where it enters BOS: at install (081 D7).
//
//   npm run test:unit -- tests/specs/method-install-validates.test.ts
//
// `validateDescriptor` (051 T023) ran only behind the workflow editor. A pack
// was "validated" by BOS tests that read `../bos-marketplace/items/<id>` and
// `test.skip`ped when it was absent — the self-skipping pattern — and a pack
// whose `requires` named a missing phase was installed and then threw
// "referenced but not declared" for every unit it evaluated.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";

test("a pack whose descriptor does not validate is refused at install, naming the problem", async () => {
  const env = useTestDataDir("method-install-validates");
  try {
    __resetMethodsForTest();
    const pack = writeMethodPack(env.dir, { packId: "fx" });
    const file = join(pack.itemPath, "method", "method.json");
    const d = JSON.parse(readFileSync(file, "utf8"));
    d.phases[d.phases.length - 1].requires = ["no-such-phase"];
    writeFileSync(file, JSON.stringify(d, null, 2));
    installPack(env.dir, "fx");
    await expect(
      installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" }),
    ).rejects.toThrow(/no-such-phase/);
    expect(getMethod("fx"), "nothing half-registered").toBeUndefined();
  } finally {
    __resetMethodsForTest();
    await env.cleanup();
  }
});
