// A tree render provisions the same branch 48 times.
//
// Measured on the deployed box, at commit 674da2f16, with 12 installed items:
//
//   GET /api/specs                 ->  0 begin requests
//   GET /api/specs?branch=<b>      -> 48
//   …the same request, ten times   -> 482
//
// `begin` is not a lookup. It provisions the worktree and MOUNTS the branch's
// coupled repositories — git work, per call, in a single-threaded Supervisor.
//
// The count is structural: `specTree(branch)` walks `itemStoreChildren` per
// item and recurses per subdirectory, and every `listDir` goes through
// `resolveInStore` -> `branchItemStoreRoot` -> `supervisorBeginOrThrow`. Twelve
// items with a couple of levels each is ~48. Caching the answer in ONE consumer
// (item-stores' own clone lookup) fixed that consumer and left the number at
// 48, which is how this was found: the fix was verified by its unit test and
// then measured against the box, where it had barely moved the needle.
//
// So the memo belongs at the seam every consumer already shares. What is
// remembered is the Supervisor's ANSWER for a branch; whether the paths in it
// still exist is each consumer's own `fs.access`, exactly as before — and
// `forgetBranch` is how a consumer that finds them gone makes the next call
// ask again.
//
//   npm run test:unit -- tests/agent/supervisor-begin-memo.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import {
  supervisorBegin,
  supervisorBeginOrThrow,
  forgetBranch,
  __resetBeginMemoForTest,
} from "../../src/lib/devharness/supervisor";

/** Counts begins, and lets a test change what the Supervisor answers. */
function countingSupervisor(answer: () => Record<string, unknown>): { begins: () => number; restore: () => void } {
  const prevUrl = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  const realFetch = global.fetch;
  let n = 0;
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/__supervisor/begin")) {
      n += 1;
      return new Response(JSON.stringify(answer()), { status: 200 });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return {
    begins: () => n,
    restore: () => {
      if (prevUrl === undefined) delete process.env.BOS_SUPERVISOR_URL;
      else process.env.BOS_SUPERVISOR_URL = prevUrl;
      global.fetch = realFetch;
    },
  };
}

const OK = { ok: true, branch: "x", worktree: "/wt", dataDir: "/clone" };

test("fifty callers provision a branch once", async () => {
  __resetBeginMemoForTest();
  const sup = countingSupervisor(() => OK);
  try {
    for (let i = 0; i < 50; i++) {
      const begun = await supervisorBeginOrThrow("bos/testfixture-memo");
      expect(begun.worktree).toBe("/wt");
      expect(begun.dataDir).toBe("/clone");
    }
    expect(sup.begins(), "one mount, not fifty").toBe(1);
  } finally {
    sup.restore();
  }
});

test("each branch is provisioned on its own", async () => {
  __resetBeginMemoForTest();
  const sup = countingSupervisor(() => OK);
  try {
    await supervisorBeginOrThrow("bos/testfixture-a");
    await supervisorBeginOrThrow("bos/testfixture-b");
    await supervisorBeginOrThrow("bos/testfixture-a");
    expect(sup.begins()).toBe(2);
  } finally {
    sup.restore();
  }
});

test("forgetBranch makes the next caller ask again", async () => {
  // The escape hatch that keeps this a cache of an ANSWER rather than a
  // permanent verdict: a consumer that finds the worktree gone (a discarded
  // branch, a preview torn down) calls this, and the next begin re-provisions.
  __resetBeginMemoForTest();
  const sup = countingSupervisor(() => OK);
  try {
    await supervisorBeginOrThrow("bos/testfixture-forget");
    await supervisorBeginOrThrow("bos/testfixture-forget");
    expect(sup.begins()).toBe(1);

    forgetBranch("bos/testfixture-forget");
    await supervisorBeginOrThrow("bos/testfixture-forget");
    expect(sup.begins(), "after forgetting, it is provisioned again").toBe(2);
  } finally {
    sup.restore();
  }
});

test("a FAILED begin is never remembered", async () => {
  // Caching a failure would make one unreachable moment permanent for the life
  // of the process — the branch would stay unusable until a restart, with no
  // way to retry.
  __resetBeginMemoForTest();
  let fail = true;
  const sup = countingSupervisor(() => (fail ? { ok: false, error: "git fetch failed" } : OK));
  try {
    await expect(supervisorBeginOrThrow("bos/testfixture-retry")).rejects.toThrow(/git fetch failed/);
    await expect(supervisorBeginOrThrow("bos/testfixture-retry")).rejects.toThrow(/git fetch failed/);
    expect(sup.begins(), "each attempt really tried").toBe(2);

    fail = false;
    expect((await supervisorBeginOrThrow("bos/testfixture-retry")).worktree, "and recovery works").toBe("/wt");
    expect(sup.begins()).toBe(3);
  } finally {
    sup.restore();
  }
});

test("concurrent callers share one in-flight request", async () => {
  // The tree fans out: `Promise.all` over twelve item stores would otherwise
  // start twelve identical mounts before the first one resolved, which is the
  // worst case rather than the average.
  __resetBeginMemoForTest();
  const sup = countingSupervisor(() => OK);
  try {
    const all = await Promise.all(Array.from({ length: 12 }, () => supervisorBegin("bos/testfixture-parallel")));
    expect(all.every((r) => r?.ok === true)).toBe(true);
    expect(sup.begins(), "twelve callers, one mount").toBe(1);
  } finally {
    sup.restore();
  }
});
