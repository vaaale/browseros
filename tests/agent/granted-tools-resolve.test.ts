// A tool that is GRANTED but not REGISTERED is dropped silently.
//
// `filterAllowed` (src/lib/agent/capabilities.ts) discards an allowlist id that
// resolves to nothing — no error, no log. So an agent can hold a capability in
// its frontmatter, be told by its own prompt to use it, and simply not have it.
//
// That is exactly what `architect-reviewer` hit with `app_spec_read`, and the
// conversation-reviewer was in the same state on production:
//
//   unresolvedToolIds: ['query_events', 'get_event']
//
// Both exist as real server tools (tools/server/events.ts) and are granted by
// backfillSelfHealTools, and the Diagnostician's Mode-2 prompt instructs their
// use — but neither had a capabilities-registry entry.
//
// This guard is mechanical: every id BOS itself grants to a seeded agent must
// resolve in the registry.
//   npm run test:unit -- tests/agent/granted-tools-resolve.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { listCapabilities } from "../../src/lib/agent/capabilities-registry";

test("every tool id BOS grants through a backfill exists in the registry", () => {
  const known = new Set(listCapabilities().map((c) => c.id));
  // The self-heal grants, as backfillSelfHealTools declares them.
  const granted = [
    "self_heal_request_decision", "self_heal_complete_fix", "self_heal_status",
    "submit_diagnostics_report", "app_list", "query_events", "get_event",
    "self_heal_request", "conversation_query", "conversation_event",
  ];
  const missing = granted.filter((id) => !known.has(id));
  expect(missing, "granted but unregistered ⇒ filterAllowed drops it silently and the agent never has it").toEqual([]);
});
