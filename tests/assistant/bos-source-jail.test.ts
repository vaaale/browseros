// The bos_source_* tools read BOS's source — never its data, never outside it.
//
// Reproduction: src/lib/dev/repo-fs.ts jailed a path by its TEXT and denied
// only a few names:
//
//   const READ_DENY = [/(^|\/)\.git(\/|$)/, /(^|\/)node_modules(\/|$)/,
//                      /(^|\/)\.next(\/|$)/, /(^|\/)\.env(\.[^/]+)?$/];
//   const abs = path.resolve(ROOT, rel);
//   if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw …
//
// The data directory sits INSIDE the checkout (`data/`, and in this suite
// `tests/services/.tmp/…`), so `bos_source_read("data/secrets/…")` handed an
// agent the user's secrets, conversations and tokens; and a symbolic link in
// the checkout (run_command's local backend can write one there) was followed
// out of the repository. `listDir` reported a file it could not stat as size 0
// (`catch { /* ignore */ }`) and `search` skipped every directory and file it
// could not read without a word.
//
// The contract: anything under the data directory (dataDir(), the canonical
// data dir, the data clones) or whose real location leaves the repository is
// refused by name; a listing leaves the data directory out; a search never
// reads it; an entry that cannot be read is an error, not a 0 or a silence.
//
//   npm run test:unit -- tests/assistant/bos-source-jail.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { pinDataDir } from "../_pin-data-dir";
import type { AssistantTool, ToolContext } from "../../src/lib/assistant/tools";
import * as repo from "../../src/lib/dev/repo-fs";

const SECRET = "bos-source-jail secret token";
const ctx: ToolContext = {
  signal: new AbortController().signal,
  conversationId: "bos-source-jail",
  agentId: "bos-source-jail",
  runId: "bos-source-jail",
  onEvent: () => undefined,
  elicit: async () => "",
  delegationDepth: 0,
};

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const { devSourceTools } = await import("../../src/lib/assistant/tools/server/dev-source");
  const tool: AssistantTool | undefined = devSourceTools()[name];
  const out = await tool!.execute!(input, ctx);
  return typeof out === "string" ? out : out.text;
}

/** A path as the agent would give it: relative to the repository. */
const inRepo = (abs: string) => relative(process.cwd(), abs);

let env: ReturnType<typeof useTestDataDir>;
let outside: string;
test.beforeEach(() => {
  env = useTestDataDir("bos-source-jail");
  mkdirSync(join(env.dir, "secrets"), { recursive: true });
  writeFileSync(join(env.dir, "secrets", "token.json"), JSON.stringify({ token: SECRET }));
  outside = mkdtempSync(join(tmpdir(), "bos-source-jail-outside-"));
  writeFileSync(join(outside, "secret.ts"), `export const t = "${SECRET}";\n`);
});
test.afterEach(async () => {
  rmSync(outside, { recursive: true, force: true });
  await env.cleanup();
});

test("bos_source_read refuses the data directory by name", async () => {
  const out = await call("bos_source_read", { path: inRepo(join(env.dir, "secrets", "token.json")) });
  expect(out).toMatch(/^Error: bos_source_read: .*data directory/);
  expect(out).not.toContain(SECRET);
  const listed = await call("bos_source_list", { path: inRepo(join(env.dir, "secrets")) });
  expect(listed).toMatch(/^Error: bos_source_list: .*data directory/);
});

test("the data directory is left out of a listing and never searched", async () => {
  // A tree of this test's own: the data dir and, beside it, a source file
  // carrying the same text — the control that proves the search looks here.
  // Not env.dir's parent (tests/services/.tmp): that holds every parallel
  // worker's data dir, which to THIS process are ordinary directories, so a
  // search there found their secrets — the fence is this BOS's data dir, not
  // every directory some other process uses as one.
  const tree = env.sibling("tree");
  const data = join(tree, "data-dir");
  mkdirSync(join(data, "secrets"), { recursive: true });
  writeFileSync(join(data, "secrets", "token.json"), JSON.stringify({ token: SECRET }));
  writeFileSync(join(tree, "notes.md"), `${SECRET}\n`);
  const unpin = pinDataDir(data);
  try {
    const entries = JSON.parse(await call("bos_source_list", { path: inRepo(tree) })) as { path: string }[];
    expect(entries.map((e) => e.path)).toEqual([inRepo(join(tree, "notes.md"))]);
    const hits = JSON.parse(await call("bos_source_search", { query: SECRET, dir: inRepo(tree) })) as { path: string }[];
    expect(hits.map((h) => h.path)).toEqual([inRepo(join(tree, "notes.md"))]);
  } finally {
    unpin();
  }
});

test("a link in the repository that leads out of it is not followed", async () => {
  const scratch = env.sibling("links");
  mkdirSync(scratch, { recursive: true });
  symlinkSync(outside, join(scratch, "escape"));
  symlinkSync(join(outside, "secret.ts"), join(scratch, "leak.ts"));

  for (const p of [join(scratch, "escape", "secret.ts"), join(scratch, "leak.ts")]) {
    const out = await call("bos_source_read", { path: inRepo(p) });
    expect(out).toMatch(/^Error: bos_source_read: .*escapes the repo root/);
    expect(out).not.toContain(SECRET);
  }
  expect(await call("bos_source_list", { path: inRepo(join(scratch, "escape")) })).toMatch(/escapes the repo root/);
  expect(JSON.parse(await call("bos_source_search", { query: SECRET, dir: inRepo(scratch) }))).toEqual([]);
});

test("a file the listing cannot stat is an error, not size 0", async () => {
  test.skip(process.getuid?.() === 0, "root stats every file");
  const scratch = env.sibling("unstattable");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, "a.ts"), "x");
  chmodSync(scratch, 0o444); // readable (readdir works), not searchable (stat fails)
  try {
    expect(await call("bos_source_list", { path: inRepo(scratch) })).toMatch(/^Error: bos_source_list: .*EACCES/);
  } finally {
    chmodSync(scratch, 0o755);
  }
});

test("a search that cannot read a file or a directory says so instead of skipping it", async () => {
  test.skip(process.getuid?.() === 0, "root reads every file");
  const scratch = env.sibling("unreadable");
  mkdirSync(join(scratch, "locked-dir"), { recursive: true });
  writeFileSync(join(scratch, "locked.ts"), "needle\n");
  chmodSync(join(scratch, "locked.ts"), 0o000);
  try {
    expect(await call("bos_source_search", { query: "needle", dir: inRepo(scratch) })).toMatch(/^Error: bos_source_search: .*EACCES/);
    chmodSync(join(scratch, "locked.ts"), 0o644);
    chmodSync(join(scratch, "locked-dir"), 0o000);
    expect(await call("bos_source_search", { query: "needle", dir: inRepo(scratch) })).toMatch(/^Error: bos_source_search: .*EACCES/);
  } finally {
    chmodSync(join(scratch, "locked.ts"), 0o644);
    chmodSync(join(scratch, "locked-dir"), 0o755);
  }
});

test("source is still readable, and repo-fs offers no write at all", async () => {
  expect(await call("bos_source_read", { path: "src/os/path-jail.ts" })).toContain("jailResolveReal");
  // writeFile/editFile wrote non-atomically, anywhere under data/ included,
  // and nothing called them: source changes go through the Developer agent.
  expect(Object.keys(repo).sort()).toEqual(["listDir", "readFile", "search"]);
});
