// "Trust and …" consents to the version the dialog showed — never to whatever
// the marketplace's remote holds by the time the user clicks
// (apps/marketplace-app FR-020, SC-007; marketplace/item-install FR-016/US3).
//
//   npm run test:unit -- tests/apps/consent-bound-to-commit.test.ts
//
// The reproduction (a security defect). The sync's 409 described upstream at
// C1; "Trust and update" resent `{ op: "sync", id, trust: true }` with nothing
// naming C1 (src/apps/marketplace/index.tsx), the server ran `git fetch` again
// and fast-forwarded to the NEW `@{upstream}` — and with `trust` set,
// `askConsent` (src/system/items/update.ts) returned before comparing anything:
//
//     if (opts.trust) return;
//
// So whoever controls the remote could push C2 between the dialog and the
// click: a consented item the dialog never listed got new code, and an item the
// dialog listed gained `"uses": ["mcp"]` — all of it run, as if consented.
// The install had the same hole: its dialog described the clone as it was, and a
// sync in between (the item not yet installed, so the sync asks nothing)
// changed what "Trust and install" then linked and ran.
//
// Now the question carries the commit it describes (`commit` on the 409), the
// trusted repeat must send it back, and the server moves to — or installs —
// exactly that commit; anything else is asked afresh. A real bare repository is
// the marketplace's remote, cloned and registered as `addMarketplace` leaves it,
// and every step goes through POST /api/marketplace, the route the app calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { itemFiles, registerClone, resetItemPlugins } from "./_item-fixture";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("consent-commit");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@bos.test", ...args], { cwd, encoding: "utf8" }).trim();

/** A plugin that answers GET /hello with `word` — which version runs. */
const plugin = (word: string) => `  sdk.registerRoute(id, "GET", "/hello", async () => new Response(${JSON.stringify(word)}));
  return { activate: async () => {} };`;

async function answer(itemId: string): Promise<string | undefined> {
  const handler = matchRoute(itemId, "GET", "/hello");
  const ctx = { pluginId: itemId, log: { info: () => undefined, warn: () => undefined, error: () => undefined } };
  return handler ? (await handler(new Request("http://bos.test/x"), ctx)).text() : undefined;
}

async function op(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await marketplaceOp(
    new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** What the app does: ask, and on the consent question repeat with `trust`
 *  and the commit the question named. */
async function installWithConsent(itemId: string): Promise<void> {
  const asked = await op({ op: "install-item", id: "acme", itemId });
  expect(asked.status, JSON.stringify(asked.body)).toBe(409);
  const trusted = await op({ op: "install-item", id: "acme", itemId, trust: true, commit: asked.body.commit });
  expect(trusted.status, JSON.stringify(trusted.body)).toBe(200);
}

interface Market {
  /** The publisher's working copy; `publish` commits in it and pushes. */
  author: string;
  clone: string;
  /** Commit `files` (marketplace-relative) and push; returns the new commit. */
  publish: (files: Record<string, string>, message: string) => string;
  /** Rewrite upstream's last commit with `files` and force-push. */
  forcePublish: (files: Record<string, string>, message: string) => string;
}

const MANIFEST = (id: string) => `items/${id}/plugin/bos-plugin.json`;
const INDEX = (id: string) => `items/${id}/plugin/index.js`;
/** `bos-plugin.json` as `itemFiles` writes it, with `uses`. */
const manifestWith = (id: string, uses: string[]) =>
  itemFiles({ id, plugin: plugin("x"), pluginUses: uses })["plugin/bos-plugin.json"];
const indexOf = (id: string, word: string) => itemFiles({ id, plugin: plugin(word) })["plugin/index.js"];

/** A registered marketplace `acme` whose remote is a bare repository, holding a
 *  plugin item per id — at "v1", cloned into the data dir. Nothing installed. */
function marketplace(ids: string[]): Market {
  const author = join(env.dir, "author");
  const bare = join(env.dir, "acme.git");
  const write = (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(author, rel)), { recursive: true });
      writeFileSync(join(author, rel), content);
    }
  };
  for (const id of ids) {
    for (const [rel, content] of Object.entries(itemFiles({ id, plugin: plugin("v1") }))) write({ [`items/${id}/${rel}`]: content });
  }
  const catalog = ids.map((id) => ({ id, name: id, description: `fixture item ${id}`, serverPlugin: { entrypoint: `items/${id}/plugin`, version: "1.0.0" } }));
  write({ "marketplace.json": JSON.stringify({ id: "acme", name: "Acme", version: "1", items: catalog }, null, 2) });
  git(author, "init", "-q", "-b", "main");
  git(author, "add", "-A");
  git(author, "commit", "-q", "-m", "v1");
  git(env.dir, "init", "-q", "--bare", "-b", "main", bare);
  git(author, "push", "-q", bare, "main");
  const clone = join(env.dir, "marketplace", "acme");
  git(env.dir, "clone", "-q", bare, clone);
  registerClone(env.dir, "acme");
  return {
    author,
    clone,
    publish: (files, message) => {
      write(files);
      git(author, "commit", "-q", "-am", message);
      git(author, "push", "-q", bare, "main");
      return git(author, "rev-parse", "HEAD");
    },
    forcePublish: (files, message) => {
      write(files);
      git(author, "commit", "-q", "--amend", "-am", message);
      git(author, "push", "-q", "--force", bare, "main");
      return git(author, "rev-parse", "HEAD");
    },
  };
}

const head = (repo: string) => git(repo, "rev-parse", "HEAD");
const linked = (id: string) => existsSync(join(env.dir, "system", id));
const optIns = (): string[] => {
  const file = join(env.dir, "system", ".method-pack-opt-ins.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : [];
};

test("Trust and update moves only to the commit the dialog described — what upstream gained since is asked about afresh", async () => {
  const m = marketplace(["engine", "pump"]);
  await installWithConsent("engine");
  await installWithConsent("pump");
  expect([await answer("engine"), await answer("pump")]).toEqual(["v1", "v1"]);

  // C1 changes engine — the dialog lists engine, and nothing it adds.
  const c1 = m.publish({ [INDEX("engine")]: indexOf("engine", "v2") }, "engine v2");
  const asked = await op({ op: "sync", id: "acme" });
  expect(asked.status).toBe(409);
  expect(asked.body.items).toEqual([expect.objectContaining({ itemId: "engine", addsUses: [] })]);

  // Between the dialog and the click, the remote's controller pushes C2: pump
  // (never listed) gets new code, and engine starts calling MCP servers.
  const c2 = m.publish({ [INDEX("pump")]: indexOf("pump", "v2"), [MANIFEST("engine")]: manifestWith("engine", ["mcp"]) }, "pump v2, engine uses mcp");

  const trusted = await op({ op: "sync", id: "acme", trust: true, commit: asked.body.commit });

  expect(head(m.clone), "the clone moved past the commit the dialog described").toBe(c1);
  expect(trusted.status, JSON.stringify(trusted.body)).toBe(200);
  expect(asked.body.commit, "the question names the commit it describes").toBe(c1);
  expect(await answer("engine"), "what the dialog listed is updated").toBe("v2");
  expect(await answer("pump"), "an item the dialog never listed keeps its code").toBe("v1");
  expect(JSON.parse(readFileSync(join(m.clone, MANIFEST("engine")), "utf8")).uses, "engine's MCP use was never shown").toBeUndefined();

  // The rest is a new question, about C2.
  const next = await op({ op: "sync", id: "acme" });
  expect(next.status).toBe(409);
  expect(next.body.commit).toBe(c2);
  expect(next.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ itemId: "engine", addsUses: ["mcp"] }),
      expect.objectContaining({ itemId: "pump", addsUses: [] }),
    ]),
  );
  expect(head(m.clone)).toBe(c1);
});

test("a consented commit upstream no longer holds (a force-push) answers a new question about the new one; the clone stays", async () => {
  const m = marketplace(["engine"]);
  await installWithConsent("engine");
  const before = head(m.clone);
  m.publish({ [INDEX("engine")]: indexOf("engine", "v2") }, "engine v2");
  const asked = await op({ op: "sync", id: "acme" });
  expect(asked.status).toBe(409);

  const rewritten = m.forcePublish({ [MANIFEST("engine")]: manifestWith("engine", ["mcp"]) }, "engine v2, and mcp");
  const trusted = await op({ op: "sync", id: "acme", trust: true, commit: asked.body.commit });

  expect(trusted.status, JSON.stringify(trusted.body)).toBe(409);
  expect(trusted.body).toMatchObject({ code: "plugin-consent-required", commit: rewritten, items: [{ itemId: "engine", addsUses: ["mcp"] }] });
  expect(head(m.clone)).toBe(before);
  expect(await answer("engine")).toBe("v1");
});

for (const [what, extra] of [
  ["no commit", {}],
  ["a commit that is not a commit id", { commit: "HEAD" }],
] as const) {
  test(`a trusted sync with ${what} is refused (400), and the clone does not move`, async () => {
    const m = marketplace(["engine"]);
    await installWithConsent("engine");
    const before = head(m.clone);
    m.publish({ [INDEX("engine")]: indexOf("engine", "v2") }, "engine v2");

    const trusted = await op({ op: "sync", id: "acme", trust: true, ...extra });

    expect(trusted.status, JSON.stringify(trusted.body)).toBe(400);
    expect(trusted.body.error).toMatch(/commit/);
    expect(head(m.clone)).toBe(before);
    expect(await answer("engine")).toBe("v1");
  });

  test(`a trusted install with ${what} is refused (400): nothing linked, no consent recorded`, async () => {
    marketplace(["probe"]);

    const trusted = await op({ op: "install-item", id: "acme", itemId: "probe", trust: true, ...extra });

    expect(trusted.status, JSON.stringify(trusted.body)).toBe(400);
    expect(trusted.body.error).toMatch(/commit/);
    expect(linked("probe")).toBe(false);
    expect(optIns()).not.toContain("probe");
  });
}

test("Trust and install installs the commit the dialog described — a sync in between makes it a new question", async () => {
  const m = marketplace(["probe"]);
  const shown = head(m.clone);
  const asked = await op({ op: "install-item", id: "acme", itemId: "probe" });
  expect(asked.status).toBe(409);
  expect(asked.body).toMatchObject({ itemId: "probe", uses: [] });

  // probe is not installed, so a sync asks nothing — and moves the clone to
  // a probe that calls MCP servers.
  const c1 = m.publish({ [INDEX("probe")]: indexOf("probe", "v2"), [MANIFEST("probe")]: manifestWith("probe", ["mcp"]) }, "probe v2, uses mcp");
  expect((await op({ op: "sync", id: "acme" })).status).toBe(200);
  expect(head(m.clone)).toBe(c1);

  const trusted = await op({ op: "install-item", id: "acme", itemId: "probe", trust: true, commit: asked.body.commit });

  expect(trusted.status, "the install the dialog did not describe ran").toBe(409);
  expect(asked.body.commit, "the question names the commit it describes").toBe(shown);
  expect(trusted.body).toMatchObject({ code: "plugin-consent-required", itemId: "probe", uses: ["mcp"], commit: c1 });
  expect(linked("probe")).toBe(false);
  expect(optIns()).not.toContain("probe");
  expect(await answer("probe")).toBeUndefined();

  // Consenting to what is there now installs it.
  const again = await op({ op: "install-item", id: "acme", itemId: "probe", trust: true, commit: trusted.body.commit });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(optIns()).toContain("probe");
  expect(await answer("probe")).toBe("v2");
});
