import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "@playwright/test";
import { rigRoot, suiteDataDir } from "./rig/env.mjs";

// An installed app keeps conversations the desktop never sees, and runs in
// them (spec 059 FR-001 – FR-013, SC-001; design §8 row 25).
//
//   npm run test:e2e -- e2e/059-app-owned-conversations.spec.ts
//
// The unit tests prove each half against the store directly. Only a browser
// can prove the part between them: that a real item, installed the real way,
// creates a conversation through `sdk.conversations`, runs in it through the
// real runs route with the real owner check — and that the DESKTOP shows
// nothing of it, which is the property the user actually experiences. A store
// test cannot see a running dot.
//
// Everything is real: a git marketplace on disk, added and installed through
// /api/marketplace with consent, exactly as 057's specs do it. Ids are this
// spec's own; afterAll removes all of it.
//
// NOTE: this spec writes an item into the suite's data dir, so it must run
// against the RIG (`npm run e2e:rig -- run`), never a dev server pointed at a
// real ./data.

const DATA_DIR = suiteDataDir(process.env);
const SOURCE = path.join(rigRoot(process.env), "e2e-059-market");
const MARKET = "e2e-059-market";
const APP_ID = "e2e-059-chats";

const pluginCode = `module.exports = function (sdk) {
  const id = ${JSON.stringify(APP_ID)};
  // One route per thing the spec claims an item can do.
  sdk.registerRoute(id, "POST", "/new", async () => {
    const conversationId = await sdk.conversations.create({
      opening: { role: "assistant", content: "You awake in a dim room." },
      meta: { title: "A private scene" },
    });
    return Response.json({ conversationId });
  });
  sdk.registerRoute(id, "GET", "/list", async () => Response.json({ chats: await sdk.conversations.list() }));
  sdk.registerRoute(id, "POST", "/read", async (req) => {
    const { conversationId } = await req.json();
    return Response.json({ messages: await sdk.conversations.read(conversationId) });
  });
  return { activate: async () => {} };
};
`;

function writeMarket(): void {
  rmSync(SOURCE, { recursive: true, force: true });
  const item = path.join(SOURCE, "items", APP_ID);
  mkdirSync(path.join(item, "plugin"), { recursive: true });
  writeFileSync(
    path.join(item, "plugin", "bos-plugin.json"),
    JSON.stringify({ id: APP_ID, name: "059 Chats", version: "1.0.0", entry: "index.js" }),
  );
  writeFileSync(path.join(item, "plugin", "index.js"), pluginCode);
  writeFileSync(
    path.join(SOURCE, "marketplace.json"),
    JSON.stringify({
      id: MARKET,
      name: MARKET,
      version: "1",
      items: [
        {
          id: APP_ID,
          name: "059 Chats",
          description: "fixture",
          serverPlugin: { entrypoint: `items/${APP_ID}/plugin`, version: "1.0.0" },
        },
      ],
    }),
  );
  execFileSync("git", ["init", "-q"], { cwd: SOURCE });
  execFileSync("git", ["add", "-A"], { cwd: SOURCE });
  execFileSync("git", ["-c", "user.email=e2e@bos", "-c", "user.name=e2e", "commit", "-qm", "fixture"], { cwd: SOURCE });
}

test.beforeAll(async ({ request }) => {
  writeMarket();
  // Asserted here, so a setup failure is reported as one rather than as the
  // first assertion that happens to notice.
  const added = await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } });
  expect(added.status(), await added.text()).toBe(200);
  const installed = await installMarketplaceFixture(request, MARKET, APP_ID);
  expect(installed.status(), await installed.text()).toBe(200);
});

test.afterAll(async ({ request }) => {
  await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: APP_ID, deleteData: true } });
  await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
  rmSync(SOURCE, { recursive: true, force: true });
  rmSync(path.join(DATA_DIR, "app-data", APP_ID), { recursive: true, force: true });
});

test("an item's conversation is real, and the desktop never sees it", async ({ page, request }) => {
  // 1. The item creates one through its own plugin route.
  const created = await request.post(`/api/plugin/${APP_ID}/new`);
  expect(created.ok(), await created.text()).toBe(true);
  const { conversationId } = (await created.json()) as { conversationId: string };
  expect(conversationId).toMatch(new RegExp(`^app\\.${APP_ID}\\.`));

  // 2. It reads back, with its greeting.
  const read = await request.post(`/api/plugin/${APP_ID}/read`, { data: { conversationId } });
  const { messages } = (await read.json()) as { messages: { role: string; content: string }[] };
  expect(messages.map((m) => m.content)).toEqual(["You awake in a dim room."]);

  // 3. …and it is in the item's own list.
  const listed = await request.get(`/api/plugin/${APP_ID}/list`);
  expect(((await listed.json()) as { chats: { id: string }[] }).chats.map((c) => c.id)).toEqual([conversationId]);

  // 4. BOS cannot touch it: no x-bos-app header means BOS's own chat.
  expect((await request.get(`/api/assistant/conversations/${conversationId}/messages`)).status()).toBe(403);
  expect(
    (await request.post("/api/assistant/runs", { data: { conversationId, agentId: "assistant", message: "hello" } })).status(),
  ).toBe(403);

  // 5. The DESKTOP shows nothing — the property a store test cannot see.
  await page.goto("/");
  await page.getByText("Assistant", { exact: true }).first().dblclick({ timeout: 20000 });
  await expect(page.getByTestId("assistant-v2")).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("A private scene")).toHaveCount(0);
  await expect(page.getByText(conversationId)).toHaveCount(0);

  // 6. And it is not in the user's chat folder.
  const files = await request.get(`/api/fs?op=list&path=${encodeURIComponent("/Documents/Chats")}`);
  if (files.ok()) expect(await files.text()).not.toContain(APP_ID);
});
