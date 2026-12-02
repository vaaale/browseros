import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";
import { buildUserMarketplaces, EXPECTED } from "../../../../../../tests/fixtures/user-marketplaces.mjs";
import { specsRoot } from "@/os/specs-dir";
import type { ToolContext } from "../../../tools";

// 071 FR-050–FR-052, SC-005 — which repository a GitLab approval's branch
// belongs to.
//
//   npm run test:unit -- src/lib/assistant/tools/server/__tests__/gitlab-feature-scope.test.ts
//
// `gitlab_start_feature` recorded NO branch scope at all and only knew
// `user-specs` (v1, FR-029): every branch it cut was "unscoped", which before
// 071 coupled `user-apps` by accident and after it couples no marketplace. An
// issue filed against one of the user's marketplaces, or a registered
// repository, could not be worked on from GitLab.
//
// The repository is decided SERVER-SIDE from the issue's own project — the
// dispatcher records `{ host, projectPath }` on the conversation (FR-050) —
// matched against the remotes of the user's marketplaces and registered
// repositories (FR-051). Only what that cannot decide is the agent's, and what
// neither can decide is a QUESTION for the issue, never a guess (FR-052).

const AGENT_ID = "gitlab-issue-agent";
const CONV = "c-gitlab-issue-7-3";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

let cleanup: () => Promise<void>;
let dataDir: string;
let prevSeed: string | undefined;
let prevSupervisor: string | undefined;

test.beforeEach(() => {
  const env = useTestDataDir("gitlab-feature-scope");
  dataDir = env.dir;
  cleanup = env.cleanup;
  // Seeding would import this checkout's own user-specs into the fixture.
  prevSeed = process.env.BOS_SPECS_SEED;
  process.env.BOS_SPECS_SEED = "0";
  // An unreachable Supervisor: cutting a `bos/*` ref is then the Supervisor's
  // job (createFeatureBranch refuses, by design), so nothing is ever checked
  // out in this repository by a test.
  prevSupervisor = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";
});

test.afterEach(async () => {
  if (prevSeed === undefined) delete process.env.BOS_SPECS_SEED;
  else process.env.BOS_SPECS_SEED = prevSeed;
  if (prevSupervisor === undefined) delete process.env.BOS_SUPERVISOR_URL;
  else process.env.BOS_SUPERVISOR_URL = prevSupervisor;
  await cleanup();
});

/** The user's world: two marketplaces (team-apps reachable by TWO remotes), a
 *  registered repository `game` with a project `core`, and `user-specs` with a
 *  project `integrations`. */
function layOut(): void {
  const { team } = buildUserMarketplaces(dataDir);
  git(team, ["remote", "add", "origin", "https://gitlab.example.com/team/team-apps.git"]);
  git(team, ["remote", "add", "mirror", "git@gitlab.internal:apps/team-apps.git"]);

  const specs = specsRoot();
  const userSpecs = join(specs, "user-specs");
  mkdirSync(join(userSpecs, "integrations"), { recursive: true });
  writeFileSync(join(userSpecs, "spec-store.json"), JSON.stringify({ label: "User specs", owner: "user", writable: true, requiresPromote: false }));
  writeFileSync(join(userSpecs, "integrations", "project.json"), JSON.stringify({ label: "Integrations" }));
  git(userSpecs, ["init", "-q"]);
  git(userSpecs, ["add", "-A"]);
  git(userSpecs, ["commit", "-q", "-m", "store"]);

  // Laid out as registerRepository leaves one: the store inside the repo, a
  // symlink into the specs root.
  const repo = join(dataDir, "repositories", "game");
  const store = join(repo, "openspec");
  mkdirSync(join(store, "core"), { recursive: true });
  writeFileSync(join(store, "spec-store.json"), JSON.stringify({ label: "Game", owner: "user", writable: true, requiresPromote: false, kind: "arbitrary" }));
  writeFileSync(join(store, "core", "project.json"), JSON.stringify({ label: "Core" }));
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["remote", "add", "origin", "https://gitlab.example.com/acme/game.git"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "Register with BrowserOS"]);
  symlinkSync(store, join(specs, "game"), "dir");
}

/** The conversation as the dispatcher seeds it for an issue in `projectPath`. */
async function issueConversation(host: string, projectPath: string): Promise<void> {
  const { saveConversationMessages, patchConversationMeta } = await import("@/lib/assistant/conversation-store");
  await saveConversationMessages(CONV, AGENT_ID, [{ id: "m-1", role: "user", content: "resume" }]);
  await patchConversationMeta(CONV, { gitlabIssue: { host, projectPath } });
}

const ctx: ToolContext = {
  signal: new AbortController().signal,
  conversationId: CONV,
  agentId: AGENT_ID,
  onEvent: () => {},
  elicit: async () => "",
  runId: "run-gitlab-071",
};

async function startFeature(args: Record<string, string>): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: string }> {
  const { gitlabFeatureBranchTools } = await import("../gitlab-feature-branch");
  const out = await gitlabFeatureBranchTools().gitlab_start_feature.execute!(args, ctx);
  const text = typeof out === "string" ? out : out.text;
  if (text.startsWith("Error: ")) return { ok: false, error: text };
  return { ok: true, value: JSON.parse(text) as Record<string, unknown> };
}

async function scopeOf(branch: string) {
  const { getBranchScope } = await import("@/lib/specs/branch-scope");
  return getBranchScope(branch);
}

async function bound() {
  const { getConversationActiveFeatureBranch } = await import("@/lib/agent/conversations-server");
  return getConversationActiveFeatureBranch(CONV);
}

test("an issue in one of the user's marketplaces — matched by EITHER of its remotes — starts an item branch there, without asking", async () => {
  layOut();
  await issueConversation("gitlab.internal", "apps/team-apps");
  const r = await startFeature({ slug: "notes-search", itemId: "notes" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  expect(r.value).toMatchObject({ branch: "bos/notes-search", featurePath: "/Specs/item-notes" });
  expect(await scopeOf("bos/notes-search")).toEqual({ kind: "marketplace-item", itemId: "notes", marketplaceId: "team-apps" });
  expect(await bound()).toBe("bos/notes-search");
});

test("an issue in a registered repository starts a numbered project branch in it, its artifacts under /Projects", async () => {
  layOut();
  await issueConversation("gitlab.example.com", "acme/game");
  const r = await startFeature({ slug: "double-jump", project: "core" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  expect(r.value).toMatchObject({ branch: "prj/001-double-jump", featurePath: "/Projects/game/openspec/core/001-double-jump" });
  expect(await scopeOf("prj/001-double-jump")).toEqual({ kind: "repository", repoId: "game" });
  expect(await bound()).toBe("prj/001-double-jump");
});

test("an issue in no repository of the user's: an existing item's branch goes where the item lives", async () => {
  layOut();
  await issueConversation("gitlab.example.com", "acme/analytical-engine");
  const r = await startFeature({ scope: "marketplace-item", itemId: "pomodoro", slug: "pomodoro-sound" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  expect(await scopeOf("bos/pomodoro-sound")).toEqual({ kind: "marketplace-item", itemId: "pomodoro", marketplaceId: "alex-apps" });
});

test("a NEW app with several marketplaces and nothing to tell them apart is a question for the issue — no branch, no scope", async () => {
  layOut();
  await issueConversation("gitlab.example.com", "acme/analytical-engine");
  const r = await startFeature({ scope: "marketplace-item", itemId: "recipe-box", slug: "recipe-box" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  const ambiguous = r.value.ambiguous as { choices: Array<{ id: string; label: string }> };
  expect(ambiguous.choices.map((c) => c.id)).toEqual(EXPECTED.usable);
  expect(r.value.branch).toBeUndefined();
  expect(await bound()).toBeUndefined();
  expect(await scopeOf("bos/recipe-box")).toBeUndefined();
});

test("a scope that contradicts the issue's own project is refused, naming it", async () => {
  layOut();
  await issueConversation("gitlab.internal", "apps/team-apps");
  const asCore = await startFeature({ scope: "bos-core", project: "integrations", slug: "elsewhere" });
  expect(asCore.ok).toBe(false);
  if (!asCore.ok) expect(asCore.error).toMatch(/team-apps/);

  // pomodoro lives in alex-apps; the issue is team-apps'.
  const wrongItem = await startFeature({ itemId: "pomodoro", slug: "pomodoro-sound" });
  expect(wrongItem.ok).toBe(false);
  if (!wrongItem.ok) expect(wrongItem.error).toMatch(/alex-apps/);
  expect(await bound()).toBeUndefined();
});

test("a BrowserOS feature records its scope like every other branch", async () => {
  layOut();
  await issueConversation("gitlab.example.com", "acme/analytical-engine");
  const r = await startFeature({ project: "integrations", slug: "log-filter" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  expect(r.value).toMatchObject({ branch: "bos/001-log-filter", featurePath: "/Specs/user-specs/integrations/001-log-filter" });
  expect(await scopeOf("bos/001-log-filter")).toEqual({ kind: "bos-core" });
});

// 092: an app of spec-kit · BOS is a project of numbered features. A change to
// an existing app is its next feature, numbered as a Project's is, and the
// branch records which — so a re-approval (the same branch, reused) finds the
// SAME folder even if base has moved on since.
test("an existing app that is a project gets its next feature, recorded on the branch and kept on re-entry", async () => {
  layOut();
  const app = join(dataDir, "user-marketplaces", "alex-apps", "items", "pomodoro", "specs");
  mkdirSync(join(app, "001-pomodoro"), { recursive: true });
  writeFileSync(join(app, "spec-store.json"), JSON.stringify({ workflow: "spec-kit-bos" }));
  writeFileSync(join(app, "001-pomodoro", "spec.md"), "# Pomodoro\n");
  await issueConversation("gitlab.example.com", "acme/analytical-engine");
  const r = await startFeature({ scope: "marketplace-item", itemId: "pomodoro", slug: "pomodoro-sound" });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  expect(r.value).toMatchObject({ branch: "bos/pomodoro-sound", featurePath: "/Specs/item-pomodoro/002-pomodoro-sound" });
  expect(await scopeOf("bos/pomodoro-sound")).toEqual({ kind: "marketplace-item", itemId: "pomodoro", marketplaceId: "alex-apps", featureId: "002-pomodoro-sound" });

  mkdirSync(join(app, "002-elsewhere"), { recursive: true });
  const again = await startFeature({ scope: "marketplace-item", itemId: "pomodoro", slug: "pomodoro-sound" });
  expect(again.ok && again.value).toMatchObject({ reused: true, featurePath: "/Specs/item-pomodoro/002-pomodoro-sound" });
});
