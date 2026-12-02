// Pin a test's data dir: BOS_DATA_DIR, BOS_CANONICAL_DATA and BOS_SPECS_ROOT,
// together, to one existing directory — and return the restore.
//
// Together, because they are read apart: canonicalDataDir() serves
// conversations and run leases, specsRoot() the spec stores. A test that moved
// BOS_DATA_DIR alone left those in the worker's scratch root (_no-live-
// deployment.cjs), shared with every test that ran there before it — the
// "c-test" run lease two fixtures met in (found by 062).
// tests/specs/test-data-dirs-pin-canonical.test.ts keeps every test on this.
//
// The restore is synchronous: a cleanup nobody awaits must not restore over
// the next test's values. Dependency-free, so any test may import it.

import path from "path";

const PINNED = ["BOS_DATA_DIR", "BOS_CANONICAL_DATA", "BOS_SPECS_ROOT"] as const;

export function pinDataDir(dir: string): () => void {
  const previous = PINNED.map((name) => [name, process.env[name]] as const);
  process.env.BOS_DATA_DIR = dir;
  process.env.BOS_CANONICAL_DATA = dir;
  process.env.BOS_SPECS_ROOT = path.join(dir, "specs");
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
