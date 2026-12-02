// A marketplace sync that would bring new server code to an item you consented
// to asks first, through the same dialog as an install (spec 057 FR-005a, Q-10;
// design §3.4 "Sync, consent and new code", ADR-12, §8 row 46).
//
//   npm run test:unit -- tests/apps/sync-consent.test.ts
//
// Consent is per item, and a sync replaces the item's code — which 057 then
// reloads live. Before this, `syncMarketplace` ran `git pull --ff-only` and the
// new code ran unseen: the very thing the clarification revokes consent on
// uninstall to prevent ("a reinstall — which may bring different code — asks
// again"). The sync now fetches, decides, and only then fast-forwards.
//
// A real git marketplace: an upstream repository, cloned into the data dir the
// way addMarketplace clones one, then changed upstream.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, writeMarketplace, registerClone, resetItemPlugins } from "./_item-fixture";
import { installMarketplaceItem, syncMarketplace } from "../../src/lib/marketplace/client";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("sync-consent");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@bos.test", ...args], { cwd, encoding: "utf8" }).trim();

const plugin = (word: string) => `module.exports = function (sdk) {
  sdk.registerRoute("engine", "GET", "/hello", async () => new Response(${JSON.stringify(word)}));
  return { activate: async () => {} };
};\n`;

async function answer(): Promise<string | undefined> {
  const handler = matchRoute("engine", "GET", "/hello");
  const ctx = { pluginId: "engine", log: { info: () => undefined, warn: () => undefined, error: () => undefined } };
  return handler ? (await handler(new Request("http://bos.test/x"), ctx)).text() : undefined;
}

/** Upstream at <dir>/upstream/marketplace/acme, cloned to <dir>/marketplace/acme;
 *  `engine` (a plugin, consented) and `notes` (an app, no code) installed. */
async function installedFromAGitMarketplace(): Promise<{ upstream: string; clone: string }> {
  const upstream = writeMarketplace(join(env.dir, "upstream"), "acme", [
    { id: "engine", plugin: "  return { activate: async () => {} };", catalog: { serverPlugin: { entrypoint: "items/engine/plugin", version: "1.0.0" } } },
    { id: "notes", files: { "app/index.html": "<!doctype html><title>v1</title>" }, catalog: { app: { entrypoint: "items/notes/app", runtime: "iframe" } } },
  ]);
  writeFileSync(join(upstream, "items", "engine", "plugin", "index.js"), plugin("v1"));
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "v1");
  const clone = join(env.dir, "marketplace", "acme");
  git(env.dir, "clone", "-q", upstream, clone);
  registerClone(env.dir, "acme");

  await installFixtureWithConsent("acme", "engine");
  await installMarketplaceItem("acme", "notes");
  expect(await answer()).toBe("v1");
  return { upstream, clone };
}

function commitUpstream(upstream: string, rel: string, content: string, message: string): void {
  writeFileSync(join(upstream, rel), content);
  git(upstream, "commit", "-q", "-am", message);
}

test("a sync that changes a consented item's code asks first, and leaves the clone where it was", async () => {
  const { upstream, clone } = await installedFromAGitMarketplace();
  commitUpstream(upstream, "items/engine/plugin/index.js", plugin("v2"), "engine v2");
  const before = git(clone, "rev-parse", "HEAD");

  const refusal = (await syncMarketplace("acme").catch((err: unknown) => err)) as { code?: string; items?: { itemId: string }[] };
  expect(refusal.code).toBe("plugin-consent-required");
  expect(refusal.items?.map((i) => i.itemId)).toEqual(["engine"]);
  expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  expect(await answer(), "the old code keeps running").toBe("v1");

  const res = await marketplaceOp(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "sync", id: "acme" }) }));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "plugin-consent-required", marketplaceId: "acme", items: [{ itemId: "engine" }] });
});

test("with consent the sync fast-forwards, and the new code answers at once", async () => {
  const { upstream } = await installedFromAGitMarketplace();
  commitUpstream(upstream, "items/engine/plugin/index.js", plugin("v2"), "engine v2");

  const question = await syncMarketplace("acme").catch((err: unknown) => err);
  expect(question).toMatchObject({ code: "plugin-consent-required", commit: expect.any(String) });
  const result = await syncMarketplace("acme", { trust: true, commit: (question as { commit: string }).commit });

  expect(await answer()).toBe("v2");
  expect(result.reloaded).toContain("engine");
  expect(result.reloadFailures).toEqual([]);
});

test("a sync that changes only an item that runs no code does not ask", async () => {
  const { upstream, clone } = await installedFromAGitMarketplace();
  commitUpstream(upstream, "items/notes/app/index.html", "<!doctype html><title>v2</title>", "notes v2");

  await syncMarketplace("acme");

  expect(git(clone, "log", "-1", "--format=%s")).toBe("notes v2");
});

// ── 065: a sync that ADDS a declaration says so (C-2, T018) ─────────────────
// The consent the user gave at install covered what the plugin declared THEN.
// An update that starts sending text to their embeddings model must say so in
// the sync's question — read from the UPSTREAM manifest (git ls-tree, then git
// show) by the one reader, before the fast-forward.

const MANIFEST = "items/engine/plugin/bos-plugin.json";
const manifestWith = (uses: unknown) => JSON.stringify({ id: "engine", name: "engine", version: "1.1.0", entry: "index.js", uses });

test("an upstream commit that adds \"uses\": [\"embeddings\"] → the item's addsUses names it, in the refusal and the 409", async () => {
  const { upstream } = await installedFromAGitMarketplace();
  commitUpstream(upstream, MANIFEST, manifestWith(["embeddings"]), "engine embeds");

  const refusal = (await syncMarketplace("acme").catch((err: unknown) => err)) as { items?: { itemId: string; addsUses?: string[] }[] };
  expect(refusal.items).toEqual([expect.objectContaining({ itemId: "engine", addsUses: ["embeddings"] })]);

  const res = await marketplaceOp(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "sync", id: "acme" }) }));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ items: [{ itemId: "engine", addsUses: ["embeddings"] }] });
});

test("062: an upstream commit that adds \"uses\": [\"mcp\"] → addsUses names it", async () => {
  const { upstream } = await installedFromAGitMarketplace();
  commitUpstream(upstream, MANIFEST, manifestWith(["mcp"]), "engine calls MCP");

  const refusal = (await syncMarketplace("acme").catch((err: unknown) => err)) as { items?: { itemId: string; addsUses?: string[] }[] };

  expect(refusal.items).toEqual([expect.objectContaining({ itemId: "engine", addsUses: ["mcp"] })]);
});

test("an upstream commit that changes only code adds no use", async () => {
  const { upstream } = await installedFromAGitMarketplace();
  commitUpstream(upstream, "items/engine/plugin/index.js", plugin("v2"), "engine v2");

  const refusal = (await syncMarketplace("acme").catch((err: unknown) => err)) as { items?: { itemId: string; addsUses?: string[] }[] };
  expect(refusal.items).toEqual([expect.objectContaining({ itemId: "engine", addsUses: [] })]);
});

for (const trust of [false, true]) {
  test(`an upstream manifest with an unknown use refuses the sync by name${trust ? ", even trusted" : ""} — the clone is not fast-forwarded`, async () => {
    const { upstream, clone } = await installedFromAGitMarketplace();
    commitUpstream(upstream, MANIFEST, manifestWith(["embedding"]), "engine typo");
    const before = git(clone, "rev-parse", "HEAD");

    const err = (await syncMarketplace("acme", { trust, commit: git(upstream, "rev-parse", "HEAD") }).catch((e: unknown) => e)) as Error & { code?: string };

    expect(err).toBeInstanceOf(Error);
    expect(err.code, "not a consent question — an error").toBeUndefined();
    expect(err.message).toContain('"embedding"');
    expect(err.message).toContain(MANIFEST);
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
    expect(await answer(), "the old code keeps running").toBe("v1");
  });
}

// ── S3: a method pack's `tools` are code, so an update to them asks ─────────
// A pack whose descriptor declares `tools` puts programs on run_command's PATH
// for every run its method applies to. Before, the policy asked only about a
// plugin or a service, so a sync replacing a tools-only pack's programs
// fast-forwarded unasked. Reproduction: this test, with `tools` dropped from
// `requiresOriginOptIn`, syncs without a refusal.

test("a sync that changes a consented method pack that ships tools asks first", async () => {
  const { methodPackDescriptor } = await import("../../e2e/_fixtures/method-pack");
  const upstream = writeMarketplace(join(env.dir, "upstream"), "acme", [
    {
      id: "tooler",
      files: {
        "method/method.json": JSON.stringify({ ...methodPackDescriptor({ packId: "tooler" }), tools: { dir: "runtime/bin" } }),
        "method/templates/spec-template.md": "# template\n",
        "method/runtime/bin/tooler": "#!/bin/sh\necho v1\n",
      },
      catalog: { method: { id: "tooler", version: "1.0.0", schemaVersion: 1 } },
    },
  ]);
  const clone = join(env.dir, "marketplace", "acme");
  git(env.dir, "clone", "-q", upstream, clone);
  registerClone(env.dir, "acme");
  await installFixtureWithConsent("acme", "tooler");
  commitUpstream(upstream, "items/tooler/method/runtime/bin/tooler", "#!/bin/sh\necho v2\n", "tooler v2");
  const before = git(clone, "rev-parse", "HEAD");

  const refusal = (await syncMarketplace("acme").catch((err: unknown) => err)) as { code?: string; items?: { itemId: string }[] };

  expect(refusal.code).toBe("plugin-consent-required");
  expect(refusal.items?.map((i) => i.itemId)).toEqual(["tooler"]);
  expect(git(clone, "rev-parse", "HEAD")).toBe(before);
});
