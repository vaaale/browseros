// REPRODUCTION — a failed atomic write whose temp file could not be removed
// said nothing about the temp file.
//   npm run test:unit -- tests/os/atomic-write-cleanup.test.ts
//
// writeFileAtomic's failure path was
//
//     await fs.rm(tmp, { force: true }).catch(() => {});
//     throw err;
//
// `force` already answers "absent" quietly, so the catch only ever swallowed a
// REAL failure (a permission error, a busy disk) — leaving a temp file behind
// that nobody was told about. The write's own error still comes first and
// keeps its code (callers branch on it); the cleanup's failure is named in it.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fsp } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { writeFileAtomic } from "../../src/os/atomic-write";

type Rename = typeof fsp.rename;
type Rm = typeof fsp.rm;

const errno = (code: string, message: string) => Object.assign(new Error(message), { code });

test("a failed write whose temp file cannot be removed names both, keeping the write's own code", async () => {
  const env = useTestDataDir("atomic-write-cleanup");
  const rename: Rename = fsp.rename;
  const rm: Rm = fsp.rm;
  (fsp as { rename: Rename }).rename = (async () => {
    throw errno("ENOSPC", "ENOSPC: no space left on device, rename");
  }) as Rename;
  (fsp as { rm: Rm }).rm = (async () => {
    throw errno("EACCES", "EACCES: permission denied, rm");
  }) as Rm;
  try {
    const err = (await writeFileAtomic(join(env.dir, "state.json"), "{}").then(
      () => null,
      (e: unknown) => e,
    )) as NodeJS.ErrnoException | null;
    expect(err?.code).toBe("ENOSPC");
    expect(err?.message).toMatch(/^ENOSPC: no space left on device, rename; and its temp file .*\.tmp could not be removed: EACCES: permission denied, rm$/);
  } finally {
    (fsp as { rename: Rename }).rename = rename;
    (fsp as { rm: Rm }).rm = rm;
    await env.cleanup();
  }
});

test("a failed write whose temp file is removed throws the write's own error, unchanged", async () => {
  const env = useTestDataDir("atomic-write-cleanup-ok");
  const rename: Rename = fsp.rename;
  const failure = errno("ENOSPC", "ENOSPC: no space left on device, rename");
  (fsp as { rename: Rename }).rename = (async () => {
    throw failure;
  }) as Rename;
  try {
    await expect(writeFileAtomic(join(env.dir, "state.json"), "{}")).rejects.toBe(failure);
  } finally {
    (fsp as { rename: Rename }).rename = rename;
    await env.cleanup();
  }
});
