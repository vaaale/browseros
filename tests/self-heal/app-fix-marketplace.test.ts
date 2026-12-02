// Self-heal can fix one of the user's apps — in the marketplace the app lives in
// (071, US5, FR-041, SC-004).
//
//   npm run test:unit -- tests/self-heal/app-fix-marketplace.test.ts
//
// It could not, for two reasons, before marketplaces were plural:
//   1. the app-fix brief said "there is no feature branch and no Supervisor
//      preview", but `app_build` refuses without an active branch, and only
//      class-e (core) cases had one pre-bound — a headless run cannot ask;
//   2. the pipeline runs headless (runSubAgent), and `headlessGate` drops every
//      FRONTEND tool — `app_build` and `app_list` were frontend tools.
// With several marketplaces, the branch must also name the right one: the
// app's, derived from where it lives — self-heal never asks.
//
// Driven through resolveDiagnosedCase, with the spine's agent seams stubbed.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, symlinkSync } from "fs";
import { join } from "path";
import * as intake from "../../src/lib/self-heal/intake";
import { buildAutonomousBrief } from "../../src/lib/self-heal/brief";
import { createCase, getCase, updateCase } from "../../src/lib/self-heal/store";
import { computeFailureSignature } from "../../src/lib/self-heal/signature";
import { SELF_HEAL_DEFAULTS } from "../../src/lib/self-heal/types";
import { getBranchScope } from "../../src/lib/specs/branch-scope";
import { getConversationActiveFeatureBranch } from "../../src/lib/agent/conversations-server";
import { assistantTools } from "../../src/lib/assistant/registry";
import { useSelfHealTestRoot } from "./_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import type { TriggerContext } from "../../src/lib/self-heal/types";

const HARD: TriggerContext = { trigger: "hard-error", toolName: "t", errorMessage: "e" };
const ALL_ON = { enabled: true, "triggers.explicit": true, "triggers.hardError": true, "triggers.logEvents": true };

test.afterEach(() => intake._setSpineAgentHooksForTests(null));

test("an owned app's fix runs on a branch scoped to the app AND its marketplace, pre-bound before the agent runs", async () => {
  const root = useSelfHealTestRoot("self-heal-app-marketplace");
  try {
    root.writeConfig(ALL_ON);
    const { team } = buildUserMarketplaces(root.dir);
    mkdirSync(join(root.dir, "system"), { recursive: true });
    symlinkSync(join(team, "items", "notes"), join(root.dir, "system", "notes"));

    const launched: Array<{ featureBranch?: string; conversationId: string; brief: string }> = [];
    intake._setSpineAgentHooksForTests({
      agentAvailable: async () => true,
      runPipeline: async (input) => {
        launched.push({ featureBranch: input.featureBranch, conversationId: input.conversationId, brief: input.brief });
        return new Promise(() => {});
      },
    });

    const record = await createCase({ trigger: "hard-error", title: "t", signature: computeFailureSignature(HARD), context: HARD });
    await updateCase(record.id, { status: "diagnosed", scopeClass: "d-bis", ownership: "user-app", proposedSurface: "notes: app/index.html" });
    const outcome = await intake.resolveDiagnosedCase(record.id);
    expect(outcome.action).toBe("escalated");

    const after = await getCase(record.id);
    expect(after).toMatchObject({ appId: "notes", marketplaceId: "team-apps" });
    const branch = launched[0]?.featureBranch;
    expect(branch, "a branch is pre-bound — the run cannot ask for one").toBeTruthy();
    expect(await getBranchScope(branch!)).toEqual({ kind: "marketplace-item", itemId: "notes", marketplaceId: "team-apps" });
    expect(await getConversationActiveFeatureBranch(launched[0].conversationId)).toBe(branch);

    // The brief points at the app where it really lives, on that branch.
    expect(launched[0].brief).toContain("user-marketplaces/team-apps/items/notes");
    expect(launched[0].brief).toContain(branch!);
    expect(launched[0].brief).not.toMatch(/there is no feature branch/);
  } finally {
    await root.cleanup();
  }
});

test("the tools an app fix needs reach a headless run: app_build and app_list are server tools", () => {
  const tools = assistantTools();
  expect(tools.app_build?.execution).toBe("server");
  expect(tools.app_list?.execution).toBe("server");
});

test("the brief for an app case never says there is no branch", async () => {
  const root = useSelfHealTestRoot("self-heal-app-brief");
  try {
    const record = await createCase({ trigger: "hard-error", title: "t", signature: computeFailureSignature(HARD), context: HARD });
    await updateCase(record.id, { status: "diagnosed", scopeClass: "d-bis", ownership: "user-app", appId: "notes" });
    const brief = buildAutonomousBrief({ record: (await getCase(record.id))!, cfg: SELF_HEAL_DEFAULTS, reportBody: "", featureBranch: "bos/self-heal-0001" });
    expect(brief).not.toMatch(/there is no feature branch/);
    expect(brief).toContain("bos/self-heal-0001");
  } finally {
    await root.cleanup();
  }
});

// ── After the run: completing and settling an app fix ───────────────────────
//
// Giving d-bis a branch (above) reached two later steps written for "an app fix
// has no branch":
//   - completeFix verifies `previewStateFor(branch)` is "ready". An app fix is
//     delivered by app_build into the branch's coupled marketplace; nothing
//     builds a BOS preview for it, so its preview stays "not-built" — and every
//     app fix was failed at the finish line. The boot reconcile likewise left a
//     d-bis case with a "not-built" preview holding the single slot forever.
//   - the FR-038 backstop settles a preview-ready case by whether `fixCommit` is
//     an ancestor of base — read in BOS's OWN repository. An app fix's commit
//     lives in its MARKETPLACE's repository; BOS's ref for the branch never
//     moves, so a merge there was unprovable and a promoted fix read as
//     discarded.
// And when the Supervisor does not answer, "I could not ask" was read as "not
// under a Supervisor" — so a class-e fix was reported ready, unverified.

import { createServer, type Server } from "node:http";
import { execFileSync } from "child_process";
import { writeFileSync } from "fs";
import { selfHealBranchFor } from "../../src/lib/self-heal/types";

const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A Supervisor on loopback answering `/__supervisor/<sub>` with `answers[sub]`;
 *  `answers` null → a port nothing listens on (the Supervisor is down). */
async function withSupervisor(answers: Record<string, unknown> | null, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.BOS_SUPERVISOR_URL;
  const server: Server = createServer((req, res) => {
    const sub = (req.url ?? "").split("/__supervisor/")[1]?.split("?")[0] ?? "";
    const body = answers?.[sub];
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (!answers) await new Promise<void>((resolve) => server.close(() => resolve()));
  process.env.BOS_SUPERVISOR_URL = `http://127.0.0.1:${port}`;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
    if (answers) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A d-bis case in the pipeline on its branch, the fix committed on that branch
 *  in team-apps (where the Supervisor's coupling puts it). */
async function appFixInPipeline(rootDir: string) {
  const { team } = buildUserMarketplaces(rootDir);
  const record = await createCase({ trigger: "hard-error", title: "t", signature: computeFailureSignature(HARD), context: HARD });
  const branch = selfHealBranchFor(record.id);
  g(team, "checkout", "-q", "-b", branch);
  writeFileSync(join(team, "items", "notes", "app", "index.html"), "<p>fixed</p>");
  g(team, "commit", "-q", "-am", "fix notes");
  const fixSha = g(team, "rev-parse", "HEAD");
  g(team, "checkout", "-q", "-");
  await updateCase(record.id, { status: "bs-pipeline", scopeClass: "d-bis", ownership: "user-app", appId: "notes", marketplaceId: "team-apps", activeFeatureBranch: branch });
  return { id: record.id, branch, team, fixSha };
}

test("an app fix completes on its branch although no BOS preview was built for it, and its fix commit is the MARKETPLACE's", async () => {
  const root = useSelfHealTestRoot("self-heal-app-complete");
  try {
    const { id, branch, fixSha } = await appFixInPipeline(root.dir);
    await withSupervisor({ state: { previews: [{ branch, state: "not-built" }] } }, async () => {
      const done = await intake.completeFix({ caseId: id, appId: "notes", summary: "fixed the notes app" });
      expect(done.ok, JSON.stringify(done)).toBe(true);
    });
    expect(await getCase(id)).toMatchObject({ status: "preview-ready", fixCommit: fixSha });
  } finally {
    await root.cleanup();
  }
});

for (const promoted of [true, false]) {
  test(`the boot backstop settles a gone app-fix branch by its marketplace's history: ${promoted ? "merged → resolved" : "unmerged → dismissed"}`, async () => {
    const root = useSelfHealTestRoot(`self-heal-app-backstop-${promoted}`);
    try {
      const { id, branch, team, fixSha } = await appFixInPipeline(root.dir);
      await updateCase(id, { status: "preview-ready", fixCommit: fixSha });
      if (promoted) g(team, "merge", "-q", "--no-ff", "-m", "promote", branch);
      g(team, "branch", "-q", "-D", branch);
      intake._setBranchFactsForTests({ listBranches: async () => ["main"] });
      try {
        const summary = await intake.reconcileInFlightCases();
        expect(summary.settled).toContain(id);
      } finally {
        intake._setBranchFactsForTests(null);
      }
      expect((await getCase(id))?.status).toBe(promoted ? "resolved" : "dismissed");
    } finally {
      await root.cleanup();
    }
  });
}

test("on boot, an app fix whose run died is failed and frees the slot — its branch's unbuilt preview is not 'still building'", async () => {
  const root = useSelfHealTestRoot("self-heal-app-reconcile");
  try {
    const { id, branch } = await appFixInPipeline(root.dir);
    const { claimInFlightSlot, readIndex } = await import("../../src/lib/self-heal/store");
    expect(await claimInFlightSlot(id)).toBe(true);
    await withSupervisor({ state: { previews: [{ branch, state: "not-built" }] }, branches: { ok: true, branches: ["main", branch], base: "main" } }, async () => {
      const summary = await intake.reconcileInFlightCases();
      expect(summary.failed).toContain(id);
    });
    expect((await getCase(id))?.error).toContain("did not survive a restart");
    expect((await readIndex()).inFlightSlowPathCaseId).not.toBe(id);
  } finally {
    await root.cleanup();
  }
});

test("a Supervisor that does not answer is not 'no Supervisor': a core fix is never reported ready unverified", async () => {
  const root = useSelfHealTestRoot("self-heal-supervisor-down");
  try {
    const record = await createCase({ trigger: "hard-error", title: "t", signature: computeFailureSignature(HARD), context: HARD });
    const branch = selfHealBranchFor(record.id);
    await updateCase(record.id, { status: "bs-pipeline", scopeClass: "e", activeFeatureBranch: branch });
    await withSupervisor(null, async () => {
      await expect(intake.completeFix({ caseId: record.id, branch, summary: "s" })).rejects.toThrow(/Supervisor/);
    });
    expect((await getCase(record.id))?.status).toBe("bs-pipeline");
  } finally {
    await root.cleanup();
  }
});

test("an escalation that fails after taking the slot fails the case, says why, and gives the slot back", async () => {
  const root = useSelfHealTestRoot("self-heal-escalation-fails");
  try {
    root.writeConfig(ALL_ON);
    intake._setSpineAgentHooksForTests({ agentAvailable: async () => true, runPipeline: async () => new Promise(() => {}) });
    const record = await createCase({ trigger: "hard-error", title: "t", signature: computeFailureSignature(HARD), context: HARD });
    await updateCase(record.id, { status: "diagnosed", scopeClass: "e", reportPath: "/Documents/Self-Heal/missing-report.md" });
    const outcome = await intake.escalateCase(record.id);
    expect(outcome.action).toBe("skipped");
    const after = await getCase(record.id);
    expect(after?.status).toBe("failed");
    expect(after?.error).toContain("missing-report.md");
    const { readIndex } = await import("../../src/lib/self-heal/store");
    expect((await readIndex()).inFlightSlowPathCaseId).toBeNull();
  } finally {
    await root.cleanup();
  }
});
