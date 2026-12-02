import { test, expect } from "./fixtures";
import { openAssistantOnFreshConversation } from "./_chat";

// A failed attachment upload is said, not swallowed. ChatInputV2 saves each
// attached file to the VFS (POST /api/attachments) for the path the transcript
// keeps, and swallowed every failure of that save:
//
//   try { …fetch("/api/attachments", …).then((r) => r.json()); vfsPath = res?.vfsPath; }
//   catch { /* upload is best-effort */ }
//
// — a non-OK answer was not even a failure. The file was attached anyway with
// no path, so the transcript held its bytes inline (src/lib/assistant/
// attachments.ts: "megabytes larger than it claims to be"), and nobody was
// told. Now the composer says which file could not be attached, and why, and
// does not attach it.
//
//   npm run e2e:rig run -- e2e/assistant-attachment-upload.spec.ts

test.describe("attaching a file to an Assistant message", () => {
  // The composer sits under the dock on the default 720p viewport (as 049).
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("an upload the server refuses is reported, and the file is not attached", async ({ page }) => {
    await page.route("**/api/attachments", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) }),
    );
    const win = await openAssistantOnFreshConversation(page);

    await win.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fixture") });

    await expect(win.getByText(/notes\.pdf.*disk full/)).toBeVisible();
    await expect(win.getByTestId("attachment-chips").getByText("notes.pdf")).toHaveCount(0);
  });

  test("an upload the server accepts is attached", async ({ page }) => {
    const win = await openAssistantOnFreshConversation(page);

    await win.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fixture") });

    await expect(win.getByTestId("attachment-chips").getByText("notes.pdf")).toBeVisible();
  });
});
