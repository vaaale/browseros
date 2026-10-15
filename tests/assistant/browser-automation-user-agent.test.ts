// Browser automation — the user-agent the automation browser presents.
//
// Reproduction: Chromium in headless mode advertises itself in the UA
// ("…HeadlessChrome/156.0.0.0 Safari/537.36"). Sites fronted by a WAF that
// refuses automated browsers answer that token with a flat 403 before the
// origin ever sees the request, so a user whose own session cookies are
// loaded and valid still gets a block page — and the agent, seeing a page,
// reports it as the content. Verified against a live deployment: identical
// container, IP, Chrome binary and storage state, one variable changed —
//   UA …HeadlessChrome/… → 403 "Attention Required! | Cloudflare"
//   UA …Chrome/…         → 200, signed in, article present
// getBrowserAutomationStatus() had no way to set it.
//
// The contract this pins down:
//   - a configured user agent reaches the server as --user-agent <value>
//   - the value is ONE argv entry even though every real UA contains spaces
//     (whitespace-splitting it yields a browser claiming to be "Mozilla/5.0")
//   - blank/whitespace is indistinguishable from unset — no empty flag
//   npm run test:unit -- tests/assistant/browser-automation-user-agent.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { getBrowserAutomationStatus } from "../../src/lib/automation/playwright-mcp";
import { withSandbox, argValue } from "./_browser-automation-env";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

test("a configured user agent reaches the server as --user-agent", async () => {
  await withSandbox({ enabled: true, isolated: true, userAgent: UA }, async () => {
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(argValue(status.server!.args!, "--user-agent")).toBe(UA);
  });
});

test("the user agent survives as ONE argv entry despite its spaces", async () => {
  await withSandbox({ enabled: true, isolated: true, userAgent: UA }, async () => {
    const args = (await getBrowserAutomationStatus()).server!.args!;
    // The failure this guards: a UA fed through the command-line splitter
    // becomes ["Mozilla/5.0", "(X11;", "Linux", …] — the browser then claims
    // to be "Mozilla/5.0" and every later flag is read as a UA fragment.
    expect(args.filter((a) => a === UA)).toHaveLength(1);
    expect(args.some((a) => a === "Mozilla/5.0")).toBe(false);
    // Nothing downstream was displaced: the flags BOS always sets are intact.
    expect(args).toContain("--isolated");
    expect(args).toContain("--output-mode");
  });
});

test("no user agent configured → no --user-agent flag", async () => {
  await withSandbox({ enabled: true, isolated: true }, async () => {
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(status.server!.args).not.toContain("--user-agent");
  });
});

test("a whitespace-only user agent is treated as unset, not as an empty UA", async () => {
  await withSandbox({ enabled: true, isolated: true, userAgent: "   " }, async () => {
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(status.server!.args).not.toContain("--user-agent");
  });
});

test("the user agent is independent of the profile mode (persistent too)", async () => {
  await withSandbox({ enabled: true, isolated: false, userAgent: UA }, async () => {
    const status = await getBrowserAutomationStatus();
    expect(status.server, status.reason).not.toBeNull();
    expect(argValue(status.server!.args!, "--user-agent")).toBe(UA);
  });
});
