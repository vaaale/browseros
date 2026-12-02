import { test, expect } from "./fixtures";
import { activeConversation, expandOutput, openAssistantOnFreshConversation, runActive } from "./_chat";

// Live nested-progress rendering for a delegation (025-agent-delegation-v2,
// plan-review P2): while agent_delegate's inner loop is still running,
// its tool card must show the "running" state with at least one live
// {tool,input} nested entry — not just after it settles. Mirrors
// e2e/013-ui-preview.spec.ts's open-chat-and-send-scripted-message pattern.
// Never asserts on (nondeterministic) LLM-generated text, only on the
// deterministic scripted tool name.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

test.describe("delegation live nested progress", () => {
  test("agent_delegate's tool card shows a running nested entry before the run finishes", async ({ page }) => {
    const win = await openAssistantOnFreshConversation(page);
    const convId = await activeConversation(page, "assistant");

    // The delay is on the turn AFTER the tool call: it keeps the run open once
    // the nested entry exists — long enough to open the card's Output section,
    // where nested entries render (collapsed by default since 045), and see it
    // while the run is still live.
    const innerTask = script([
      { text: "searching", tools: [{ name: "memory_search", args: { query: "x" } }] },
      { text: "done", deltas: 8, delayMs: 500 },
    ]);
    const textarea = win.getByTestId("chat-textarea");
    await textarea.fill(
      script([
        { text: "delegating", tools: [{ name: "agent_delegate", args: { agent: "build-studio", task: innerTask } }] },
        { text: "Delegated." },
      ]),
    );
    await textarea.press("Enter");

    const card = page.locator('[data-testid="tool-card"][data-tool="agent_delegate"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    // WHILE the delegation is still running (before the run settles): the
    // card shows "running" and at least one live nested {tool,input} entry —
    // the concrete check that inner-loop.ts's event shaping actually reaches
    // the UI, not just the transport.
    await expect(card.getByText("running", { exact: false })).toBeVisible({ timeout: 5_000 });
    await expandOutput(card);
    // The card names a tool by its display name.
    await expect(card.getByText("Memory search", { exact: false })).toBeVisible({ timeout: 5_000 });
    expect(await runActive(page, convId), "still running when the nested entry showed").toBe(true);

    // Eventually settles cleanly (not stuck running forever), and the run is
    // this test's to finish before it ends.
    await expect.poll(() => runActive(page, convId), { timeout: 30_000 }).toBe(false);
    await expect(card.getByRole("button", { name: "agent_delegate" })).toContainText("done", { timeout: 15_000 });
  });
});
