import { test, expect, type Page } from "@playwright/test";

// Renaming a conversation never touches its history, and a rename that did not
// stick says so.
//
//   npx playwright test e2e/conversation-rename-keeps-history.spec.ts
//
// The bug (src/lib/agent/conversations.ts): a rename was a read-modify-write of
// the conversation file from the BROWSER —
//
//   const file = (await readConversationFile(id)) ?? { ...next, messages: [] };
//   await writeConversationFile({ ...file, title });
//
// — and readConversationFile answered null for every failure, so one failed
// read wrote the conversation back with no messages. The unit tests pin each
// side (tests/assistant/conversation-meta-patch.test.ts: the route, and the
// store against a stand-in server); this drives the real panel against the
// real route, which is the boundary neither of them crosses.
//
// Both FAIL on the unfixed code: the first loses the seeded messages, the
// second shows no error.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

async function openAssistantWithContent(page: Page, marker: string): Promise<string> {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId("dock-chat").click();
  await expect(page.getByTestId("window-chat")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-textarea")).toBeVisible({ timeout: 15000 });
  await page.getByTitle(/New .*conversation/i).first().click();
  await page.waitForTimeout(400);
  await page.getByTestId("window-chat").getByTestId("chat-textarea").fill(script([{ text: marker }]));
  await page.getByTestId("window-chat").getByTestId("chat-send-button").click();
  await expect(page.getByTestId("assistant-message").last()).toContainText(marker, { timeout: 60000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-stop-button")).toHaveCount(0, { timeout: 30000 });
  return page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");
}

async function renameViaRowMenu(page: Page, convId: string, title: string): Promise<void> {
  const row = page.getByTestId("window-chat").locator(`[data-conv-id="${convId}"]`).first();
  await row.hover();
  await row.getByTestId("conv-row-menu").click();
  await row.getByTestId("conv-menu-rename").click();
  const input = row.getByLabel("Conversation title");
  await input.fill(title);
  await input.press("Enter");
}

/** The conversation file as the server has it — `page.request` is not subject
 *  to `page.route`, so this reads past any failure injected into the page. */
async function fileOnServer(page: Page, convId: string): Promise<{ title?: string; messages?: unknown[] }> {
  const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${convId}.json`)}`);
  expect(res.ok()).toBe(true);
  return JSON.parse((await res.json()).content);
}

test.describe("renaming a conversation", () => {
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("keeps its history even when the browser cannot read the file", async ({ page }) => {
    const marker = `RENAME-KEEPS-${Date.now()}`;
    const convId = await openAssistantWithContent(page, marker);
    expect(convId).toBeTruthy();
    const before = await fileOnServer(page, convId);
    expect(JSON.stringify(before.messages)).toContain(marker);

    // Every read of a conversation file from the page now fails.
    await page.route(
      (url) => url.pathname === "/api/fs" && url.searchParams.get("op") === "read" && (url.searchParams.get("path") ?? "").includes("/Chats/"),
      (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "injected read failure" }) }),
    );

    const title = `Renamed ${Date.now()}`;
    await renameViaRowMenu(page, convId, title);

    await expect(async () => {
      const after = await fileOnServer(page, convId);
      expect(after.title).toBe(title);
      expect(after.messages).toEqual(before.messages);
    }).toPass({ timeout: 10000 });
    await expect(page.getByTestId("conversation-store-error")).toHaveCount(0);
  });

  test("that fails to save is shown, not just drawn", async ({ page }) => {
    const convId = await openAssistantWithContent(page, `RENAME-FAILS-${Date.now()}`);
    const before = await fileOnServer(page, convId);

    await page.route(`**/api/assistant/conversations/${convId}`, (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "injected save failure" }) })
        : route.continue(),
    );
    await renameViaRowMenu(page, convId, `Never saved ${Date.now()}`);

    const banner = page.getByTestId("conversation-store-error");
    await expect(banner).toBeVisible({ timeout: 10000 });
    await expect(banner).toContainText("Could not rename the conversation");
    await expect(banner).toContainText("injected save failure");
    expect((await fileOnServer(page, convId)).title).toBe(before.title);

    await banner.getByTitle("Dismiss").click();
    await expect(banner).toHaveCount(0);
  });
});
