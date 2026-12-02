// REPRODUCTION: "No handler for GET /recall.status in plugin 'roleplay'"
// (Dokploy, container bos-bosin, 2026-10-24).
//
// The roleplay item lives in the user's own marketplace (`data/user-apps` then;
// since 071 any of `data/user-marketplaces/<id>`, here the fixture's `own`), and
// its plugin loaded at boot from user-apps commit 9b7689f (v0.1.0). Settings →
// Repositories → Pull then fast-forwarded user-apps to 36f0103 (Role Play
// 0.4.0) — `merge origin/main: Fast-forward` in its reflog — and nothing else
// happened. The app, served from disk, was new; the plugin, in memory, was old;
// the new app's first call to its new route answered "No handler".
//
//   // src/lib/gitops/remote-sync.ts — a repository that HOSTS installed items,
//   // pulled like any other repository
//   await fastForwardMerge(repoPath, name, targetBranch);
//   return ok({ ok: true, merged: true, ...movedSource(fsId, `Fast-forwarded to …`) });
//
// The marketplace's own sync is the one item update: it asks consent for
// changed item code BEFORE it moves, then re-seeds the changed items' bundled
// agents (068 A-1) and reloads every plugin the repository hosts (057). A pull
// of the user's own marketplace skipped all of it. Every move of a repository that hosts
// installed items now goes through that same update (src/system/items/update.ts).
//
// Driven through POST /api/git-remotes — the request Settings → Repositories
// sends — over a real own-marketplace repository and a real bare upstream.
//
//   npm run test:unit -- tests/apps/repository-pull-updates-items.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installFixtureWithConsent, installOwnItem, registerClone, resetItemPlugins, writeMarketplace } from "./_item-fixture";
import { POST as gitRemotes } from "../../src/app/api/git-remotes/route";
import { matchRoute } from "../../src/lib/bos-plugins/route-registry";
import { getAgent } from "../../src/lib/agent/subagents/store";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { gitMergeTools } from "../../src/lib/assistant/tools/server/git-merge";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;

/** The user's own marketplace installOwnItem puts the item in (071) — and so
 *  its GitFS id, which the Repositories requests name it by. */
const OWN = "own";
const ownRoot = () => join(env.dir, "user-marketplaces", OWN);
test.beforeEach(() => {
  env = useTestDataDir("repo-pull-items");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@bos.test", ...args], { cwd, encoding: "utf8" }).trim();

/** The plugin body: `/status` always, `/recall.status` from 0.4.0 on. */
const plugin = (version: string, recall: boolean) => `
  sdk.registerRoute(id, "GET", "/status", async () => new Response(${JSON.stringify(version)}));
  ${recall ? `sdk.registerRoute(id, "GET", "/recall.status", async () => new Response("recall " + ${JSON.stringify(version)}));` : ""}
  return { activate: async () => {} };`;

const pluginFile = (id: string, body: string) => `module.exports = function (sdk) {\n  const id = ${JSON.stringify(id)};\n${body}\n};\n`;

const narratorMd = (prompt: string) => `---\nname: Narrator\ndescription: tells the story\nvisibility: item\n---\n${prompt}\n`;

async function answer(id: string, path: string): Promise<string | undefined> {
  const handler = matchRoute(id, "GET", path);
  if (!handler) return undefined;
  const ctx = { pluginId: id, log: { info: () => undefined, warn: () => undefined, error: () => undefined } };
  return (await handler(new Request(`http://bos.test/api/plugin/${id}${path}`), ctx)).text();
}

function gitRemotesOp(body: Record<string, unknown>) {
  return gitRemotes(new NextRequest("http://bos.test/api/git-remotes", { method: "POST", body: JSON.stringify(body) }));
}

/** Register `origin` for the own marketplace the way Settings → Repositories
 *  does (data/config/git-remotes.json), with `main` as its branch. */
function registerOwnRemote(url: string): void {
  git(ownRoot(), "remote", "add", "origin", url);
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(
    join(env.dir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url, provider: "generic", authType: "token", autoPush: false, filesystem: OWN, defaultBranch: "main" }]),
  );
}

/** An own-marketplace item with a plugin (0.1.0, `/status` only) and a bundled
 *  agent, installed the real way; the marketplace pushed to a bare upstream as
 *  `main`, and an author's clone of that upstream to commit 0.4.0 from. */
async function installedRolePlay(): Promise<{ id: string; author: string; ownMk: string }> {
  const id = `roleplay-${process.pid}-${++seq}`;
  await installOwnItem({ id, plugin: plugin("0.1.0", false), files: { "agents/narrator/AGENT.md": narratorMd("v1") } });
  expect(await answer(id, "/status")).toBe("0.1.0");
  expect((await getAgent("narrator"))?.systemPrompt).toBe("v1");

  const ownMk = ownRoot();
  const bare = join(env.dir, "upstream.git");
  git(env.dir, "init", "-q", "--bare", "-b", "main", bare);
  registerOwnRemote(bare);
  git(ownMk, "push", "-q", "origin", "HEAD:refs/heads/main");
  const author = join(env.dir, "author");
  git(env.dir, "clone", "-q", "-b", "main", bare, author);
  return { id, author, ownMk };
}

/** Role Play 0.4.0, committed and pushed upstream by its author. */
function publish040(author: string, id: string, agentPrompt = "v2"): void {
  writeFileSync(join(author, "items", id, "plugin", "index.js"), pluginFile(id, plugin("0.4.0", true)));
  writeFileSync(join(author, "items", id, "agents", "narrator", "AGENT.md"), narratorMd(agentPrompt));
  git(author, "commit", "-q", "-am", "Role Play 0.4.0");
  git(author, "push", "-q", "origin", "main");
}

test("a Pull of an own marketplace runs the pulled plugin at once: the new route answers without a restart", async () => {
  const { id, author, ownMk } = await installedRolePlay();
  publish040(author, id);

  const res = await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" });
  const body = (await res.json()) as Record<string, unknown>;

  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.merged).toBe(true);
  expect(git(ownMk, "log", "-1", "--format=%s")).toBe("Role Play 0.4.0");
  expect(await answer(id, "/recall.status"), "the pulled route answers").toBe("recall 0.4.0");
  expect(await answer(id, "/status")).toBe("0.4.0");
  expect(body.reloaded).toEqual([id]);
  expect(body.reloadFailures).toEqual([]);
});

test("a Pull of an own marketplace brings the item's new bundled agent at once (068 A-1)", async () => {
  const { id, author } = await installedRolePlay();
  publish040(author, id, "v2");

  const res = await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" });

  expect(res.status).toBe(200);
  expect((await getAgent("narrator"))?.systemPrompt).toBe("v2");
  expect(((await res.json()) as { assets?: unknown[] }).assets).toEqual([]);
});

test("a Pull whose new plugin code fails to load says so, by item, and the pull itself stands", async () => {
  const { id, author, ownMk } = await installedRolePlay();
  writeFileSync(join(author, "items", id, "plugin", "index.js"), `module.exports = function () { throw new Error("broken 0.4.0"); };\n`);
  git(author, "commit", "-q", "-am", "Role Play 0.4.0 (broken)");
  git(author, "push", "-q", "origin", "main");

  const res = await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" });
  const body = (await res.json()) as { merged?: boolean; message?: string; reloadFailures?: { itemId: string; error: string }[] };

  expect(res.status).toBe(200);
  expect(body.merged).toBe(true);
  expect(git(ownMk, "log", "-1", "--format=%s")).toBe("Role Play 0.4.0 (broken)");
  expect(body.reloadFailures?.map((f) => f.itemId)).toEqual([id]);
  expect(body.reloadFailures?.[0].error).toContain("broken 0.4.0");
  expect(body.message, "the Pull dialog's text names the failure").toContain(id);
  expect(body.message).toContain("broken 0.4.0");
});

test("a diverged Pull of an own marketplace (rebased) also runs the pulled plugin", async () => {
  const { id, author, ownMk } = await installedRolePlay();
  publish040(author, id);
  // A local commit upstream has not seen, touching nothing the author did.
  writeFileSync(join(ownMk, "NOTES.md"), "mine\n");
  git(ownMk, "add", "NOTES.md");
  git(ownMk, "commit", "-q", "-m", "local notes");

  const res = await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" });
  const body = (await res.json()) as Record<string, unknown>;

  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.rebased).toBe(true);
  expect(await answer(id, "/recall.status")).toBe("recall 0.4.0");
});

test("Adopt remote content on an own marketplace runs the adopted plugin", async () => {
  const { id, ownMk } = await installedRolePlay();
  // An upstream with its own history: the same item at 0.4.0, unrelated to
  // the local repository — what "Adopt remote content" is offered for.
  const other = join(env.dir, "other");
  mkdirSync(join(other, "items", id, "plugin"), { recursive: true });
  writeFileSync(join(other, "items", id, "plugin", "bos-plugin.json"), readFileSync(join(ownMk, "items", id, "plugin", "bos-plugin.json"), "utf8"));
  writeFileSync(join(other, "items", id, "plugin", "index.js"), pluginFile(id, plugin("0.4.0", true)));
  git(other, "init", "-q", "-b", "main");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "unrelated 0.4.0");
  git(other, "push", "-q", "--force", join(env.dir, "upstream.git"), "main");

  const pull = (await (await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" })).json()) as Record<string, unknown>;
  expect(pull.unrelatedHistory).toBe(true);

  const res = await gitRemotesOp({ action: "adopt", filesystem: OWN, name: "origin" });
  const body = (await res.json()) as Record<string, unknown>;

  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(await answer(id, "/recall.status")).toBe("recall 0.4.0");
  expect(body.reloaded).toEqual([id]);
});

test("a Pull of an own marketplace does not ask consent: its items are the user's own (057 FR-005a, the rule kept)", async () => {
  const { id, author } = await installedRolePlay();
  publish040(author, id);

  const res = await gitRemotesOp({ action: "fetch", filesystem: OWN, name: "origin" });

  expect(res.status).toBe(200);
  expect(await answer(id, "/recall.status")).toBe("recall 0.4.0");
});

// ── The same update for the reconciliation pipeline (reconcile.ts) ──────────
// `git_merge` reaches `reconcile()`, which fast-forwards a repository to
// `<remote>/<branch>` itself — the other `merge origin/main: Fast-forward`.
// Pointed at a marketplace clone, it moved a consented item's code with no
// question asked and never reloaded it.

const mktPlugin = (word: string) => `module.exports = function (sdk) {
  sdk.registerRoute("engine", "GET", "/hello", async () => new Response(${JSON.stringify(word)}));
  return { activate: async () => {} };
};\n`;

async function engineFromAGitMarketplace(): Promise<{ upstream: string; clone: string }> {
  const upstream = writeMarketplace(join(env.dir, "upstream-mkt"), "acme", [
    { id: "engine", plugin: "  return { activate: async () => {} };", catalog: { serverPlugin: { entrypoint: "items/engine/plugin", version: "1.0.0" } } },
    { id: "notes", files: { "app/index.html": "<!doctype html><title>v1</title>" }, catalog: { app: { entrypoint: "items/notes/app", runtime: "iframe" } } },
  ]);
  writeFileSync(join(upstream, "items", "engine", "plugin", "index.js"), mktPlugin("v1"));
  git(upstream, "init", "-q", "-b", "main");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "v1");
  const clone = join(env.dir, "marketplace", "acme");
  git(env.dir, "clone", "-q", upstream, clone);
  registerClone(env.dir, "acme");
  await installFixtureWithConsent("acme", "engine");
  await installMarketplaceItem("acme", "notes");
  expect(await answer("engine", "/hello")).toBe("v1");
  return { upstream, clone };
}

const ctx = {} as ToolContext;
async function gitMerge(repoPath: string): Promise<{ status: string; error?: { code?: string; message?: string } }> {
  const tool = gitMergeTools().git_merge;
  return JSON.parse(String(await tool.execute({ repoPath, remote: "origin", branch: "main", strategy: "merge" }, ctx)));
}

test("git_merge into a marketplace clone that would change a consented item's code refuses by name, and moves nothing", async () => {
  const { upstream, clone } = await engineFromAGitMarketplace();
  writeFileSync(join(upstream, "items", "engine", "plugin", "index.js"), mktPlugin("v2"));
  git(upstream, "commit", "-q", "-am", "engine v2");
  const before = git(clone, "rev-parse", "HEAD");

  const out = await gitMerge(clone);

  expect(out.status).toBe("failed");
  expect(out.error?.code).toBe("plugin-consent-required");
  expect(out.error?.message).toContain("engine");
  expect(out.error?.message).toContain("Marketplace");
  expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  expect(await answer("engine", "/hello"), "the old code keeps running").toBe("v1");
});

test("git_merge into a repository hosting installed items reloads them once it moved", async () => {
  const { id, author, ownMk } = await installedRolePlay();
  publish040(author, id);

  const out = await gitMerge(ownMk);

  expect(out.status, JSON.stringify(out)).toBe("success");
  expect(await answer(id, "/recall.status")).toBe("recall 0.4.0");
});

// ── The setup wizard never moves a marketplace's checkout behind the update ──
// Before 071, POST /api/system/setup/repos { op: "user-apps", url } fetched the
// URL and adopted it over data/user-apps (adoptRemote) — the same move as
// Adopt, which therefore had to run the same update around it.
//
// 071: the wizard's op is now { op: "marketplace", id, url } — it ADDS a new
// marketplace (addWritableMarketplace) and never adopts over an existing one,
// so it can no longer move installed items' code at all. What must still hold:
// pointed at a marketplace the user already has, it refuses by name, the
// checkout does not move, and the running plugin is unchanged.

test("the setup wizard's marketplace op never moves an existing marketplace's checkout", async () => {
  const { id, author, ownMk } = await installedRolePlay();
  publish040(author, id);
  const before = git(ownMk, "rev-parse", "HEAD");
  const { POST: setupRepos } = await import("../../src/app/api/system/setup/repos/route");

  const res = await setupRepos(
    new NextRequest("http://bos.test/api/system/setup/repos", {
      method: "POST",
      body: JSON.stringify({ op: "marketplace", id: OWN, url: join(env.dir, "upstream.git"), branch: "main" }),
    }),
  );
  const body = (await res.json()) as Record<string, unknown>;

  // 071: refused (the id is already one of the user's marketplaces) instead of adopted and reloaded.
  expect(res.status, JSON.stringify(body)).toBe(500);
  expect(String(body.error)).toContain(`"${OWN}" is already one of your marketplaces`);
  expect(git(ownMk, "rev-parse", "HEAD")).toBe(before);
  expect(await answer(id, "/recall.status")).toBeUndefined();
  expect(await answer(id, "/status")).toBe("0.1.0");
});

// ── A move another process made: the Supervisor's promote ───────────────────
// A promote merges a feature branch's marketplace work into the canonical marketplace
// in the Supervisor's own process, after base has (re)started — base's plugins
// are the old code. The Supervisor then tells base, POST /api/items/update
// { filesystem, from }, and base runs the same after-move half of the update
// (tests/supervisor/promote-updates-coupled-items.test.mjs is the other side).

function itemsUpdateOp(body: Record<string, unknown>) {
  return import("../../src/app/api/items/update/route").then(({ POST }) =>
    POST(new NextRequest("http://bos.test/api/items/update", { method: "POST", body: JSON.stringify(body) })),
  );
}

test("POST /api/items/update after an outside merge of an own marketplace runs the merged plugin and agents", async () => {
  const { id, ownMk } = await installedRolePlay();
  const from = git(ownMk, "rev-parse", "HEAD");
  // What promoteCoupled's `git merge` does to the canonical marketplace.
  writeFileSync(join(ownMk, "items", id, "plugin", "index.js"), pluginFile(id, plugin("0.4.0", true)));
  writeFileSync(join(ownMk, "items", id, "agents", "narrator", "AGENT.md"), narratorMd("v2"));
  git(ownMk, "commit", "-q", "-am", "merge bos/feature");
  expect(await answer(id, "/recall.status"), "the merge alone changes nothing that runs").toBeUndefined();

  const res = await itemsUpdateOp({ filesystem: OWN, from });
  const body = (await res.json()) as Record<string, unknown>;

  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.reloaded).toEqual([id]);
  expect(await answer(id, "/recall.status")).toBe("recall 0.4.0");
  expect((await getAgent("narrator"))?.systemPrompt).toBe("v2");
});

test("POST /api/items/update refuses what it cannot act on, by name", async () => {
  await installedRolePlay();
  expect((await itemsUpdateOp({ filesystem: OWN, from: "not a commit" })).status).toBe(400);
  expect((await itemsUpdateOp({ from: "abc1234" })).status).toBe(400);
  const unknown = await itemsUpdateOp({ filesystem: "no-such-repo", from: "abc1234" });
  expect(unknown.status).toBe(404);
});
