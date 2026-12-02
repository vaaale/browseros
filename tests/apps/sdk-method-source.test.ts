// An item's plugin registers its method pack's upstream source through the SDK,
// and BOS releases it on unload (074 FR-002).
//
//   npm run test:unit -- tests/apps/sdk-method-source.test.ts
//
// The BMAD pack's plugin registers how a newer bmad-method is laid out as a
// release; BOS owns everything else. A source left registered after its plugin
// is gone would let Build Studio stage a release with code that no longer runs.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { methodSource } from "../../src/lib/specs/method/sources";
import { unloadItemPlugin } from "../../src/lib/bos-plugins/loader";

test("sdk.registerMethodSource registers under the item's id, and unload releases it", async () => {
  const env = useTestDataDir("sdk-method-source");
  try {
    const id = `packy-${process.pid}`;
    await installOwnItem({
      id,
      plugin: `return { activate: async () => { sdk.registerMethodSource({ check: async () => ({ latest: "9.9.9" }), stage: async () => ({}) }); } };`,
    });
    const source = methodSource(id);
    expect(source, "registered under the item's id").toBeDefined();
    expect((await source!.check({} as never)).latest).toBe("9.9.9");
    await unloadItemPlugin(id);
    expect(methodSource(id), "released with the plugin").toBeUndefined();
  } finally {
    await resetItemPlugins();
    await env.cleanup();
  }
});
