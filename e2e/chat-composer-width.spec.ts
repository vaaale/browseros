import { test, expect } from "@playwright/test";
import { openAssistantOnFreshConversation } from "./_chat";

// The composer's text uses the composer's whole width.
//
//   npm run test:e2e -- e2e/chat-composer-width.spec.ts
//
// Reported by Alex (2026-11-21, screenshot): typed text started a hand's width
// in from the left of the Assistant's / Build Studio's input. ChatInputV2 laid
// the attach, mic, speaker and reasoning-effort controls, the textarea
// (`flex-1`) and Stop/Send out in ONE flex row, so the textarea began after the
// controls — 163 px into a 796 px composer, measured in a real render. The
// controls now sit in their own row under a full-width textarea.

test("typed text starts at the composer's left edge and spans its width", async ({ page }) => {
  await page.goto("/");
  const chat = await openAssistantOnFreshConversation(page);
  const textarea = chat.getByTestId("chat-textarea");
  await textarea.fill("This is not indented");
  const box = await chat.getByTestId("chat-composer").boundingBox();
  const text = await textarea.boundingBox();
  if (!box || !text) throw new Error("the composer or its textarea is not laid out");
  expect(text.x - box.x, "only the composer's own padding before the text").toBeLessThanOrEqual(16);
  expect(text.width, "the text spans the composer, less its padding").toBeGreaterThanOrEqual(box.width - 32);
});
