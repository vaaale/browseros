// REPRODUCTION — listing a directory fails when a file in it is renamed
// mid-listing.
//   npm run test:unit -- tests/os/vfs-list-vanished-entry.test.ts
//
// `list()` reads the directory, then `stat`s every name it found:
//
//     const names = await fs.readdir(real);
//     ... names.map(async (name) => { const st = await fs.stat(path.join(real, name)); ... })
//
// and every BOS write is `writeFileAtomic`: a temp file created IN THAT SAME
// DIRECTORY (`.name.<pid>.<hex>.tmp`, src/os/atomic-write.ts) and renamed over
// the target. A listing that reads the directory while a write's temp file
// exists, and stats it after the rename, gets ENOENT — and the whole listing
// rejects. The OKF service lists a bundle's concepts on every read while ingest
// runs write chapters, so the window is hit in normal use, not by accident.
//
// A name that vanished between readdir and stat is an expected absence: it is
// not in the directory any more, so it is not in the listing. Any OTHER stat
// failure is still an error.
//
// The race is made deterministic by deleting the entry from inside `stat`,
// exactly where the real rename lands.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fsp } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { LocalFS } from "../../src/os/fs/local-fs";

type Stat = typeof fsp.stat;

/** Patch fs.promises.stat for the duration of `fn`: `onStat(path)` runs just
 *  before the real stat. Restores the original whatever happens. */
async function withStatHook<T>(onStat: (p: string) => Promise<void>, fn: () => Promise<T>): Promise<T> {
  const original: Stat = fsp.stat;
  (fsp as { stat: Stat }).stat = (async (p: Parameters<Stat>[0], opts?: Parameters<Stat>[1]) => {
    await onStat(String(p));
    return original(p, opts as never);
  }) as Stat;
  try {
    return await fn();
  } finally {
    (fsp as { stat: Stat }).stat = original;
  }
}

test.describe("listing a directory while an entry vanishes", () => {
  let env: ReturnType<typeof useTestDataDir>;
  test.beforeEach(() => {
    env = useTestDataDir("vfs-list-vanished");
  });
  test.afterEach(() => env.cleanup());

  test("vfs.list leaves out a file renamed away between readdir and stat", async () => {
    await vfs.writeText("/kb/concepts/a.md", "a");
    await vfs.writeText("/kb/concepts/.b.md.1.abc.tmp", "temp of b");
    const tmp = join(env.dir, "vfs", "kb", "concepts", ".b.md.1.abc.tmp");

    const entries = await withStatHook(
      async (p) => {
        if (p === tmp) await fsp.rename(tmp, join(env.dir, "vfs", "kb", "concepts", "b.md"));
      },
      () => vfs.list("/kb/concepts"),
    );

    expect(entries.map((e) => e.name)).toEqual(["a.md"]);
  });

  test("a mounted local directory (LocalFS) behaves the same", async () => {
    const root = join(env.dir, "mounted");
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(join(root, "a.md"), "a");
    await fsp.writeFile(join(root, "gone.md"), "x");

    const entries = await withStatHook(
      async (p) => {
        if (p === join(root, "gone.md")) await fsp.unlink(p);
      },
      () => new LocalFS(root).list(""),
    );

    expect(entries.map((e) => e.name)).toEqual(["a.md"]);
  });

  test("any other stat failure still fails the listing", async () => {
    await vfs.writeText("/kb/concepts/a.md", "a");
    const target = join(env.dir, "vfs", "kb", "concepts", "a.md");

    await expect(
      withStatHook(
        async (p) => {
          if (p === target) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        },
        () => vfs.list("/kb/concepts"),
      ),
    ).rejects.toThrow(/EACCES/);
  });
});
