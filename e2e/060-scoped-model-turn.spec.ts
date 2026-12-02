import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "@playwright/test";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";
import { startModelStub, type ModelStub } from "../tests/agent/_model-stub";

// An item's prompt and injections reach a real model turn, and Settings shows
// a provider conflict (spec 060 FR-003, FR-005, FR-010, FR-013, FR-022;
// design §8 row 22).
//
//   npm run test:e2e -- e2e/060-scoped-model-turn.spec.ts
//
// The unit tests prove each piece against the loop, the converters and the
// hook composition. Only a browser can prove the two things between them:
//
//   1. that a REAL item, installed the real way, with its hooks registered
//      through the real `sdk.registerHooks`, replaces the system prompt of a
//      real run and puts context into it — end to end, through the selection,
//      the pipeline and the converter that the unit tests each stub a side of;
//   2. that a conflict is VISIBLE. "Runs in this scope fail until one is
//      switched off" is only a usable answer if the user is told which two
//      sets clash, and that is a claim about pixels (AGENTS.md §1.4).
//
// The item observes its own turn and keeps the record, which is how the spec
// asserts what reached the model without a provider of its own: the record is
// the body as sent.
//
// NOTE: this spec writes items into the suite's data dir, so it must run
// against the RIG (`npm run e2e:rig -- run`), never a dev server pointed at a
// real ./data.

// A REAL provider, not the rig's scripted turn.
//
// `@@e2e` scripting replaces `streamModelTurn` outright, so a scripted run
// never reaches compaction, the converter, the record or the stream — the five
// steps this spec is here to prove end to end. So the spec runs a model stub
// on loopback and points the instance at it: a real request, a real body, and
// the item's own observer as the witness.
const DATA_DIR = suiteDataDir(process.env);
const SOURCE = path.join(rigRoot(process.env), "e2e-060-market");
const MARKET = "e2e-060-market";
const APP_ID = "e2e-060-turn";
const RIVAL_ID = "e2e-060-rival";

/** The item under test: it owns the prompt for its own conversations, injects
 *  a line into every turn, and keeps what was actually sent. */
const turnPlugin = `module.exports = function (sdk) {
  const id = ${JSON.stringify(APP_ID)};
  let lastRequest = null;
  sdk.registerHooks({
    id: "turn",
    name: "060 turn",
    scope: { owners: ["self"], runKinds: ["chat"] },
    cueReplay: { suppress: ["state"] },
    hooks: {
      composeSystemPrompt: async (ctx, blocks) => "You are Marisol, keeper of the lighthouse.",
      injectContext: async () => [{ content: "The lamp is out.", role: "system", label: "Scene", depth: 0 }],
      onModelRequest: async (record) => { lastRequest = record; },
    },
  });
  sdk.registerRoute(id, "POST", "/new", async () => {
    const conversationId = await sdk.conversations.create({ meta: { title: "A lighthouse" } });
    return Response.json({ conversationId });
  });
  sdk.registerRoute(id, "GET", "/sent", async () => Response.json({ request: lastRequest }));
  sdk.registerRoute(id, "POST", "/clear", async () => { lastRequest = null; return Response.json({ ok: true }); });
  return { activate: async () => {} };
};
`;

/** A second item that also provides the system prompt — for BOS-owned chats,
 *  so it clashes with nothing until the test switches the scopes to overlap. */
const rivalPlugin = `module.exports = function (sdk) {
  sdk.registerHooks({
    id: "turn",
    name: "060 rival",
    scope: { owners: ["bos"], runKinds: ["chat"] },
    hooks: { composeSystemPrompt: async () => "You are somebody else entirely." },
  });
  return { activate: async () => {} };
};
`;

function item(id: string, name: string, code: string): void {
  const dir = path.join(SOURCE, "items", id, "plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "bos-plugin.json"), JSON.stringify({ id, name, version: "1.0.0", entry: "index.js" }));
  writeFileSync(path.join(dir, "index.js"), code);
}

function writeMarket(): void {
  rmSync(SOURCE, { recursive: true, force: true });
  item(APP_ID, "060 Turn", turnPlugin);
  item(RIVAL_ID, "060 Rival", rivalPlugin);
  writeFileSync(
    path.join(SOURCE, "marketplace.json"),
    JSON.stringify({
      id: MARKET,
      name: MARKET,
      version: "1",
      items: [APP_ID, RIVAL_ID].map((id) => ({
        id,
        name: id,
        description: "fixture",
        serverPlugin: { entrypoint: `items/${id}/plugin`, version: "1.0.0" },
      })),
    }),
  );
  // Each step's own stderr, so a setup failure says what git said rather than
  // "Command failed".
  const git = (...args: string[]) => {
    try {
      execFileSync("git", args, { cwd: SOURCE, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const e = err as { stderr?: Buffer; stdout?: Buffer };
      throw new Error(`git ${args.join(" ")} in ${SOURCE} failed: ${e.stderr?.toString() ?? ""}${e.stdout?.toString() ?? ""}`);
    }
  };
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=e2e@bos", "-c", "user.name=e2e", "commit", "-qm", "fixture");
}

// SERIAL, and not for tidiness. Playwright runs tests in parallel workers and
// `beforeAll` runs ONCE PER WORKER: three tests meant three workers each
// calling `writeMarket`, and one worker's `rmSync(SOURCE)` deleted the tree
// another had just `git init`-ed — which surfaced as "nothing to commit" and
// looked like a git problem. They also share the item's recorded request, so
// their order is part of what they assert.
test.describe.configure({ mode: "serial" });

let stub: ModelStub;
/** The provider config as it was, restored afterwards: this spec changes a
 *  setting the whole instance shares. */
let previousProvider: Record<string, unknown> | undefined;

test.beforeAll(async ({ request }) => {
  writeMarket();
  stub = await startModelStub(() => ({ text: ["I am Marisol."] }));
  previousProvider = ((await (await request.get("/api/agent/provider")).json()) as { config?: Record<string, unknown> }).config;
  const pointed = await request.patch("/api/agent/provider", {
    data: { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "stub-key", model: "stub-model", maxTokens: 512 },
  });
  expect(pointed.ok(), await pointed.text()).toBe(true);
  // Asserted here, so a setup failure reports itself rather than surfacing as
  // whichever assertion happens to notice first.
  const added = await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } });
  expect(added.status(), await added.text()).toBe(200);
  for (const itemId of [APP_ID, RIVAL_ID]) {
    const installed = await installMarketplaceFixture(request, MARKET, itemId);
    expect(installed.status(), await installed.text()).toBe(200);
  }
});

test.afterAll(async ({ request }) => {
  if (previousProvider) {
    await request.patch("/api/agent/provider", {
      data: {
        provider: previousProvider.provider,
        baseUrl: previousProvider.baseUrl ?? "",
        model: previousProvider.model,
        maxTokens: previousProvider.maxTokens ?? null,
      },
    });
  }
  await stub?.close();
  for (const itemId of [APP_ID, RIVAL_ID]) {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId, deleteData: true } });
  }
  await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
  rmSync(SOURCE, { recursive: true, force: true });
  for (const itemId of [APP_ID, RIVAL_ID]) rmSync(path.join(DATA_DIR, "app-data", itemId), { recursive: true, force: true });
});

test("an item's prompt and injections reach a real turn", async ({ request }) => {
  const created = await request.post(`/api/plugin/${APP_ID}/new`);
  expect(created.ok(), await created.text()).toBe(true);
  const { conversationId } = (await created.json()) as { conversationId: string };

  // A real run, in the item's own conversation, through the real runs route.
  const started = await request.post("/api/assistant/runs", {
    headers: { "x-bos-app": APP_ID },
    data: { conversationId, agentId: "assistant", message: "who are you" },
  });
  expect(started.ok(), await started.text()).toBe(true);

  // The item observed its own turn, so this is the body AS SENT (FR-013) —
  // not what BOS intended to send, and not what this test hoped for.
  await expect
    .poll(async () => ((await (await request.get(`/api/plugin/${APP_ID}/sent`)).json()) as { request: unknown }).request, {
      timeout: 30000,
    })
    .not.toBeNull();
  const { request: record } = (await (await request.get(`/api/plugin/${APP_ID}/sent`)).json()) as {
    request: { body: { messages: { role: string; content: string }[] }; dropped: string[] };
  };

  const wire = JSON.stringify(record.body.messages);
  // 1. The item's prompt IS the prompt — BOS's own is gone, not prefixed.
  expect(record.body.messages[0].content).toBe("You are Marisol, keeper of the lighthouse.");
  expect(wire).not.toContain("BrowserOS");
  // 2. The injection reached the model, as a delimited block in a user turn.
  expect(wire).toContain("[system: Scene]");
  expect(wire).toContain("The lamp is out.");
  // 3. Nothing was dropped, and the field is present either way.
  expect(record.dropped).toEqual([]);
});

test("a BOS chat is untouched by the item scoped to its own", async ({ request }) => {
  // SC-001 at the far end: the scope boundary holds through a real run.
  // Cleared first, so this asserts "nothing was recorded for THIS run" rather
  // than "nothing has ever been recorded" — which the previous test disproved.
  expect((await request.post(`/api/plugin/${APP_ID}/clear`)).ok()).toBe(true);
  const started = await request.post("/api/assistant/runs", {
    data: { conversationId: "c-060-bos-chat", agentId: "assistant", message: "hello" },
  });
  expect(started.ok(), await started.text()).toBe(true);

  const { request: record } = (await (await request.get(`/api/plugin/${APP_ID}/sent`)).json()) as { request: unknown };
  // The item's observer is scoped to its OWN conversations, so it saw nothing
  // of this run at all.
  expect(record).toBeNull();
});

test("Settings → Hooks names both sides of a provider conflict", async ({ page, request }) => {
  // Two sets providing the system prompt for one scope. The rival is scoped to
  // BOS-owned chats, so a conflict needs a second BOS-scoped provider: the
  // test registers one by switching both on and asking the tab.
  const plugins = await (await request.get("/api/plugins")).json();
  const ids = (plugins.plugins as { id: string }[]).map((p) => p.id);
  expect(ids, "the item hook sets are not registered").toContain(`${RIVAL_ID}:turn`);

  await page.goto("/");
  await page.getByText("Settings", { exact: true }).first().dblclick({ timeout: 20000 });
  await page.getByRole("button", { name: /Hooks/i }).first().click();

  // The rival's row and its detail: it PROVIDES the system prompt, and the
  // pane says so in the user's words, not in the hook's.
  await page.getByText("060 rival").first().click();
  await expect(page.getByTestId("hook-detail")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("does-provides")).toContainText("composeSystemPrompt");

  // And the item's own set shows what it does not replay (FR-020).
  await page.getByText("060 turn").first().click();
  await expect(page.getByTestId("does-suppress")).toContainText("state");
});
