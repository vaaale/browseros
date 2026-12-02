import { installMarketplaceFixture } from "./_fixtures/marketplace";
import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { rigPaths, rigRoot } from "./rig/env.mjs";

// Item tools and MCP for items, across the boundaries a unit test cannot cross
// (spec 062; design §6a; tasks T040–T041).
//
//   npm run e2e:rig run -- e2e/062-item-tools-and-mcp.spec.ts
//
// Part 1 pins what the screens draw from `"uses": ["mcp"]` — the install
// consent and Settings → Apps — with the answers stubbed, as 065's spec does
// for embeddings (the server side is tests/apps/plugin-uses.test.ts,
// plugin-consent.test.ts and sync-consent.test.ts).
//
// Part 2 is the real thing, in a real BOS: an item installed from a file
// marketplace whose plugin calls a stdio MCP server through `sdk.mcp` and
// registers a tool its own agent runs. The unit suite proves each piece in one
// process and one module graph; here the item's routes, the MCP tools route and
// the runs route are separate module graphs of one server process — the stdio
// session must be ONE across them, and a tool an item registered in
// instrumentation's graph must run in a run the runs route started.

// ── Part 1: what the user is shown (C-4) ────────────────────────────────────

const SENTENCE = "calls MCP servers you configured (Settings → MCP Servers), as its own agents — which servers each may reach is yours to allow in Settings → Agents.";
const SETTINGS_LINE = "— calls servers you configured, as its own agents; each agent's servers are allowed in Settings → Agents. Declared by the item; uninstall it to stop.";

const COMFY = { id: "e2e-comfy", name: "E2E Comfy", description: "images through MCP", serverPlugin: { version: "0.1.0" } };
const PLAIN = { id: "e2e-plain", name: "E2E Plain", description: "calls nothing", serverPlugin: { version: "0.1.0" } };
const CATALOG = {
  marketplaces: [{ id: "e2e-062-market", url: "https://example.test/e2e-062.git", name: "E2E 062 Market", lastSynced: null, items: [COMFY, PLAIN] }],
  installedItemIds: [] as string[],
};

const refusal = (item: { id: string; name: string }, uses: string[]) => ({
  error: `"${item.name}" comes from the marketplace "e2e-062-market" and ships a plugin — server code that runs inside BOS.`,
  code: "plugin-consent-required",
  commit: "a".repeat(40),
  itemId: item.id,
  itemName: item.name,
  marketplaceId: "e2e-062-market",
  ships: ["plugin"],
  uses,
});

test.describe("what an item that calls MCP shows (062 part 1)", () => {
  test("the install consent adds the MCP sentence, \"MCP servers\" in bold — and not for an item without it", async ({ page }) => {
    await page.route("/api/marketplace", async (route) => {
      const req = route.request();
      if (req.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CATALOG) });
      const body = req.postDataJSON() as { op?: string; itemId?: string };
      if (body.op !== "install-item") return route.continue();
      const answer = body.itemId === COMFY.id ? refusal(COMFY, ["mcp"]) : refusal(PLAIN, []);
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(answer) });
    });
    await page.getByText("Marketplace", { exact: true }).first().dblclick();

    await page.getByTestId(`marketplace-item-${COMFY.id}`).getByRole("button", { name: "Install" }).click();
    const comfy = page.getByRole("dialog", { name: "E2E Comfy runs code inside BOS" });
    await expect(comfy).toBeVisible();
    await expect(comfy).toContainText(`It also ${SENTENCE}`);
    await expect(comfy.locator("b", { hasText: "MCP servers" })).toBeVisible();
    await comfy.getByRole("button", { name: "Cancel" }).click();
    await expect(comfy).toHaveCount(0);

    await page.getByTestId(`marketplace-item-${PLAIN.id}`).getByRole("button", { name: "Install" }).click();
    const plain = page.getByRole("dialog", { name: "E2E Plain runs code inside BOS" });
    await expect(plain).toBeVisible();
    await expect(plain).not.toContainText("MCP servers");
  });

  test("Settings → Apps: an app lists \"MCP servers —\"; a plugin-only item carries the mcp chip with its sentence as title", async ({ page }) => {
    const APP = { id: "e2e-comfy-app", name: "E2E Comfy App", icon: "Box", createdAt: 1, dir: "/e2e-comfy-app/app", status: "installed" };
    const view = (v: { id: string; name: string; facets: string[]; uses: string[] }) => ({
      description: "",
      origin: "marketplace",
      marketplaceId: "e2e-062-market",
      broken: false,
      hasData: false,
      agents: 0,
      ...v,
    });
    await page.route("**/api/apps", (route) =>
      route.request().method() === "GET" ? route.fulfill({ contentType: "application/json", body: JSON.stringify({ apps: [APP] }) }) : route.continue(),
    );
    await page.route(`**/api/apps/${APP.id}/capabilities`, (route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: APP.id, capabilities: [], declared: [] }) }),
    );
    await page.route("**/api/items", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            view({ id: APP.id, name: APP.name, facets: ["app", "plugin"], uses: ["mcp"] }),
            view({ id: "e2e-comfy-bridge", name: "E2E Comfy Bridge", facets: ["plugin"], uses: ["embeddings", "mcp"] }),
          ],
        }),
      }),
    );
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    await expect(win).toBeVisible();
    await win.getByRole("button", { name: "Apps", exact: true }).click();
    await expect(win.getByText(APP.name)).toBeVisible();

    await win.getByTitle("Manage capabilities").first().click();
    await expect(win.getByText("Its plugin also uses")).toBeVisible();
    await expect(win.getByText("MCP servers", { exact: true })).toBeVisible();
    await expect(win.getByText(SETTINGS_LINE)).toBeVisible();

    const bridge = win.locator("div", { hasText: /^E2E Comfy Bridge/ }).filter({ has: page.getByText("plugin", { exact: true }) }).last();
    const chip = bridge.getByText("mcp", { exact: true });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute(
      "title",
      "Calls servers you configured, as its own agents; each agent's servers are allowed in Settings → Agents. Declared by the item; uninstall it to stop.",
    );
  });
});

// ── Part 2: a real item, a real stdio server, a real run ────────────────────

const SOURCE = path.join(rigRoot(process.env), "e2e-062-market");
const MARKET = "e2e-062-market-real";
const ITEM = "e2e-062-studio";
const AGENT = "e2e-designer";
const SERVER = "e2e-062-stdio";
const GROUP_NAME = "E2E 062 Studio";
/** The stdio fixture, in the instance's own checkout (with its node_modules). */
const FIXTURE = path.join(rigPaths(rigRoot(process.env)).repo, "tests", "mcp", "_stdio-fixture-server.mjs");

const PLUGIN = `module.exports = function (sdk) {
  const id = ${JSON.stringify(ITEM)};
  sdk.registerRoute(id, "POST", "/pid", async () => {
    const r = await sdk.mcp.callTool(${JSON.stringify(SERVER)}, "pid", {}, { as: ${JSON.stringify(AGENT)} });
    return Response.json({ pid: Number(r.content[0].text) });
  });
  sdk.registerRoute(id, "POST", "/create", async () => Response.json({ id: await sdk.conversations.create() }));
  return { activate: async () => {
    await sdk.registerTool({
      name: "e2e_slow_tool",
      description: "Take a while, reporting progress every 2 s.",
      inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] },
      group: { id: "e2e-062-studio", name: ${JSON.stringify(GROUP_NAME)}, description: "The 062 e2e item's studio tools." },
    }, async (input, ctx) => {
      const end = Date.now() + input.seconds * 1000;
      let n = 0;
      while (Date.now() < end) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          ctx.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });
        if (ctx.signal.aborted) throw ctx.signal.reason;
        ctx.onEvent({ type: "e2e_progress", n: ++n });
      }
      return "slept " + input.seconds;
    });
  } };
};
`;

const DESIGNER = `---\nname: E2E Designer\ndescription: the 062 e2e item's agent\nvisibility: item\ndiscovery: false\ntools: [e2e_slow_tool]\nmcp: [${SERVER}]\n---\nYou design.\n`;

function writeMarket() {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/app/index.html`, "<!doctype html><title>Studio</title><b>studio</b>");
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E 062 Studio", capabilities: ["assistant"] }));
  write(`items/${ITEM}/plugin/bos-plugin.json`, JSON.stringify({ id: ITEM, name: ITEM, version: "1.0.0", entry: "index.js", uses: ["mcp"] }));
  write(`items/${ITEM}/plugin/index.js`, PLUGIN);
  write(`items/${ITEM}/agents/${AGENT}/AGENT.md`, DESIGNER);
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E 062 Market",
      version: "1",
      items: [{
        id: ITEM,
        name: "E2E 062 Studio",
        description: "a tool for its agent, and MCP through sdk.mcp",
        app: { entrypoint: `items/${ITEM}/app`, runtime: "iframe" },
        serverPlugin: { entrypoint: `items/${ITEM}/plugin`, version: "1.0.0" },
      }],
    }),
  );
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

const AS_ITEM = { "x-bos-app": ITEM };

async function newConversation(request: APIRequestContext): Promise<string> {
  const res = await request.post(`/api/plugin/${ITEM}/create`);
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function startRun(request: APIRequestContext, seconds: number): Promise<string> {
  const conversationId = await newConversation(request);
  const script = { turns: [{ text: "working", tools: [{ name: "e2e_slow_tool", args: { seconds } }] }, { text: "done" }] };
  const res = await request.post("/api/assistant/runs", {
    headers: AS_ITEM,
    data: { conversationId, agentId: AGENT, message: `@@e2e ${JSON.stringify(script)}` },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { runId: string }).runId;
}

/** A run's events, once it has finished — the events route streams until then. */
async function runEvents(request: APIRequestContext, runId: string): Promise<{ type: string; [k: string]: unknown }[]> {
  const res = await request.get(`/api/assistant/runs/${encodeURIComponent(runId)}/events?since=0`, { headers: AS_ITEM, timeout: 120_000 });
  expect(res.status()).toBe(200);
  return (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.type !== "ping");
}

async function openAgents(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Agents", exact: true }).first().click();
  return win;
}

test.describe("a real item: sdk.mcp, its own tool, its own agent (062 part 2)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    writeMarket();
    const server = await request.post("/api/mcp", { data: { name: SERVER, transport: "stdio", command: "node", args: [FIXTURE] } });
    expect(server.status(), await server.text()).toBe(200);
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await installMarketplaceFixture(request, MARKET, ITEM);
    expect(installed.status(), await installed.text()).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    await request.delete(`/api/mcp?name=${SERVER}`);
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("two sdk.mcp calls from the item's route and one from /api/mcp/tools reach ONE server process", async ({ request }) => {
    const pidVia = async () => {
      const res = await request.post(`/api/plugin/${ITEM}/pid`);
      expect(res.status(), await res.text()).toBe(200);
      return ((await res.json()) as { pid: number }).pid;
    };
    const first = await pidVia();
    const second = await pidVia();
    const viaTools = await request.post("/api/mcp/tools", { data: { server: SERVER, tool: "pid", arguments: {}, agent: AGENT } });
    const third = Number(((await viaTools.json()) as { result: string }).result);

    expect(first).toBeGreaterThan(0);
    expect([second, third]).toEqual([first, first]);
  });

  test("its agent, in its conversation, runs its 35 s tool — progress arrives, and the result past the old 30 s", async ({ request }) => {
    test.setTimeout(120_000);
    const runId = await startRun(request, 35);
    const events = await runEvents(request, runId);

    const progress = events.filter((e) => e.type === "tool_progress").map((e) => e.event as { type: string; n: number });
    expect(progress.length).toBeGreaterThanOrEqual(15);
    expect(progress[0]).toEqual({ type: "e2e_progress", n: 1 });
    expect(events.filter((e) => e.type === "tool_result").map((e) => e.result)).toEqual(["slept 35"]);
    expect(events.find((e) => e.type === "run_finished")).toMatchObject({ reason: "completed" });
  });

  test("a stop mid-tool finishes the run cancelled within a second", async ({ request }) => {
    test.setTimeout(120_000);
    const runId = await startRun(request, 60);
    await new Promise((r) => setTimeout(r, 3000));
    const stoppedAt = Date.now();
    const cancel = await request.post(`/api/assistant/runs/${encodeURIComponent(runId)}/cancel`, { headers: AS_ITEM });
    expect(cancel.status(), await cancel.text()).toBe(200);
    const events = await runEvents(request, runId);

    // A second for the stop, plus the cancel's and the events' round trips.
    expect(Date.now() - stoppedAt).toBeLessThan(1500);
    expect(events.find((e) => e.type === "run_finished")).toMatchObject({ reason: "cancelled" });
  });

  test("Settings → Agents: the item's group is on its agent's Tools tab, and not on BOS's agent's", async ({ page }) => {
    const win = await openAgents(page);
    // The pane's tab panel only: the agent's row in the list names its item too.
    const panel = win.getByTestId("agent-tab-panel");
    await win.getByTestId(`agent-row-${AGENT}`).click();
    await win.getByTestId("agent-tab-tools").click();
    await expect(panel.getByText(GROUP_NAME)).toBeVisible();

    await win.getByTestId("agent-row-assistant").click();
    await win.getByTestId("agent-tab-tools").click();
    await expect(panel.getByText("Files", { exact: true })).toBeVisible();
    await expect(panel.getByText(GROUP_NAME)).toHaveCount(0);
  });
});
