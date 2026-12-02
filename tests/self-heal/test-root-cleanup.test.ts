// The self-heal test root waits for the logger before it removes itself.
//
//   npm run test:unit -- tests/self-heal/test-root-cleanup.test.ts
//
// Found by a full run failing its scratch check (`self-heal/.tmp/complete-ok
// ×1`, holding only logs/timeline-<day>.jsonl): `completeFix` logs, the logger
// flushes on a timer, and `useSelfHealTestRoot`'s cleanup removed the directory
// without waiting for it — so the write recreated it. `useTestDataDir` was
// fixed for exactly this in 057; the self-heal root was a second copy of that
// teardown and never got the fix. Both now share one teardown.

import { test, expect } from "@playwright/test";
import { existsSync } from "fs";
import { useSelfHealTestRoot } from "./_test-env";
import { logger } from "../../src/lib/logging/server-logger";

test("cleanup removes the root only after the logger's write in flight has settled", async () => {
  const root = useSelfHealTestRoot("cleanup-log-race");
  logger().info("self-heal-test", "logged just before cleanup");
  let settled = false;
  void logger()
    .flush()
    .then(() => (settled = true));
  await root.cleanup();
  expect(settled).toBe(true);
  expect(existsSync(root.dir)).toBe(false);
});
