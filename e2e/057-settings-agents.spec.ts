import { test, expect } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

// Settings → Agents lists every agent for what it is (spec 057 FR-016a, Q-8;
// design §3.11 screen 4, §8 row 37).
//
//   npm run test:e2e -- e2e/057-settings-agents.spec.ts
//
// Settings showed the picker's agents only, so a pack's delegate-only cast and
// an item's own agents could be neither seen nor edited, and a failed load was
// swallowed (`catch { /* leave state as-is */ }`) into an empty list. The list
// is stubbed with one agent of each kind (the server side is
// tests/agent/item-agents.test.ts); this pins the render path.

const base = { type: "local", tools: [], skills: [], mcp: [], deferredTools: [], systemPrompt: "x", useDefaultPrompt: true };
const AGENTS = {
  agents: [
    { ...base, id: "assistant", name: "Assistant", description: "Your general-purpose assistant.", visibility: "picker", discovery: true },
    { ...base, id: "architect", name: "Architect", description: "writes design.md for a spec.", visibility: "delegate-only", discovery: true, packId: "spec-kit" },
    {
      ...base,
      id: "character",
      name: "Character",
      description: "Plays the character in a role-play chat.",
      visibility: "item",
      discovery: false,
      item: { id: "role-play", name: "Role Play", installed: true },
    },
    {
      ...base,
      id: "narrator",
      name: "Story Narrator",
      description: "narrates",
      visibility: "item",
      discovery: true,
      item: { id: "story-box", name: "Story Box", installed: false },
      edited: true,
    },
  ],
  catalog: { tools: [], skills: [], mcp: [] },
  agentCollisions: [],
  shadowedPackAgents: [],
};

async function openAgents(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Agents", exact: true }).first().click();
  return win;
}

test("every agent for what it is: active, delegate-only, an item's, an item's that outlived it", async ({ page }) => {
  await page.route("**/api/assistant/agent?list=all*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(AGENTS) }));
  const win = await openAgents(page);

  await expect(win.getByTestId("agent-row-assistant")).toContainText("Active");
  await expect(win.getByTestId("agent-row-architect")).toContainText("Delegate-only");
  await expect(win.getByTestId("agent-row-character")).toContainText("Role Play");
  const narrator = win.getByTestId("agent-row-narrator");
  await expect(narrator).toContainText("Item removed");
  await expect(narrator).toContainText("You edited it, so it was kept when its item was uninstalled.");

  await win.getByTestId("agent-row-character").click();
  await expect(win.getByTestId("agent-banner")).toContainText(
    "This agent belongs to the item Role Play, which uses it in its own conversations. It is not offered in the agent picker and cannot be delegated to. It is removed with the item unless you edit it.",
  );
  await expect(win.getByTestId("agent-visibility")).toHaveText("Item only");
  await expect(win.getByTestId("agent-discovery")).toHaveText("Off — find_tools and find_agent are not offered, and the prompt does not mention them");

  await narrator.click();
  await expect(win.getByTestId("agent-banner")).toContainText(
    "Its item Story Box was uninstalled. You edited this agent, so BOS kept it. It still runs only in that item's conversations.",
  );
  await expect(win.getByTestId("agent-discovery")).toHaveText("On");

  await win.getByTestId("agent-row-architect").click();
  await expect(win.getByTestId("agent-visibility")).toHaveText("Delegate-only");
  await expect(win.getByTestId("agent-banner")).toContainText("Edits are saved as a customisation of spec-kit");
});

test("a list that could not be loaded says so, instead of reading as no agents", async ({ page }) => {
  await page.route("**/api/assistant/agent?list=all*", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "agents/character/AGENT.md could not be read: EACCES" }) }),
  );
  const win = await openAgents(page);
  await expect(win.getByTestId("agents-error")).toContainText("EACCES");
  await expect(win.getByText("No agents yet.")).toHaveCount(0);
});
