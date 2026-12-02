import { test, expect, type Page } from "./fixtures";

// 055 D-4 / FR-007: the thumbs are disabled while a reply is running in the
// conversation. The run saves the whole transcript at every step, so a rating
// written meanwhile would be overwritten — the server refuses it (409,
// tests/assistant/feedback-during-run.test.ts) and the chat does not offer it.
// That the buttons are disabled is a fact about the rendered DOM, so it is
// asserted in a browser.
//
//   npm run test:e2e -- e2e/055-feedback-during-run.spec.ts
//
// Owns its conversation and waits for its own run (docs/dev/testing.md).

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

const activeConversation = (page: Page) =>
  page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");

async function userTurns(page: Page, convId: string): Promise<number> {
  const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${convId}.json`)}`);
  if (res.status() === 404) return 0; // a brand-new conversation is written on its first send
  expect(res.ok()).toBe(true);
  const { content } = (await res.json()) as { content: string };
  return (JSON.parse(content).messages as { role: string }[]).filter((m) => m.role === "user").length;
}

async function runActive(page: Page, convId: string): Promise<boolean> {
  const res = await page.request.get(`/api/assistant/runs?conversationId=${encodeURIComponent(convId)}`);
  expect(res.ok()).toBe(true);
  return !!((await res.json()) as { runId?: string | null }).runId;
}

// By keyboard, not by clicking: another spec's run can open a window over this
// chat at any moment (docs/dev/testing.md), and a click is hit-tested.
async function send(page: Page, message: string): Promise<void> {
  const input = page.getByTestId("window-chat").getByTestId("chat-textarea");
  await input.fill(message);
  await input.press("Enter");
}

test("the thumbs are disabled while a reply runs, and enabled once it has finished", async ({ page }) => {
  await page.getByTestId("dock-chat").click({ timeout: 20_000 });
  await expect(page.getByTestId("window-chat").getByTestId("assistant-v2")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-textarea")).toBeVisible({ timeout: 15_000 });
  const before = await activeConversation(page);
  await page.getByTitle(/New .*conversation/i).first().click();
  await expect.poll(() => activeConversation(page), { timeout: 10_000 }).not.toBe(before);
  const convId = await activeConversation(page);

  // A finished turn to rate.
  await send(page, script([{ text: "the first reply" }]));
  await expect
    .poll(async () => (await userTurns(page, convId)) === 1 && !(await runActive(page, convId)), { timeout: 30_000 })
    .toBe(true);
  const thumbsUp = page.getByTestId("assistant-message").first().getByRole("button", { name: "Good response" });
  await expect(thumbsUp).toBeEnabled();

  // A slow second reply: while it runs, the first turn's thumbs are disabled.
  await send(page, script([{ text: "a slow second reply being written", deltas: 40, delayMs: 100 }]));
  await expect.poll(() => runActive(page, convId), { timeout: 15_000 }).toBe(true);
  await expect(thumbsUp).toBeDisabled();
  await expect(thumbsUp).toHaveAttribute("title", /reply is running/);

  // Once the run has finished (asked of the server, not the Stop button), they are back.
  await expect
    .poll(async () => (await userTurns(page, convId)) === 2 && !(await runActive(page, convId)), { timeout: 30_000 })
    .toBe(true);
  await expect(thumbsUp).toBeEnabled();
});
