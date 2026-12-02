// The spec filesystem answers "not there" only for what is not there (found by
// 057 T059, taking src/lib/dev/spec-fs.ts out of the lint BASELINE).
//
//   npm run test:unit -- tests/specs/spec-fs-failures.test.ts
//
// listDir read a directory with `.catch(() => [])`, so one BOS could not read
// listed as empty — Build Studio showed a Project with no features, and
// nextFeatureId numbered the next one 001 over the ones already there.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import * as specfs from "../../src/lib/dev/spec-fs";
import { specTree } from "../../src/lib/specs/pipeline";
import { specsRoot } from "../../src/os/specs-dir";

test("a directory that is not there lists as empty", async () => {
  const { cleanup } = useTestDataDir("spec-fs-absent-dir");
  try {
    await specTree(); // seeds the stores
    expect(await specfs.listDir("user-specs/no-such-project")).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("a directory BOS cannot read is an error, not an empty one", async () => {
  test.skip(process.getuid?.() === 0, "root reads every directory");
  const { cleanup } = useTestDataDir("spec-fs-unreadable-dir");
  const locked = () => path.join(specsRoot(), "user-specs", "proj");
  try {
    await specTree();
    mkdirSync(path.join(locked(), "001-x"), { recursive: true });
    writeFileSync(path.join(locked(), "001-x", "spec.md"), "# x\n");
    chmodSync(locked(), 0o000);
    await expect(specfs.listDir("user-specs/proj")).rejects.toThrow(/EACCES/);
  } finally {
    chmodSync(locked(), 0o755);
    await cleanup();
  }
});

test("a store that does not exist does not exist", async () => {
  const { cleanup } = useTestDataDir("spec-fs-unknown-store");
  try {
    expect(await specfs.exists("no-such-store/x")).toBe(false);
    await expect(specfs.listDir("no-such-store/x")).rejects.toBeInstanceOf(specfs.UnknownSpecStore);
  } finally {
    await cleanup();
  }
});
