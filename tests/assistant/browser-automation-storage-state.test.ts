// Browser automation — loading a saved SESSION into the automation browser.
//
// Reproduction: getBrowserAutomationStatus() built the @playwright/mcp argv
// with --isolated and never passed --storage-state, so every browser session
// started with an empty in-memory profile — signed out of everything. A user
// with a paid account on a site (Medium, a docs portal) had no way to let the
// agent read what they pay for: the agent fetched the logged-out page and
// reported the paywall preview as if it were the article, which is the
// "swallowed failure that yields a plausible value" AGENTS.md §1.2 names.
//
// The contract this pins down:
//   - a configured storage state reaches the server as --storage-state <abs>
//   - a RELATIVE path resolves against dataDir(), not process.cwd(), so one
//     config value works both in the checkout and in the container, and
//     follows a DataFS clone
//   - the two ways the setting is INEFFECTIVE (persistent profile ignores it;
//     file missing) refuse loudly with a reason instead of browsing signed out
//   npm run test:unit -- tests/assistant/browser-automation-storage-state.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { getBrowserAutomationStatus } from "../../src/lib/automation/playwright-mcp";
import { withSandbox, argValue } from "./_browser-automation-env";

test("an absolute storage-state path reaches the server as --storage-state", async () => {
  await withSandbox({ enabled: true, isolated: true }, async (sb) => {
    const state = join(sb.data, "cookies", "medium-state.json");
    mkdirSync(join(sb.data, "cookies"), { recursive: true });
    writeFileSync(state, JSON.stringify({ cookies: [], origins: [] }));

    // Re-read with the path configured (config is read per call).
    writeFileSync(
      join(sb.data, "config", "browser-automation.json"),
      JSON.stringify({ enabled: true, isolated: true, storageState: state }),
    );
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(argValue(status.server!.args!, "--storage-state")).toBe(state);
  });
});

test("a relative storage-state path resolves against the DATA DIR, not cwd", async () => {
  await withSandbox({ enabled: true, isolated: true, storageState: "cookies/medium-state.json" }, async (sb) => {
    mkdirSync(join(sb.data, "cookies"), { recursive: true });
    writeFileSync(join(sb.data, "cookies", "medium-state.json"), JSON.stringify({ cookies: [], origins: [] }));

    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(argValue(status.server!.args!, "--storage-state")).toBe(join(sb.data, "cookies", "medium-state.json"));
  });
});

test("no storage state configured → no --storage-state flag", async () => {
  await withSandbox({ enabled: true, isolated: true }, async () => {
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(status.server!.args).not.toContain("--storage-state");
  });
});

test("a storage state with a PERSISTENT profile refuses instead of browsing signed out", async () => {
  await withSandbox({ enabled: true, isolated: false, storageState: "cookies/medium-state.json" }, async (sb) => {
    mkdirSync(join(sb.data, "cookies"), { recursive: true });
    writeFileSync(join(sb.data, "cookies", "medium-state.json"), JSON.stringify({ cookies: [], origins: [] }));

    const status = await getBrowserAutomationStatus();
    expect(status.server).toBeNull();
    expect(status.reason).toMatch(/isolated/i);
  });
});

test("a storage state path that does not exist refuses and names the path", async () => {
  await withSandbox({ enabled: true, isolated: true, storageState: "cookies/missing.json" }, async (sb) => {
    const status = await getBrowserAutomationStatus();
    expect(status.server).toBeNull();
    expect(status.reason).toContain(join(sb.data, "cookies", "missing.json"));
  });
});
