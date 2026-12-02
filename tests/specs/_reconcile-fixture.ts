// The repositories a spec reconciliation (008 / 093) reads, as real git repos in
// a test's sandbox: BOS's source, user-specs, an unrelated registered
// repository, one of the user's marketplaces, and a repository that is none of
// them. Each holds `BRANCH` with one change whose added line names its repo
// (`+changed in <id>`), so a test reads which repositories a run was given off
// the task it handed the reviewer.
//
// BOS's source is reached through the reconcile layer's `sourceRoot` (the main
// checkout, in BOS); every other repository through the real discovery —
// `specsRoot()` and `<dataDir>/user-marketplaces` — under the test's data dir.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BRANCH = "bos/testfixture-high-scores";

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function repo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base (fixture)"]);
  return dir;
}

/** Commit one more change to `branch` in `dir` (creating the branch off main
 *  when it is new), leaving the checkout on main. Returns the new head. */
export function commitOnBranch(dir: string, id: string, line = `changed in ${id}`, branch = BRANCH): string {
  const exists = git(dir, ["branch", "--list", branch]) !== "";
  git(dir, ["checkout", "-q", ...(exists ? [] : ["-b"]), branch]);
  const file = join(dir, `${id}-change.txt`);
  writeFileSync(file, `${line}\n`, { flag: "a" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", `change in ${id} (fixture)`]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "main"]);
  return head;
}

const storeManifest = (label: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ label, owner: "user", writable: true, requiresPromote: false, ...extra }, null, 2) + "\n";

export interface ReconcileRepos {
  source: string;
  userSpecs: string;
  police: string;
  marketplace: string;
  elsewhere: string;
}

/** Every repository, each with `BRANCH` carrying its own change. `dir` is the
 *  test's data dir; `sibling` makes a directory beside it that its cleanup
 *  removes. */
export function makeReconcileRepos(dir: string, sibling: (name: string) => string): ReconcileRepos {
  const specs = join(dir, "specs");
  const r: ReconcileRepos = {
    source: repo(sibling("source"), { "src/a.ts": "export const a = 1;\n" }),
    userSpecs: repo(join(specs, "user-specs"), {
      "spec-store.json": storeManifest("User specs"),
      "core/001-feature/spec.md": "# Feature\n",
    }),
    police: repo(join(specs, "police-mcp"), { "spec-store.json": storeManifest("Police", { kind: "arbitrary" }), "spec.md": "# p\n" }),
    marketplace: repo(join(dir, "user-marketplaces", "mine"), { "marketplace.json": JSON.stringify({ id: "mine", name: "Mine", items: [] }) }),
    elsewhere: repo(sibling("elsewhere"), { "secret.txt": "not BOS's business\n" }),
  };
  commitOnBranch(r.source, "bos");
  commitOnBranch(r.userSpecs, "user-specs");
  commitOnBranch(r.police, "police-mcp");
  commitOnBranch(r.marketplace, "mine");
  commitOnBranch(r.elsewhere, "elsewhere");
  return r;
}
