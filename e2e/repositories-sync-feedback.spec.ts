import type { Page, Route } from "@playwright/test";
import { test, expect } from "./fixtures";

// Settings → Repositories: a row's Pull and Push say what happened.
//
// Reproduction (production, 2026-10-16). After a promote's auto-push to
// user-specs was rejected, the user clicked the row's Pull, then its Push —
// "no errors" either time — and concluded errors were being swallowed. The
// server had answered both. The row's buttons write their outcome into
// `msgByFs`, but that message is drawn only inside FilesystemCard, which
// renders only while the row is EXPANDED ("Show remotes") — and rows start
// collapsed. Every outcome of the row's own buttons, success or error, was
// invisible:
//
//   {expanded && fs && (<FilesystemCard … msg={remotes.msgByFs[fs.id] ?? null} …/>)}
//
// And when the request itself failed (a proxy's non-JSON 502, a dropped
// connection) the handler threw out of an onClick, so not even the expanded
// card would have shown it.
//
// The network is stubbed for this one repository only; no real remote is
// touched and no rig state is written.
//   npm run e2e:rig run -- e2e/repositories-sync-feedback.spec.ts

const FS = { id: "user-specs", label: "My specs", vfsPath: "/user-specs", root: "/specs/user-specs" };
const REPO = {
  id: FS.id,
  label: "My specs",
  kind: "user-specs",
  bindingScope: "store",
  repoRoot: FS.root,
  branch: "master",
  writable: true,
  removable: false,
};
const ORIGIN = {
  name: "origin",
  url: "https://git.example.invalid/specs.git",
  provider: "generic",
  autoPush: true,
  defaultBranch: "master",
  filesystem: FS.id,
  inGitConfig: true,
  status: "connected",
};

async function stubOneRepository(page: Page, onAction: (action: string, route: Route) => Promise<void>) {
  await page.route("**/api/repositories", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { repositories: [REPO] } })
      : route.continue(),
  );
  await page.route("**/api/git-remotes/filesystems", (route) => route.fulfill({ json: { filesystems: [FS] } }));
  await page.route("**/api/git-remotes?*", (route) => route.fulfill({ json: { remotes: [ORIGIN] } }));
  await page.route("**/api/git-remotes", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const { action } = route.request().postDataJSON() as { action: string };
    await onAction(action, route);
  });
}

async function openRepositoriesRow(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Repositories", exact: true }).click();
  const row = win.getByTestId(`repository-${FS.id}`);
  await expect(row).toBeVisible();
  return row;
}

test("a row's Pull error is shown on the row, without expanding it", async ({ page }) => {
  await stubOneRepository(page, (action, route) =>
    action === "fetch"
      ? route.fulfill({ json: { error: { code: "GIT_FETCH_FAILED", message: "the remote refused the fetch" } } })
      : route.continue(),
  );
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Pull", exact: true }).click();

  await expect(row.getByText("Error: the remote refused the fetch")).toBeVisible();
});

test("a row's Push whose request fails outright still says so", async ({ page }) => {
  await stubOneRepository(page, (action, route) =>
    action === "push" ? route.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad Gateway</html>" }) : route.continue(),
  );
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Push", exact: true }).click();

  await expect(row.getByText(/^Error: .*502/)).toBeVisible();
});

test("a row's successful Pull says what it did", async ({ page }) => {
  await stubOneRepository(page, (action, route) =>
    action === "fetch" ? route.fulfill({ json: { ok: true, merged: false, ahead: 0, behind: 0, message: "Already up to date." } }) : route.continue(),
  );
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Pull", exact: true }).click();

  await expect(row.getByText("Already up to date.", { exact: true })).toBeVisible();
});

// ── The git output dialog ────────────────────────────────────────────────────
// Pull and Push open a dialog showing the commands BrowserOS actually ran and
// git's own output (the route's `transcript`; its contents are unit-tested
// against real repositories in tests/gitops/git-remotes-transcript.test.ts —
// here the network is stubbed and the question is only what the UI shows).

const PULL_TRANSCRIPT = [
  {
    command: "git fetch origin master",
    cwd: FS.root,
    exitCode: 0,
    stdout: "",
    stderr: "From https://git.example.invalid/specs\n * branch            master     -> FETCH_HEAD\n   cc1a242..c04cb5d  master     -> origin/master",
    durationMs: 412,
  },
  {
    command: "git merge --ff-only origin/master",
    cwd: FS.root,
    exitCode: 0,
    stdout: "Updating cc1a242..c04cb5d\nFast-forward\n spec.md | 2 +-",
    stderr: "",
    durationMs: 18,
  },
];

test("Pull opens a dialog with each git command and git's own output", async ({ page }) => {
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  await stubOneRepository(page, async (action, route) => {
    if (action !== "fetch") return route.continue();
    await answered; // hold the answer so the running state is observable
    await route.fulfill({ json: { ok: true, merged: true, message: "Fast-forwarded to 'origin/master'.", transcript: PULL_TRANSCRIPT } });
  });
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Pull", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Pull from origin/ });
  await expect(dialog, "the dialog opens at once, before git has answered").toBeVisible();
  await expect(dialog).toContainText("Running");
  release();

  await expect(dialog).toContainText("Fast-forwarded to 'origin/master'.");
  await expect(dialog.getByText("$ git fetch origin master")).toBeVisible();
  await expect(dialog).toContainText("cc1a242..c04cb5d  master     -> origin/master");
  await expect(dialog.getByText("$ git merge --ff-only origin/master")).toBeVisible();
  await expect(dialog).toContainText("Fast-forward");

  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByText("Fast-forwarded to 'origin/master'.")).toBeVisible();
});

test("a failed Push's dialog shows the error and every rejected command's exit code", async ({ page }) => {
  await stubOneRepository(page, (action, route) =>
    action === "push"
      ? route.fulfill({
          json: {
            error: { code: "GIT_PUSH_FAILED", message: "! [remote rejected] master -> master (pre-receive hook declined)" },
            transcript: [1, 2].map((n) => ({
              command: "git push origin master",
              cwd: FS.root,
              exitCode: 1,
              stdout: "",
              stderr: `remote: policy rejection #${n}\n ! [remote rejected] master -> master (pre-receive hook declined)`,
              durationMs: 90,
            })),
          },
        })
      : route.continue(),
  );
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Push", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Push to origin/ });
  await expect(dialog).toContainText("Error: ! [remote rejected]");
  await expect(dialog.getByText("$ git push origin master")).toHaveCount(2);
  await expect(dialog.getByText("exit 1")).toHaveCount(2);
  await expect(dialog).toContainText("policy rejection #1");
  await expect(dialog).toContainText("policy rejection #2");
});

test("a Push whose request never got an answer says so in the dialog, with no commands to show", async ({ page }) => {
  await stubOneRepository(page, (action, route) => (action === "push" ? route.abort("connectionreset") : route.continue()));
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Push", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Push to origin/ });
  await expect(dialog).toContainText("Error: the request did not reach BrowserOS");
  await expect(dialog).toContainText("No git command ran");
});

// ── A Pull of BrowserOS's own source rebuilds base ───────────────────────────
// Reproduction (Dokploy, 2026-10-21): "There is no button to control Speak
// aloud in the Role Play app". A Pull of BrowserOS's own source moved base's
// checkout past the build base was serving (`next start`), and nothing rebuilt
// it — so the old voice broker, which never pushes the output switch the
// button waits for, went on serving. The Pull now answers `redeployBase`, and
// this dialog runs the Supervisor's redeploy and waits for it. The server and
// Supervisor halves are unit-tested (tests/gitops/source-pull-redeploys-base,
// tests/supervisor/base-redeploy); here the network is stubbed and the
// question is only what the dialog does with that answer.

async function pullAnswersRedeploy(page: Page, job: (route: Route) => Promise<void>) {
  await stubOneRepository(page, (action, route) =>
    action === "fetch"
      ? route.fulfill({ json: { ok: true, merged: true, redeployBase: true, message: "Fast-forwarded to 'origin/claude'. BrowserOS now rebuilds to run it — it is unavailable for a few minutes.", transcript: PULL_TRANSCRIPT } })
      : route.continue(),
  );
  await page.route("**/__supervisor/base/redeploy", (route) => route.fulfill({ json: { ok: true, jobId: "redeploy-1" } }));
  await page.route("**/__supervisor/promote-status?jobId=redeploy-1", job);
}

test("a Pull that moved BrowserOS's own source rebuilds base, says so while it does, and reloads once it is back", async ({ page }) => {
  let release!: () => void;
  const rebuilt = new Promise<void>((r) => (release = r));
  await pullAnswersRedeploy(page, async (route) => {
    await rebuilt;
    await route.fulfill({ json: { ok: true, status: "done", commit: "254452d8", mode: "prod", needsRestart: false } });
  });
  await page.goto("/");
  const row = await openRepositoriesRow(page);
  await page.evaluate(() => { (window as unknown as { __beforePull?: boolean }).__beforePull = true; });

  await row.getByRole("button", { name: "Pull", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Pull from origin/ });
  await expect(dialog).toContainText("BrowserOS now rebuilds to run it");
  const reloaded = page.waitForEvent("load");
  release();
  await reloaded;
  expect(await page.evaluate(() => (window as unknown as { __beforePull?: boolean }).__beforePull), "the page is the new build's").toBeUndefined();
});

test("a rebuild that fails after a Pull says so in the dialog, with the Supervisor's reason", async ({ page }) => {
  await pullAnswersRedeploy(page, (route) =>
    route.fulfill({ json: { ok: false, status: "failed", error: "base rebuild failed at 254452d8 — base is DOWN; fix the build and retry:\nType error" } }),
  );
  await page.goto("/");
  const row = await openRepositoriesRow(page);

  await row.getByRole("button", { name: "Pull", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Pull from origin/ });
  await expect(dialog).toContainText("could not rebuild to run it");
  await expect(dialog).toContainText("base is DOWN");
  await expect(dialog).toContainText("/__supervisor");
});
