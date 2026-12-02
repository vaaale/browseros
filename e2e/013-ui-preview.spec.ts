import { test, expect } from "./fixtures";
import { openAssistantOnFreshConversation } from "./_chat";

// Deterministic smoke test for the UI Preview app (013-build-studio-agentic V2).
// Drives the scripted e2e provider (src/lib/assistant/e2e-provider.ts) to call
// the real ui_preview_open Tier 1 tool, then asserts the A2UI surface host
// window mounts. Never asserts on (nondeterministic) LLM-generated A2UI output.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

test.describe("UI Preview", () => {
  test("ui_preview_open mounts the A2UI surface container", async ({ page }) => {
    // A conversation of its own: on a shared one the send can be folded into
    // another test's run as a steer and never execute (docs/dev/testing.md).
    const assistant = await openAssistantOnFreshConversation(page);
    const textarea = assistant.getByTestId("chat-textarea");
    await textarea.fill(script([{ text: "opening UI Preview", tools: [{ name: "ui_preview_open", args: {} }] }, { text: "Opened it." }]));
    await textarea.press("Enter");

    const win = page.getByTestId("window-ui-preview");
    await expect(win).toBeVisible({ timeout: 20000 });
    await expect(win.getByText(/Waiting for the agent to render a design/i)).toBeVisible({ timeout: 10000 });
  });
});
