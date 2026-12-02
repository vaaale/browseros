// There is ONE cross-process lock in BOS (063 FR-001, SC-004; design §2, §8
// row 8).
//
//   npm run test:unit -- tests/specs/one-file-lock.test.ts
//
// BOS had two. The scheduler's (042) is correct: a lock is granted ONLY by
// `fs.link(staged, lockFile)`, which fails EEXIST atomically, so there is no
// read-then-write gap for a second process to slip through.
//
// `src/lib/gitops/lock.ts` was the other, and its acquire was a plain
// `fs.writeFile` — read the file, decide it is free, write your own record.
// Two processes can both pass that, and the spec stores under BOS_SPECS_ROOT
// are shared, so `auto-push`, `reconcile` and `remote-sync` could all take
// "the" lock on one repo from two processes at once.
//
// This is AGENTS.md §1.3's "one mechanism per concept" as a test, and the
// reason it is worth one: leaving a known non-atomic lock beside a correct one
// is how the next reader picks the wrong one — the two are indistinguishable
// at the call site, and only the comment at the top of each says which is
// which.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "__tests__" ? [] : sourceFiles(p);
    return /\.ts$/.test(name) ? [p] : [];
  });
}

const rel = (file: string) => relative(SRC, file).split("\\").join("/");

/** Source with comments stripped: the explanation of why a second lock is
 *  wrong necessarily describes one. (Same technique as
 *  tests/gitops/bare-cache-path.test.ts.) */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** `code()` with string literals blanked too, for the CALL sweep: a message is
 *  prose, not a call, for the same reason a comment is. 071's item move reports
 *  `${n} link(s) in data clones`, which matched `link(` as if it were a lock
 *  grant. Single-line literals only, so a stray quote cannot swallow the code
 *  after it. */
function calls(file: string): string {
  return code(file).replace(/`[^`\n]*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
}

test("exactly one module grants a lock by link(2)", () => {
  // `link` is the atomic grant. A second module performing one would be a
  // second lock implementation however carefully it was written.
  //
  // `lib/datafs/probe.ts` also calls link — to MEASURE a filesystem ("can this
  // one hardlink?"), not to claim anything. It is named here rather than
  // excluded by a cleverer pattern, because the next person to add a `link`
  // call should have to decide which of the two they are doing.
  const granters = sourceFiles(SRC)
    .filter((f) => /\blink\(/.test(calls(f)))
    .map(rel)
    .sort();
  expect(granters).toEqual(["lib/datafs/probe.ts", "lib/locks/file-lock.ts"]);
});

test("no OTHER lock module writes its own lock file", () => {
  // The non-atomic shape. A module whose own name says `lock` and which writes
  // a file is implementing a lock, and a plain `writeFile` acquire has a
  // read-then-write gap two processes both pass. (`writeFileAtomic` is a
  // different thing — temp + rename — and is not what this forbids.)
  const offenders: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const name = rel(file);
    if (!/(^|\/)lock[^/]*\.ts$/.test(name) || name === "lib/locks/file-lock.ts") continue;
    if (/\bfs\.writeFile(Sync)?\(/.test(code(file))) offenders.push(name);
  }
  expect(offenders, "a lock module writing its own lock file — grant it through lib/locks/file-lock.ts").toEqual([]);
});

test("the lock module is not the scheduler's any more", () => {
  // It moved so conversations could use it (063). The scheduler keeps a
  // namespaced wrapper, which must not have become a second copy.
  const scheduler = code(join(SRC, "lib/scheduler/lock.ts"));
  expect(scheduler).not.toMatch(/\blink\(/);
  expect(scheduler).toContain("@/lib/locks/file-lock");
});

test("withConversationLock is taken at ONE layer", () => {
  // Inside the in-process queue, around the body — and nowhere else (063
  // §3.4, ADR-5). Putting it inside the read and write helpers instead would
  // deadlock the first caller that composed two of them, and the deadlock
  // would appear only under a load nobody runs in a unit test.
  const callers = sourceFiles(SRC)
    .filter((f) => /\bwithConversationLock\(|\bwithSidecarLock\(/.test(code(f)))
    .map(rel)
    .filter((f) => f !== "lib/locks/conversation-lock.ts")
    .sort();
  expect(callers).toEqual(["lib/agent/compaction/sidecar.ts", "lib/assistant/conversation-store.ts"]);
});
