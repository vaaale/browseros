// Reproduction: a hardlink clone that dies on ONE foreign-owned file reported
// only the raw `cp` line, so the cause had to be re-derived by hand.
//
// Production, 2026-09-30:
//
//   hardlink clone of /bos/data-clones/bos/playable-core failed after probing
//   as supported — falling back to a FULL COPY of /bos/data: cp: cannot create
//   hard link '…/repositories/fpsoffice/.git/index' to
//   '/bos/data/repositories/fpsoffice/.git/index': Operation not permitted
//
// Nothing in that names the actual mechanism. The host had
// `fs.protected_hardlinks = 1`; the supervisor runs as uid 1000; and a single
// file in the data dir had come to be owned by root at mode 644. Under that
// sysctl the kernel permits link(2) only when the caller owns the source file
// or can BOTH read and write it, so uid 1000 got EPERM on that one file and
// `cp -al` aborted — downgrading an 8.6 GB metadata operation into an 8.6 GB
// byte copy. `find /bos/data -uid 0` was the diagnosis and it took a timeline
// correlation to think to run it.
//
// The probe is NOT at fault for passing: canHardlinkInto writes its own probe
// file and links that, so it answers "can this filesystem pair hardlink at
// all" (the EXDEV case covered by clone-isolation-method.test.mjs). Under
// protected_hardlinks, linkability is a per-file OWNERSHIP property, and the
// probe owns its probe file — it passes by construction and can never predict
// this class. So the diagnostic on the fallback is the only place the cause
// can be surfaced, and it must name it.
//
// Note on coverage: an end-to-end repro needs a source file owned by a
// DIFFERENT uid than the test process, which a non-root hermetic suite cannot
// create (creating such a hardlink is blocked by the very protection under
// test). So the explanation is a pure function tested against the verbatim
// production stderr, plus a negative case driven through the real
// provisionClone fallback to prove the wiring only fires for this cause.
//
//   node --test tests/supervisor/clone-hardlink-eperm.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, linkSync, unlinkSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeSupervisorEnv } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("clone-eperm-");
const { provisionClone, explainCloneFailure } = await import("../../tools/supervisor/lib/worktree.mjs");
const { initLogStore, getLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);
await getLogStore()._ready;

mkdirSync(join(env.dataDir, "vfs", "Documents"), { recursive: true });
writeFileSync(join(env.dataDir, "vfs", "Documents", "hello.txt"), "canonical content\n");

// The exact stderr line the production supervisor logged.
const PROD_EPERM =
  "cp: cannot create hard link " +
  "'/bos/data-clones/bos/playable-core.provisioning/repositories/fpsoffice/.git/index' to " +
  "'/bos/data/repositories/fpsoffice/.git/index': Operation not permitted";

test("explains an EPERM hardlink failure as a file-ownership problem", () => {
  const out = explainCloneFailure("hardlink", PROD_EPERM);

  // The raw cause must survive verbatim — it names the offending file, which
  // is what makes the problem actionable at all.
  assert.ok(out.includes(PROD_EPERM), "raw cp stderr must be preserved");

  // …and it must name the mechanism, so the next reader does not have to
  // re-derive it from a timeline.
  assert.match(out, /protected_hardlinks/);
  assert.match(out, /own/i, "must point at file ownership");

  // The remedy has to be concrete enough to act on without further research.
  assert.match(out, /-uid 0|different (?:uid|user)/i);
});

test("names the offending file's path in the explanation", () => {
  const out = explainCloneFailure("hardlink", PROD_EPERM);
  assert.ok(
    out.includes("/bos/data/repositories/fpsoffice/.git/index"),
    "the source path cp refused must be callable out, not buried",
  );
});

test("leaves an unrelated hardlink failure alone", () => {
  const xdev =
    "cp: cannot create hard link '/clones/x.provisioning/a' to '/data/a': Invalid cross-device link";
  const out = explainCloneFailure("hardlink", xdev);
  assert.ok(out.includes(xdev), "raw cause preserved");
  assert.ok(
    !/protected_hardlinks/.test(out),
    "a cross-device failure is a different bug and must not be explained as an ownership problem",
  );
});

test("leaves a reflink failure alone", () => {
  const out = explainCloneFailure("reflink", "cp: failed to clone: Operation not supported");
  assert.ok(!/protected_hardlinks/.test(out));
});

/** A clone root on a DIFFERENT filesystem from the data dir, or null. */
function crossDeviceRoot() {
  const probeSrc = join(env.dataDir, ".xdev-probe");
  writeFileSync(probeSrc, "x");
  try {
    for (const candidate of ["/dev/shm", "/run/shm", tmpdir()]) {
      let root;
      try {
        root = mkdtempSync(join(candidate, "bos-eperm-xdev-"));
      } catch {
        continue;
      }
      const link = join(root, "probe.lnk");
      try {
        linkSync(probeSrc, link);
        unlinkSync(link);
        rmSync(root, { recursive: true, force: true });
      } catch (e) {
        if (e?.code === "EXDEV") return root;
        rmSync(root, { recursive: true, force: true });
      }
    }
    return null;
  } finally {
    rmSync(probeSrc, { force: true });
  }
}

const XDEV_ROOT = crossDeviceRoot();

test("a real cross-device fallback is logged without the ownership explanation", { skip: !XDEV_ROOT }, async () => {
  mkdirSync(join(env.dataDir, "config"), { recursive: true });
  writeFileSync(join(env.dataDir, "config", "datafs.json"), JSON.stringify({ method: "hardlink" }, null, 2));

  const target = join(XDEV_ROOT, "bos", "eperm-negative");
  const res = await provisionClone(target);
  assert.equal(res.method, "copy");

  // Read EVERY timeline file rather than reconstructing today's name. The store
  // rotates on the LOCAL date (log-store.mjs's `dayStamp` is
  // getFullYear/getMonth/getDate); this read used `toISOString()`, which is UTC.
  // The two disagree for exactly the length of the local offset — in CEST, from
  // local midnight until 02:00 — so this test failed every night for two hours,
  // and said "the degradation must be logged at all" about a file it had simply
  // looked for under the wrong name. The `.catch(() => "")` is what turned a
  // missing FILE into a missing LOG LINE: the one assertion that could have
  // named the real problem reported the opposite one instead.
  const logsDir = join(env.dataDir, "logs");
  const files = (await readdir(logsDir)).filter((f) => f.startsWith("timeline-") && f.endsWith(".jsonl"));
  assert.ok(files.length > 0, `no timeline file was written at all in ${logsDir}`);
  const lines = (await Promise.all(files.map((f) => readFile(join(logsDir, f), "utf8")))).join("\n");
  const provisionLines = lines
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.component === "provision");
  assert.ok(provisionLines.length > 0, "the degradation must be logged at all");
  assert.ok(
    !provisionLines.some((e) => /protected_hardlinks/.test(e.msg || "")),
    "cross-device degradation must not be mis-explained as an ownership problem",
  );

  rmSync(XDEV_ROOT, { recursive: true, force: true });
});
