// What a spawn costs a big process, directly and through the process helper
// (spec 058 SC-001's mechanism, design §8 row 19, Q-10).
//
//   npm run test:bench -- tests/benchmarks/spawn-helper.test.ts
//
// Node starts a child by forking the process that asks, and the fork copies
// that process's page tables: on BOS's 5-10 GB server, ~250-300 ms of event
// loop stall per spawn. This grows the worker to ~2 GB and times `true` both
// ways. If the direct spawns are NOT clearly slower, the machine is not
// showing the fork cost this bench exists to measure, and it says so rather
// than passing for the wrong reason.

// FIRST, so `@/lib/process` and its `@/…` imports resolve: test:bench does not
// preload the paths shim, and package.json stays as it is (Q-B).
import "../_tsconfig-paths.cjs";
import { test, expect } from "@playwright/test";
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { execFile } from "../../src/lib/process";

const direct = promisify(nodeExecFile);
const RUNS = 30;
const MIB = 1024 * 1024;

const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

async function timed(run: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    await run();
    out.push(performance.now() - t);
  }
  return out;
}

test("at ~2 GB resident, a spawn through the helper costs a fraction of a direct one", async () => {
  test.setTimeout(120_000);
  // Resident, not just reserved: Buffer.alloc zero-fills, touching every page.
  const ballast = Array.from({ length: 32 }, () => Buffer.alloc(64 * MIB, 1));
  try {
    await execFile("true", []); // the helper is up; its own start is not timed

    const viaHelper = await timed(() => execFile("true", []));
    const viaFork = await timed(() => direct("true", []));
    const helperP95 = percentile(viaHelper, 95);
    const forkP50 = percentile(viaFork, 50);

    const parallelStart = performance.now();
    await Promise.all([0, 1, 2, 3].map(() => execFile("true", [])));
    const parallel = performance.now() - parallelStart;

    const report = { rssMiB: Math.round(process.memoryUsage().rss / MIB), helperP50: percentile(viaHelper, 50), helperP95, forkP50, forkP95: percentile(viaFork, 95), parallel };
    console.log(`spawn-helper bench: ${JSON.stringify(report)}`);

    expect(forkP50, `not measuring a fork: direct p50 ${forkP50.toFixed(1)} ms is not > 2x the helper's p95 ${helperP95.toFixed(1)} ms`).toBeGreaterThan(2 * helperP95);
    expect(helperP95).toBeLessThan(20);
    expect(parallel, "four at once through the helper").toBeLessThan(40);
  } finally {
    ballast.length = 0;
  }
});
