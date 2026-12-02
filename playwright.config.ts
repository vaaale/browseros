import { defineConfig, devices } from "@playwright/test";

// E2E configuration for BrowserOS self-testing (see specs/008-self-testing/spec.md).
// Tests run against a real production-like app on BASE_URL. `reuseExistingServer`
// means a dev server already running on :3000 is reused; otherwise Playwright
// starts `npm run dev` for the run.
// The rig's ports, from the one module that decides them (e2e/rig/env.mjs).
// Not 3000: the rig must be able to run beside a BOS the developer already has
// open, and must never be mistaken for it. `localhost`, never an IP — Next dev
// blocks its own dev resources from an untrusted origin and the client then
// never boots (see RIG_HOST).
const BASE_URL = process.env.BOS_E2E_BASE_URL || "http://localhost:3100";

const CHROME = { ...devices["Desktop Chrome"], channel: "chrome" };
/** Specs whose state reaches every open tab — see the desktop-global project. */
// 071-multiple-marketplaces: while it runs the rig has several marketplaces of
// the user's, so every other spec's "new app" would stop to ask which.
const DESKTOP_GLOBAL = /(035-conflict-resolution|061-app-voice|066-conversation-voices|067-prepare-turn|070-streamed-speech|071-multiple-marketplaces)\.spec\.ts$/;

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // `npm run dev` is a single-process Next.js dev server that compiles routes
  // on demand — Playwright's CPU-based default worker count (e.g. 40 on this
  // 80-core box) overwhelms it and causes mass spurious timeouts. Cap workers
  // regardless of core count so the dev server can actually keep up.
  workers: process.env.CI ? 1 : 2,
  reporter: [["list"], ["html", { open: "never" }]],
  outputDir: "test-results",
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  // The SYSTEM Chrome (`channel: "chrome"`), so the machine running the suite
  // needs Google Chrome installed, plus Playwright's ffmpeg (`npx playwright
  // install ffmpeg`): a missing ffmpeg binary alone once produced 146 failures
  // that read as product bugs, because video-on-failure makes every newPage
  // need it. Nothing in e2e/rig/ installs either. (This comment used to say the
  // bundled Chromium, installed by provisioning; neither was ever true.)
  projects: [
    { name: "chromium", testIgnore: DESKTOP_GLOBAL, use: CHROME },
    // A spec whose state takes over EVERY tab gets the desktop to itself: a
    // live conflict session is pushed into each page that loads (ConflictLaunch,
    // 035 FR-007/FR-024), which opened Build Studio over whatever the other
    // worker was driving; 061's voice output and recording engine are global,
    // so every other spec's chat replies were spoken into its recorder. After chromium, one test at a time — its beforeEach
    // abandons every session. `dependencies` alone would skip it whenever an
    // earlier test failed, so the rig runs it as its own pass with `--no-deps`
    // (e2e/rig/passes.mjs; tests/specs/e2e-desktop-global.test.ts).
    { name: "desktop-global", testMatch: DESKTOP_GLOBAL, dependencies: ["chromium"], workers: 1, use: CHROME,
      // Its own: the rig's second pass would otherwise clear the first's.
      outputDir: "test-results/desktop-global" },
  ],
  // No `webServer`: the rig owns the instance's lifecycle (globalSetup /
  // globalTeardown). `reuseExistingServer: true` is what let a run adopt a
  // server it had not configured — see the spec.
});
