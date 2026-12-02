// A catalog BOS converts from a Claude-format repository is as untrusted as
// any other — and it skipped the one validation.
//
// REPRODUCTION (read on `claude`, 2026-11-29), `addMarketplace`:
//
//     if (await pathExists(path.join(tmp, MANIFEST))) {
//       manifest = validateManifest(JSON.parse(…));     // a native catalog: validated
//     } else if (await isClaudePlugin(tmp)) {
//       manifest = await convertClaudePlugin(tmp);       // converted: never validated
//
// So a converted catalog could carry an item id starting with a dot (an install
// link over BOS's own `system/.…` files); an explicit `plugins[].skills[]` path
// skipped `relPathOk`, and its SKILL.md was read from wherever it pointed
// (`../outside` — a host file's front matter, shown in the catalog); the
// converted file was written with `fs.writeFile` (O_TRUNC: in place, through a
// DataFS hardlink, and empty if the write fails); and a damaged
// `skills_index.json` failed with a bare `JSON.parse` error naming no file.
//
// Driven through POST /api/marketplace, the route the Marketplace app calls.
//
//   npm run test:unit -- tests/services/claude-catalog-validation.test.ts
import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "./_test-env";
import { POST } from "../../src/app/api/marketplace/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("claude-catalog-validation");
});
test.afterEach(async () => {
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

/** A committed repository holding `files`. */
function repo(name: string, files: Record<string, string>): string {
  const dir = join(env.dir, name);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "v1");
  return dir;
}

const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

const nothingRegistered = () => {
  expect(existsSync(join(env.dir, "config", "marketplaces.json"))).toBe(false);
  const clones = existsSync(join(env.dir, "marketplace")) ? readdirSync(join(env.dir, "marketplace")) : [];
  expect(clones.filter((c) => c !== "outside")).toEqual([]);
};

test("a Claude skills repository whose index names a skill starting with a dot is refused, naming it", async () => {
  const url = repo("dotted", {
    "skills_index.json": JSON.stringify({ skills: [{ name: ".hidden" }, { name: "fine" }] }),
    ".claude-plugin/plugin.json": JSON.stringify({ name: "dotted" }),
    "skills/.hidden/SKILL.md": skill(".hidden", "d"),
    "skills/fine/SKILL.md": skill("fine", "d"),
  });

  const r = await post({ op: "add", url });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain(".hidden");
  nothingRegistered();
});

test("a plugin's explicit skill path that leaves the repository is refused — its SKILL.md is never read", async () => {
  // Where `../outside` leads from the add's temporary clone, data/marketplace/.tmp-<ms>.
  mkdirSync(join(env.dir, "marketplace", "outside"), { recursive: true });
  writeFileSync(join(env.dir, "marketplace", "outside", "SKILL.md"), skill("outside", "HOST-SECRET"));
  const url = repo("reaching", {
    ".claude-plugin/marketplace.json": JSON.stringify({ name: "reaching", plugins: [{ name: "p", source: "./", skills: ["./skills/fine", "../outside"] }] }),
    "skills/fine/SKILL.md": skill("fine", "d"),
  });

  const r = await post({ op: "add", url });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("../outside");
  expect(r.body.error).not.toContain("HOST-SECRET");
  nothingRegistered();
});

for (const file of ["skills_index.json", ".claude-plugin/marketplace.json"]) {
  test(`a damaged ${file} fails the add naming the file`, async () => {
    const url = repo("damaged", { [file]: '{"skills": [' });

    const r = await post({ op: "add", url });

    expect(r.status).toBe(400);
    expect(r.body.error).toContain(file);
    nothingRegistered();
  });
}

test("the converted catalog is written atomically: a sync replaces the file, never writes through a hardlink to it", async () => {
  const upstream = repo("skills-repo", {
    "skills_index.json": JSON.stringify({ skills: [{ name: "first" }] }),
    ".claude-plugin/plugin.json": JSON.stringify({ name: "skills-repo" }),
    "skills/first/SKILL.md": skill("first", "d"),
  });
  expect((await post({ op: "add", url: upstream })).body.error).toBeUndefined();
  const converted = join(env.dir, "marketplace", "skills-repo", "marketplace.json");
  // What a DataFS clone of the data dir holds: the same inode.
  const shared = join(env.dir, "shared-copy.json");
  linkSync(converted, shared);
  const before = readFileSync(shared, "utf8");
  writeFileSync(join(upstream, "skills_index.json"), JSON.stringify({ skills: [{ name: "first" }, { name: "second" }] }));
  mkdirSync(join(upstream, "skills", "second"), { recursive: true });
  writeFileSync(join(upstream, "skills", "second", "SKILL.md"), skill("second", "d"));
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "v2");

  const r = await post({ op: "sync", id: "skills-repo" });

  expect(r.body.error).toBeUndefined();
  expect(readFileSync(converted, "utf8")).toContain("second");
  expect(statSync(converted).ino).not.toBe(statSync(shared).ino);
  expect(readFileSync(shared, "utf8")).toBe(before);
});
