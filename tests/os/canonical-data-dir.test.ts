// One helper names the canonical data root — where data that must survive a
// discarded preview lives (spec 057 FR-012; design §3.7, §8 row 1).
//
//   npm run test:unit -- tests/os/canonical-data-dir.test.ts
//
// The rule "BOS_CANONICAL_DATA under the Supervisor, else dataDir()" was
// written out three times — in os/vfs.ts (the conversation store), in
// logging/paths.ts and in scheduler/lock.ts — and item data (FR-013) would have
// made it four. A fourth copy that read the env once at module load, or fell
// back to something else, would put an item's data where a preview's discard
// deletes it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { canonicalDataDir, dataDir } from "../../src/os/data-dir";

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx|mjs|cjs|js)$/.test(name) ? [p] : [];
  });
}

test.describe("canonicalDataDir()", () => {
  let previous: { data?: string; canonical?: string };
  test.beforeEach(() => {
    previous = { data: process.env.BOS_DATA_DIR, canonical: process.env.BOS_CANONICAL_DATA };
  });
  test.afterEach(() => {
    if (previous.data === undefined) delete process.env.BOS_DATA_DIR;
    else process.env.BOS_DATA_DIR = previous.data;
    if (previous.canonical === undefined) delete process.env.BOS_CANONICAL_DATA;
    else process.env.BOS_CANONICAL_DATA = previous.canonical;
  });

  test("under the Supervisor it is BOS_CANONICAL_DATA, not the process's own data dir", () => {
    process.env.BOS_DATA_DIR = "/tmp/bos-preview-clone";
    process.env.BOS_CANONICAL_DATA = "/tmp/bos-canonical";
    expect(canonicalDataDir()).toBe("/tmp/bos-canonical");
    expect(dataDir()).toBe("/tmp/bos-preview-clone");
  });

  test("it is read per call, so a later change of the environment is seen", () => {
    process.env.BOS_CANONICAL_DATA = "/tmp/bos-canonical-a";
    expect(canonicalDataDir()).toBe("/tmp/bos-canonical-a");
    process.env.BOS_CANONICAL_DATA = "/tmp/bos-canonical-b";
    expect(canonicalDataDir()).toBe("/tmp/bos-canonical-b");
  });

  test("without the Supervisor (unset or blank) it is dataDir()", () => {
    process.env.BOS_DATA_DIR = "/tmp/bos-standalone";
    delete process.env.BOS_CANONICAL_DATA;
    expect(canonicalDataDir()).toBe("/tmp/bos-standalone");
    process.env.BOS_CANONICAL_DATA = "   ";
    expect(canonicalDataDir()).toBe("/tmp/bos-standalone");
  });
});

test("src/ reads BOS_CANONICAL_DATA in one place: src/os/data-dir.ts", () => {
  const readers = sourceFiles(SRC)
    .filter((file) => /env(\.|\[["'`])BOS_CANONICAL_DATA/.test(readFileSync(file, "utf8")))
    .map((file) => relative(SRC, file).split("\\").join("/"));
  expect(readers).toEqual(["os/data-dir.ts"]);
});
