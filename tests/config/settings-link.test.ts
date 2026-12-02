// Which Settings page an app may open, judged once on the server (068 FR-004,
// FR-005, US2 AS-2, C-4, C-7; design ADR-9; tasks T023).
//
//   npm run test:unit -- tests/config/settings-link.test.ts
//
// Through the route the broker calls, POST /api/config/link. A tab is its
// config NAMESPACE — the one id every tab has (the nav, /api/config, the
// assistant's config tools) — so the Agents tab is "assistant", not the
// mockup's "agents" (design S-1). A page that does not exist is refused by
// name before anything opens; the vocabulary of sections and items is the
// registry's (`ConfigSchema.link`).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { listConfigSchemas } from "../../src/lib/config/registry";
import { POST } from "../../src/app/api/config/link/route";

let env: ReturnType<typeof useTestDataDir>;
let agentId: string;
test.beforeEach(async () => {
  env = useTestDataDir("settings-link");
  agentId = (await createSubAgent({ name: "Character Designer", description: "fixture", systemPrompt: "Fixture.", tools: [] })).id;
});
test.afterEach(async () => {
  await env.cleanup();
});

async function link(body: unknown): Promise<{ status: number; json: { link?: unknown; error?: string; name?: string } }> {
  const res = await POST(new NextRequest("http://bos.test/api/config/link", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as { link?: unknown; error?: string; name?: string } };
}

test("a tab, and the Agents tab at an agent's section: 200 and the normalized link", async () => {
  expect(await link({ tab: "mcp" })).toEqual({ status: 200, json: { link: { tab: "mcp" } } });
  expect(await link({ tab: "assistant", item: agentId, section: "mcp" })).toEqual({
    status: 200,
    json: { link: { tab: "assistant", section: "mcp", item: agentId } },
  });
  expect(await link({ tab: "assistant", item: agentId })).toEqual({ status: 200, json: { link: { tab: "assistant", item: agentId } } });
});

for (const [what, body, want, message] of [
  ["not an object", "assistant", 400, "settings.open: the link must be an object { tab, section?, item? }"],
  ["no tab", {}, 400, "settings.open: tab must be a string"],
  ["a tab that is not a string", { tab: 5 }, 400, "settings.open: tab must be a string"],
  ["a section that is not a string", { tab: "assistant", section: 1 }, 400, "settings.open: section must be a string"],
  ["an item that is not a string", { tab: "assistant", item: ["x"] }, 400, "settings.open: item must be a string"],
  ["an unknown option", { tab: "assistant", agent: "x" }, 400, 'settings.open: unknown option "agent" (tab, section, item)'],
  ["a section on a tab without sections", { tab: "skills", section: "x" }, 404, "settings.open: Settings → Skills has no sections"],
  ["an item on a tab without items", { tab: "skills", item: "x" }, 404, "settings.open: Settings → Skills has no items"],
  ["a section without an item", { tab: "assistant", section: "mcp" }, 400, "settings.open: a section of Settings → Agents needs an agent (item)"],
] as const) {
  test(`refused, by name — ${what}`, async () => {
    const { status, json } = await link(body);
    expect({ status, error: json.error, name: json.name }).toEqual({ status: want, error: message, name: "SettingsLinkRefusedError" });
  });
}

test('refused — tab "agents" (a component key, not a tab id), naming every tab in order', async () => {
  const { status, json } = await link({ tab: "agents", item: agentId, section: "mcp" });
  const tabs = listConfigSchemas().map((s) => s.namespace).join(", ");
  expect(status).toBe(404);
  expect(json).toEqual({ error: `settings.open: no Settings tab "agents" (tabs: ${tabs})`, name: "SettingsLinkRefusedError" });
  expect(tabs).toContain("assistant");
});

test("refused — an unknown section, naming the sections", async () => {
  const { status, json } = await link({ tab: "assistant", item: agentId, section: "mcps" });
  expect(status).toBe(404);
  expect(json.error).toBe('settings.open: Settings → Agents has no section "mcps" (sections: instructions, skills, tools, mcp, methods)');
});

test("refused — an unknown agent, and an agent given by its NAME (exact id only); the agent list is not echoed", async () => {
  const typo = await link({ tab: "assistant", item: "character-desinger", section: "mcp" });
  expect(typo.status).toBe(404);
  expect(typo.json.error).toBe('settings.open: no agent "character-desinger"');

  const byName = await link({ tab: "assistant", item: "Character Designer", section: "mcp" });
  expect(byName.status).toBe(404);
  expect(byName.json.error).toBe('settings.open: no agent "Character Designer"');
  expect(byName.json.error).not.toContain(agentId);
});

// 086: Settings → Associations can be opened AT A FILE — the Files app's "Change
// default…" — so its "Check a file" panel starts on it. The item is a VFS path.
test("Associations opens at a file: the path is the item", async () => {
  expect(await link({ tab: "app-associations", item: "/Documents/notes.md" })).toEqual({
    status: 200,
    json: { link: { tab: "app-associations", item: "/Documents/notes.md" } },
  });
  expect((await link({ tab: "app-associations" })).status).toBe(200);
  expect((await link({ tab: "app-associations", item: 3 })).status).toBe(400);
});
