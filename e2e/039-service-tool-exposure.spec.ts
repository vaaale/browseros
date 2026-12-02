import path from "path";
import { e2eMarketplace } from "./_fixtures/marketplace";
import { rmSync } from "fs";
import { test, expect, type Page } from "./fixtures";
import type { APIRequestContext } from "@playwright/test";
import { suiteDataDir } from "./rig/env.mjs";
import { installToolFixtureService, ECHO_TOOL_NAME } from "../tests/services/_tool-service-fixtures";

// 039-service-tool-exposure — end-to-end self-test: a marketplace item's
// background service opts into `deploymentMode: "tools"`, declares a tool at
// startup (tool_declare over worker IPC), and the assistant calls it by name
// with no MCP server in the loop. Proves US1's full path (declare → register
// → assistant invokes → result) the way a real user would experience it:
// install the item, start its service, ask the assistant to use the tool.
// See design.md §3 (container design), plan.md § Test Strategy 6, spec.md US1.
//
// Determinism comes from the scripted e2e provider (src/lib/assistant/
// e2e-provider.ts, BOS_E2E_SCRIPTED=1 + an `@@e2e {…}` message) — same
// mechanism as assistant-v2.spec.ts — so the "assistant calls the tool" step
// needs no live model call.
//
// PARALLELISM (plan.md's Test Strategy 6 note): the service registry, the
// ServiceToolBridge, and worker threads are process-wide singletons, and every
// spec shares the one rig instance and its data dir. A service id unique to
// this spec (never reused by any other e2e spec or fixture) avoids colliding
// with concurrently-running specs, and test.describe.serial keeps this file's own tests from
// overlapping if more are added later. Cleanup (afterAll) removes the
// installed item and its symlink regardless of pass/fail, so re-runs and
// other specs never see leftover state.

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

// The rig instance's data dir — where it discovers installed services.
const DATA_DIR = suiteDataDir(process.env);

const SERVICE_ID = "e2e-039-tool-svc";

async function openAssistantOnFreshConversation(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByTestId("dock-chat").click({ timeout: 20000 });
  await expect(page.getByTestId("window-chat").getByTestId("assistant-v2")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("window-chat").getByTestId("chat-textarea")).toBeVisible({ timeout: 15000 });
  await page.getByTitle(/New .*conversation/i).first().click();
  await page.waitForTimeout(400);
}

// Spec 039 FR-005: a service tool reaches an agent only through that agent's
// allowlist, exactly like a built-in. This test used the default agent
// without granting the tool and passed only because a tool the gate never
// offered still ran when the model named it — the hole 057 closed (Q-3: an
// un-offered tool is refused at execution). So it grants the tool for the
// test, and puts the allowlist back.
let assistantTools: string[] | undefined;

async function setAssistantTools(request: APIRequestContext, tools: string[]): Promise<void> {
  const res = await request.patch("/api/assistant/agent", { data: { agentId: "assistant", tools } });
  expect(res.ok(), await res.text()).toBe(true);
}

async function grantEchoTool(request: APIRequestContext): Promise<void> {
  const { agents } = (await (await request.get("/api/assistant/agent")).json()) as { agents: { id: string; tools: string[] }[] };
  assistantTools = agents.find((a) => a.id === "assistant")?.tools;
  if (!assistantTools) throw new Error("the rig has no assistant agent");
  await setAssistantTools(request, [...assistantTools, ECHO_TOOL_NAME]);
}

function removeFixture(): void {
  rmSync(path.join(DATA_DIR, "system", SERVICE_ID), { force: true });
  rmSync(path.join(e2eMarketplace(DATA_DIR).root, "items", SERVICE_ID), { recursive: true, force: true });
}

test.describe.serial("Service tool exposure — assistant calls a real service tool (039)", () => {

  test.afterAll(async ({ request }) => {
    // Teardown regardless of pass/fail: THE uninstall (057 — it stops the
    // service and unregisters its tools, FR-006's own cleanup path), then
    // remove whatever the fixture wrote so a re-run — or another spec — never
    // sees stale state. A fixture that never got installed is the one
    // refusal expected here.
    if (assistantTools) await setAssistantTools(request, assistantTools);
    const res = await request.post("/api/marketplace", { data: { op: "uninstall-item", itemId: SERVICE_ID } });
    const body = await res.text();
    if (!res.ok() && !/is not installed/.test(body)) throw new Error(`uninstalling the fixture failed: HTTP ${res.status()} ${body}`);
    removeFixture();
  });

  test("install → start → the assistant calls the declared tool by name → result comes back", async ({ page }) => {
    installToolFixtureService(DATA_DIR, SERVICE_ID);

    // GET /api/services runs discoverServices() (a live filesystem scan), so
    // the freshly-written item must show up before it can be started.
    await expect
      .poll(
        async () => {
          const { services } = await page.request.get("/api/services").then((r) => r.json());
          return (services as { id: string }[]).some((s) => s.id === SERVICE_ID);
        },
        { timeout: 10000 },
      )
      .toBe(true);

    const startRes = await page.request.post(`/api/services/${SERVICE_ID}`, {
      data: { action: "start", startupTimeout: 10000 },
    });
    expect(startRes.ok()).toBe(true);

    // tool_declare (Worker→Main) is posted immediately after "initialized",
    // but arrives on a later tick than start()'s own response. The declared
    // tool is in the capability catalog the moment it is registered, so that
    // is what the test waits for — not a fixed pause.
    await expect
      .poll(
        async () => {
          const { catalog } = (await (await page.request.get("/api/assistant/agent")).json()) as { catalog: { tools: { id: string }[] } };
          return catalog.tools.some((t) => t.id === ECHO_TOOL_NAME);
        },
        { timeout: 10000 },
      )
      .toBe(true);

    await grantEchoTool(page.request);
    await openAssistantOnFreshConversation(page);

    await page.getByTestId("window-chat").getByTestId("chat-textarea").fill(
      script([
        { text: "calling the service tool", tools: [{ name: ECHO_TOOL_NAME, args: { text: "hello from e2e" } }] },
        { text: "Done." },
      ]),
    );
    await page.getByTestId("window-chat").getByTestId("chat-send-button").click();

    await expect(page.getByTestId("tool-card").first()).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId("assistant-message").last()).toContainText("Done.", { timeout: 30000 });

    // The tool actually ran on the service (not a stub/frontend echo): the
    // persisted tool result is the exact string the worker sent back over
    // `tool_result`.
    const convId = await page.evaluate(() => localStorage.getItem("bos.activeConversation.assistant") ?? "");
    const { messages } = await page.request
      .get(`/api/assistant/conversations/${convId}/messages`)
      .then((r) => r.json());
    const toolMessage = (messages as { role: string; content: string }[]).find((m) => m.role === "tool");
    expect(toolMessage?.content).toBe("hello from e2e");
  });
});
