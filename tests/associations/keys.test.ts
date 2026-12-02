// 086 ADR-3: the grammar of an association key — what a user writes in Settings →
// Associations and what an app writes as a declaration's `type`.
//
//   npm run test:unit -- tests/associations/keys.test.ts

import { test, expect } from "@playwright/test";
import { eventPatternKind, normalizeEventKey, normalizeFileKey } from "../../src/os/associations";

test("a file key is an extension, a MIME type or a MIME family — and says which", () => {
  expect(normalizeFileKey(".MD")).toEqual({ kind: "extension", key: ".md" });
  expect(normalizeFileKey(".tar.gz")).toEqual({ kind: "extension", key: ".tar.gz" });
  expect(normalizeFileKey("Text/Markdown")).toEqual({ kind: "type", key: "text/markdown" });
  expect(normalizeFileKey("image/svg+xml")).toEqual({ kind: "type", key: "image/svg+xml" });
  expect(normalizeFileKey("video/*")).toEqual({ kind: "family", key: "video/*" });
});

test("anything else is not a file key", () => {
  for (const bad of ["", " ", "md", ".", "..md", "video/", "video", "*", "*/*", "text/*/x", "text/plain; charset=utf-8", "a b", "/etc/passwd", ".md/x"]) {
    expect(normalizeFileKey(bad), JSON.stringify(bad)).toBeNull();
  }
});

test("an event key is an exact type, a namespace pattern, or (in a declaration only) everything", () => {
  expect(normalizeEventKey("com.bos.self-heal.fix_ready")).toEqual({ kind: "type", key: "com.bos.self-heal.fix_ready" });
  expect(normalizeEventKey("com.bos.self-heal.*")).toEqual({ kind: "namespace", key: "com.bos.self-heal.*" });
  expect(normalizeEventKey("*")).toEqual({ kind: "all", key: "*" });
});

test("a bad event key is refused", () => {
  for (const bad of ["", "nodots", "Com.Bos.X", "a.b.", ".a.b", "a..b", "a.*.b", "a.b*", "**"]) {
    expect(normalizeEventKey(bad), JSON.stringify(bad)).toBeNull();
  }
});

test("eventPatternKind: which declarations an association key may name", () => {
  expect(eventPatternKind("a.b.c")).toBe("type");
  expect(eventPatternKind("a.b.*")).toBe("namespace");
  expect(eventPatternKind("*")).toBe("all");
});
