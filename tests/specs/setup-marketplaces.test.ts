// Setup step 4 adds zero or more marketplaces of the user's — each cloned or
// created under a name they give — and never creates one they did not ask for
// (071, FR-074, Clarify Q1).
//
//   npm run test:unit -- tests/specs/setup-marketplaces.test.ts
//
// The step had one fixed "User Apps" row; with its URL left empty, the route
// still made `data/user-apps` (`ensureRepo` + "init user apps"), so a fresh
// BOS always had a marketplace whether or not the user wanted one. Now each
// marketplace the user lists is one `marketplace` op, through the same
// add as Settings → Repositories; listing none makes none.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/system/setup/repos/route";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

let env: ReturnType<typeof useTestDataDir>;
const made: string[] = [];
test.beforeEach(() => {
  env = useTestDataDir("setup-marketplaces");
});
test.afterEach(async () => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  await env.cleanup();
});

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://bos.test/api/system/setup/repos", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

function upstream(branch: string): string {
  const work = mkdtempSync(join(tmpdir(), "setup-mk-"));
  git(work, "init", "-q", "-b", branch);
  mkdirSync(join(work, "items", "notes", "app"), { recursive: true });
  writeFileSync(join(work, "items", "notes", "app", "index.html"), "<p>n</p>");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  made.push(work);
  return work;
}

test("a cloned marketplace lands under its id, on the branch the user named", async () => {
  const url = upstream("trunk");
  const r = await post({ op: "marketplace", id: "alex-apps", url, branch: "trunk" });
  expect(r.body.error).toBeUndefined();
  const root = join(env.dir, "user-marketplaces", "alex-apps");
  expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("trunk");
  expect(existsSync(join(root, "items", "notes"))).toBe(true);
});

test("a created marketplace is an empty repository with a first commit", async () => {
  const r = await post({ op: "marketplace", id: "scratch-apps" });
  expect(r.body.error).toBeUndefined();
  expect(git(join(env.dir, "user-marketplaces", "scratch-apps"), "log", "--format=%s", "-1")).toBeTruthy();
});

test("the old single User Apps op is gone — nothing is created for a user who listed no marketplace", async () => {
  const r = await post({ op: "user-apps" });
  expect(r.status).toBe(400);
  expect(existsSync(join(env.dir, "user-apps"))).toBe(false);
  expect(existsSync(join(env.dir, "user-marketplaces"))).toBe(false);
});
