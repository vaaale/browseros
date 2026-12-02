import { test, expect, type Locator, type Page } from "@playwright/test";
import { activeConversation, openAssistantOnFreshConversation, runActive, sendAndWaitForFinish } from "./_chat";

// Message alternatives in the real Assistant (spec 064 FR-012a, C-1 – C-8;
// tasks T023).
//
//   npm run e2e:rig run -- e2e/064-message-alternatives.spec.ts
//
// The unit suite proves the store, the routes, the model and the client
// (tests/assistant/*alternatives*, switch-alternative, regenerate-keeps-reply).
// What only the real page shows: that `‹ n / m ›` is DRAWN where the mockup
// puts it, that a switch swaps the text in place, that it is PERSISTED (a
// reload shows the same version, so it is not client state), that the next
// message freezes the older reply's versions and Delete last turn brings them
// back, and the error card's `‹ – / n ›` with Retry (C-7, C-8).
//
// Every fixture is written at run time through the product: a fresh
// conversation started with an `@@e2e` message. The scripted provider's
// `tagRun` tells two regenerates of one script apart, and `runs` makes a
// chosen run of a script fail (src/lib/assistant/e2e-provider.ts).

const script = (body: unknown) => `@@e2e ${JSON.stringify(body)}`;

/** Activate a button by keyboard: a click is hit-tested against whatever
 *  window another spec's run opened over the chat (docs/dev/testing.md). */
async function press(button: Locator): Promise<void> {
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await button.focus();
  await button.press("Enter");
}

/** Wait until no run is active on the conversation. */
async function idle(page: Page, convId: string): Promise<void> {
  await expect.poll(() => runActive(page, convId), { timeout: 30_000 }).toBe(false);
}

const lastReply = (win: Locator) => win.getByTestId("assistant-message").last();
/** The reply's text alone — the message also holds its action row. */
const replyText = (win: Locator) => lastReply(win).locator(".bos-chat-markdown");
const count = (win: Locator) => win.getByTestId("reply-versions-count");

async function regenerate(page: Page, win: Locator, convId: string, expected: string): Promise<void> {
  await press(lastReply(win).getByRole("button", { name: "Regenerate response" }));
  await expect(count(win)).toHaveText(expected, { timeout: 30_000 });
  await idle(page, convId);
  await expect(lastReply(win).getByRole("button", { name: "Regenerate response" })).toHaveCount(1, { timeout: 15_000 });
}

test.describe("Message alternatives (064)", () => {
  test("regenerate keeps every version; ‹ › switch in place and the switch is persisted; freeze, rewind, delete", async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto("/");
    const win = await openAssistantOnFreshConversation(page);
    const convId = await activeConversation(page, "assistant");
    // Slow enough to watch a regenerate stream (≈1.2 s).
    await sendAndWaitForFinish(page, win, "assistant", script({ turns: [{ text: "A poem about rain", tagRun: true, deltas: 8, delayMs: 150 }] }));
    const v1 = (await replyText(win).innerText()).trim();
    await expect(count(win), "one version: today's row, no switch").toHaveCount(0);

    await regenerate(page, win, convId, "2 / 2");
    await regenerate(page, win, convId, "3 / 3");
    const v3 = (await replyText(win).innerText()).trim();
    expect(v3).not.toBe(v1);
    await expect(win.getByTestId("reply-versions"), "the switch is visible without hovering").toBeVisible();

    // ‹ swaps the text in place.
    await press(win.getByRole("button", { name: "Previous version" }));
    await expect(count(win)).toHaveText("2 / 3");
    const v2 = (await replyText(win).innerText()).trim();
    expect([v1, v3]).not.toContain(v2);

    // Persisted, not client state: a reload shows the same version.
    await page.reload();
    await page.getByTestId("dock-chat").click({ timeout: 20_000 });
    const reloaded = page.getByTestId("window-chat");
    await expect(count(reloaded)).toHaveText("2 / 3", { timeout: 20_000 });
    await expect(replyText(reloaded)).toHaveText(v2);

    // Delete this version: the next one comes in, the count drops.
    await press(lastReply(reloaded).getByRole("button", { name: "Delete this version" }));
    await expect(count(reloaded)).toHaveText("2 / 2");
    await expect(replyText(reloaded)).toHaveText(v3);

    // While a regenerate streams, the newest version is the one being written
    // and the arrows are disabled.
    await lastReply(reloaded).getByRole("button", { name: "Regenerate response" }).focus();
    await lastReply(reloaded).getByRole("button", { name: "Regenerate response" }).press("Enter");
    await expect(count(reloaded)).toHaveText("3 / 3", { timeout: 15_000 });
    await expect(reloaded.getByRole("button", { name: "Previous version" })).toBeDisabled();
    await idle(page, convId);
    await expect(reloaded.getByRole("button", { name: "Previous version" })).toBeEnabled({ timeout: 15_000 });

    // The next message freezes the older reply's versions: on hover, the
    // count — no arrows, no Regenerate.
    await sendAndWaitForFinish(page, reloaded, "assistant", script({ turns: [{ text: "Now one about snow." }] }));
    const older = reloaded.getByTestId("assistant-message").nth(-2);
    await older.hover();
    await expect(older.getByTestId("reply-versions-frozen")).toHaveText("3 / 3");
    await expect(older.getByRole("button", { name: "Previous version" })).toHaveCount(0);
    await expect(older.getByRole("button", { name: "Regenerate response" })).toHaveCount(0);

    // Delete last turn makes the rain poem the last reply again: its arrows are back.
    await reloaded.getByTestId("user-message").last().hover();
    await press(reloaded.getByTestId("delete-turn"));
    await expect(count(reloaded)).toHaveText("3 / 3", { timeout: 15_000 });
    await expect(reloaded.getByRole("button", { name: "Previous version" })).toBeEnabled();
  });

  test("a failed regenerate shows ‹ – / n › with Retry; Retry regenerates and the versions stay; ‹ brings a version back (C-7, C-8)", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    const win = await openAssistantOnFreshConversation(page);
    const convId = await activeConversation(page, "assistant");
    await sendAndWaitForFinish(
      page,
      win,
      "assistant",
      script({
        runs: [
          [{ text: "Snow poem one" }],
          [{ error: "the provider fell over (scripted)" }],
          [{ text: "Snow poem three" }],
          [{ error: "the provider fell over again (scripted)" }],
        ],
        turns: [{ text: "later runs" }],
      }),
    );
    const userId = async () =>
      ((await (await page.request.get(`/api/assistant/conversations/${convId}/messages`)).json()) as { messages: { id: string; role: string }[] }).messages.find(
        (m) => m.role === "user",
      )!.id;
    const before = await userId();

    // The regenerate fails: the error card is the reply, the kept version is one arrow away.
    await press(lastReply(win).getByRole("button", { name: "Regenerate response" }));
    const card = win.getByTestId("error-card");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await idle(page, convId);
    await expect(card.getByTestId("reply-versions-count")).toHaveText("– / 1");
    await expect(card.getByTestId("error-retry")).toBeVisible();

    // C-7: Retry REGENERATES — the user's message is the same one, and the version stayed.
    await press(card.getByTestId("error-retry"));
    await expect(lastReply(win)).toContainText("Snow poem three", { timeout: 30_000 });
    await idle(page, convId);
    await expect(count(win)).toHaveText("2 / 2");
    expect(await userId(), "Retry edited the user's message away").toBe(before);

    // Fails again: – / 2; ‹ brings the newest version back and the card goes (C-4).
    await press(lastReply(win).getByRole("button", { name: "Regenerate response" }));
    await expect(win.getByTestId("error-card")).toBeVisible({ timeout: 30_000 });
    await idle(page, convId);
    await expect(win.getByTestId("error-card").getByTestId("reply-versions-count")).toHaveText("– / 2");
    await press(win.getByTestId("error-card").getByRole("button", { name: "Previous version" }));
    await expect(win.getByTestId("error-card")).toHaveCount(0);
    await expect(lastReply(win)).toContainText("Snow poem three");
    await expect(count(win)).toHaveText("2 / 2");
  });
});
