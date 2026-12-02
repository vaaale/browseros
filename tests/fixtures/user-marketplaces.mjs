// THE fixture for "which writable marketplaces exist" (071, design §1).
//
// BOS (src/lib/marketplace/writable.ts) and the Supervisor
// (tools/supervisor/lib/marketplaces.mjs) each implement that answer — the
// Supervisor cannot import BOS source — and both suites build their data dir
// with THIS function, so the two implementations are held to one contract
// rather than to two hand-written copies of it.
//
// Plain JS on purpose: the unit suite (TypeScript, Playwright) and the
// Supervisor suite (node:test) both import it.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const git = (cwd, args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function repo(root, manifest, items) {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  if (manifest !== undefined) writeFileSync(join(root, "marketplace.json"), manifest);
  for (const [id, html] of Object.entries(items)) {
    mkdirSync(join(root, "items", id, "app"), { recursive: true });
    writeFileSync(join(root, "items", id, "app", "index.html"), html);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return root;
}

const manifest = (id, name, items) =>
  JSON.stringify(
    {
      id,
      name,
      version: "1.0.0",
      items: items.map((i) => ({ id: i, name: i, description: `${i} app`, app: { entrypoint: `items/${i}/app`, runtime: "iframe", version: "1.0.0" } })),
    },
    null,
    2,
  );

/** What `buildUserMarketplaces` lays out, and what both resolvers must answer. */
export const EXPECTED = {
  /** Every directory, sorted — listed whether or not it is usable. */
  ids: ["alex-apps", "broken-manifest", "not-a-repo", "team-apps"],
  /** The ones items can live in (a git repository). */
  usable: ["alex-apps", "broken-manifest", "team-apps"],
  labels: { "alex-apps": "Alex's apps", "team-apps": "Team apps", "broken-manifest": "broken-manifest", "not-a-repo": "not-a-repo" },
  items: { pomodoro: "alex-apps", "unit-converter": "alex-apps", notes: "team-apps" },
};

/** Lay out `<dataDir>/user-marketplaces/` with two good marketplaces, one whose
 *  manifest is not JSON, and one directory that is not a repository. */
export function buildUserMarketplaces(dataDir) {
  const base = join(dataDir, "user-marketplaces");
  const alex = repo(join(base, "alex-apps"), manifest("alex-apps", "Alex's apps", ["pomodoro", "unit-converter"]), {
    pomodoro: "<p>pomodoro</p>",
    "unit-converter": "<p>units</p>",
  });
  const team = repo(join(base, "team-apps"), manifest("team-apps", "Team apps", ["notes"]), { notes: "<p>notes</p>" });
  const broken = repo(join(base, "broken-manifest"), "{ not json", {});
  const notARepo = join(base, "not-a-repo");
  mkdirSync(join(notARepo, "items", "stray"), { recursive: true });
  return { base, alex, team, broken, notARepo };
}

/** ONE marketplace of the user's — `<dataDir>/user-marketplaces/<id>`, a git
 *  repo with a first commit — for a test that needs somewhere for an item to
 *  live but is not about having several. `user-apps` is the id the 071
 *  migration gives the user's pre-071 one. Returns its root. */
export function makeMarketplace(dataDir, id = "user-apps") {
  const root = join(dataDir, "user-marketplaces", id);
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return root;
}
