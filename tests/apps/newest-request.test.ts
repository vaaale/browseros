// Only the newest of overlapping requests may apply its answer (found by 057
// T059: Build Studio's tree, fetched twice on mount, let the older, branchless
// answer land after a branch switch's and paint "not on this branch").
//
//   npm run test:unit -- tests/apps/newest-request.test.ts
//
// Four components each kept their own `fetchSeq` counter for this; one of
// them — the spec tree — had none.

import { test, expect } from "@playwright/test";
import { newestRequest } from "../../src/lib/newest-request";

test("a request is the newest until another begins", () => {
  const requests = newestRequest();
  const first = requests.begin();
  expect(first()).toBe(true);
  const second = requests.begin();
  expect(first()).toBe(false);
  expect(second()).toBe(true);
});

test("an older answer arriving last is recognised as stale", async () => {
  const requests = newestRequest();
  const applied: string[] = [];
  const load = async (label: string, ms: number) => {
    const isNewest = requests.begin();
    await new Promise((resolve) => setTimeout(resolve, ms));
    if (isNewest()) applied.push(label);
  };
  await Promise.all([load("mount, slow", 40), load("branch switch, fast", 5)]);
  expect(applied).toEqual(["branch switch, fast"]);
});

test("each tracker counts on its own", () => {
  const a = newestRequest();
  const b = newestRequest();
  const fromA = a.begin();
  b.begin();
  expect(fromA()).toBe(true);
});
