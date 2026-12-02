import { test, expect } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

// Settings → Hooks says what each hook set is, where it applies and what last
// went wrong — and a drag reorders the run without switching anything (spec 057
// FR-004, FR-010, AS3.1, AS3.2; design §3.11 screens 1–3, §8 row 36).
//
//   npm run test:e2e -- e2e/057-settings-hooks.spec.ts
//
// The first test stubs GET /api/plugins with every state the page draws — an
// item's set with a scope and a last error, a built-in with its reason, an
// inactive set, an item whose plugin failed to load — and pins the RENDER path
// (the server side is tests/assistant/hook-set-status.test.ts). The second runs
// against the rig: switch a built-in off, drag the others, and it stays off.

const NOW = Date.now();

const PLUGINS = {
  plugins: [
    {
      id: "bos-self-heal",
      manifest: {
        id: "bos-self-heal",
        name: "Self-Healing Triggers",
        version: "1.0.0",
        type: "server-plugin",
        provides: ["afterToolCall", "onError"],
        description: "Watches the chat run loop for tool failures.",
        settingsRegistration: { label: "Self-Healing Triggers", description: "Configure this in Settings → Self Improvement, not here." },
      },
      active: true,
      config: {},
      source: { kind: "builtin" },
      hookPoints: ["afterToolCall", "onError"],
      scope: { owners: ["bos"], runKinds: ["chat"], reason: "Never in headless runs — the healing pipeline runs headless, so it can never trigger itself." },
      ownerNames: {},
    },
    {
      id: "role-play:turn",
      manifest: { id: "role-play:turn", name: "Turn", version: "0.1.0", type: "server-plugin", provides: ["extendSystemPrompt", "afterRun"], description: "Builds the character's turn." },
      active: true,
      config: {},
      source: { kind: "item", itemId: "role-play", itemName: "Role Play" },
      hookPoints: ["extendSystemPrompt", "afterRun"],
      scope: { owners: [{ item: "role-play" }], runKinds: ["chat", "named-delegation"] },
      ownerNames: { "role-play": "Role Play" },
      lastError: { what: "afterRun failed", cause: "TypeError: Cannot read properties of undefined (reading 'name')", at: NOW },
    },
    {
      id: "role-play:state",
      manifest: { id: "role-play:state", name: "State", version: "0.1.0", type: "server-plugin", provides: ["afterRun"], description: "Keeps the scene state." },
      active: false,
      config: {},
      source: { kind: "item", itemId: "role-play", itemName: "Role Play" },
      hookPoints: ["afterRun"],
      scope: { owners: [{ item: "role-play" }], runKinds: ["chat"] },
      ownerNames: { "role-play": "Role Play" },
    },
  ],
  loadFailures: [
    { itemId: "knowledge-base", itemName: "Knowledge Base", error: "Cannot find module '/data/system/knowledge-base/plugin/index.js'", at: NOW, during: "boot" },
  ],
};

async function openHooks(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Hooks", exact: true }).click();
  return win;
}

test("every state the page draws: the list, an item's set, a built-in, a plugin that failed to load", async ({ page }) => {
  await page.route("**/api/plugins", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(PLUGINS) }) : route.continue(),
  );
  const win = await openHooks(page);

  // The list, in the order given (the server's run order).
  const turn = win.getByTestId("hook-role-play:turn");
  await expect(turn).toContainText("Role Play · Turn");
  await expect(win.getByTestId("hook-error-dot-role-play:turn")).toBeVisible();
  await expect(win.getByTestId("hook-error-dot-bos-self-heal")).toHaveCount(0);
  await expect(win.getByTestId("hook-scope-role-play:turn")).toHaveText("Role Play's own · Chat, Named");
  await expect(win.getByTestId("hook-scope-bos-self-heal")).toHaveText("BOS · Chat");
  // Only an active set has a run position to drag.
  await expect(win.getByTestId("hook-grip-role-play:turn")).toBeVisible();
  await expect(win.getByTestId("hook-grip-role-play:state")).toHaveCount(0);
  await expect(win.getByTestId("hook-toggle-role-play:state")).toHaveText("Inactive");
  const failed = win.getByTestId("hook-failed-knowledge-base");
  await expect(failed).toContainText("Knowledge Base");
  await expect(failed).toContainText("Failed");
  await expect(win.getByTestId("hook-grip-knowledge-base")).toHaveCount(0);
  await expect(win.getByTestId("hook-toggle-knowledge-base")).toHaveCount(0);
  await expect(win.getByText("Dragging never switches a hook on or off.")).toBeVisible();

  // Screen 1: an item's set.
  await turn.getByRole("button").first().click();
  const detail = win.getByTestId("hook-detail");
  await expect(detail.getByRole("heading", { name: "Role Play · Turn" })).toBeVisible();
  await expect(detail.getByText("Item", { exact: true })).toBeVisible();
  await expect(detail).toContainText("From the item Role Play · v0.1.0 · hooks: extendSystemPrompt, afterRun");
  await expect(detail.getByTestId("applies-conversations")).toHaveText(["Role Play's own"]);
  await expect(detail.getByTestId("applies-runs")).toHaveText(["Chat", "Named delegation"]);
  await expect(detail).toContainText("Declared by the item. Never runs in BOS's own conversations, in another item's");
  const lastError = detail.getByTestId("hook-last-error");
  await expect(lastError).toContainText("afterRun failed");
  await expect(lastError).toContainText(/today \d\d:\d\d:\d\d/);
  await expect(lastError).toContainText("TypeError: Cannot read properties of undefined (reading 'name')");
  await expect(lastError).toContainText("The most recent failure, kept until BOS restarts.");
  await expect(detail).toContainText("This hook has no configurable settings.");

  // Screen 2: a built-in.
  await win.getByTestId("hook-bos-self-heal").getByRole("button").first().click();
  await expect(detail.getByRole("heading", { name: "Self-Healing Triggers" })).toBeVisible();
  await expect(detail.getByText("Item", { exact: true })).toHaveCount(0);
  await expect(detail).toContainText("Built into BOS · v1.0.0 · hooks: afterToolCall, onError");
  await expect(detail.getByTestId("applies-conversations")).toHaveText(["BOS's own"]);
  await expect(detail).toContainText("Never in headless runs — the healing pipeline runs headless, so it can never trigger itself.");
  await expect(detail).toContainText("No errors since BOS started.");
  await expect(detail).toContainText("Configure this in Settings → Self Improvement, not here.");

  // Screen 3: a plugin that failed to load.
  await failed.getByRole("button").first().click();
  await expect(detail.getByRole("heading", { name: "Knowledge Base" })).toBeVisible();
  await expect(detail).toContainText("Item plugin · its hook sets are unknown until it loads");
  await expect(detail).toContainText("The plugin failed to load when BOS started");
  await expect(detail).toContainText("Cannot find module '/data/system/knowledge-base/plugin/index.js'");
  await expect(detail).toContainText("Nothing this plugin registers — routes, settings, hook sets — is available.");
});

test.describe("against BOS", () => {
  // The rig's data is shared by every spec: compaction goes back on whatever
  // happened, in a hook of its own — a `finally` inside a test that timed out
  // has no time left to run in.
  test.afterEach(async ({ request }) => {
    const res = await request.patch("/api/plugins", { data: { pluginId: "bos-compaction", active: true } });
    expect(res.status(), await res.text()).toBe(200);
  });

  test("a built-in switched off stays off when the others are dragged", async ({ page }) => {
    const win = await openHooks(page);
    const toggle = win.getByTestId("hook-toggle-bos-compaction");
    await expect(toggle).toHaveText("Active");
    await toggle.click();
    await expect(toggle).toHaveText("Inactive");
    await expect(win.getByTestId("hook-grip-bos-compaction")).toHaveCount(0);

    const put = page.waitForResponse((r) => r.url().endsWith("/api/plugins") && r.request().method() === "PUT");
    await win.getByTestId("hook-grip-bos-self-heal").dragTo(win.getByTestId("hook-bos-memory"));
    expect((await put).status()).toBe(200);

    await page.reload();
    const again = await openHooks(page);
    await expect(again.getByTestId("hook-toggle-bos-compaction")).toHaveText("Inactive");
  });
});
