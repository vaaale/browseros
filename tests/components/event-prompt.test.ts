// "Ask the assistant about this event" (086): the message the Chat app starts a
// conversation with — what the event is, who sent it, what it carried — built by a
// pure function (`src/apps/chat/event-prompt.ts`) so what the assistant is shown is
// pinned. The Chat app sends it; nothing here talks to a model.
//
//   npm run test:unit -- tests/components/event-prompt.test.ts

import { test, expect } from "@playwright/test";
import { eventPrompt } from "../../src/apps/chat/event-prompt";

const event = {
  id: "evt_1",
  type: "com.bos.self-heal.fix_ready",
  sequence: 4182,
  ts: Date.UTC(2026, 10, 24, 18, 0, 0),
  source: { appId: "self-heal", name: "Self-heal" },
  summary: "HC-0051 fix ready — login fails",
  payload: { caseId: "c1", summary: "HC-0051 fix ready — login fails" },
};

test("the message names the event, its source and time, its summary, and carries the payload as JSON", () => {
  const m = eventPrompt(event);
  expect(m).toContain("com.bos.self-heal.fix_ready");
  expect(m).toContain("Self-heal");
  expect(m).toContain("2026-11-24T18:00:00.000Z");
  expect(m).toContain("HC-0051 fix ready — login fails");
  expect(m).toContain('"caseId": "c1"');
  expect(m.startsWith("Here is an event from BrowserOS")).toBe(true);
});

test("it asks what happened and what to do — it does not decide for the assistant", () => {
  expect(eventPrompt(event)).toMatch(/what happened/i);
});

test("a payload too large for a message is cut, and says it was", () => {
  const big = eventPrompt({ ...event, payload: { blob: "x".repeat(20000) } });
  expect(big.length).toBeLessThan(10000);
  expect(big).toMatch(/payload was cut/i);
  expect(big).toContain(event.id); // the assistant can fetch the whole event by id
});

test("an event with no payload says so", () => {
  expect(eventPrompt({ ...event, payload: {} })).toMatch(/no payload/i);
});
