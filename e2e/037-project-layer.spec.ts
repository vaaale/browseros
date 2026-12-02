import path from "path";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect, type Page, type Locator } from "./fixtures";
import { suiteDataDir } from "./rig/env.mjs";

// End-to-end coverage for the store-level (not per-Project) git workflow in
// Build Studio: user-specs becomes editable once a real `bos/*` feature
// branch is selected via this window's OWN embedded chat conversation (the
// same "Active feature branch" dropdown the assistant chat already has —
// no separate Build Studio picker, no per-Project Activate button). This
// replaced the earlier per-Project lightweight git-worktree flow
// (037-project-layer's `project-git.ts`, retired) once it became clear BOS
// should reuse the pre-existing bos/* branch mechanism instead of inventing
// a new one.
//
// Selecting an EXISTING branch from that dropdown only writes to the
// conversation's own state file (`setConversationActiveFeatureBranch`) — it
// never touches git. Choosing "New feature branch..." would instead perform
// a REAL `git checkout -b` on the live BOS source repo this dev server runs
// from (src/lib/system/git.ts's `createFeatureBranch`, standalone-dev-mode
// only) — never trigger that from a test. Instead, `GET
// /api/assistant/feature-branches` (which populates the dropdown's options)
// is stubbed to offer one fake branch name, so this test only ever selects
// an already-"existing" one.

// The read-only system store's fixture, bundled by this file (AGENTS.md §3:
// never depend on seeded data — the rig's stores start empty since
// seed/spec-store/ went away). bos-system-specs is read-only through every BOS
// API by design, so the fixture is written straight into the store's
// directory, the way e2e/040 writes its item into the rig's data dir.
const SYSTEM_STORE = path.join(suiteDataDir(process.env), "specs", "bos-system-specs");
const SYSTEM_PROJECT = "e2e-037-system";
const SYSTEM_FEATURE = "001-read-only-fixture";

test.beforeAll(() => {
  const project = path.join(SYSTEM_STORE, SYSTEM_PROJECT);
  mkdirSync(path.join(project, SYSTEM_FEATURE), { recursive: true });
  writeFileSync(path.join(project, "project.json"), JSON.stringify({ label: "E2E 037 System" }) + "\n");
  writeFileSync(path.join(project, SYSTEM_FEATURE, "spec.md"), "# Read-only fixture\n");
});
// A user-specs Project that exists on BASE — the premise of the editing test:
// a feature written on the branch lands in a Project the store already has.
// No BOS API writes base (every user-specs write needs a feature branch), so
// it is a fixture file too. Written on the branch, the feature is that
// Project's draft (`…@<branch>` in the tree), editable because the branch is
// this window's own.
const USER_STORE = path.join(suiteDataDir(process.env), "specs", "user-specs");
const USER_PROJECT = "e2e-037-user";

test.beforeAll(() => {
  mkdirSync(path.join(USER_STORE, USER_PROJECT), { recursive: true });
  writeFileSync(path.join(USER_STORE, USER_PROJECT, "project.json"), JSON.stringify({ label: "E2E 037 User" }) + "\n");
});
test.afterAll(() => {
  rmSync(path.join(SYSTEM_STORE, SYSTEM_PROJECT), { recursive: true, force: true });
  rmSync(path.join(USER_STORE, USER_PROJECT), { recursive: true, force: true });
});

/** Open a tree row if it is closed — new rows may start either way. */
async function expand(row: Locator): Promise<void> {
  await row.scrollIntoViewIfNeeded();
  if ((await row.getAttribute("aria-expanded")) === "false") await row.click();
}

async function openBuildStudio(page: Page) {
  await page.getByTestId("dock-build-studio").click();
  const win = page.getByTestId("window-build-studio");
  await expect(win).toBeVisible();
  // The tree's initial /api/specs fetch can take a while on a dev server's
  // first (cold, un-compiled) hit — wait generously for real content rather
  // than the default 5s, instead of racing the "No specs yet" empty state.
  // Waits for a PROJECT ROW, not a file: every container now starts
  // collapsed at every depth, so a file several levels down (project ->
  // feature -> file) never renders without expanding first — a project's own
  // row, in contrast, always renders as soon as the tree loads.
  await expect(win.getByTestId("build-studio-tree").locator('[data-node-type="project"]').first()).toBeVisible({ timeout: 20000 });
  return win;
}

/** Stubs the dropdown's branch LIST only — never the branch-creation POST,
 *  which would perform a real git checkout on this dev server's own repo. */
async function stubFeatureBranchList(page: Page, branch: string): Promise<void> {
  await page.route("**/api/assistant/feature-branches", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ groups: [{ repoId: "bos-src", label: "BrowserOS", branches: [branch] }] }) });
  });
}

function userSpecsBadge(win: Locator): Locator {
  return win.getByTestId("user-specs-branch-badge");
}

function userProjectFile(win: Locator, name: string): Locator {
  return win.getByTestId("build-studio-tree").locator(`[data-node-type="file"][data-key^="user-specs/"]`, { hasText: name }).first();
}

async function rightClick(locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  await locator.click({ button: "right" });
}

test.describe("user-specs branch-coupled editing — Build Studio", () => {
  // In order, one at a time: these tests drive ONE persisted thing — the
  // Build Studio window's conversation branch — and two of them switching it
  // at once each saw the other's branch ("not on this branch").
  test.describe.configure({ mode: "default" });

  test("selecting a feature branch makes user-specs editable; edit -> history -> rename -> delete; deselecting makes it read-only again", async ({ page }) => {
    test.setTimeout(120_000);
    const branch = "bos/testfixture-e2e-user-work";
    await stubFeatureBranchList(page, branch);
    const win = await openBuildStudio(page);

    const badge = userSpecsBadge(win);
    await badge.scrollIntoViewIfNeeded();
    // Self-healing: a previous failed run of this same test (or a manual
    // check against this dev server) may have left this window's real,
    // persisted conversation state pointed at a stale branch — this
    // conversation's `activeFeatureBranch` isn't test-isolated data.
    const selector = win.getByLabel("Active feature branch");
    await expect(selector).toBeVisible({ timeout: 10000 });
    if ((await badge.textContent()) !== "no branch selected") {
      await selector.selectOption("");
      await expect(badge).toHaveText("no branch selected", { timeout: 10000 });
    }

    // --- Select the branch in this window's own embedded chat ---
    await selector.selectOption(branch);
    await expect(badge).toHaveText(branch, { timeout: 10000 });

    // --- Bundle a fixture on that branch, then refresh to pick it up ---
    const writeRes = await page.request.put("/api/specs", {
      data: { path: `user-specs/${USER_PROJECT}/e2e-037-project-layer-test/spec.md`, content: "# E2E fixture\n\nOriginal content.\n", branch },
    });
    expect(writeRes.ok()).toBeTruthy();
    await win.getByTitle("Refresh").click();

    // The Project, then the feature (a draft on this window's branch).
    const tree = win.getByTestId("build-studio-tree");
    await expand(tree.locator(`[data-node-type="project"][data-key="user-specs/${USER_PROJECT}"]`));
    await expand(tree.locator(`[data-node-type="feature"][data-key="user-specs/${USER_PROJECT}/e2e-037-project-layer-test@${branch}"]`));

    // --- Open the fixture file, edit and save ---
    const specFile = userProjectFile(win, "spec.md");
    await specFile.scrollIntoViewIfNeeded();
    await specFile.click();
    await win.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = win.getByTestId("build-studio-editor");
    await expect(editor).toBeVisible();
    const original = await editor.inputValue();
    await editor.fill(original + "\n\ne2e appended line.\n");
    await win.getByRole("button", { name: "Save", exact: true }).click();
    await expect(win.getByText("e2e appended line.")).toBeVisible({ timeout: 10000 });

    // --- View history: at least the edit above shows up ---
    await rightClick(specFile);
    await page.getByRole("button", { name: "View history", exact: true }).click();
    await expect(page.getByText(/^History —/)).toBeVisible();
    await expect(page.getByText(/spec: (write|edit) .*spec\.md/).first()).toBeVisible({ timeout: 10000 });
    await page.getByTestId("history-dialog-close").click();

    // --- Deselect the branch: this SAME file is not written without one.
    // Rename asks for a feature branch at the point of the action (Build
    // Studio's withFeatureBranch: "asking for a branch rather than refusing
    // for want of one") — it renames nothing until the user names the work.
    // View history stays available either way. ---
    await selector.selectOption("");
    await expect(badge).toHaveText("no branch selected", { timeout: 10000 });
    await rightClick(specFile);
    await expect(page.getByRole("button", { name: "View history", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(page.getByText("Name this piece of work")).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText("Name this piece of work")).toHaveCount(0);
    await expect(specFile).toBeVisible();

    // --- Re-select the branch to finish the lifecycle: rename, then delete ---
    await selector.selectOption(branch);
    await expect(badge).toHaveText(branch, { timeout: 10000 });

    // --- Rename that same file ---
    await rightClick(specFile);
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    const renameInput = page.getByTestId("prompt-dialog-input");
    await renameInput.fill("spec-renamed.md");
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    const renamedFile = userProjectFile(win, "spec-renamed.md");
    await expect(renamedFile).toBeVisible({ timeout: 10000 });

    // --- Delete the renamed file ---
    await rightClick(renamedFile);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click(); // confirm dialog's own Delete button
    await expect(renamedFile).toHaveCount(0, { timeout: 30000 });

    // --- Leave the window's conversation branch cleared, same as it started ---
    await selector.selectOption("");
    await expect(badge).toHaveText("no branch selected", { timeout: 10000 });
  });

  // The flake behind test 1's "not on this branch" (057 T059): Build Studio
  // fetches its tree on mount without a branch — twice, under dev's StrictMode
  // — and again with the branch once one is selected. Nothing kept the answers
  // in order, so a mount answer that landed last replaced the branch's tree,
  // and the badge said the user was on no branch. Here the mount answers are
  // held until the branch's answer is on screen, so they always land last.
  test("an older tree answer that lands last does not undo the selected branch", async ({ page }) => {
    const branch = "bos/testfixture-e2e-user-work";
    await stubFeatureBranchList(page, branch);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const heldAnswers: Promise<void>[] = [];
    await page.route("**/api/specs*", (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() !== "GET" || url.search !== "") return route.continue();
      const answered = (async () => {
        await released;
        await route.fulfill({ response: await route.fetch() });
      })();
      heldAnswers.push(answered);
      return answered;
    });
    // Not openBuildStudio: it waits for the tree, which is held here.
    await page.getByTestId("dock-build-studio").click();
    const win = page.getByTestId("window-build-studio");
    const badge = userSpecsBadge(win);
    const selector = win.getByLabel("Active feature branch");
    await expect(selector).toBeVisible({ timeout: 20000 });
    await selector.selectOption(branch);
    await expect(badge).toHaveText(branch, { timeout: 10000 });
    expect(heldAnswers.length).toBeGreaterThan(0);

    release();
    await Promise.all(heldAnswers);
    // Two frames: whatever the released answers set has been rendered.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(badge).toHaveText(branch);

    await selector.selectOption("");
    await expect(badge).toHaveText("no branch selected", { timeout: 10000 });
  });

  test("bos-system-specs is fully read-only: right-clicking a Project or a file inside it does nothing", async ({ page }) => {
    const win = await openBuildStudio(page);
    const tree = win.getByTestId("build-studio-tree");

    // This file's own system-store Project — bos-system-specs is never
    // writable, branch or not.
    const coreProject = tree.locator(`[data-node-type="project"][data-key="bos-system-specs/${SYSTEM_PROJECT}"]`);
    await coreProject.scrollIntoViewIfNeeded();
    await coreProject.click({ button: "right" });
    // No context menu portal renders at all — not even a disabled one.
    await expect(page.getByRole("button", { name: "Activate", exact: true })).toHaveCount(0);

    await coreProject.click(); // expand the project — collapsed by default
    const coreFeature = tree.locator(`[data-node-type="feature"][data-key="bos-system-specs/${SYSTEM_PROJECT}/${SYSTEM_FEATURE}"]`);
    await coreFeature.click(); // expand the feature leaf to reveal its files
    const specFile = tree.locator(`[data-node-type="file"][data-key^="bos-system-specs/${SYSTEM_PROJECT}/"]`, { hasText: "spec.md" }).first();
    await rightClick(specFile);
    await expect(page.getByRole("button", { name: "View history", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Rename", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  });

  test("projects start collapsed on open", async ({ page }) => {
    const win = await openBuildStudio(page);
    const tree = win.getByTestId("build-studio-tree");

    // A Project (this file's system-store fixture, never expanded by any other
    // test here before this one) starts collapsed — its children aren't even
    // in the DOM.
    const coreProject = tree.locator(`[data-node-type="project"][data-key="bos-system-specs/${SYSTEM_PROJECT}"]`);
    await coreProject.scrollIntoViewIfNeeded();
    const coreChild = tree.locator(`[data-key="bos-system-specs/${SYSTEM_PROJECT}/${SYSTEM_FEATURE}"]`);
    await expect(coreChild).toHaveCount(0);

    // Clicking it expands it, same as any other container.
    await coreProject.click();
    await expect(coreChild).toBeVisible();

    // A manual refresh doesn't re-collapse what the user just expanded by hand.
    await win.getByTitle("Refresh").click();
    await page.waitForTimeout(1000);
    await expect(coreChild).toBeVisible();
  });
});
