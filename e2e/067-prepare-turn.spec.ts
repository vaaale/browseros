import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// prepareTurn across the boundaries a unit test cannot cross (spec 067 FR-002,
// FR-003, FR-004, US2, US3; design §8a; tasks T042).
//
//   npm run e2e:rig run -- e2e/067-prepare-turn.spec.ts
//
// The unit suite proves each piece in one process (tests/assistant/
// prepare-turn.test.ts, hook-signal.test.ts, run-failure.test.ts,
// chat-store-preparing.test.ts). Only a real page shows the chain: a
// preparation LONGER than the 15 s every other hook gets, its progress drawn
// as "Preparing…" in the Assistant, a Stop clicked in the browser reaching the
// hook's signal on the server, and a failure's fields on the run's events.
//
// The fixture is a file-marketplace item whose one hook set is scoped to BOS's
// chats — so while it is installed EVERY BOS chat run on the rig selects it,
// which is why this spec runs in `desktop-global` (playwright.config.ts). Its
// prepareTurn acts only on a run whose message says `prep:<mode>` and returns
// at once otherwise.

const SOURCE = path.join(rigRoot(process.env), "e2e-067-prep-market");
const MARKET = "e2e-067-prep-market";
const ITEM = "e2e-067-prep";
const SET = `${ITEM}:turn`;
const CAUSE = "the e2e preparation failed on purpose";

const PLUGIN = `module.exports = function (sdk) {
  const g = globalThis.__e2e067 ??= { calls: [], signal: null };
  const id = ${JSON.stringify(ITEM)};
  sdk.registerRoute(id, "GET", "/recorded", async () => Response.json(g));
  sdk.registerRoute(id, "POST", "/reset", async () => { g.calls = []; g.signal = null; return Response.json({ ok: true }); });
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
  return { activate: async () => {
    sdk.registerHooks({
      id: "turn",
      name: "E2E preparation",
      scope: { owners: ["bos"], runKinds: ["chat"] },
      budgets: { prepareTurn: 60000 },
      hooks: {
        prepareTurn: async (view, ctx) => {
          const last = [...view].reverse().find((m) => m.role === "user");
          const mode = (/prep:(long|wait|fail)/.exec((last && last.content) || "") || [])[1];
          if (!mode) return;
          g.calls.push({ mode, runId: ctx.runId });
          if (mode === "fail") throw new Error(${JSON.stringify(CAUSE)});
          if (mode === "long") {
            for (let i = 1; i <= 8; i++) {
              ctx.progress("step " + i + " of 8");
              await sleep(2000, ctx.signal);
            }
            return;
          }
          ctx.progress("waiting for Stop");
          try {
            await sleep(50000, ctx.signal);
          } catch (err) {
            g.signal = { aborted: ctx.signal.aborted, reason: ctx.signal.reason && ctx.signal.reason.name };
            throw err;
          }
        },
      },
    });
  } };
};
`;

function writeMarket() {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/plugin/bos-plugin.json`, JSON.stringify({ id: ITEM, name: ITEM, version: "1.0.0", entry: "index.js" }));
  write(`items/${ITEM}/plugin/index.js`, PLUGIN);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E Prepare Market",
      version: "1",
      items: [{ id: ITEM, name: "E2E Prepare", description: "a hook set that prepares BOS chats on request", serverPlugin: { entrypoint: `items/${ITEM}/plugin`, version: "1.0.0" } }],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

type Recorded = { calls: { mode: string; runId: string }[]; signal: { aborted: boolean; reason?: string } | null };
const recorded = async (request: APIRequestContext): Promise<Recorded> => (await request.get(`/api/plugin/${ITEM}/recorded`)).json();
/** The mode on the first line; the scripted reply on the next (the provider reads `@@e2e` on any line). */
const message = (mode: string, reply: string) => `prep:${mode}\n@@e2e ${JSON.stringify({ turns: [{ text: reply, deltas: 4, delayMs: 60 }] })}`;

async function freshChat(page: Page) {
  await page.goto("/");
  const skip = page.getByRole("button", { name: "Skip" });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId("dock-chat").click({ timeout: 20_000 });
  const chat = page.getByTestId("window-chat");
  await expect(chat.getByTestId("chat-textarea")).toBeVisible({ timeout: 15_000 });
  // Its own conversation (testing.md: a chat e2e test owns its conversation).
  await page.getByTitle(/New .*conversation/i).first().click();
  return chat;
}

async function send(page: Page, text: string) {
  const chat = page.getByTestId("window-chat");
  await chat.getByTestId("chat-textarea").fill(text);
  await chat.getByTestId("chat-textarea").press("Enter");
}

const activeConversation = (page: Page) => page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");

/** A finished run's events, from the run's own events route. */
async function runEvents(request: APIRequestContext, runId: string): Promise<{ type: string; [k: string]: unknown }[]> {
  const res = await request.get(`/api/assistant/runs/${runId}/events`);
  expect(res.status()).toBe(200);
  return (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.type !== "ping");
}

test.describe.configure({ mode: "serial" });

test.describe("prepareTurn (067)", () => {
  test.beforeAll(async ({ request }) => {
    writeMarket();
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
  });

  test.beforeEach(async ({ request }) => {
    await request.post(`/api/plugin/${ITEM}/reset`);
  });

  test.afterAll(async ({ request }) => {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("a 16 s preparation under its 60 s budget: 'Preparing… step n of 8' advances, then the reply streams (US2 AS-1, AS-3)", async ({ page }) => {
    test.setTimeout(90_000);
    const chat = await freshChat(page);
    await send(page, message("long", "Prepared, and here is the answer."));

    const row = chat.getByTestId("turn-preparing");
    await expect(row).toContainText("Preparing… step 1 of 8", { timeout: 20_000 });
    await expect(row).toContainText("step 3 of 8", { timeout: 10_000 });
    // Longer than the 15 s every other hook gets — and it still completes.
    await expect(chat.getByTestId("assistant-message").last()).toContainText("Prepared, and here is the answer.", { timeout: 40_000 });
    await expect(row).toHaveCount(0);
  });

  test("Stop during a preparation aborts the hook's signal: 'Stopped.' at once, and no model turn began (US2 AS-2, FR-003)", async ({ page, request }) => {
    test.setTimeout(60_000);
    const chat = await freshChat(page);
    await send(page, message("wait", "never said"));
    await expect(chat.getByTestId("turn-preparing")).toContainText("Preparing… waiting for Stop", { timeout: 20_000 });

    const conversationId = await activeConversation(page);
    const { runId } = (await (await request.get(`/api/assistant/runs?conversationId=${conversationId}`)).json()) as { runId: string };
    expect(runId).toBeTruthy();

    await chat.getByTestId("chat-stop-button").click();
    await expect(chat.getByText("Stopped.", { exact: true })).toBeVisible({ timeout: 1_500 });
    await expect(chat.getByTestId("turn-preparing")).toHaveCount(0);

    await expect.poll(async () => (await recorded(request)).signal).toEqual({ aborted: true, reason: "AbortError" });
    const events = await runEvents(request, runId);
    expect(events.at(-1)).toMatchObject({ type: "run_finished", reason: "cancelled" });
    expect(events.some((e) => e.type === "step_started"), "the model was never asked").toBe(false);
  });

  test("a preparation that throws fails the run: run_finished names the set, the hook and the cause (US3)", async ({ request }) => {
    const conversationId = `e2e-067-fail-${Date.now().toString(36)}`;
    const started = await request.post("/api/assistant/runs", { data: { conversationId, agentId: "assistant", message: message("fail", "never said") } });
    expect(started.status(), await started.text()).toBe(201);
    const { runId } = (await started.json()) as { runId: string };

    let finished: { type: string; [k: string]: unknown } | undefined;
    await expect
      .poll(async () => {
        finished = (await runEvents(request, runId)).find((e) => e.type === "run_finished");
        return finished?.reason;
      }, { timeout: 20_000 })
      .toBe("error");
    expect(finished!.failure).toEqual({ kind: "hook", set: SET, hook: "prepareTurn", cause: CAUSE });
    expect(finished!.error).toBe(`hook prepareTurn of ${SET} failed: ${CAUSE}`);
  });
});
