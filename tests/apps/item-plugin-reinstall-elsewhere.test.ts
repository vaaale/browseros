// An item reinstalled from a DIFFERENT folder runs the code in that folder —
// never the code of the folder it was first installed from.
//
//   npm run test:unit -- tests/apps/item-plugin-reinstall-elsewhere.test.ts
//
// Found validating Role Play on a disposable BOS: install `roleplay` from
// marketplace A, uninstall it, remove marketplace A (its clone is deleted),
// install the same item from marketplace B. BOS kept running A's plugin, and
// it failed with "the shipped prompt main.md is missing from the item" — the
// old code resolving its files against its own, deleted, `__dirname`.
//
// The cause is Node's CommonJS loader, which the item loader used through the
// item link `system/<id>` (src/lib/bos-plugins/loader.ts):
//
//   const entryFile = path.join(pluginDir, manifest.entry ?? "index.js"); // system/<id>/plugin/…
//   const raw = createRequire(entryFile)(entryFile) as unknown;
//
// Node remembers what a path RESOLVED to, in three places, for the life of the
// process: `Module._pathCache` and the per-parent relative-resolve cache (the
// link path → A's real file), and the loader's private realpath cache (the
// link → A's folder) — that last one no API can clear. So after the link was
// re-pointed at B, requiring through the link still resolved to A's file, and
// `Module._cache` still held A's module, because the purge before a load is
// keyed by the link's CURRENT target (B) and never matched A's entries. With
// A's folder still on disk the old code ran silently; with it deleted, it ran
// until it touched a file.
//
// This crosses the module-cache boundary for real: the loader's
// `createRequire` is this process's own Node loader, whose caches outlive the
// install, the uninstall and the marketplace — exactly as in the server.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createRequire } from "module";
import { join, sep } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, writeMarketplace, resetItemPlugins } from "./_item-fixture";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-plugin-reinstall-elsewhere");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

// Like Role Play: the plugin reads a prompt it ships, relative to its own
// folder, and requires one of its item's modules outside plugin/.
const PLUGIN = `
  const fs = require("fs");
  const path = require("path");
  const word = require("../lib/word.js");
  sdk.registerRoute(id, "GET", "/prompt", async () => {
    const prompt = path.join(__dirname, "..", "prompts", "main.md");
    if (!fs.existsSync(prompt)) return new Response("the shipped prompt main.md is missing from the item", { status: 500 });
    return new Response(word + ": " + fs.readFileSync(prompt, "utf8"));
  });
  return { activate: async () => {} };`;

function itemIn(id: string, label: string) {
  return {
    id,
    plugin: PLUGIN,
    files: { "lib/word.js": `module.exports = ${JSON.stringify(label)};\n`, "prompts/main.md": `${label}'s prompt` },
  };
}

async function op(body: Record<string, unknown>): Promise<void> {
  const res = await marketplaceOp(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body) }));
  expect(res.status, `${String(body.op)}: ${await res.clone().text()}`).toBe(200);
}

async function prompt(id: string): Promise<{ status: number; text: string }> {
  const handler = matchRoute(id, "GET", "/prompt");
  if (!handler) throw new Error(`${id} has no /prompt route — its plugin is not loaded`);
  const ctx = { pluginId: id, log: { info: () => undefined, warn: () => undefined, error: () => undefined } };
  const res = await handler(new Request(`http://bos.test/api/plugin/${id}/prompt`), ctx);
  return { status: res.status, text: await res.text() };
}

function cachedUnder(dir: string): string[] {
  return Object.keys(createRequire(__filename).cache).filter((k) => k.startsWith(dir + sep));
}

test("installed from A, uninstalled, A removed, installed from B: B's code runs", async () => {
  const id = `roleplay-${process.pid}-${++seq}`;
  const a = `mkt-a-${process.pid}-${seq}`;
  const b = `mkt-b-${process.pid}-${seq}`;
  const cloneA = writeMarketplace(env.dir, a, [itemIn(id, "from A")]);
  writeMarketplace(env.dir, b, [itemIn(id, "from B")]);

  await installFixtureWithConsent(a, id);
  expect(await prompt(id)).toEqual({ status: 200, text: "from A: from A's prompt" });

  await op({ op: "uninstall-item", itemId: id });
  await op({ op: "remove", id: a });
  await installFixtureWithConsent(b, id);

  expect(await prompt(id)).toEqual({ status: 200, text: "from B: from B's prompt" });
  expect(cachedUnder(join(cloneA, "items", id)), "none of A's code is still held").toEqual([]);
});

test("reinstalled from B while A's folder is still on disk: B's code runs, not A's silently", async () => {
  const id = `roleplay-${process.pid}-${++seq}`;
  const a = `mkt-a-${process.pid}-${seq}`;
  const b = `mkt-b-${process.pid}-${seq}`;
  writeMarketplace(env.dir, a, [itemIn(id, "from A")]);
  writeMarketplace(env.dir, b, [itemIn(id, "from B")]);

  await installFixtureWithConsent(a, id);
  expect((await prompt(id)).text).toBe("from A: from A's prompt");

  await op({ op: "uninstall-item", itemId: id });
  await installFixtureWithConsent(b, id);

  expect(await prompt(id)).toEqual({ status: 200, text: "from B: from B's prompt" });
});

test("an uninstall lets go of the item's code: none of its modules stays in Node's cache", async () => {
  const id = `roleplay-${process.pid}-${++seq}`;
  const a = `mkt-a-${process.pid}-${seq}`;
  const cloneA = writeMarketplace(env.dir, a, [itemIn(id, "from A")]);

  await installFixtureWithConsent(a, id);
  expect(cachedUnder(join(cloneA, "items", id)).length, "loaded: its plugin and lib/word.js").toBe(2);

  await op({ op: "uninstall-item", itemId: id });

  expect(cachedUnder(join(cloneA, "items", id))).toEqual([]);
});
