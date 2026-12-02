// 086 ADR-2: THE reader of what an app declares — fileHandlers, eventHandlers,
// emits, opensInRunningWindow — and what it refuses. Install fails on a bad one,
// naming the field; nothing is silently ignored.
//
//   npm run test:unit -- tests/associations/declarations.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readDeclarations, readEmits } from "../../src/lib/associations/declarations";

const WHERE = "app.json";
const read = (raw: Record<string, unknown>) => readDeclarations(raw, WHERE);

test("nothing declared is nothing", () => {
  expect(read({})).toEqual({ fileHandlers: [], eventHandlers: [], emits: [], opensInRunningWindow: false });
});

test("file handlers: an extension, a type and a family, with capabilities, a label and a paramShape", () => {
  const d = read({
    fileHandlers: [
      { type: ".ipynb", capabilities: ["render", "edit"], label: "Notebook" },
      { type: "text/plain", capabilities: ["render"] },
      { type: "video/*", capabilities: ["render"], paramShape: { url: "raw", title: "basename", mime: true } },
    ],
  });
  expect(d.fileHandlers).toEqual([
    { type: ".ipynb", capabilities: ["render", "edit"], label: "Notebook" },
    { type: "text/plain", capabilities: ["render"] },
    { type: "video/*", capabilities: ["render"], paramShape: { url: "raw", title: "basename", mime: true } },
  ]);
});

test("a file handler's type is normalised", () => {
  expect(read({ fileHandlers: [{ type: "Text/Markdown", capabilities: ["edit"] }] }).fileHandlers[0].type).toBe("text/markdown");
});

const refused: [string, Record<string, unknown>, RegExp][] = [
  ["fileHandlers not an array", { fileHandlers: {} }, /app\.json: fileHandlers must be an array/],
  ["an entry not an object", { fileHandlers: ["text/plain"] }, /fileHandlers\[0\] must be an object/],
  ["a family without the star", { fileHandlers: [{ type: "video/", capabilities: ["render"] }] }, /fileHandlers\[0\]\.type "video\/" is not a MIME type, a family \("video\/\*"\) or an extension/],
  ["no capabilities", { fileHandlers: [{ type: "text/plain", capabilities: [] }] }, /fileHandlers\[0\]\.capabilities must list "render" and\/or "edit"/],
  ["an unknown capability", { fileHandlers: [{ type: "text/plain", capabilities: ["print"] }] }, /capabilities.*"print"/],
  ["the removed default flag", { fileHandlers: [{ type: "text/plain", capabilities: ["render"], default: true }] }, /fileHandlers\[0\]\.default was removed in 086.*Settings → Associations/],
  ["an unknown field", { fileHandlers: [{ type: "text/plain", capabilities: ["render"], extensions: [".x"] }] }, /fileHandlers\[0\]\.extensions is not a field/],
  ["a bad paramShape", { fileHandlers: [{ type: "text/plain", capabilities: ["render"], paramShape: { url: "x" } }] }, /paramShape\.url/],
  ["an event handler type", { eventHandlers: [{ id: "a", type: "Nope", displayName: "A" }] }, /eventHandlers\[0\]\.type "Nope"/],
  ["an event handler without an id", { eventHandlers: [{ type: "a.b", displayName: "A" }] }, /eventHandlers\[0\]\.id/],
  ["an event handler without a name", { eventHandlers: [{ id: "a", type: "a.b" }] }, /eventHandlers\[0\]\.displayName/],
  ["two event handlers with one id", { eventHandlers: [{ id: "a", type: "a.b", displayName: "A" }, { id: "a", type: "a.c", displayName: "B" }] }, /eventHandlers\[1\]\.id "a" is used twice/],
  ["emits with a wildcard", { emits: [{ type: "a.*", displayName: "A" }] }, /emits\[0\]\.type "a\.\*"/],
  ["emits with a bad file field", { emits: [{ type: "a.b", displayName: "A", file: "" }] }, /emits\[0\]\.file/],
  ["opensInRunningWindow not a boolean", { opensInRunningWindow: "yes" }, /opensInRunningWindow must be true or false/],
];
for (const [what, raw, message] of refused) {
  test(`refused: ${what}`, () => {
    expect(() => read(raw)).toThrow(message);
  });
}

test("event handlers: an exact type, a namespace and everything", () => {
  const d = read({
    eventHandlers: [
      { id: "one", type: "com.bos.x.done", displayName: "One" },
      { id: "ns", type: "com.bos.x.*", displayName: "Namespace", description: "d", icon: "Bell" },
      { id: "all", type: "*", displayName: "Everything" },
    ],
  });
  expect(d.eventHandlers.map((h) => h.type)).toEqual(["com.bos.x.done", "com.bos.x.*", "*"]);
});

test("emits: a concrete type with a name, a description and the payload field that holds a file", () => {
  const d = read({ emits: [{ type: "com.bos.wf.report.written", displayName: "A report was written", description: "d", file: "path" }] });
  expect(d.emits).toEqual([{ type: "com.bos.wf.report.written", displayName: "A report was written", description: "d", file: "path" }]);
  expect(d.opensInRunningWindow).toBe(false);
  expect(read({ opensInRunningWindow: true }).opensInRunningWindow).toBe(true);
});

test("readEmits reads a service.json / plugin manifest on its own, naming it", () => {
  expect(readEmits([{ type: "a.b.c", displayName: "C" }], "service.json")).toHaveLength(1);
  expect(() => readEmits([{ type: "bad", displayName: "C" }], "service.json")).toThrow(/service\.json: emits\[0\]\.type "bad"/);
  expect(readEmits(undefined, "service.json")).toEqual([]);
});
