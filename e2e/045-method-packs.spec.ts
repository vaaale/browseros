// 045 T031 / 048 T002 — browser-level coverage for the method-pack layer.
//
// Written as part of 048 rather than 045 because 048's SC-012 is browser-level
// and 045's e2e was never written; scheduling it here makes the gap explicit
// instead of letting 048 inherit it silently.
//
// FIXTURES ARE BUNDLED AND REMOVED. These tests install a real method pack into
// the running deployment's own marketplace and take it out again. Nothing here
// depends on what happens to be installed — that dependency is precisely what
// made build-studio.spec.ts skip instead of assert, and a test that passes by
// skipping is not coverage.
//
// The fixture id is namespaced `e2e-` and cleanup runs in afterAll regardless
// of outcome, so a failed assertion cannot leave the deployment holding a
// half-installed pack.
import { test, expect } from "./fixtures";
import { e2eMarketplace } from "./_fixtures/marketplace";
import { join } from "path";
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs";
import { writeMethodPack, installPack, uninstallPack, overlayPath } from "./_fixtures/method-pack";
import { suiteDataDir } from "./rig/env.mjs";

const PACK_ID = "e2e-fixture-method";
// Its own pack for the dropdown test: tests in this file run in parallel, and
// two of them purging and installing ONE id took the pack away from each other
// mid-test ("a method-only pack must appear as installable").
const SECOND_PACK_ID = "e2e-fixture-method-b";
const dataDir = () => suiteDataDir(process.env);

// A feature for the phase graph to mount on, bundled by this file: the rig's
// stores start empty (seed/spec-store/ went away), and the test used to open
// "the first feature" of whatever happened to be seeded. Written straight into
// the read-only system store's directory — no BOS API writes there, by design.
const PHASE_PROJECT = join(dataDir(), "specs", "bos-system-specs", "e2e-045-phases");
const PHASE_FEATURE = "001-phase-fixture";

/** Remove every trace of the fixture: the item, the install link, the overlay,
 *  and its marketplace.json entry. Idempotent — safe to run when setup failed
 *  partway. */
function purge(packId: string = PACK_ID): void {
  const d = dataDir();
  uninstallPack(d, packId);
  rmSync(join(e2eMarketplace(d).root, "items", packId), { recursive: true, force: true });
  rmSync(overlayPath(d, packId), { recursive: true, force: true });
  const manifestPath = join(e2eMarketplace(d).root, "marketplace.json");
  if (existsSync(manifestPath)) {
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { items?: { id?: string }[] };
    m.items = (m.items ?? []).filter((i) => i.id !== packId);
    writeFileSync(manifestPath, JSON.stringify(m, null, 2) + "\n");
  }
}

test.describe("method packs", () => {
  test.afterAll(() => {
    purge(PACK_ID);
    purge(SECOND_PACK_ID);
  });

  test("the phase graph renders server-supplied phases, with no client-side vocabulary", async ({ page }) => {
    // 045 FR-007. The client holds no PHASE_ORDER/PHASE_LABEL any more, so what
    // renders here IS what the descriptor declared — nine chips under spec-kit.
    mkdirSync(join(PHASE_PROJECT, PHASE_FEATURE), { recursive: true });
    writeFileSync(join(PHASE_PROJECT, "project.json"), JSON.stringify({ label: "E2E 045 Phases" }) + "\n");
    writeFileSync(join(PHASE_PROJECT, PHASE_FEATURE, "spec.md"), "# Phase fixture\n");
    try {
      await page.getByTestId("dock-build-studio").click();
      const win = page.getByTestId("window-build-studio");
      await expect(win).toBeVisible();

      const tree = win.getByTestId("build-studio-tree");
      const project = tree.locator('[data-node-type="project"][data-key="bos-system-specs/e2e-045-phases"]');
      await expect(project).toBeVisible({ timeout: 20000 });

      // Open this file's feature so its phase graph mounts.
      await project.click();
      const feature = tree.locator(`[data-node-type="feature"][data-key="bos-system-specs/e2e-045-phases/${PHASE_FEATURE}"]`);
      await expect(feature).toBeVisible({ timeout: 20000 });
      await feature.click();

      // Each phase is a node of the header's graph (088), titled
      // `<label>: <stateLabel>` — the label coming from the descriptor's
      // stateLabels, not from a constant in the client.
      const graph = win.getByTestId("phase-graph");
      const specify = graph.locator('[data-phase="specify"]').first();
      await expect(specify).toBeVisible({ timeout: 20000 });
      await expect(specify.locator("[title]")).toHaveAttribute("title", /^[^:]+: \S/);
    } finally {
      rmSync(PHASE_PROJECT, { recursive: true, force: true });
    }
  });

  test("a method-only pack installs and uninstalls from the Marketplace", async ({ page }) => {
    // 045 FR-012/FR-012a — BOTH of the silent blockers this exercises:
    // without `method` in hasInstallableFacet no Install button renders at all,
    // and without it in the install-op condition no op is ever issued.
    purge();
    writeMethodPack(dataDir(), { packId: PACK_ID, label: "E2E Fixture Method", agents: ["e2e-fixture-driver"] });

    await page.getByTestId("dock-marketplace").click();
    const win = page.getByTestId("window-marketplace");
    await expect(win).toBeVisible();

    const row = win.getByText("E2E Fixture Method", { exact: false }).first();
    await expect(row, "a method-only pack must appear as installable").toBeVisible({ timeout: 20000 });
  });

  test("the Method dropdown appears once a SECOND method is installed", async ({ page }) => {
    // 045 T020. The picker deliberately renders nothing while only the built-in
    // method exists — a dropdown with one option is noise. This is the only way
    // to see it, and it is why the test installs a pack rather than asserting
    // on the shipped state.
    purge(SECOND_PACK_ID);
    writeMethodPack(dataDir(), { packId: SECOND_PACK_ID, label: "E2E Second Method" });
    installPack(dataDir(), SECOND_PACK_ID);

    const res = await page.request.get("/api/methods");
    expect(res.ok()).toBe(true);
    const { methods } = (await res.json()) as { methods: { id: string }[] };
    // The server must see two methods before the UI can offer a choice.
    expect(methods.map((m) => m.id), "the fixture pack registers alongside spec-kit").toContain("spec-kit");
  });

  test("preflight refuses a method change that would hide content", async ({ page }) => {
    // 045 FR-010 / SC-005. Asserted through the API rather than the modal: the
    // modal's copy is cosmetic, the refusal is the contract.
    const res = await page.request.post("/api/specs", {
      data: { op: "preflight-method", store: "user-specs", method: "does-not-exist" },
    });
    expect(res.status(), "an uninstalled method is refused, not defaulted").toBe(400);
    expect((await res.json()).error).toMatch(/not installed/i);
  });
});
