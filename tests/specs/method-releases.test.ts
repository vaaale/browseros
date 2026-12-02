// A method pack updates its upstream from inside BOS (074 US1, US2, US4;
// FR-001 – FR-007; SC-001).
//
//   npm run test:unit -- tests/specs/method-releases.test.ts
//
// Before 074 the BMAD pack's upstream content was vendored INTO the pack by a
// developer script (`tools/import-upstream.mjs`: `npm pack`, copy, commit,
// sync) — nothing in BOS could update it, and every update rewrote the pack.
// Now a release is staged into BOS's own data, validated, activated with one
// pointer write and rolled back the same way; the pack directory is never
// written. Driven against the real fixture pack install and a source
// registered the way an item's plugin registers one.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { methodSkill } from "../../src/lib/agent/skills/method-skills";
import { registerMethodSource, unregisterMethodSource, type MethodSource } from "../../src/lib/specs/method/sources";
import { activateRelease, checkRelease, discardStagedRelease, releaseStatus, rollbackRelease, stageRelease } from "../../src/lib/specs/method/releases";
import { GET as getReleases, POST as postReleases } from "../../src/app/api/methods/releases/route";

let env: ReturnType<typeof useTestDataDir>;
let itemPath = "";

/** A source that "fetches" by writing what the test says a version contains. */
function fakeSource(contents: Record<string, Record<string, string>>, latest: string): MethodSource {
  return {
    check: async () => ({ latest }),
    stage: async ({ version, outDir }) => {
      const skills = contents[version];
      if (!skills) throw new Error(`no such version ${version}`);
      for (const [id, body] of Object.entries(skills)) {
        mkdirSync(join(outDir, "skills", id), { recursive: true });
        writeFileSync(join(outDir, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: ${id}\n---\n${body}\n`);
      }
      mkdirSync(join(outDir, "runtime", "scripts"), { recursive: true });
      writeFileSync(join(outDir, "runtime", "scripts", "tool.py"), `print("${version}")\n`);
      writeFileSync(join(outDir, "upstream.json"), JSON.stringify({ version }));
      return { notes: [`fake ${version}`] };
    },
  };
}

function hashTree(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(p).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

test.beforeEach(async () => {
  env = useTestDataDir("method-releases");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  const pack = writeMethodPack(env.dir, { packId: "fx", skills: ["fx-driver", "fx-step"], driverSkill: "fx-driver", phaseSkills: ["fx-step"] });
  itemPath = pack.itemPath;
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath, facets: { plugin: false }, origin: "local" });
  registerMethodSource(
    "fx",
    fakeSource(
      {
        "2.0.0": { "fx-step": "Step v2.", "fx-new": "New in v2." },
        "3.0.0": { "fx-step": "Step v3." },
        broken: {},
      },
      "2.0.0",
    ),
  );
});
test.afterEach(async () => {
  unregisterMethodSource("fx");
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

test("check asks the pack's source; a pack with none says so", async () => {
  expect((await checkRelease("fx")).latest).toBe("2.0.0");
  unregisterMethodSource("fx");
  await expect(checkRelease("fx")).rejects.toThrow(/does not update from upstream/);
});

test("stage → activate: the method reads the release first, the pack's own skills still resolve, the pack is never written", async () => {
  const before = hashTree(itemPath);
  const report = await stageRelease("fx", "2.0.0");
  expect(report.valid, report.problems.join("; ")).toBe(true);
  expect(report.skills.added).toEqual(["fx-new"]);
  expect((await methodSkill("fx", "fx-step"))?.skill.content, "staging changes nothing yet").toContain("Fixture skill fx-step");

  await activateRelease("fx", "2.0.0");
  expect((await methodSkill("fx", "fx-step"))?.skill.content).toContain("Step v2.");
  expect((await methodSkill("fx", "fx-new"))?.skill.content).toContain("New in v2.");
  expect((await methodSkill("fx", "fx-driver"))?.skill.content, "a pack-only (adapter) skill still resolves").toContain("Fixture skill fx-driver");
  expect((await releaseStatus("fx")).active).toBe("2.0.0");
  expect(hashTree(itemPath), "the pack directory is untouched").toBe(before);
});

test("rollback returns to the previous release", async () => {
  await stageRelease("fx", "2.0.0");
  await activateRelease("fx", "2.0.0");
  await stageRelease("fx", "3.0.0");
  await activateRelease("fx", "3.0.0");
  expect((await methodSkill("fx", "fx-step"))?.skill.content).toContain("Step v3.");
  await rollbackRelease("fx");
  expect((await releaseStatus("fx")).active).toBe("2.0.0");
  expect((await methodSkill("fx", "fx-step"))?.skill.content).toContain("Step v2.");
});

test("a release that does not validate is refused, naming why, and nothing changes", async () => {
  const report = await stageRelease("fx", "broken");
  expect(report.valid).toBe(false);
  expect(report.problems.join(" ")).toMatch(/no skills/i);
  await expect(activateRelease("fx", "broken")).rejects.toThrow(/no skills/i);
  expect((await releaseStatus("fx")).active).toBeUndefined();
  await discardStagedRelease("fx");
  expect((await releaseStatus("fx")).staged).toBeUndefined();
});

test("the releases route is a thin delegate over the same functions", async () => {
  const stage = await postReleases(new NextRequest("http://bos.test/api/methods/releases", { method: "POST", body: JSON.stringify({ pack: "fx", op: "stage", version: "2.0.0" }) }));
  expect(stage.status).toBe(200);
  const act = await postReleases(new NextRequest("http://bos.test/api/methods/releases", { method: "POST", body: JSON.stringify({ pack: "fx", op: "activate", version: "2.0.0" }) }));
  expect(act.status).toBe(200);
  const got = await getReleases(new NextRequest("http://bos.test/api/methods/releases?pack=fx"));
  expect(((await got.json()) as { active?: string }).active).toBe("2.0.0");
  const bad = await postReleases(new NextRequest("http://bos.test/api/methods/releases", { method: "POST", body: JSON.stringify({ pack: "fx", op: "explode" }) }));
  expect(bad.status).toBe(400);
});

test("the report's removed skills are only those the user would lose: never the pack's own", async () => {
  // A release replaces the pack's UPSTREAM content; the pack's own skills
  // (fx-driver here, spec-kit's speckit-bos) still resolve after activation —
  // content roots are the release, then the pack. Staging spec-kit v1.4.5 for
  // real reported "removed: speckit-bos", a skill nothing removes.
  const first = await stageRelease("fx", "2.0.0");
  expect(first.skills.removed, "nothing is lost: fx-driver stays the pack's").toEqual([]);
  await activateRelease("fx", "2.0.0");
  const next = await stageRelease("fx", "3.0.0");
  expect(next.skills.removed, "a skill only the active release had").toEqual(["fx-new"]);
});

// ── S4: the review shows what the user trusts ──────────────────────────────
// The report hashed only `runtime/`: a release that rewrote a skill's
// instructions — what agents follow — showed "None added or removed". What was
// fetched (an npm integrity, a tag's commit, an asset's hash) was recorded
// nowhere. And a staged release could hold a symbolic link, which skill reads,
// the templates mount and run_command's staging follow out of the release.

test("the report lists every skill FILE that changed against the active release, by content hash, and digests both trees", async () => {
  const first = await stageRelease("fx", "2.0.0");
  // Against the pack (nothing active yet): fx-step's text differs, fx-new is new.
  expect(first.skillFiles).toEqual({ changed: ["fx-step/SKILL.md"], added: ["fx-new/SKILL.md"], removed: [] });
  expect(first.digest.skills).toMatch(/^[0-9a-f]{64}$/);
  expect(first.digest.runtime).toMatch(/^[0-9a-f]{64}$/);
  await activateRelease("fx", "2.0.0");

  const next = await stageRelease("fx", "3.0.0");
  expect(next.skillFiles).toEqual({ changed: ["fx-step/SKILL.md"], added: [], removed: ["fx-new/SKILL.md"] });
  expect(next.digest.skills).not.toBe(first.digest.skills);
});

test("a staged release holding a symbolic link does not validate, naming it", async () => {
  registerMethodSource("fx", {
    check: async () => ({ latest: "linked" }),
    stage: async ({ outDir }) => {
      mkdirSync(join(outDir, "skills", "fx-step"), { recursive: true });
      writeFileSync(join(outDir, "skills", "fx-step", "SKILL.md"), "---\nname: fx-step\ndescription: s\n---\nS.\n");
      symlinkSync("/etc/passwd", join(outDir, "skills", "fx-step", "reference.md"));
      return {};
    },
  });
  const report = await stageRelease("fx", "linked");
  expect(report.valid).toBe(false);
  expect(report.problems.join(" ")).toMatch(/skills\/fx-step\/reference\.md.*link/);
  await expect(activateRelease("fx", "linked")).rejects.toThrow(/link/);
});

test("a release staged before BOS recorded what it fetched is not activated: it is staged again", async () => {
  await stageRelease("fx", "2.0.0");
  const file = join(env.dir, "method-releases", "fx", "staged.json");
  const staged = JSON.parse(readFileSync(file, "utf8"));
  delete staged.report.upstream;
  writeFileSync(file, JSON.stringify(staged));
  await expect(activateRelease("fx", "2.0.0")).rejects.toThrow(/stage it again/);
});

test("what the source fetched — here an asset's sha256 — is in the report and stays with the activated release", async () => {
  const assetBody = Buffer.from("binary");
  const server: Server = createServer((req, res) => {
    if (req.url === "/download/org/fx/releases/download/v4.0.0/fx-cli") return res.end(assetBody);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  const saved = { api: process.env.BOS_GITHUB_API, dl: process.env.BOS_GITHUB_DOWNLOAD };
  process.env.BOS_GITHUB_API = `${base}/api`;
  process.env.BOS_GITHUB_DOWNLOAD = `${base}/download`;
  try {
    registerMethodSource("fx", {
      check: async () => ({ latest: "4.0.0" }),
      stage: async ({ fetch, outDir }) => {
        await fetch.githubReleaseAsset("https://github.com/org/fx", "v4.0.0", "fx-cli");
        mkdirSync(join(outDir, "skills", "fx-step"), { recursive: true });
        writeFileSync(join(outDir, "skills", "fx-step", "SKILL.md"), "---\nname: fx-step\ndescription: s\n---\nS4.\n");
        return {};
      },
    });
    const report = await stageRelease("fx", "4.0.0");
    const asset = { kind: "github-asset", repo: "org/fx", tag: "v4.0.0", name: "fx-cli", sha256: createHash("sha256").update(assetBody).digest("hex") };
    expect(report.upstream).toEqual([asset]);
    await activateRelease("fx", "4.0.0");
    const kept = JSON.parse(readFileSync(join(env.dir, "method-releases", "fx", "4.0.0", ".bos-release.json"), "utf8"));
    expect(kept).toMatchObject({ version: "4.0.0", upstream: [asset], digest: report.digest });
  } finally {
    process.env.BOS_GITHUB_API = saved.api;
    process.env.BOS_GITHUB_DOWNLOAD = saved.dl;
    if (saved.api === undefined) delete process.env.BOS_GITHUB_API;
    if (saved.dl === undefined) delete process.env.BOS_GITHUB_DOWNLOAD;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ── Activating is the USER's trust decision, not the agent's ───────────────
// `methods_update` ran every release op, `activate` included: an agent could
// stage a release and make it the method's content — new skills its peers
// follow, new scripts they run — in one breath, with the review shown to no
// one. Decided (2026-11-30): the tool checks and stages and reports; activate,
// rollback and discard are refused from it, naming the Updates panel. The
// route (`/api/methods/releases`), which only the user's own page reaches
// (same-origin guard), keeps every op. Driven through the registered tool.

test("methods_update stages and reports, but refuses activate, rollback and discard — the user does those in Updates", async () => {
  const { assistantTools } = await import("../../src/lib/assistant/registry");
  const tool = assistantTools().methods_update;
  const ctx = { signal: new AbortController().signal, conversationId: "c-rel", agentId: "build-studio", runId: "r-rel", onEvent: () => undefined } as never;
  const text = (out: unknown) => (typeof out === "string" ? out : (out as { text: string }).text);

  const staged = JSON.parse(text(await tool.execute!({ pack: "fx", op: "stage", version: "2.0.0" }, ctx)));
  expect(staged).toMatchObject({ version: "2.0.0", valid: true });

  for (const op of ["activate", "rollback", "discard"]) {
    const out = text(await tool.execute!({ pack: "fx", op, version: "2.0.0" }, ctx));
    expect(out, op).toMatch(/^Error: methods_update: .*Build Studio → Workflows → .* → Updates/);
  }
  const status = await releaseStatus("fx");
  expect(status.active, "nothing was activated").toBeUndefined();
  expect(status.staged?.version, "nothing was discarded").toBe("2.0.0");
});
