// spec-kit's upstream source: how a spec-kit release becomes content BOS can stage (090 FR-001).
//
//   npm run test:unit -- tests/specs/speckit-source.test.ts
//
// The built-in pack had no source, so it could not follow upstream: Updates
// said spec-kit "does not update". spec-kit publishes no release assets; a
// release is its git tag. Staging lays the tag out as BOS reads a method's
// content — skills rendered as upstream renders them, the `.specify/` runtime as
// `specify init` writes it (generic integration, no agent folder), the bundled
// extensions as modules. The oracle for the runtime is upstream's own
// `specify init proj --integration claude --script sh` at v1.4.5: upstream
// resolves the command names in the runtime's templates and scripts with the
// integration's separator, and BOS's skills are named as Claude's are
// (`speckit-<cmd>`), so a script that says "run /speckit-plan" names a skill
// that exists. Its integration files are not written (Q-D).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { speckitSource, SPECKIT_REPO, SPECKIT_MODULES } from "../../src/lib/specs/method/speckit/source";
import type { UpstreamFetch } from "../../src/lib/specs/method/upstream-fetch";

const FIX = join(__dirname, "..", "fixtures", "speckit-1.4.5");

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

/** The tag, from the fixture; anything else is a test that reached the network. */
function fixtureFetch(asked: string[]): UpstreamFetch {
  const refuse = (what: string) => async () => {
    throw new Error(`unexpected fetch: ${what}`);
  };
  return {
    npmLatest: refuse("npmLatest"),
    npmPackage: refuse("npmPackage"),
    githubLatestRelease: async (repo: string) => {
      asked.push(`latest ${repo}`);
      return "v1.4.5";
    },
    githubTag: async (repo: string, tag: string) => {
      asked.push(`tag ${repo} ${tag}`);
      return join(FIX, "tag");
    },
    githubReleaseAsset: refuse("githubReleaseAsset"),
    extract: refuse("extract"),
  } as unknown as UpstreamFetch;
}

let out: string;
test.beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "speckit-stage-"));
});
test.afterEach(() => rmSync(out, { recursive: true, force: true }));

test("check reports the latest release without its v", async () => {
  const asked: string[] = [];
  expect((await speckitSource.check({ fetch: fixtureFetch(asked) })).latest).toBe("1.4.5");
  expect(asked).toEqual([`latest ${SPECKIT_REPO}`]);
});

test("stage fetches the tag and lays out the runtime exactly as upstream's init does — minus its integration files", async () => {
  const asked: string[] = [];
  await speckitSource.stage({ fetch: fixtureFetch(asked), version: "1.4.5", outDir: out });
  expect(asked).toEqual([`tag ${SPECKIT_REPO} v1.4.5`]);

  const upstream = join(FIX, "claude-runtime");
  // Q-D: no integration is recorded — BOS's agent reads the skills from the pack.
  const expected = files(upstream);
  expect(files(join(out, "runtime"))).toEqual(expected);
  for (const f of expected) {
    if (f === "init-options.json" || f === "workflows/workflow-registry.json") continue;
    expect(readFileSync(join(out, "runtime", f), "utf8"), f).toBe(readFileSync(join(upstream, f), "utf8"));
  }
  const options = JSON.parse(readFileSync(join(out, "runtime", "init-options.json"), "utf8"));
  expect(options).toEqual({ allow_symlinks: false, feature_numbering: "sequential", here: true, script: "sh", speckit_version: "1.4.5" });
  const registry = JSON.parse(readFileSync(join(out, "runtime", "workflows", "workflow-registry.json"), "utf8"));
  expect(registry.workflows.speckit).toMatchObject({ name: "Full SDD Cycle", version: "1.0.2", source: "bundled" });
});

test("stage renders every core command and every bundled extension's commands as skills", async () => {
  await speckitSource.stage({ fetch: fixtureFetch([]), version: "1.4.5", outDir: out });
  const skills = readdirSync(join(out, "skills")).sort();
  const expected = [...readdirSync(join(FIX, "claude-skills")), ...readdirSync(join(FIX, "with-extensions", "skills"))].sort();
  expect(skills).toEqual(expected);
  expect(statSync(join(out, "skills", "speckit-plan", "SKILL.md")).isFile()).toBe(true);
});

test("stage keeps each bundled extension whole, and maps every module to the skills it brings", async () => {
  await speckitSource.stage({ fetch: fixtureFetch([]), version: "1.4.5", outDir: out });
  for (const id of SPECKIT_MODULES) {
    expect(files(join(out, "extensions", id)), id).toEqual(files(join(FIX, "tag", "extensions", id)));
  }
  const up = JSON.parse(readFileSync(join(out, "upstream.json"), "utf8"));
  expect(up.version).toBe("1.4.5");
  expect(up.modules.core.skills).toContain("speckit-specify");
  expect(up.modules.bug.skills.sort()).toEqual(["speckit-bug-assess", "speckit-bug-fix", "speckit-bug-test"]);
  expect(Object.keys(up.modules).sort()).toEqual(["core", ...SPECKIT_MODULES].sort());
  expect(readFileSync(join(out, "LICENSE"), "utf8")).toMatch(/MIT License/);
});

test("staging the same tag twice gives the same bytes: a release reports no change it does not have", async () => {
  // The workflow registry was stamped with the staging time, so every stage of
  // v1.4.5 reported a changed runtime file — noise in the one report the user
  // reads as a trust decision.
  const again = mkdtempSync(join(tmpdir(), "speckit-stage-again-"));
  try {
    await speckitSource.stage({ fetch: fixtureFetch([]), version: "1.4.5", outDir: out });
    await new Promise((r) => setTimeout(r, 5));
    await speckitSource.stage({ fetch: fixtureFetch([]), version: "1.4.5", outDir: again });
    for (const f of files(out)) expect(readFileSync(join(again, f), "utf8"), f).toBe(readFileSync(join(out, f), "utf8"));
  } finally {
    rmSync(again, { recursive: true, force: true });
  }
});
