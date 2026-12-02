import { test, expect, type Page } from "@playwright/test";

// 049-chat-steering US1/US2/US3 — steering a run that is already in flight, and
// seeing concurrent runs in the list.
//
// What this reproduces on the pre-049 build:
//   - the composer was DISABLED mid-run (`canSend = !busy && …`), and the one
//     send funnel answered 409 for any non-edit send into an active run, so a
//     mid-run correction was simply impossible — the first test below cannot
//     even type its message there;
//   - the conversation list had no notion of run status at all, so no dot could
//     light and no background completion could be announced.
//
// Determinism comes from the env-gated scripted provider (BOS_E2E_SCRIPTED=1,
// set by playwright.config.ts's webServer env — src/lib/assistant/
// e2e-provider.ts). Without it these messages reach a REAL model.
//
// `echoUser` on a scripted turn makes "did the model's NEXT turn actually see
// the steer?" observable: the script is picked from the message that STARTED
// the run, so the turn has to report its own context back for SC-003 to be
// assertable from the transcript.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

// A scripted turn streams `ceil(text.length / deltas)`-sized chunks with
// `delayMs` between them, so it lasts min(deltas, text.length) × delayMs. This
// filler buys turn 2 a predictable ~30s of streaming, which is the window the
// tests steer into.
const FILLER = "- ".repeat(60);

/** THREE turns: park on the first tool result, steer during turn 2's long
 *  stream, and let turn 3 echo back the user message it can see. The third turn
 *  is what makes "the model's NEXT turn saw it" observable — a steer sent during
 *  the FINAL turn can only ever take the FR-010 flush path, which is a different
 *  requirement. */
const steerableRun = (marker: string) =>
  script([
    { text: `starting ${marker}`, tools: [{ name: "bos_app_list", args: {} }] },
    { text: `holding ${marker} ${FILLER}`, deltas: 60, delayMs: 500, tools: [{ name: "bos_app_list", args: {} }] },
    { text: `${marker} done `, echoUser: true },
  ]);

/** A tool step then a stream of a chosen length — long enough to still be
 *  running when the test switches away from it. */
const longRun = (marker: string, deltas = 50, delayMs = 350) =>
  script([
    { text: `starting ${marker}`, tools: [{ name: "bos_app_list", args: {} }] },
    { text: `${marker} finished ${FILLER}`, deltas, delayMs },
  ]);

const QUICK = script([{ text: "quick answer" }]);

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

async function activeConversationId(page: Page): Promise<string> {
  return page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");
}

/** What is actually PERSISTED, straight off the VFS (not through the sanitizing
 *  viewer GET, so the assertions below are about the transcript itself). */
async function persisted(
  page: Page,
  convId: string,
): Promise<{ role?: string; content?: string; injected?: boolean; toolCalls?: { id: string }[]; toolCallId?: string }[]> {
  const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${convId}.json`)}`);
  const body = await res.json().catch(() => ({}));
  if (typeof body?.content !== "string") return [];
  return JSON.parse(body.content).messages ?? [];
}

/** Nothing before `idx` is an unanswered tool call — i.e. the injection landed
 *  after the last SETTLED tool result and never inside a tool step. */
function expectSettledBefore(
  msgs: { role?: string; content?: string; toolCalls?: { id: string }[]; toolCallId?: string }[],
  idx: number,
): void {
  const answered = new Set(msgs.slice(0, idx).filter((m) => m.role === "tool").map((m) => m.toolCallId));
  for (const m of msgs.slice(0, idx)) {
    for (const tc of m.toolCalls ?? []) {
      expect(answered.has(tc.id), `tool call ${tc.id} was still open when the steer was persisted`).toBe(true);
    }
  }
}

async function activeRunId(page: Page, convId: string): Promise<string | null> {
  const r = await page.request.get(`/api/assistant/runs?conversationId=${convId}`).then((x) => x.json());
  return r.runId ?? null;
}

/** Start a run and wait until it is parked mid-flight: the tool result is
 *  persisted and the run is still live. */
async function startAndPark(page: Page, task: string): Promise<string> {
  await page.getByTestId("window-chat").getByTestId("chat-textarea").fill(task);
  await page.getByTestId("window-chat").getByTestId("chat-send-button").click();
  const convId = await activeConversationId(page);
  expect(convId).toBeTruthy();
  await expect.poll(async () => (await persisted(page, convId)).at(-1)?.role, { timeout: 60000 }).toBe("tool");
  expect(await activeRunId(page, convId)).toBeTruthy();
  return convId;
}

test.describe("049 chat steering", () => {
  // Windows launch at 80% of the viewport, centered; on the default 720p
  // viewport the composer sits under the dock/bell overlays, which intercept
  // clicks. A taller viewport keeps the window clear of them.
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("US1 — a mid-run message is tagged, folded into the next turn, and does not restart the run", async ({ page }) => {
    test.setTimeout(180_000);
    const win = page.getByTestId("window-chat");
    const marker = `STEER-${Date.now()}`;

    await openAssistant(page);
    await newConversation(page);
    const convId = await startAndPark(page, steerableRun(marker));
    const runBefore = await activeRunId(page, convId);

    // FR-001: the composer is usable while the run is live — on the unfixed
    // build the send button is disabled here and this click does nothing.
    await expect(win.getByTestId("steering-hint")).toBeVisible({ timeout: 10000 });
    const correction = `use X instead of Y ${marker}`;
    await win.getByTestId("chat-textarea").fill(correction);
    await win.getByTestId("chat-send-button").click();

    // FR-008/FR-009: rendered immediately, tagged, without waiting for the turn.
    await expect(win.getByTestId("steering-tag").first()).toBeVisible({ timeout: 10000 });
    await expect(win.getByText(correction).first()).toBeVisible({ timeout: 10000 });

    // FR-005: the run was NOT restarted or cancelled — same run id.
    expect(await activeRunId(page, convId)).toBe(runBefore);

    // SC-003: the NEXT model turn saw the correction (the scripted turn echoes
    // the last user message in its context back into its text).
    await expect
      .poll(async () => JSON.stringify(await persisted(page, convId)), { timeout: 90000 })
      .toContain(`[saw: ${correction}]`);

    const msgs = await persisted(page, convId);
    const users = msgs.filter((m) => m.role === "user");
    expect(users).toHaveLength(2); // the task + the steer; no restart duplicated either

    // FR-004: at a STEP BOUNDARY — after a fully settled tool step, immediately
    // before a model turn. Asserted structurally rather than by absolute index:
    // which boundary it lands on depends on when the message happened to arrive,
    // and the requirement is precisely that either one is correct.
    const steerIdx = msgs.findIndex((m) => m.content === correction);
    expect(steerIdx).toBeGreaterThan(0);
    expect(msgs[steerIdx].injected).toBe(true); // FR-009 survives a reload
    // FR-005: a plain user message, no synthetic wrapper around the text.
    expect(msgs[steerIdx].content).toBe(correction);
    expect(msgs[steerIdx + 1]?.role).toBe("assistant"); // it precedes a model turn
    expectSettledBefore(msgs, steerIdx);

    // And the tag is still there after a full reload, from the persisted marker
    // alone (the event log is long gone from this page's state).
    await page.reload();
    await page.getByTestId("dock-chat").click();
    await expect(page.getByTestId("window-chat")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("steering-tag").first()).toBeVisible({ timeout: 20000 });
  });

  test("FR-007/FR-006 — the default send is unchanged; steering an idle conversation starts a run", async ({ page }) => {
    test.setTimeout(120_000);
    await openAssistant(page);
    await newConversation(page);
    const convId = await startAndPark(page, longRun(`FUNNEL-${Date.now()}`));
    const agentId = "assistant";

    // FR-007: a PLAIN send (no mode) into an active run is still a 409.
    const plain = await page.request.post("/api/assistant/runs", {
      data: { conversationId: convId, agentId, message: "plain send" },
    });
    expect(plain.status()).toBe(409);

    // FR-003: the same send WITH mode:"steer" is accepted into the live run —
    // 200 (nothing created) and the id of the run that was already going.
    const runId = await activeRunId(page, convId);
    const steered = await page.request.post("/api/assistant/runs", {
      data: { conversationId: convId, agentId, message: "steered send", mode: "steer" },
    });
    expect(steered.status()).toBe(200);
    expect(await steered.json()).toMatchObject({ runId, steered: true });

    // FR-006: mode:"steer" into an IDLE conversation falls back to a normal run
    // (201 Created, a NEW run id).
    await newConversation(page);
    const idleConv = await activeConversationId(page);
    const fresh = await page.request.post("/api/assistant/runs", {
      data: { conversationId: idleConv, agentId, message: QUICK, mode: "steer" },
    });
    expect(fresh.status()).toBe(201);
    const freshBody = await fresh.json();
    expect(freshBody.steered).toBe(false);
    expect(freshBody.runId).toBeTruthy();
    expect(freshBody.runId).not.toBe(runId);
  });

  test("US3/FR-014 — a steer sent from a second window reaches the run and renders in both", async ({ page, browser }) => {
    test.setTimeout(180_000);
    const marker = `XWIN-${Date.now()}`;

    await openAssistant(page);
    await newConversation(page);
    const convId = await startAndPark(page, steerableRun(marker));

    // A genuinely separate window, in its OWN browser context — not a second
    // page in this one. Chromium pools sockets per profile, and each open chat
    // holds long-lived NDJSON streams (the run's events, the OS event feed); two
    // chats in one context exhaust HTTP/1.1's six-per-origin limit and the second
    // window's send then queues behind its own streams forever. That is a
    // property of the test harness over plain HTTP, not of the feature, but it
    // makes the test hang in a way that looks exactly like a lost message.
    const secondContext = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const second = await secondContext.newPage();
    await second.addInitScript((id) => localStorage.setItem("bos.activeConversation.assistant", id), convId);
    await openAssistant(second);
    await expect.poll(() => activeConversationId(second), { timeout: 15000 }).toBe(convId);

    const correction = `from the other window ${marker}`;
    await second.getByTestId("chat-textarea").fill(correction);
    await second.getByTestId("chat-send-button").click();

    // The inbox and the event log are server-side and keyed to the RUN, so the
    // window that never started it can steer it, and both windows see it.
    await expect(second.getByText(correction).first()).toBeVisible({ timeout: 20000 });
    await expect(page.getByText(correction).first()).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("steering-tag").first()).toBeVisible({ timeout: 10000 });

    await expect
      .poll(async () => JSON.stringify(await persisted(page, convId)), { timeout: 90000 })
      .toContain(`[saw: ${correction}]`);
    await secondContext.close();
  });

  test("US2 — the list shows a live dot per running conversation and announces a background finish", async ({ page }) => {
    test.setTimeout(240_000);
    const win = page.getByTestId("window-chat");

    await openAssistant(page);
    await newConversation(page);
    // A has to outlive starting B and the assertions below, so its stream is the
    // long one (~40s); B's is shorter.
    const convA = await startAndPark(page, longRun(`LIST-A-${Date.now()}`, 60, 700));

    // FR-012: the running conversation is marked in the list.
    await expect(win.locator(`[data-conv-id="${convA}"] [data-testid="conv-running-dot"]`)).toBeVisible({
      timeout: 15000,
    });

    // A second, independent run — and BOTH dots are lit at once (FR-011/FR-012).
    await newConversation(page);
    const convB = await startAndPark(page, longRun(`LIST-B-${Date.now()}`));
    for (const id of [convA, convB]) {
      await expect(win.locator(`[data-conv-id="${id}"] [data-testid="conv-running-dot"]`)).toBeVisible({
        timeout: 15000,
      });
    }

    // We are viewing B, so A's completion is a BACKGROUND finish (FR-013).
    expect(await activeConversationId(page)).toBe(convB);
    await expect.poll(() => activeRunId(page, convA), { timeout: 120000 }).toBeNull();

    // Scoped to THIS test's conversations by id, never by a global count: the
    // active-run scan is process-wide on purpose (that is what lets it see a
    // conversation no viewer ever attached to), so a run belonging to another
    // test in the same server can legitimately raise its own toast here.
    const toastFor = (id: string) => page.locator(`[data-testid="background-run-toast"][data-conv-id="${id}"]`);

    await expect(toastFor(convA)).toBeVisible({ timeout: 20000 });
    // …and never for the conversation on screen.
    await expect(toastFor(convB)).toHaveCount(0);
    // SC-005: exactly one for A, not one per poll.
    await expect(toastFor(convA)).toHaveCount(1);

    // FR-012: A's dot clears once its run is gone.
    await expect(win.locator(`[data-conv-id="${convA}"] [data-testid="conv-running-dot"]`)).toHaveCount(0, {
      timeout: 20000,
    });

    // Open takes us back to the finished conversation and dismisses its notice.
    await toastFor(convA).getByTestId("background-run-toast-open").click();
    await expect.poll(() => activeConversationId(page), { timeout: 15000 }).toBe(convA);
    await expect(toastFor(convA)).toHaveCount(0);
  });
});
