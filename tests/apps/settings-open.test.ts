// `__bos.settings.open(link)` — an app opens the Settings page it needs (068
// US2, FR-004, FR-005, C-4; design ADR-9; tasks T025).
//
//   npm run test:unit -- tests/apps/settings-open.test.ts
//
// Before 068 the broker had `settings:get` and nothing that navigates: Role
// Play's "Open Settings → Agents" could only NAME the page in text. Every
// unknown method needs a capability no app has, so the call was refused
// `Capability "settings:open" not granted` — which is still what an app meets
// on an older BOS, and its fallback.
//
// No grant (C-4): it shows a page and reads or changes nothing. Tested at each
// step an app's call crosses: the gate, the parent's broker over the REAL
// route handler (a fetch shim into POST /api/config/link), the reply's error
// name, and the SDK an app receives.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { missingCapability } from "../../src/components/apps/capability-gate";
import { openSettingsLink } from "../../src/components/apps/settings-link-broker";
import { brokerReply } from "../../src/components/apps/broker-reply";
import { POST as linkRoute } from "../../src/app/api/config/link/route";
import { appFrame, sdkSource } from "./_sdk-frame";
import type { AppCapability } from "../../src/os/types";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("settings-open");
});
test.afterEach(async () => {
  await env.cleanup();
});

/** The parent frame's fetch, answered by the real route handler. */
const fetchShim = async (input: string, init?: RequestInit): Promise<Response> => {
  expect(input).toBe("/api/config/link");
  return linkRoute(new NextRequest(`http://bos.test${input}`, init as ConstructorParameters<typeof NextRequest>[1]));
};

function recordingLaunch() {
  const calls: { appId: string; params: unknown }[] = [];
  return { calls, launch: (appId: string, params: unknown) => void calls.push({ appId, params }) };
}

test("no grant: an app with none may call settings:open (C-4)", () => {
  expect(missingCapability("settings:open", {}, new Set<AppCapability>())).toBeNull();
  // …and only it: settings:get still needs settings:read.
  expect(missingCapability("settings:get", {}, new Set<AppCapability>())).toBe("settings:read");
});

test("a refused page rejects with SettingsLinkRefusedError, the reply keeps that name, and nothing opens", async () => {
  const { calls, launch } = recordingLaunch();
  const err = (await openSettingsLink({ tab: "agents" }, { fetch: fetchShim, launch }).catch((e: unknown) => e)) as Error;

  expect(err.name).toBe("SettingsLinkRefusedError");
  expect(err.message).toMatch(/^settings\.open: no Settings tab "agents" \(tabs: .*assistant.*\)$/);
  expect(brokerReply(7, { error: err })).toMatchObject({ seq: 7, error: err.message, errorName: "SettingsLinkRefusedError" });
  expect(calls).toEqual([]);
});

test("a valid page opens Settings there — the link with a seq that grows on every open", async () => {
  const agent = await createSubAgent({ name: "Character Designer", description: "fixture", systemPrompt: "Fixture.", tools: [] });
  const { calls, launch } = recordingLaunch();

  const answer = await openSettingsLink({ tab: "assistant", item: agent.id, section: "mcp" }, { fetch: fetchShim, launch });
  await openSettingsLink({ tab: "assistant", item: agent.id, section: "mcp" }, { fetch: fetchShim, launch });

  expect(answer).toEqual({ ok: true });
  expect(calls.map((c) => c.appId)).toEqual(["settings", "settings"]);
  const [first, second] = calls.map((c) => (c.params as { link: { tab: string; section?: string; item?: string; seq: number } }).link);
  expect(first).toMatchObject({ tab: "assistant", section: "mcp", item: agent.id });
  expect(second.seq).toBeGreaterThan(first.seq);
});

test("a failure that is not a refusal still names its cause, and opens nothing", async () => {
  const { calls, launch } = recordingLaunch();
  const broken = async () => new Response(JSON.stringify({ error: "disk on fire" }), { status: 500, headers: { "content-type": "application/json" } });
  const err = (await openSettingsLink({ tab: "mcp" }, { fetch: broken, launch }).catch((e: unknown) => e)) as Error;
  expect(err.message).toContain("disk on fire");
  expect(err.name).not.toBe("SettingsLinkRefusedError");
  expect(calls).toEqual([]);
});

test("the SDK: settings.open(link) posts settings:open with exactly the link, and resolves with the parent's answer", async () => {
  type Bos = { settings: { open: (l: Record<string, unknown>) => Promise<unknown> } };
  const app = appFrame<Bos>(await sdkSource());
  const opened = app.bos.settings.open({ tab: "assistant", item: "character-designer", section: "mcp" });
  const posted = app.posted.filter((m) => m.method === "settings:open");
  expect(posted.map((m) => m.params)).toEqual([{ tab: "assistant", item: "character-designer", section: "mcp" }]);
  app.reply("settings:open", { result: { ok: true } });
  expect(await opened).toEqual({ ok: true });
});
