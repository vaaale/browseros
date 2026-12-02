// What an item's own app/app.json declares survives its install (found by
// 057 row 30; the store's installItem, behind app_install and app_build).
//
//   npm run test:unit -- tests/apps/install-item-app-json.test.ts
//
// installItem wrote the item's files and then wrote app/app.json AGAIN, from
// its own record:
//
//   const record: AppManifestFile = { id, name: input.name, …icon, createdAt,
//     entry, capabilities, origin, marketplaceId };
//   await writeManifest(record, dataRoot);
//
// — replacing the file the author wrote. Everything else it declared was gone:
// `fileHandlers` (docs/dev/apps/file-handlers.md tells installed apps to declare
// them there), `eventHandlers`, `eventNamespaces`, a plugin-served app's
// `appUrl`, and the capabilities it asks for. A damaged app.json was silently
// "repaired" by the overwrite instead of refused.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installItem, listInstalledManifests, readApp } from "../../src/lib/apps/store";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

let env: ReturnType<typeof useTestDataDir>;
/** The user's own marketplace the item is installed into (071). */
let own: string;
test.beforeEach(() => {
  env = useTestDataDir("install-item-app-json");
  own = makeMarketplace(env.dir, "own");
});
test.afterEach(() => env.cleanup());

const DECLARED = {
  name: "Card Viewer",
  appUrl: "/api/plugin/card-viewer/app",
  capabilities: ["storage"],
  fileHandlers: [{ type: ".card", capabilities: ["render"], label: "Character card" }],
  eventHandlers: [{ id: "saved", type: "card.saved", displayName: "A card was saved" }],
  eventNamespaces: ["card"],
};

const manifest = async (id: string) => (await listInstalledManifests()).find((m) => m.id === id);

test("an authored app.json keeps its declarations; BOS adds its own fields beside them", async () => {
  await installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(DECLARED), "app/index.html": "<p>hi</p>" } });

  const m = await manifest("card-viewer");
  expect(m).toMatchObject({
    url: "/api/plugin/card-viewer/app",
    fileHandlers: DECLARED.fileHandlers,
    eventHandlers: DECLARED.eventHandlers,
    eventNamespaces: DECLARED.eventNamespaces,
  });
  const onDisk = JSON.parse(readFileSync(join(own, "items", "card-viewer", "app", "app.json"), "utf8")) as Record<string, unknown>;
  expect(onDisk).toMatchObject({ ...DECLARED, id: "card-viewer" });
  expect(typeof onDisk.createdAt).toBe("number");
});

test("what the installer is told wins over the file; what it is not told, the file keeps", async () => {
  await installItem({
    id: "card-viewer",
    name: "Card Viewer 2",
    icon: "Star",
    files: { "app/app.json": JSON.stringify(DECLARED), "app/index.html": "<p>hi</p>" },
  });
  const onDisk = JSON.parse(readFileSync(join(own, "items", "card-viewer", "app", "app.json"), "utf8")) as Record<string, unknown>;
  expect(onDisk).toMatchObject({ name: "Card Viewer 2", icon: "Star", capabilities: ["storage"] });
});

test("a damaged app.json is refused before anything is written", async () => {
  await expect(installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": "{not json", "app/index.html": "<p>hi</p>" } })).rejects.toThrow(
    /app\/app\.json/,
  );
  expect(existsSync(join(own, "items", "card-viewer"))).toBe(false);
});

// 086 FR-002. The Agentic Text Editor lost its `fileHandlers` this way
// (bos-marketplace f62b7b2, "install item agentic-text-editor (draft)"): a
// REBUILD sends source files, not app/app.json — the author's file is already on
// disk, and the record written over it carried only the installer's own fields.
// The test above covers an install that SENDS app.json (a7cc23953); this is the
// update that does not. It also reset `createdAt`, which reorders the dock.
test("an update that sends no app.json keeps the declarations and createdAt already on disk", async () => {
  await installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(DECLARED), "app/index.html": "<p>hi</p>" } });
  const file = join(own, "items", "card-viewer", "app", "app.json");
  const first = JSON.parse(readFileSync(file, "utf8")) as { createdAt: number };
  await new Promise((r) => setTimeout(r, 5));

  await installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/index.html": "<p>rebuilt</p>" } });

  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  expect(onDisk).toMatchObject({ ...DECLARED, id: "card-viewer", createdAt: first.createdAt });
  expect(await manifest("card-viewer")).toMatchObject({ fileHandlers: DECLARED.fileHandlers, eventHandlers: DECLARED.eventHandlers });
});

// 086 FR-009: what an app declares is judged by ONE reader, at install — before
// anything is written — and again when the installed app is read.
test("a malformed declaration fails the install naming the field, before anything is written", async () => {
  const bad = { ...DECLARED, fileHandlers: [{ type: "video/", capabilities: ["render"] }] };
  await expect(installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(bad), "app/index.html": "<p>hi</p>" } })).rejects.toThrow(
    /fileHandlers\[0\]\.type "video\/"/,
  );
  expect(existsSync(join(own, "items", "card-viewer"))).toBe(false);
});

test("the removed `default` flag fails the install, saying where the default is chosen now", async () => {
  const old = { ...DECLARED, fileHandlers: [{ type: "text/plain", capabilities: ["render"], default: true }] };
  await expect(installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(old), "app/index.html": "<p>hi</p>" } })).rejects.toThrow(
    /fileHandlers\[0\]\.default was removed in 086.*Settings → Associations/,
  );
});

test("an app.json edited by hand into an invalid declaration is refused when the app is read — named, not dropped", async () => {
  await installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(DECLARED), "app/index.html": "<p>hi</p>" } });
  const file = join(own, "items", "card-viewer", "app", "app.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...onDisk, emits: [{ type: "no-dots", displayName: "x" }] }));
  await expect(readApp("card-viewer")).rejects.toThrow(/card-viewer\/app\/app\.json: emits\[0\]\.type "no-dots"/);
});

test("emits and opensInRunningWindow reach the app's manifest", async () => {
  const declared = { ...DECLARED, emits: [{ type: "card.saved", displayName: "Saved", file: "path" }], opensInRunningWindow: true };
  await installItem({ id: "card-viewer", name: "Card Viewer", files: { "app/app.json": JSON.stringify(declared), "app/index.html": "<p>hi</p>" } });
  expect(await manifest("card-viewer")).toMatchObject({ emits: declared.emits, opensInRunningWindow: true });
});
