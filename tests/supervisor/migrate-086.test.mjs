// 086 FR-015: the move of the two things a user chose — which app opens a file type
// (`system/file-handlers.json`) and which app opens an event type
// (`events/preferences.json`) — into the one configuration, `config/app-associations.json`,
// across canonical data and every data clone; and the removal of the manifest UI
// handlers 034 persisted in `events/handlers.json` (they are derived per request now).
//
//   node --test tests/supervisor/migrate-086.test.mjs
//
// Real files in real directories: what goes wrong here is what a fixture of the
// result would hide — a clone of its own, a half-written file, a second run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateAppAssociations } from "../../tools/migrate/086-app-associations.mjs";

function layout() {
  const root = mkdtempSync(join(tmpdir(), "migrate-086-"));
  return { root, C: join(root, "data"), K: join(root, "clones"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const put = (dir, rel, value) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), typeof value === "string" ? value : JSON.stringify(value, null, 2));
};
const ASSOC = "config/app-associations.json";
const run = (l) => migrateAppAssociations({ canonicalData: l.C, clonesDir: l.K, log: () => {} });

const UI = { handlerId: "build-studio:x", eventType: "com.bos.x.done", mode: "ui", ownerId: "build-studio", displayName: "X", enabled: true };
const HEADLESS = { handlerId: "core:self-heal", eventType: "com.bos.self-heal.*", mode: "headless", ownerId: "core", displayName: "Self-heal", enabled: true };

test("a file selection becomes an association; html-viewer keeps opening HTML where nothing chose otherwise", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", { "Text/Markdown": "agentic-text-editor" });
    const r = await run(l);
    assert.equal(r.changed, true);
    assert.deepEqual(json(join(l.C, ASSOC)).files, { "text/markdown": "agentic-text-editor", "text/html": "html-viewer" });
    assert.equal(existsSync(join(l.C, "system/file-handlers.json")), false, "the old file is gone once its content is in the new one");
  } finally {
    l.cleanup();
  }
});

test("the user's own choice for HTML is kept, not overwritten by the seed", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", { "text/html": "agentic-text-editor" });
    await run(l);
    assert.equal(json(join(l.C, ASSOC)).files["text/html"], "agentic-text-editor");
  } finally {
    l.cleanup();
  }
});

test("an association already in the new file wins over the old selection", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", { "text/markdown": "old-app" });
    put(l.C, ASSOC, { files: { "text/markdown": "new-app" }, other: 1 });
    await run(l);
    const a = json(join(l.C, ASSOC));
    assert.equal(a.files["text/markdown"], "new-app");
    assert.equal(a.other, 1, "what else the namespace holds is kept");
  } finally {
    l.cleanup();
  }
});

test("event preferences become event associations, by owning app; the manifest UI handlers are removed, headless kept", async () => {
  const l = layout();
  try {
    put(l.C, "system/placeholder", "x");
    put(l.C, "events/preferences.json", [{ eventType: "com.bos.x.done", preferredHandlerId: "build-studio:x", ts: 1 }]);
    put(l.C, "events/handlers.json", [UI, HEADLESS]);
    await run(l);
    assert.deepEqual(json(join(l.C, ASSOC)).events, { "com.bos.x.done": "build-studio" });
    assert.deepEqual(json(join(l.C, "events/handlers.json")), [HEADLESS]);
    assert.equal(existsSync(join(l.C, "events/preferences.json")), false);
  } finally {
    l.cleanup();
  }
});

test("every data clone is migrated, each from its own files", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", {});
    put(join(l.K, "bos", "testfixture-a"), "system/file-handlers.json", { "image/png": "viewer-a" });
    put(join(l.K, "bos", "testfixture-b"), "events/preferences.json", [{ eventType: "a.b.c", preferredHandlerId: "app-b:h" }]);
    await run(l);
    assert.equal(json(join(l.K, "bos", "testfixture-a", ASSOC)).files["image/png"], "viewer-a");
    assert.deepEqual(json(join(l.K, "bos", "testfixture-b", ASSOC)).events, { "a.b.c": "app-b" });
  } finally {
    l.cleanup();
  }
});

test("a second run changes nothing", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", { "text/markdown": "editor" });
    put(l.C, "events/preferences.json", [{ eventType: "a.b.c", preferredHandlerId: "app:h" }]);
    await run(l);
    const first = readFileSync(join(l.C, ASSOC), "utf8");
    const r = await run(l);
    assert.equal(r.changed, false);
    assert.equal(readFileSync(join(l.C, ASSOC), "utf8"), first);
  } finally {
    l.cleanup();
  }
});

test("data that BOS never ran on is left alone — nothing is invented in an empty directory", async () => {
  const l = layout();
  try {
    mkdirSync(l.C, { recursive: true });
    const r = await run(l);
    assert.equal(r.changed, false);
    assert.equal(existsSync(join(l.C, ASSOC)), false);
  } finally {
    l.cleanup();
  }
});

test("a damaged file stops the migration naming it — nothing is read as empty and written over", async () => {
  const l = layout();
  try {
    put(l.C, "system/file-handlers.json", "{ not json");
    await assert.rejects(() => run(l), /086 migration.*file-handlers\.json/s);
    assert.equal(existsSync(join(l.C, ASSOC)), false);
  } finally {
    l.cleanup();
  }
});
