import { test, expect, type Page } from "@playwright/test";

// 049-chat-steering US2 / FR-011 — switching between two LIVE conversations is
// lossless.
//
// The bug this guards: `sanitizeLoadedMessages` (src/lib/agent/
// conversations-sanitize.ts) makes a STALE mid-run tail inert by appending
//   _(The previous turn was interrupted before the assistant replied. …)_
// so a reopened conversation can never auto-resume a turn (see
// e2e/no-uncommanded-run.spec.ts). It had no notion of run status — and the
// agent loop persists after every step, so a perfectly healthy RUNNING
// conversation is also "unsettled" mid-run (tail = a tool result). Switching
// to one therefore injected that note into a live transcript, through
// openConversation() → GET /api/assistant/conversations/<id>/messages.
//
// Both runs here are parked mid-stream on purpose: each script's first turn
// makes a tool call (so the persisted tail becomes a tool result — the exact
// trigger), and its second turn streams slowly enough to still be running
// while we switch A → B → A.
//
// Determinism comes from the env-gated scripted provider (BOS_E2E_SCRIPTED=1,
// set by playwright.config.ts's webServer env — src/lib/assistant/
// e2e-provider.ts). Without it these messages would reach a REAL model.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

const NOTE_RE = /interrupted before the assistant replied/;

/** A run that calls a tool, then streams for ~20s — long enough to switch away
 *  from and back to while it is still going. */
const longRun = (marker: string) =>
  script([
    { text: `starting ${marker}`, tools: [{ name: "bos_app_list", args: {} }] },
    { text: `${marker} finished after a long stream`, deltas: 60, delayMs: 500 },
  ]);

async function openAssistant(page: Page): Promise<void> {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible().catch(() => false)) await skip.click().catch(() => {});
  await page.getByTestId("dock-chat").click();
  await expect(page.getByTestId("window-chat")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-textarea")).toBeVisible({ timeout: 15000 });
}

async function newConversation(page: Page): Promise<void> {
  await page.getByTitle(/New .*conversation/i).first().click();
  await page.waitForTimeout(400);
}

/** Absence is only meaningful once the freshly-loaded transcript has finished
 *  rendering; see the call sites. */
async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(2500);
}

async function activeConversationId(page: Page): Promise<string> {
  return page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");
}

/** What the VIEWER is served — the path under test. */
async function transcript(page: Page, convId: string): Promise<{ role?: string; content?: unknown }[]> {
  const res = await page.request.get(`/api/assistant/conversations/${convId}/messages`);
  return (await res.json()).messages ?? [];
}

/** What is actually PERSISTED, read straight off the VFS. The preconditions
 *  below must not go through the sanitizing GET above: on the unfixed build
 *  that GET already appends the note, so a "tail is a tool result" check made
 *  through it can never be true and the test fails before reaching its real
 *  assertion. */
async function persisted(page: Page, convId: string): Promise<{ role?: string }[]> {
  const path = `/Documents/Chats/${convId}.json`;
  const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(path)}`);
  const body = await res.json().catch(() => ({}));
  if (typeof body?.content !== "string") return [];
  return (JSON.parse(body.content).messages ?? []) as { role?: string }[];
}

/** Start a long run in the CURRENT conversation and wait until the server has
 *  persisted its tool result — i.e. the transcript now ends mid-run while the
 *  run is still live, which is the state that used to be misread as stale. */
async function startLongRunAndParkMidRun(page: Page, marker: string): Promise<string> {
  await page.getByTestId("window-chat").getByTestId("chat-textarea").fill(longRun(marker));
  await page.getByTestId("window-chat").getByTestId("chat-send-button").click();
  const convId = await activeConversationId(page);
  expect(convId).toBeTruthy();

  await expect
    .poll(async () => (await persisted(page, convId)).at(-1)?.role, { timeout: 60000 })
    .toBe("tool");
  // Still live — the second turn is streaming.
  const run = await page.request.get(`/api/assistant/runs?conversationId=${convId}`).then((r) => r.json());
  expect(run.runId).toBeTruthy();
  return convId;
}

test.describe("049 concurrent conversations — switching between live runs", () => {
  // Windows launch at 80% of the viewport, centered; on the default 720p
  // viewport the composer sits under the dock/bell overlays, which intercept
  // clicks. A taller viewport keeps the window clear of them.
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("switching A → B → A never shows an interruption note and loses nothing", async ({ page }) => {
    test.setTimeout(180_000);
    const win = page.getByTestId("window-chat");
    const markerA = `CONV-A-${Date.now()}`;
    const markerB = `CONV-B-${Date.now()}`;

    await openAssistant(page);
    await newConversation(page);
    const convA = await startLongRunAndParkMidRun(page, markerA);

    // Second conversation, second independent run (FR-011: A is untouched).
    await newConversation(page);
    const convB = await startLongRunAndParkMidRun(page, markerB);

    // Both runs are genuinely live at the same time.
    for (const id of [convA, convB]) {
      const run = await page.request.get(`/api/assistant/runs?conversationId=${id}`).then((r) => r.json());
      expect(run.runId, `${id} should still be running`).toBeTruthy();
    }

    // ── Switch back to A while BOTH runs are live. ──
    await win.locator(`[data-conv-id="${convA}"]`).first().click();
    await expect(win.getByTestId("chat-textarea")).toBeVisible({ timeout: 10000 });
    await expect.poll(() => activeConversationId(page), { timeout: 10000 }).toBe(convA);

    // A's transcript is back on screen and A is still shown as running. Assert
    // this BEFORE the note check: `toHaveCount(0)` passes trivially against a
    // pane that has not rendered the loaded history yet.
    await expect(win.getByText(`starting ${markerA}`).first()).toBeVisible({ timeout: 15000 });
    await expect(win.getByTestId("chat-stop-button")).toBeVisible({ timeout: 10000 });
    // The regression: an "interrupted" note in a conversation that is running.
    // Let the pane settle first — an absence matcher resolves on its first poll,
    // and on the unfixed build the note renders a beat after the rest of the
    // loaded history, so an immediate toHaveCount(0) passes even though the note
    // does arrive (verified against the unfixed build).
    await settle(page);
    await expect(win.getByText(NOTE_RE)).toHaveCount(0);
    expect(JSON.stringify(await transcript(page, convA))).not.toMatch(NOTE_RE);

    // ── And back to B: lossless, no note (US2 acceptance 4). ──
    await win.locator(`[data-conv-id="${convB}"]`).first().click();
    await expect.poll(() => activeConversationId(page), { timeout: 10000 }).toBe(convB);
    await expect(win.getByText(`starting ${markerB}`).first()).toBeVisible({ timeout: 15000 });
    await settle(page);
    await expect(win.getByText(NOTE_RE)).toHaveCount(0);
    expect(JSON.stringify(await transcript(page, convB))).not.toMatch(NOTE_RE);

    // ── Neither run was killed or truncated by the switching. ──
    await expect(win.getByTestId("assistant-message").last()).toContainText("finished after a long stream", {
      timeout: 90000,
    });
    for (const [id, marker] of [[convA, markerA], [convB, markerB]] as const) {
      await expect
        .poll(async () => JSON.stringify(await transcript(page, id)), { timeout: 90000 })
        .toContain(`${marker} finished after a long stream`);
      const msgs = await transcript(page, id);
      expect(JSON.stringify(msgs)).not.toMatch(NOTE_RE);
      expect(msgs.filter((m) => m.role === "user")).toHaveLength(1); // no restart
    }
  });
});
