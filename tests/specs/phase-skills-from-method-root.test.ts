// Build Studio still finds a phase's skills once they live only in the
// method's own root (073 US6, FR-013).
//
//   npm run test:unit -- tests/specs/phase-skills-from-method-root.test.ts
//
// `phase-skill.ts` read `data/skills/<id>` — "the copy the agent loads". Since
// 073 the agent loads a method's skills from the method's root, so the canvas
// inspector reading only the library would report every BMAD phase skill as
// missing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { readPhaseSkills } from "../../src/lib/specs/method/phase-skill";

test("a phase's skill is read from its method's root", async () => {
  const env = useTestDataDir("phase-skills-root");
  try {
    __resetMethodsForTest();
    __resetPackAgentRootsForTest();
    const pack = writeMethodPack(env.dir, { packId: "fx", skills: ["fx-step"], phaseSkills: ["fx-step", "nowhere"] });
    installPack(env.dir, "fx");
    await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
    const skills = await readPhaseSkills("fx", "specify");
    expect(skills.find((s) => s.id === "fx-step")?.missing).toBe(false);
    expect(skills.find((s) => s.id === "fx-step")?.body).toContain("Fixture skill fx-step");
    expect(skills.find((s) => s.id === "nowhere")?.missing).toBe(true);
  } finally {
    __resetPackAgentRootsForTest();
    await env.cleanup();
  }
});
