import { expect, type Locator, type Page } from "@playwright/test";

// A chat e2e test owns its conversation and waits for its own run
// (docs/dev/testing.md). One copy of the helpers that make that true, for any
// chat surface — the Assistant, or the chat embedded in Build Studio.
//
// Why both rules: specs run in parallel against ONE rig, and a chat opens on
// whichever conversation its agent last had active — often another test's,
// sometimes with a run still in flight. Since 049 a send into a conversation
// with a run in flight is folded into that run as a STEER, so a test that
// shares one, or that ends before its run does, has its scripted turns absorbed
// into someone else's run, where they never execute.

/** The conversation a chat for `agentId` has active (per browser). */
export function activeConversation(page: Page, agentId: string): Promise<string> {
  return page.evaluate((key) => localStorage.getItem(key) ?? "", `bos.activeConversation.${agentId}`);
}

/** User turns in the conversation as persisted. */
export async function userTurns(page: Page, convId: string): Promise<number> {
  const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${convId}.json`)}`);
  if (res.status() === 404) return 0; // a brand-new conversation is written on its first send
  expect(res.ok()).toBe(true);
  const { content } = (await res.json()) as { content: string };
  return (JSON.parse(content).messages as { role: string }[]).filter((m) => m.role === "user").length;
}

/** Whether a run is in flight on the conversation, as the server sees it. */
export async function runActive(page: Page, convId: string): Promise<boolean> {
  const res = await page.request.get(`/api/assistant/runs?conversationId=${encodeURIComponent(convId)}`);
  expect(res.ok()).toBe(true);
  return !!((await res.json()) as { runId?: string | null }).runId;
}

/** Start a conversation of this test's own in the chat inside `scope`, through
 *  its conversation selector's "New conversation…" entry. */
export async function freshConversation(page: Page, scope: Locator, agentId: string): Promise<string> {
  const before = await activeConversation(page, agentId);
  await scope.getByTestId("conversation-selector").selectOption("__new__");
  await expect.poll(() => activeConversation(page, agentId), { timeout: 10_000 }).not.toBe(before);
  return activeConversation(page, agentId);
}

/** Send `message` from the chat inside `scope` and return once the run it
 *  started has finished: one more user turn persisted than before, and no run
 *  active on the conversation. Not "the Stop button is absent" — in the instant
 *  after Send it is absent because the run has not begun yet. Sends with the
 *  keyboard: a click can land on a window another run opened over the chat. */
export async function sendAndWaitForFinish(page: Page, scope: Locator, agentId: string, message: string): Promise<void> {
  const convId = await activeConversation(page, agentId);
  if (!convId) throw new Error(`no active ${agentId} conversation to wait on — call freshConversation first`);
  const before = await userTurns(page, convId);
  const textarea = scope.getByTestId("chat-textarea");
  await textarea.fill(message);
  await textarea.press("Enter");
  await expect
    .poll(async () => (await userTurns(page, convId)) > before && !(await runActive(page, convId)), { timeout: 30_000 })
    .toBe(true);
}

/** Open the Assistant on a conversation of this test's own, through its "New
 *  … conversation" button. From the dock, which is always on top: the desktop
 *  icon can lie under a window another test left open (the desktop's windows
 *  are restored with the page). */
export async function openAssistantOnFreshConversation(page: Page): Promise<Locator> {
  await page.getByTestId("dock-chat").click({ timeout: 20_000 });
  const win = page.getByTestId("window-chat").getByTestId("assistant-v2");
  await expect(win).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-textarea")).toBeVisible({ timeout: 15_000 });
  const before = await activeConversation(page, "assistant");
  await page.getByTestId("window-chat").getByTitle(/New .*conversation/i).first().click();
  await expect.poll(() => activeConversation(page, "assistant"), { timeout: 10_000 }).not.toBe(before);
  return win;
}

/** Open a tool card's Output section. Since 045 (US3, FR-015) a card's Input
 *  and Output sections start COLLAPSED — and a collapsed section's content is
 *  not rendered at all — so a result (or a delegation's nested entries) is only
 *  on screen once its section is opened. Reads `aria-expanded` first: toggling
 *  an open section closes it. */
export async function expandOutput(card: Locator): Promise<void> {
  const toggle = card.getByTestId("tool-card-output").first().getByRole("button", { name: "Output" });
  await expect(toggle).toBeVisible({ timeout: 15_000 });
  // By keyboard: another run's window (UI Preview) can lie over the chat, and a
  // click is hit-tested against whatever is on top.
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.focus();
    await toggle.press("Enter");
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

