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
  // Playwright's BUNDLED Chromium, not the system channel: the Docker rig has
  // no system Chrome, and a browser the rig installs is a browser the rig can
  // guarantee. `npx playwright install chromium ffmpeg` is part of provisioning
  // — a missing ffmpeg binary alone once produced 146 failures that read as
  // product bugs, because video-on-failure makes every newPage need it.
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chrome" } }],
  // No `webServer`: the rig owns the instance's lifecycle (globalSetup /
  // globalTeardown). `reuseExistingServer: true` is what let a run adopt a
  // server it had not configured — see the spec.
});
