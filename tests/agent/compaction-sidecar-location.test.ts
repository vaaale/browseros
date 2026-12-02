// A conversation's SUMMARY lives with the conversation (060 FR-023, FR-023a,
// SC-006; design §3.7, §8 rows 12, 13).
//
//   npm run test:unit -- tests/agent/compaction-sidecar-location.test.ts
//
// 059 moved an app-owned conversation's transcript and attachments into the
// item's own data, so that a private conversation is not readable from BOS's
// shared data dir. The compaction sidecar was missed — and it is not a
// detail: it holds block SUMMARIES, which is the conversation's content in
// prose. A private chat's substance stayed in `data/memory/compaction/` under
// a file name that is the conversation id.
//
// This is the last hole in that property, which is why SC-006 is stated as
// ZERO BYTES rather than "the sidecar moved": a count of files that should not
// exist is a claim a future writer cannot quietly weaken.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { readSidecar, writeSidecar, deleteSidecar, emptySidecar } from "../../src/lib/agent/compaction/sidecar";
import { dataDir } from "../../src/os/data-dir";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("sidecar-location");
});
test.afterEach(async () => {
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** Every file under `dir`, recursively. */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else out.push(full);
    }
  };
  await walk(dir);
  return out;
}

const withSummary = (text: string) => ({
  ...emptySidecar(),
  blocks: { b1: { id: "b1", summary: text, memberIds: ["m1"], estimatedTokens: 4 } },
  blockOrder: ["b1"],
});

const SECRET = "the lighthouse keeper confessed";

test("SC-006: an app-owned conversation's sidecar leaves 0 bytes in BOS's data dir", async () => {
  const owner = await installConversationOwner(uid("sidecar-item"));
  const conversationId = owner.conversationId();

  await writeSidecar(conversationId, withSummary(SECRET));

  // It is readable through the same function, from where it now lives.
  expect((await readSidecar(conversationId))?.blocks.b1.summary).toBe(SECRET);

  // And BOS's own compaction directory holds nothing for it. Byte-level,
  // because a file that exists but is empty is still a file named after a
  // private conversation.
  const bosCompaction = path.join(dataDir(), "memory", "compaction");
  const strays = await filesUnder(bosCompaction);
  expect(strays, "a summary of a private conversation in BOS's shared data dir").toEqual([]);

  // Nor anywhere else under the data dir outside the item's own directory.
  const itemDir = path.join(dataDir(), "app-data", owner.id);
  const leaked: string[] = [];
  for (const file of await filesUnder(dataDir())) {
    if (file.startsWith(itemDir + path.sep)) continue;
    // A binary or unreadable file is not evidence either way; anything else
    // failing to read is a real error and must not look like "no secret here".
    const text = await fs.readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "EISDIR") return "";
      throw err;
    });
    if (text.includes(SECRET)) leaked.push(file);
  }
  expect(leaked, "the summary's TEXT, found outside the item's own data").toEqual([]);
});

test("a BOS-owned conversation's sidecar is exactly where it was", async () => {
  // The other half: 060 must not move BOS's own. An agent that read
  // `data/memory/compaction/<id>.json` across a version upgrade still finds it
  // (AGENTS.md §1.3 — one canonical data dir, shared across versions).
  await writeSidecar("c-ordinary", withSummary("a public summary"));

  const expected = path.join(dataDir(), "memory", "compaction", "c-ordinary.json");
  expect(await fs.readFile(expected, "utf8")).toContain("a public summary");
  expect((await readSidecar("c-ordinary"))?.blocks.b1.summary).toBe("a public summary");
});

test("two items' conversations do not share a sidecar directory", async () => {
  // The file name inside an item's dir is the UUID, not the whole id, so two
  // items could collide only if they shared a directory. They must not.
  const a = await installConversationOwner(uid("sidecar-a"));
  const b = await installConversationOwner(uid("sidecar-b"));

  await writeSidecar(a.conversationId(), withSummary("a's summary"));
  await writeSidecar(b.conversationId(), withSummary("b's summary"));

  const inA = await filesUnder(path.join(dataDir(), "app-data", a.id));
  const inB = await filesUnder(path.join(dataDir(), "app-data", b.id));
  expect(inA.some((f) => f.includes("compaction"))).toBe(true);
  expect(inB.some((f) => f.includes("compaction"))).toBe(true);
  for (const f of inA) expect(await fs.readFile(f, "utf8")).not.toContain("b's summary");
});

test("delete removes it from where it actually is", async () => {
  // A delete that looked in BOS's dir would silently leave the real file
  // behind, which is worse than failing: the conversation is gone and its
  // summary is not.
  const owner = await installConversationOwner(uid("sidecar-del"));
  const conversationId = owner.conversationId();
  await writeSidecar(conversationId, withSummary(SECRET));

  await deleteSidecar(conversationId);

  expect(await readSidecar(conversationId)).toBeNull();
  const left = await filesUnder(path.join(dataDir(), "app-data", owner.id));
  for (const f of left) expect(await fs.readFile(f, "utf8")).not.toContain(SECRET);
});

test("deleting one that was never written is not an error", async () => {
  const owner = await installConversationOwner(uid("sidecar-none"));
  await deleteSidecar(owner.conversationId());
});

// ── row 13: a draft writes nothing ──────────────────────────────────────────

test("FR-023a: a draft run writes no sidecar", async () => {
  // 059 made the loop's TRANSCRIPT writer inert for a draft, so "a draft
  // leaves no trace" was true of the one writer anyone was thinking about.
  // Block formation is a second writer, and a summary of a draft's transcript
  // is the same trace under another file name.
  const { compactChatMessages, _blockFormationsSettledForTests } = await import("../../src/lib/agent/compaction/v2");
  const { writeNamespace } = await import("../../src/lib/config/store");
  const { _resetCompactionConfigCache } = await import("../../src/lib/agent/compaction/config");

  await writeNamespace("plugins", {
    active: ["bos-compaction"],
    config: { "bos-compaction": { assumedContextTokens: 4096, keepToolResults: 1, summarizeThreshold: 0.01 } },
  });
  _resetCompactionConfigCache();

  const heavy = Array.from({ length: 24 }, (_, i) => ({
    id: `m${i}`,
    role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
    content: `turn ${i} `.repeat(400),
  }));

  // A provider that answers, so block formation is genuinely reachable. The
  // CONTROL below is the point: without it this test passes on a machine with
  // no provider configured, where nothing writes a sidecar either way and the
  // draft flag is doing nothing at all.
  const { startModelStub, writeProvider } = await import("./_model-stub");
  const modelStub = await startModelStub(() => ({ text: ["a summary of the scene"] }));
  try {
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: modelStub.openaiBase, apiKey: "k", maxTokens: 512 });

    const sidecarsNow = async () => (await filesUnder(dataDir())).filter((f) => f.includes("compaction"));
    // Wait for the background formation itself, never a window: a 400 ms guess
    // failed 20 of 20 under CPU contention. A draft that scheduled one would be
    // waited for too, so its file would show up below.
    const settle = () => _blockFormationsSettledForTests();

    // The control: an ORDINARY run over the same transcript does write one.
    await compactChatMessages("c-ordinary-sidecar", "system", heavy, 512, 4096);
    await settle();
    expect(await sidecarsNow(), "the control wrote nothing — the draft case proves nothing").not.toEqual([]);

    const before = await sidecarsNow();
    await compactChatMessages("c-draft-sidecar", "system", heavy, 512, 4096, 0, { draft: true });
    await settle();

    const added = (await sidecarsNow()).filter((f) => !before.includes(f));
    expect(added, "a draft left a summary behind").toEqual([]);
  } finally {
    await modelStub.close();
    _resetCompactionConfigCache();
  }
});

// ── an unreadable provider config is said, not read as "no credentials" ──────
//
//   const canSummarize = !options.draft && (await hasCredentials().catch(() => false));
//
// `hasCredentials` throws on a damaged provider.json. The swallow read that as
// "no credentials": the turn still compacted, but summaries stopped with
// nothing in compaction's log saying why. Summaries are background work, so
// continuing without them is right — but it is a containment, and it is logged
// with its cause.
test("a damaged provider config: compaction still compacts, and logs why it cannot summarise", async () => {
  const { compactChatMessages } = await import("../../src/lib/agent/compaction/v2");
  const { writeNamespace } = await import("../../src/lib/config/store");
  const { _resetCompactionConfigCache } = await import("../../src/lib/agent/compaction/config");
  const { captureLogs } = await import("../_capture-logs");
  await writeNamespace("plugins", {
    active: ["bos-compaction"],
    config: { "bos-compaction": { assumedContextTokens: 4096, keepToolResults: 1, summarizeThreshold: 0.01 } },
  });
  _resetCompactionConfigCache();
  await fs.writeFile(path.join(env.dir, "provider.json"), "{ damaged");
  const heavy = Array.from({ length: 24 }, (_, i) => ({
    id: `m${i}`,
    role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
    content: `turn ${i} `.repeat(400),
  }));
  try {
    const { result, records } = await captureLogs(() => compactChatMessages("c-damaged-provider", "system", heavy, 512, 4096));
    expect(result.length, "the turn was still compacted").toBeLessThan(heavy.length);
    const said = records.find((r) => r.component === "compaction" && r.msg === "summaries.unavailable");
    expect(said, JSON.stringify(records.map((r) => r.msg))).toBeTruthy();
    expect(JSON.stringify(said?.err)).toMatch(/provider\.json/);
  } finally {
    _resetCompactionConfigCache();
  }
});
