// Two settings changes at once both survive.
//
//   npm run test:unit -- tests/config/config-patch-race.test.ts
//
// REPRODUCTION (role-play N-11, 2026-10-23). `patchNamespace` — behind every
// Settings tab and an item's `sdk.patchConfig` — was
//
//     const next = { ...(await readNamespace(ns)), ...patch };
//     await writeNamespace(ns, next);
//
// with nothing between the read and the write. Two patches that overlapped both
// merged into the namespace as it was before either, and the second write
// dropped the first's keys: Role Play's two shown-image selects, changed one
// after the other, came back with the first change undone. Writes to one
// namespace now run one at a time, each read inside its own turn.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { patchNamespace, readNamespace, writeNamespace } from "../../src/lib/config/store";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("config-patch-race");
});
test.afterEach(() => env.cleanup());

test("two overlapping patches of one namespace both land", async () => {
  await writeNamespace("plugin:race", { kept: true });
  await Promise.all([
    patchNamespace("plugin:race", { "images.show.mode": "ask" }),
    patchNamespace("plugin:race", { "images.show.everyReplies": 3 }),
  ]);
  expect(await readNamespace("plugin:race")).toEqual({ kept: true, "images.show.mode": "ask", "images.show.everyReplies": 3 });
});

test("a whole-namespace write queued behind a patch replaces it, in order", async () => {
  await writeNamespace("plugin:race-order", { a: 1 });
  await Promise.all([patchNamespace("plugin:race-order", { b: 2 }), writeNamespace("plugin:race-order", { c: 3 })]);
  expect(await readNamespace("plugin:race-order")).toEqual({ c: 3 });
});
