import path from "path";
import { execFileSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "./fixtures";
import type { Frame, Locator, Page } from "@playwright/test";
import { rigRoot } from "./rig/env.mjs";

// An item agent's permissions are the user's; an app can open a Settings page
// (spec 068 FR-001 – FR-004, SC-001, SC-002, C-5; design §4, §6a, ADR-7,
// ADR-9, ADR-10; mockup screens 1 and 2; tasks T029, T030).
//
//   npm run e2e:rig run -- e2e/068-item-agent-permissions.spec.ts
//
// Part 1 pins the render path with a stubbed agents list (the 057 pattern —
// the server side is tests/agent/item-agent-permissions.test.ts): every
// agent's lists drawn LITERALLY (072: empty is nothing ticked, for an item's
// agent and a user's own alike), "Yours" on what the user changed (D2) and the
// hint above the grid (D3); a user's own agent gets neither hint nor chip.
//
// Part 2 is the real path on the rig, which only a running BOS can cross: a
// file-marketplace item whose agent the user allows an MCP server in Settings,
// a sync that brings a new prompt (SC-001), and the item's app opening Settings
// at that agent's MCP section through `__bos.settings.open` (SC-002).

// ── Part 1 — what Settings draws (stubbed list) ─────────────────────────────

const lists = { tools: [] as string[], skills: [] as string[], mcp: [] as string[], deferredTools: [] as string[] };
const base = { type: "local", ...lists, systemPrompt: "x", useDefaultPrompt: true, discovery: true };
const ROLE_PLAY = { id: "role-play", name: "Role Play", installed: true };
const AGENTS = {
  agents: [
    { ...base, id: "assistant", name: "Assistant", description: "yours", visibility: "picker" },
    {
      ...base,
      id: "designer",
      name: "Character Designer",
      description: "an item's",
      visibility: "item",
      item: ROLE_PLAY,
      mcp: ["comfy"],
      skills: ["sketch"],
      itemDefaults: { ...lists },
    },
    {
      ...base,
      id: "painter",
      name: "Painter",
      description: "an item's, the user narrowed",
      visibility: "item",
      item: ROLE_PLAY,
      mcp: ["comfy"],
      tools: ["file_read", "web_search"],
      itemDefaults: { ...lists, mcp: ["comfy", "github"], tools: ["file_read"] },
    },
    {
      ...base,
      id: "roleplay",
      name: "Role Play",
      description: "the chat agent: MCP tools, no list",
      visibility: "item",
      item: ROLE_PLAY,
      tools: ["mcp_tool_call"],
      itemDefaults: { ...lists, tools: ["mcp_tool_call"] },
    },
    {
      ...base,
      id: "broken",
      name: "Broken",
      description: "a damaged overlay",
      visibility: "item",
      item: ROLE_PLAY,
      itemDefaults: { ...lists },
      permissionsError: "/data/agents/broken/.permissions.json is damaged: it is not an object — delete it to return to the item's defaults for this agent",
    },
  ],
  catalog: {
    tools: [
      { id: "file_read", group: "files", description: "read a file", context: "tool" },
      { id: "web_search", group: "web", description: "search the web", context: "tool" },
      { id: "mcp_tool_call", group: "mcp", description: "call an MCP tool", context: "tool" },
    ],
    skills: [
      { id: "sketch", name: "Sketch", description: "draws" },
      { id: "palette", name: "Palette", description: "colours" },
    ],
    mcp: [
      { name: "comfy", description: "ComfyUI", endpoint: "http://comfy" },
      { name: "github", description: "", endpoint: "https://github" },
    ],
  },
  agentCollisions: [],
  shadowedPackAgents: [],
};

async function openAgents(page: Page): Promise<Locator> {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Agents", exact: true }).first().click();
  return win;
}

const card = (win: Locator, name: string) => win.getByTestId("agent-tab-panel").locator("label").filter({ hasText: name });

test.describe("Settings draws an item agent's permissions (068 part 1)", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/assistant/agent?list=all*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(AGENTS) }));
  });

  test("an item agent's MCP is drawn literally, with the hint; an allowed server is Yours", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-designer").click();
    await win.getByTestId("agent-tab-mcp").click();

    await expect(win.getByTestId("item-permissions-hint")).toHaveText(
      "Role Play ships the Character Designer with no MCP servers, so it reaches none until you allow one. What you change is marked Yours: it is kept apart from Role Play's copy of this agent, so Role Play's updates keep it. Uninstalling Role Play removes it.",
    );
    await expect(card(win, "comfy").getByRole("checkbox")).toBeChecked();
    await expect(card(win, "github").getByRole("checkbox")).not.toBeChecked();
    const chip = win.getByTestId("yours-mcp-comfy");
    await expect(chip).toHaveText("Yours");
    await expect(chip).toHaveAttribute("title", "You allowed this. Role Play's default: not allowed.");
    await expect(win.getByTestId("yours-mcp-github")).toHaveCount(0);
  });

  test("an unticked default is Yours too; so is an added tool", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-painter").click();
    await win.getByTestId("agent-tab-mcp").click();
    await expect(card(win, "github").getByRole("checkbox")).not.toBeChecked();
    await expect(win.getByTestId("yours-mcp-github")).toHaveAttribute("title", "You removed this. Role Play's default: allowed.");
    await expect(win.getByTestId("yours-mcp-comfy")).toHaveCount(0);
    await expect(win.getByTestId("item-permissions-hint")).toContainText("Role Play ships the Painter with 2 MCP servers.");

    await win.getByTestId("agent-tab-tools").click();
    // Tool groups start collapsed (041 FR-043).
    await win.getByRole("button", { name: "Web, 1 tool" }).click();
    await win.getByRole("button", { name: "Files, 1 tool" }).click();
    await expect(win.getByTestId("yours-tools-web_search")).toHaveAttribute("title", "You allowed this. Role Play's default: not allowed.");
    await expect(win.getByTestId("yours-tools-file_read")).toHaveCount(0);
    await expect(win.getByTestId("item-permissions-hint")).toContainText("Role Play ships the Painter with 1 tool.");
  });

  test("C-5: the chat agent with MCP tools and no list reaches none — nothing ticked, the same hint", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-roleplay").click();
    await win.getByTestId("agent-tab-mcp").click();
    await expect(win.getByTestId("item-permissions-hint")).toContainText("Role Play ships the Role Play with no MCP servers, so it reaches none until you allow one.");
    await expect(win.getByTestId("item-permissions-hint")).not.toContainText("every MCP server");
    await expect(card(win, "comfy").getByRole("checkbox")).not.toBeChecked();
    await expect(card(win, "github").getByRole("checkbox")).not.toBeChecked();
  });

  test("skills: an item that ships no skills, one allowed — one chip, on that one (072)", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-designer").click();
    await win.getByTestId("agent-tab-skills").click();
    await expect(win.getByTestId("item-permissions-hint")).toContainText("Role Play ships the Character Designer with no skills, so it has none until you allow one.");
    await expect(win.getByTestId("yours-skills-sketch")).toHaveAttribute("title", "You allowed this. Role Play's default: not allowed.");
    await expect(win.getByTestId("yours-skills-palette")).toHaveCount(0);
  });

  test("a user's own agent: no hint, no chip, and an empty MCP list is nothing ticked (072)", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-assistant").click();
    await win.getByTestId("agent-tab-mcp").click();
    await expect(card(win, "comfy").getByRole("checkbox")).not.toBeChecked();
    await expect(card(win, "github").getByRole("checkbox")).not.toBeChecked();
    await expect(win.getByTestId("item-permissions-hint")).toHaveCount(0);
    await expect(win.getByText("Yours", { exact: true })).toHaveCount(0);
  });

  test("a damaged overlay is shown on the agent's permission panels", async ({ page }) => {
    const win = await openAgents(page);
    await win.getByTestId("agent-row-broken").click();
    for (const tab of ["mcp", "skills", "tools"]) {
      await win.getByTestId(`agent-tab-${tab}`).click();
      await expect(win.getByTestId("agent-permissions-error")).toContainText(".permissions.json is damaged");
    }
  });
});

// ── Part 2 — the real path on the rig (SC-001, SC-002) ───────────────────────

const SOURCE = path.join(rigRoot(process.env), "e2e-068-market");
const MARKET = "e2e-068-market";
const ITEM = "e2e-068";
const AGENT = "e2e-068-designer";
const SERVER = "e2e-068-srv";

const agentMd = (prompt: string) => `---\nname: E2E Designer\ndescription: the 068 fixture's agent\nvisibility: item\n---\n${prompt}\n`;

const APP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>068</title></head><body>
<button data-testid="open-agents">Open Settings → Agents</button>
<button data-testid="open-wrong">Open a tab that is not one</button>
<pre data-testid="answer"></pre>
<script>
  const show = (v) => { document.querySelector('[data-testid="answer"]').textContent = JSON.stringify(v); };
  const open = (link) => window.__bos.settings.open(link).then(show, (e) => show({ name: e.name, message: e.message }));
  document.querySelector('[data-testid="open-agents"]').onclick = () => open({ tab: "assistant", item: ${JSON.stringify(AGENT)}, section: "mcp" });
  document.querySelector('[data-testid="open-wrong"]').onclick = () => open({ tab: "agents" });
</script></body></html>`;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.test", ...args], { cwd: SOURCE, stdio: "pipe" });

function writeMarket(): void {
  rmSync(SOURCE, { recursive: true, force: true });
  const write = (rel: string, content: string) => {
    const file = path.join(SOURCE, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write(`items/${ITEM}/app/index.html`, APP_HTML);
  write(`items/${ITEM}/app/app.json`, JSON.stringify({ id: ITEM, name: "E2E 068" }));
  write(`items/${ITEM}/agents/${AGENT}/AGENT.md`, agentMd("You design, v1."));
  write(
    "marketplace.json",
    JSON.stringify({
      id: MARKET,
      name: "E2E 068 Market",
      version: "1",
      items: [{ id: ITEM, name: "E2E 068", description: "an item with an agent, and an app that opens Settings", app: { entrypoint: `items/${ITEM}/app`, runtime: "iframe" } }],
    }),
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "v1");
}

async function openApp(page: Page): Promise<Frame> {
  await page.getByTestId(`dock-${ITEM}`).click({ timeout: 20_000 });
  await expect(page.frameLocator(`iframe[title="App: ${ITEM}"]`).getByTestId("open-agents")).toBeVisible({ timeout: 30_000 });
  const frame = page.frames().find((f) => f.url().includes(`/apps/${ITEM}`));
  if (!frame) throw new Error("the app's frame is not on the page");
  return frame;
}

test.describe("an item's agent, allowed a server, updated, and opened from its app (068 part 2)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    writeMarket();
    const server = await request.post("/api/mcp", { data: { name: SERVER, transport: "http", endpoint: "http://127.0.0.1:9/mcp" } });
    expect(server.status(), await server.text()).toBe(200);
    expect((await request.post("/api/marketplace", { data: { op: "add", url: `file://${SOURCE}` } })).status()).toBe(200);
    const installed = await request.post("/api/marketplace", { data: { op: "install-item", id: MARKET, itemId: ITEM } });
    expect(installed.status(), await installed.text()).toBe(200);
  });

  test.afterAll(async ({ request }) => {
    await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: ITEM, deleteData: true } });
    await request.post("/api/marketplace", { data: { op: "remove", id: MARKET } });
    await request.delete(`/api/mcp?name=${SERVER}`);
    rmSync(SOURCE, { recursive: true, force: true });
  });

  test("allowed in Settings: Saved and Yours, and still there after a reload; a sync brings the new prompt and keeps it, with no conflict (SC-001)", async ({ page, request }) => {
    let win = await openAgents(page);
    await win.getByTestId(`agent-row-${AGENT}`).click();
    await win.getByTestId("agent-tab-mcp").click();
    const box = () => card(win, SERVER).getByRole("checkbox");
    await expect(box()).not.toBeChecked();
    // The grid draws what the server saved: the box ticks once the list reloads.
    await box().click();
    await expect(box()).toBeChecked();
    await expect(win.getByText("Saved", { exact: true })).toBeVisible();
    await expect(win.getByTestId(`yours-mcp-${SERVER}`)).toBeVisible();

    await page.reload();
    win = await openAgents(page);
    await win.getByTestId(`agent-row-${AGENT}`).click();
    await win.getByTestId("agent-tab-mcp").click();
    await expect(box()).toBeChecked();
    await expect(win.getByTestId(`yours-mcp-${SERVER}`)).toBeVisible();

    writeFileSync(path.join(SOURCE, "items", ITEM, "agents", AGENT, "AGENT.md"), agentMd("You design, v2."));
    git("commit", "-q", "-am", "v2");
    const synced = await request.post("/api/marketplace", { data: { op: "sync", id: MARKET } });
    expect(synced.status(), await synced.text()).toBe(200);
    expect(((await synced.json()) as { assets: unknown[] }).assets).toEqual([]);

    await page.reload();
    win = await openAgents(page);
    await win.getByTestId(`agent-row-${AGENT}`).click();
    // The prompt's textarea — after the description's.
    await expect(win.getByTestId("agent-tab-panel").locator("textarea").last()).toHaveValue("You design, v2.");
    await win.getByTestId("agent-tab-mcp").click();
    await expect(box()).toBeChecked();
    await expect(win.getByText(`\u201c${AGENT}\u201d has a newer version`), "the conflict banner").toHaveCount(0);
  });

  test("the app's Open Settings → Agents: Settings opens at the agent's MCP section, tinted until clicked (SC-002)", async ({ page }) => {
    const frame = await openApp(page);
    await expect(page.getByTestId("window-settings")).toHaveCount(0);
    await frame.getByTestId("open-agents").click();

    const win = page.getByTestId("window-settings");
    await expect(win).toBeVisible();
    await expect(win.getByTestId(`agent-row-${AGENT}`)).toHaveClass(/border-violet-500/);
    const focus = win.getByTestId("settings-focus");
    await expect(focus).toBeInViewport();
    await expect(focus).toHaveClass(/bg-amber-400\/15/);
    await expect(focus).toContainText(SERVER);
    await expect(frame.getByTestId("answer")).toHaveText(JSON.stringify({ ok: true }));
    await focus.click({ position: { x: 4, y: 4 } });
    await expect(focus).not.toHaveClass(/bg-amber-400\/15/);
  });

  test("Settings already open on another page comes forward and switches", async ({ page }) => {
    await page.getByTestId("dock-settings").click();
    const win = page.getByTestId("window-settings");
    await win.getByRole("button", { name: "Appearance", exact: true }).click();
    await expect(win.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();

    const frame = await openApp(page);
    await frame.getByTestId("open-agents").click();

    await expect(win.getByTestId("settings-focus")).toBeInViewport();
    await expect(win.getByTestId(`agent-row-${AGENT}`)).toHaveClass(/border-violet-500/);
    await expect(page.getByTestId("window-settings")).toHaveCount(1);
  });

  test("a tab that does not exist is refused to the app by name, and no Settings window opens (US2 AS-2)", async ({ page }) => {
    const frame = await openApp(page);
    await frame.getByTestId("open-wrong").click();
    const answer = frame.getByTestId("answer");
    await expect(answer).toContainText('"name":"SettingsLinkRefusedError"');
    await expect(answer).toContainText('settings.open: no Settings tab \\"agents\\" (tabs: ');
    await expect(answer).toContainText("assistant");
    await expect(page.getByTestId("window-settings")).toHaveCount(0);
  });
});
