// The Assistant's message box sizing rule (user request, 2026-11-08: resizable
// "the same way as it is in the role playing app"). ChatInputV2 measures the
// box and the chat, and asks this rule for the height; the drag itself — the
// grip on the box's top edge, a ResizeHandle — is in
// e2e/assistant-composer-resize.spec.ts.
//   npm run test:unit -- tests/agent/composer-size.test.ts
import { test, expect } from "@playwright/test";
import { composerHeight, floorFor } from "../../src/components/agent/v2/composer-size";

test("with no floor, the box is as tall as its text, up to the cap", () => {
  expect(composerHeight(40, null, 300)).toBe(40);
  expect(composerHeight(900, null, 300)).toBe(300);
});

test("a short text never shrinks the box below the height the user dragged to", () => {
  expect(composerHeight(24, 150, 300)).toBe(150);
});

test("a long text grows the box past the floor, up to the cap", () => {
  expect(composerHeight(200, 150, 300)).toBe(200);
  expect(composerHeight(900, 150, 300)).toBe(300);
});

test("a floor above the cap — the chat got shorter — is kept; the text scrolls inside it", () => {
  expect(composerHeight(900, 400, 300)).toBe(400);
});

test("the height a drag reaches becomes the floor", () => {
  expect(floorFor(140, 20, 300)).toBe(140);
});

test("a drag never makes the box shorter than one line, nor taller than the cap", () => {
  expect(floorFor(-140, 20, 300)).toBe(20);
  expect(floorFor(960, 20, 300)).toBe(300);
});
