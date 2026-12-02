// Moving an item from one of the user's marketplaces to another (071, US7,
// FR-100–FR-105, SC-007).
//
//   npm run test:unit -- tests/apps/move-item.test.ts
//
// No combination of existing tools could do it (Clarify Q4): file tools cannot
// reach a marketplace; app_build is a BUILD, not a copy — it drops `dist/` and
// dot-files, regenerates app/index.html and carries nothing from
// marketplace.json; and an id that names one item across all marketplaces
// forces delete-before-create, losing the item in between. So moving is ONE
// lifecycle operation, beside uninstall and purge, run directly on the live
// repositories (the one documented exception to "everything on a feature
// branch": a move changes no code).
//
// Driven through POST /api/items/move — the route the Marketplace app's
// "Move to…" and the agent's app_move both call.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { resetItemPlugins } from "./_item-fixture";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { POST as moveRoute } from "../../src/app/api/items/move/route";
import { PUT as capabilitiesPut } from "../../src/app/api/apps/[id]/capabilities/route";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { listInstalledItems } from "../../src/system/items/installed";
import { setBranchScope } from "../../src/lib/specs/branch-scope";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("move-item");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

async function move(itemId: string, to: string) {
  const res = await moveRoute(new NextRequest("http://bos.test/api/items/move", { method: "POST", body: JSON.stringify({ itemId, to }) }));
  return { status: res.status, body: (await res.json()) as { ok?: boolean; failedAt?: string; error?: string; steps?: Array<{ step: string; ok: boolean; detail?: string }> } };
}

/** Every file under `dir`, relative, with its content hash. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = sha(p);
    }
  };
  walk(dir);
  return out;
}

/** pomodoro, made the shape a real built app has: a prebuilt app/dist, a
 *  dot-file, and a curated catalog entry — committed in alex-apps. */
function realisticPomodoro(alex: string) {
  const item = join(alex, "items", "pomodoro");
  mkdirSync(join(item, "app", "dist"), { recursive: true });
  writeFileSync(join(item, "app", "dist", "bundle.js"), "console.log('built');\n");
  writeFileSync(join(item, ".gitignore"), "node_modules/\n");
  const manifest = JSON.parse(readFileSync(join(alex, "marketplace.json"), "utf8"));
  const entry = manifest.items.find((i: { id: string }) => i.id === "pomodoro");
  Object.assign(entry, { description: "A curated description", tags: ["focus", "timer"] });
  writeFileSync(join(alex, "marketplace.json"), JSON.stringify(manifest, null, 2) + "\n");
  git(alex, "add", "-A");
  git(alex, "commit", "-q", "-m", "curate pomodoro");
}

test("an installed app moves byte for byte, its catalog entry with it, one commit in each repository, installed from the target, its data untouched", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  realisticPomodoro(alex);
  await installMarketplaceItem("alex-apps", "pomodoro");
  mkdirSync(join(env.dir, "app-data", "pomodoro"), { recursive: true });
  writeFileSync(join(env.dir, "app-data", "pomodoro", "state.json"), '{"sessions":3}');
  // An unrelated edit in the source checkout, not part of the move.
  writeFileSync(join(alex, "items", "unit-converter", "app", "index.html"), "<p>work in progress</p>");
  const before = snapshot(join(alex, "items", "pomodoro"));

  const r = await move("pomodoro", "team-apps");
  expect(r.body.error, JSON.stringify(r.body)).toBeUndefined();
  expect(r.body.ok).toBe(true);

  // Byte for byte — dist/ and the dot-file included.
  expect(snapshot(join(team, "items", "pomodoro"))).toEqual(before);
  expect(existsSync(join(alex, "items", "pomodoro"))).toBe(false);

  // The curated entry travelled; the source's is pruned.
  const target = JSON.parse(readFileSync(join(team, "marketplace.json"), "utf8"));
  expect(target.items.find((i: { id: string }) => i.id === "pomodoro")).toMatchObject({ description: "A curated description", tags: ["focus", "timer"] });
  const source = JSON.parse(readFileSync(join(alex, "marketplace.json"), "utf8"));
  expect(source.items.some((i: { id: string }) => i.id === "pomodoro")).toBe(false);

  // One commit each, touching only the item and the manifest.
  const files = (repo: string) => git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean);
  expect(files(team).every((f) => f.startsWith("items/pomodoro/") || f === "marketplace.json")).toBe(true);
  expect(files(team)).toContain("items/pomodoro/app/dist/bundle.js");
  expect(files(alex).every((f) => f.startsWith("items/pomodoro/") || f === "marketplace.json")).toBe(true);
  expect(git(alex, "status", "--porcelain")).toContain("items/unit-converter/app/index.html");

  // Installed again — from the target — as the user's own.
  const installed = (await listInstalledItems()).find((i) => i.id === "pomodoro");
  expect(installed).toMatchObject({ origin: "local", marketplaceId: "team-apps", broken: false });
  expect(readFileSync(join(env.dir, "app-data", "pomodoro", "state.json"), "utf8")).toBe('{"sessions":3}');
});

// A move uninstalls and installs the item again, and the uninstall removes its
// grants (they go with the consent — tests/apps/install-grants.test.ts) while
// the install grants what the app declares. A move is not a reinstall the
// user asked for: the grants they set in Settings → Apps go with the item,
// like its data does.
test("a moved app keeps the grants the user set, not what it declares", async () => {
  const { alex } = buildUserMarketplaces(env.dir);
  writeFileSync(join(alex, "items", "pomodoro", "app", "app.json"), JSON.stringify({ id: "pomodoro", name: "pomodoro", capabilities: ["storage", "notify"] }));
  git(alex, "add", "-A");
  git(alex, "commit", "-q", "-m", "pomodoro declares");
  await installMarketplaceItem("alex-apps", "pomodoro");
  const put = await capabilitiesPut(new NextRequest("http://bos.test/api/apps/pomodoro/capabilities", { method: "PUT", body: JSON.stringify({ capabilities: ["notify", "window:title"] }) }), {
    params: Promise.resolve({ id: "pomodoro" }),
  });
  expect(put.status).toBe(200);

  const r = await move("pomodoro", "team-apps");
  expect(r.body.ok, JSON.stringify(r.body)).toBe(true);

  const grants = JSON.parse(readFileSync(join(env.dir, "system", "config", "pomodoro", "capabilities.json"), "utf8"));
  expect(grants).toEqual({ capabilities: ["notify", "window:title"] });
});

test("an item that is not installed moves without being installed", async () => {
  const { team } = buildUserMarketplaces(env.dir);
  const r = await move("unit-converter", "team-apps");
  expect(r.body.ok).toBe(true);
  expect(existsSync(join(team, "items", "unit-converter"))).toBe(true);
  expect((await listInstalledItems()).some((i) => i.id === "unit-converter")).toBe(false);
});

for (const [why, setup, to, error] of [
  ["an open branch is scoped to the item", async () => setBranchScope("bos/testfixture-pomodoro-work", { kind: "marketplace-item", itemId: "pomodoro", marketplaceId: "alex-apps" }), "team-apps", /bos\/testfixture-pomodoro-work/],
  ["the target is not one of the user's marketplaces", async () => undefined, "ghost", /ghost/],
  ["the target is where it already is", async () => undefined, "alex-apps", /already/],
  ["the target already has an item folder of that id", async (team: string) => mkdirSync(join(team, "items", "pomodoro"), { recursive: true }), "team-apps", /team-apps.*pomodoro|pomodoro.*team-apps/],
] as const) {
  test(`refused before anything changes: ${why}`, async () => {
    const { alex, team } = buildUserMarketplaces(env.dir);
    await (setup as (t: string) => Promise<unknown>)(team);
    const alexHead = git(alex, "rev-parse", "HEAD");
    const teamHead = git(team, "rev-parse", "HEAD");
    const r = await move("pomodoro", to);
    expect(r.status).toBe(400);
    expect(r.body.failedAt).toBe("check");
    expect(JSON.stringify(r.body)).toMatch(error);
    expect(existsSync(join(alex, "items", "pomodoro"))).toBe(true);
    expect(git(alex, "rev-parse", "HEAD")).toBe(alexHead);
    expect(git(team, "rev-parse", "HEAD")).toBe(teamHead);
  });
}

test("a step that fails stops the move, names itself, and leaves the item in BOTH — never in neither", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  const items = join(alex, "items");
  chmodSync(items, 0o555); // pomodoro cannot be removed from alex-apps
  try {
    const r = await move("pomodoro", "team-apps");
    expect(r.body.ok).toBe(false);
    expect(r.body.failedAt).toBe("remove-source");
    expect(r.body.steps?.find((s) => s.step === "commit-target")?.ok).toBe(true);
    expect(existsSync(join(team, "items", "pomodoro"))).toBe(true);
    expect(git(team, "show", "--name-only", "--format=", "HEAD")).toContain("items/pomodoro/");
    expect(existsSync(join(alex, "items", "pomodoro"))).toBe(true);
    expect(statSync(join(alex, "items", "pomodoro")).isDirectory()).toBe(true);
  } finally {
    chmodSync(items, 0o755);
  }
});

// What the confirmation card and the Move dialog say BEFORE anything happens
// (FR-106; mockup screens 2 and 3): from, to, and whether a push follows —
// or the refusal, so a move that would be refused is never offered as Move.
test("describing a move names both marketplaces and which of them push automatically — or the refusal", async () => {
  const { GET } = await import("../../src/app/api/items/move/route");
  buildUserMarketplaces(env.dir);
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(
    join(env.dir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: "https://example.invalid/team.git", provider: "generic", authType: "token", autoPush: true, filesystem: "team-apps" }]),
  );
  const ask = async (q: string) => (await (await GET(new NextRequest(`http://bos.test/api/items/move?${q}`))).json()) as Record<string, unknown>;
  // The branch each commit lands on — the one each live checkout is on, said
  // before the click rather than assumed to be "the default".
  git(join(env.dir, "user-marketplaces", "team-apps"), "checkout", "-q", "-b", "staging");
  expect(await ask("itemId=pomodoro&to=team-apps")).toMatchObject({
    from: { id: "alex-apps", label: "Alex's apps", branch: "main" },
    to: { id: "team-apps", label: "Team apps", branch: "staging" },
    pushes: { source: false, target: true },
  });
  expect((await ask("itemId=pomodoro&to=alex-apps")).refused).toMatch(/already/);
});
