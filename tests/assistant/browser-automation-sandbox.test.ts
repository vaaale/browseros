// Browser automation — Chromium keeps its sandbox wherever it can have one.
//
// Reproduction: getBrowserAutomationStatus() (src/lib/automation/
// playwright-mcp.ts) pushed `--no-sandbox` unconditionally:
//
//   args.push("--no-sandbox");
//
// The reason is real but local to ONE environment — the per-user BOS
// container has no CAP_SYS_ADMIN and no seccomp override, so Chromium's own
// sandbox cannot start there and the browser wedged at launch. Everywhere else
// (a developer's machine, a self-hosted BOS) it threw away the sandbox that
// stands between a page the agent was sent to and the host BOS runs on.
//
// The contract: `--no-sandbox` is passed exactly when the environment says the
// sandbox cannot run — `BOS_CHROMIUM_NO_SANDBOX=1`, which the BOS image sets
// (Dockerfile) — and never otherwise.
//
//   npm run test:unit -- tests/assistant/browser-automation-sandbox.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { getBrowserAutomationStatus } from "../../src/lib/automation/playwright-mcp";
import { withSandbox } from "./_browser-automation-env";

const FLAG = "BOS_CHROMIUM_NO_SANDBOX";

/** Run `fn` with the flag set to `value` (undefined = unset), restoring it. */
async function withFlag(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prev;
  }
}

test("outside the BOS container the browser keeps its sandbox — no --no-sandbox", async () => {
  await withFlag(undefined, () =>
    withSandbox({ enabled: true, isolated: true }, async () => {
      const status = await getBrowserAutomationStatus();
      expect(status.server, status.reason).not.toBeNull();
      expect(status.server!.args).not.toContain("--no-sandbox");
    }),
  );
});

test("inside the BOS container (BOS_CHROMIUM_NO_SANDBOX=1) the sandbox is off", async () => {
  await withFlag("1", () =>
    withSandbox({ enabled: true, isolated: true }, async () => {
      const status = await getBrowserAutomationStatus();
      expect(status.server, status.reason).not.toBeNull();
      expect(status.server!.args).toContain("--no-sandbox");
    }),
  );
});

test("any other value of the flag keeps the sandbox", async () => {
  for (const value of ["", "0", "false"]) {
    await withFlag(value, () =>
      withSandbox({ enabled: true, isolated: true }, async () => {
        const status = await getBrowserAutomationStatus();
        expect(status.server!.args, `${FLAG}=${JSON.stringify(value)}`).not.toContain("--no-sandbox");
      }),
    );
  }
});
