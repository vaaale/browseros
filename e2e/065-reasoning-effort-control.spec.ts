import { test, expect } from "./fixtures";
import type { Locator, Page } from "@playwright/test";
import { startModelStub, type ModelStub } from "../tests/agent/_model-stub";
import { openAssistantOnFreshConversation, sendAndWaitForFinish, activeConversation } from "./_chat";

// Reasoning effort, end to end (065 FR-001 – FR-009, SC-001 – SC-004).
//
//   npm run test:e2e -- e2e/065-reasoning-effort-control.spec.ts
//
// The unit tests prove each layer: the capability table, the provider file,
// the PATCH route, the resolution inside `callModel`. Only a browser can prove
// the three things between them, and each one is a claim the unit tests
// structurally cannot make:
//
//   1. the Settings subsection's dropdown reaches `provider.json` and comes
//      BACK — a value that saves but does not reload is one the user cannot
//      tell is set (AGENTS.md §1.4: "the UI shows X" is a claim about pixels);
//   2. the Brain button in the composer's CONTROLS ROW opens its menu and
//      writes the conversation's override, and "Use default" REMOVES it rather
//      than freezing today's default into it — FR-004's "alongside the mic,
//      speaker and camera" is a claim about pixels, which only a browser can
//      check (AGENTS.md §1.4);
//   3. the chosen level reaches the actual request body — through the run
//      route, the loop, the turn and the converter, none of which is obliged
//      to carry it and any one of which could drop it in silence.
//
// A REAL provider, not the rig's scripted turn: `@@e2e` scripting replaces
// `streamModelTurn` outright, so a scripted run never reaches the converter
// that builds the body this spec is about. The stub is a loopback server the
// test owns, so `stub.requests` IS the wire — not a report of it.
//
// SERIAL: every test here changes the instance-wide provider default, and
// they read each other's wire.

test.describe.configure({ mode: "serial" });
// Windows launch at 80% of the viewport, centered; on the default 720p
// viewport the composer — and the menu that opens upwards out of its controls
// row — sit under the dock/bell overlays, which intercept clicks. A taller
// viewport keeps the window clear of them (same reason as 049).
test.use({ viewport: { width: 1600, height: 1000 } });

let stub: ModelStub;
/** The provider config as it was. This spec repoints the whole instance. */
let previousProvider: Record<string, unknown> | undefined;

/** The body of the chat turn whose user message is exactly `text`.
 *
 *  Addressed by its own message, and by an EXACT match, for two reasons that
 *  both produce the same wrong answer otherwise:
 *
 *    - the provider setting is instance-wide, so any other spec's run reaches
 *      this stub too while this one is in flight — "the last request" would
 *      then be somebody else's;
 *    - BOS generates a conversation TITLE after the reply, through the same
 *      provider, with the user's message quoted inside its prompt. That call
 *      carries the marker and the provider default, so a substring match
 *      would read the title call's effort as the chat turn's and the override
 *      tests would pass while the override did nothing.
 */
function requestFor(text: string): Record<string, unknown> {
  const mine = stub.requests.filter((r) => {
    const messages = r.body.messages as { role?: string; content?: unknown }[] | undefined;
    return !!messages?.some((m) => m.role === "user" && typeof m.content === "string" && m.content.trim() === text);
  });
  expect(mine.length, `no chat turn carrying "${text}" reached the stub`).toBeGreaterThan(0);
  return mine[mine.length - 1].body;
}

/** A message only this test sends, so its request is findable among everyone
 *  else's. */
const marker = (what: string) => `065-${what}-${Date.now().toString(36)}`;

test.beforeAll(async ({ request }) => {
  stub = await startModelStub(() => ({ text: ["ok"] }));
  previousProvider = ((await (await request.get("/api/agent/provider")).json()) as { config?: Record<string, unknown> }).config;
  // openai-compatible: its wire name for this is the flat `reasoning_effort`,
  // and it is the type a self-hosted BOS is most often pointed at.
  const pointed = await request.patch("/api/agent/provider", {
    data: { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "stub-key", model: "stub-model", maxTokens: 512 },
  });
  expect(pointed.ok(), await pointed.text()).toBe(true);
});

test.afterAll(async ({ request }) => {
  if (previousProvider) {
    await request.patch("/api/agent/provider", {
      data: {
        provider: previousProvider.provider,
        baseUrl: previousProvider.baseUrl ?? "",
        model: previousProvider.model,
        maxTokens: previousProvider.maxTokens ?? null,
        reasoningEffort: previousProvider.reasoningEffort ?? null,
      },
    });
  }
  await stub?.close();
});

async function openAiProvider(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click({ timeout: 20_000 });
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible({ timeout: 20_000 });
  await win.getByRole("button", { name: "AI Provider" }).click();
  await expect(win.getByTestId("provider-reasoning-effort")).toBeVisible({ timeout: 20_000 });
  return win;
}

/** Save the provider form and return what the PATCH sent and what came back,
 *  so a lost value says WHICH HALF lost it. */
async function save(page: Page, win: Locator): Promise<{ sent: unknown; stored: unknown }> {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/agent/provider") && r.request().method() === "PATCH"),
    win.getByRole("button", { name: "Save", exact: true }).click(),
  ]);
  expect(res.ok(), await res.text()).toBe(true);
  return {
    sent: (res.request().postDataJSON() as { reasoningEffort?: unknown }).reasoningEffort,
    stored: ((await res.json()) as { config: { reasoningEffort?: unknown } }).config.reasoningEffort,
  };
}

/** Choose a level through the Brain button in the composer's controls row —
 *  the control as the user actually reaches it, menu and all (FR-004). The
 *  `"default"` row is the CLEAR, which stores no override.
 *
 *  Every override below goes through here rather than through the PATCH route:
 *  a test that writes the override itself proves the server and leaves the one
 *  thing this spec exists for — that the button in the row is wired to it —
 *  unproven. */
async function chooseReasoning(win: Locator, option: "default" | "none" | "low" | "medium" | "high"): Promise<void> {
  const button = win.getByTestId("reasoning-effort-button");
  await expect(button).toBeVisible({ timeout: 20_000 });
  await button.click();
  const menu = win.getByTestId("reasoning-effort-menu");
  await expect(menu).toBeVisible({ timeout: 10_000 });
  await menu.getByTestId(`reasoning-effort-option-${option}`).click();
  await expect(menu, "the menu closes on a choice").toBeHidden();
}

// ── 1. the provider default persists (FR-001, FR-002; SC-001) ───────────────

test("the provider default saves, comes back after a reload, and clears", async ({ page }) => {
  const win = await openAiProvider(page);
  await win.getByTestId("provider-reasoning-effort").selectOption("high");

  const saving = await save(page, win);
  expect(saving.sent, "the form sends what was picked").toBe("high");
  expect(saving.stored, "the server answers with it stored").toBe("high");
  await expect(win.getByText("Saved.")).toBeVisible();

  // Across a reload — the half a save-only assertion cannot see. The form is
  // rebuilt from the server's answer, so this is the stored value on screen.
  await page.reload();
  const reloaded = await openAiProvider(page);
  await expect(reloaded.getByTestId("provider-reasoning-effort")).toHaveValue("high");
  const read = (await (await page.request.get("/api/agent/provider")).json()) as { config: { reasoningEffort?: string } };
  expect(read.config.reasoningEffort).toBe("high");

  // "None" is a real choice that stores nothing to send — it is how a user
  // turns extended reasoning back off, and it must survive a reload as such.
  await reloaded.getByTestId("provider-reasoning-effort").selectOption("none");
  expect((await save(page, reloaded)).stored).toBe("none");
  await page.reload();
  await expect((await openAiProvider(page)).getByTestId("provider-reasoning-effort")).toHaveValue("none");
});

// ── 2. the default reaches the model call (FR-003; SC-001) ──────────────────

test("a conversation with no override sends the provider default", async ({ page, request }) => {
  const set = await request.patch("/api/agent/provider", { data: { reasoningEffort: "medium" } });
  expect(set.ok(), await set.text()).toBe(true);

  const win = await openAssistantOnFreshConversation(page);
  const mark = marker("default");
  await sendAndWaitForFinish(page, win, "assistant", `hello ${mark}`);

  expect(requestFor(`hello ${mark}`).reasoning_effort, "the provider default, on the wire").toBe("medium");
});

// ── 3. the per-conversation override (FR-004 – FR-006; SC-002, SC-004) ──────

test("the conversation's control overrides the default, and reverts to it", async ({ page, request }) => {
  const set = await request.patch("/api/agent/provider", { data: { reasoningEffort: "medium" } });
  expect(set.ok(), await set.text()).toBe(true);

  const win = await openAssistantOnFreshConversation(page);
  const button = win.getByTestId("reasoning-effort-button");
  await expect(button).toBeVisible({ timeout: 20_000 });
  await button.click();
  const menu = win.getByTestId("reasoning-effort-menu");
  await expect(menu).toBeVisible({ timeout: 10_000 });
  // The first row names the default, so the user need not go and look it up to
  // know what "Use default" will do — and a fresh conversation is ON it, not
  // on the default's own level, because it has stored nothing.
  await expect(menu.getByTestId("reasoning-effort-option-default")).toHaveText(/Use default \(medium\)/);
  await expect(menu.getByTestId("reasoning-effort-option-default")).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByTestId("reasoning-effort-option-medium")).toHaveAttribute("aria-checked", "false");

  const conversationId = await activeConversation(page, "assistant");
  await menu.getByTestId("reasoning-effort-option-high").click();
  await expect(menu).toBeHidden();

  // Persisted, through the route and into the conversation's own file.
  await expect
    .poll(async () => {
      const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${conversationId}.json`)}`);
      if (!res.ok()) return undefined;
      return JSON.parse(((await res.json()) as { content: string }).content).reasoningEffort as string | undefined;
    }, { timeout: 15_000 })
    .toBe("high");

  // Re-opening shows the stored level ticked — what the button reports and
  // what the file holds are the same thing, which is the mismatch this whole
  // feature exists to make impossible.
  await button.click();
  await expect(menu.getByTestId("reasoning-effort-option-high")).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByTestId("reasoning-effort-option-default")).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(menu, "Escape closes the menu without changing anything").toBeHidden();

  // And it is what the model is actually asked for — the whole point.
  const mine = marker("override");
  await sendAndWaitForFinish(page, win, "assistant", `hello ${mine}`);
  expect(requestFor(`hello ${mine}`).reasoning_effort, "the conversation's level, not the provider's").toBe("high");

  // SC-004: a NEIGHBOUR conversation is untouched by that override and still
  // follows the default. Proven on the wire, not on the file.
  const other = await openAssistantOnFreshConversation(page);
  const theirs = marker("neighbour");
  await sendAndWaitForFinish(page, other, "assistant", `hello ${theirs}`);
  expect(requestFor(`hello ${theirs}`).reasoning_effort).toBe("medium");
});

test('"Use default" stores no override, so the default keeps moving under it', async ({ page, request }) => {
  expect((await request.patch("/api/agent/provider", { data: { reasoningEffort: "low" } })).ok()).toBe(true);

  const win = await openAssistantOnFreshConversation(page);
  const conversationId = await activeConversation(page, "assistant");

  await chooseReasoning(win, "high");
  await chooseReasoning(win, "default");

  // The key is REMOVED, not set to the current default. That is what makes
  // "Use default" mean "follow it", rather than "freeze today's value".
  const readOverride = async () => {
    const res = await page.request.get(`/api/fs?op=read&path=${encodeURIComponent(`/Documents/Chats/${conversationId}.json`)}`);
    if (!res.ok()) return "no-file";
    return "reasoningEffort" in JSON.parse(((await res.json()) as { content: string }).content) ? "present" : "absent";
  };
  await expect.poll(readOverride, { timeout: 15_000 }).toBe("absent");

  // Change the default now: this conversation follows it, because it stored
  // nothing of its own.
  expect((await request.patch("/api/agent/provider", { data: { reasoningEffort: "high" } })).ok()).toBe(true);
  const mark = marker("dynamic");
  await sendAndWaitForFinish(page, win, "assistant", `hello ${mark}`);
  expect(requestFor(`hello ${mark}`).reasoning_effort, "the NEW default, not the one in force when it was chosen").toBe("high");
});

// ── 4. none means nothing is sent (FR-011's other half) ─────────────────────

test('an override of "None" sends no reasoning parameter at all', async ({ page, request }) => {
  expect((await request.patch("/api/agent/provider", { data: { reasoningEffort: "high" } })).ok()).toBe(true);

  const win = await openAssistantOnFreshConversation(page);
  await chooseReasoning(win, "none");

  const mark = marker("none");
  await sendAndWaitForFinish(page, win, "assistant", `hello ${mark}`);
  // Not `reasoning_effort: "none"` — a field saying no is itself refused by
  // some endpoints. "Off" means the body BOS has always sent.
  expect(requestFor(`hello ${mark}`).reasoning_effort).toBeUndefined();
});

// ── 5. the button is IN the controls row (US3, FR-004) ───────────────

test("the Brain button sits in the composer's controls row, with the mic and send", async ({ page }) => {
  const win = await openAssistantOnFreshConversation(page);
  const button = win.getByTestId("reasoning-effort-button");
  await expect(button).toBeVisible({ timeout: 20_000 });

  // US3 is a claim about WHERE: "alongside the mic, speaker and camera". A
  // control that merely exists somewhere in the window satisfies no part of
  // it, so this asserts the shared parent — the composer row that also holds
  // the attach button, the mic and send — rather than mere visibility.
  const row = win.getByTestId("chat-attach-button").locator("xpath=..");
  await expect(row.getByTestId("reasoning-effort-button")).toBeVisible();
  await expect(row.getByTestId("chat-send-button")).toBeVisible();
  // The row sits in the composer, under its full-width text
  // (e2e/chat-composer-width.spec.ts) — no longer beside it.
  await expect(win.getByTestId("chat-composer").getByTestId("chat-textarea")).toBeVisible();
  await expect(row.getByTestId("chat-textarea")).toHaveCount(0);
  await expect(row.getByTestId("voice-speaker-toggle")).toBeVisible();
  // And that parent really is the COMPOSER ROW, not some ancestor that
  // trivially contains everything: the conversation selector is part of the
  // chat's header, so a row containing it would be the wrong element and the
  // four assertions above would mean nothing.
  await expect(row.getByTestId("conversation-selector")).toHaveCount(0);

  // It opens on a click, with every option one click deep: the four levels
  // and the clear.
  await button.click();
  const menu = win.getByTestId("reasoning-effort-menu");
  await expect(menu).toBeVisible({ timeout: 10_000 });
  for (const option of ["default", "none", "low", "medium", "high"]) {
    await expect(menu.getByTestId(`reasoning-effort-option-${option}`)).toBeVisible();
  }

  // And it closes again on a click outside it — a menu that can only be
  // escaped by choosing something is a trap.
  await win.getByTestId("chat-textarea").click();
  await expect(menu).toBeHidden();
});

// ── 6. the same control in Build Studio (FR-008, FR-009; SC-003) ────────────

test("the same control is in Build Studio's chat, because it is the same chat", async ({ page }) => {
  await page.getByTestId("dock-build-studio").click({ timeout: 20_000 });
  const studio = page.getByTestId("window-build-studio");
  await expect(studio).toBeVisible({ timeout: 30_000 });
  await expect(studio.getByTestId("chat-textarea")).toBeVisible({ timeout: 30_000 });
  // Same testid, same component, in the same composer row as the Assistant's
  // (FR-008, FR-009) — and it opens here too, so this is the control and not
  // merely an icon that happens to render.
  await expect(studio.getByTestId("reasoning-effort-button")).toBeVisible({ timeout: 30_000 });
  await studio.getByTestId("reasoning-effort-button").click();
  await expect(studio.getByTestId("reasoning-effort-menu")).toBeVisible({ timeout: 10_000 });
  await expect(studio.getByTestId("reasoning-effort-option-high")).toBeVisible();
});
