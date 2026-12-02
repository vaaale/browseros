// A test that loads a module FRESH must leave the worker bound to the original
// instance (AGENTS.md §3: reset everything you write).
//
//   npm run test:unit -- tests/agent/fresh-module.test.ts
//
// Four tests loaded the agent store fresh by deleting it from require.cache and
// never put the original back. Modules already loaded in that worker (the MCP
// gateway) kept the OLD instance, while a later file's `require` got the NEW
// one — so tests/assistant/mcp-server-list-allowlist.test.ts patched one
// instance while the gateway called the other, and failed whenever the worker
// happened to run one of those tests first.

/* eslint-disable @typescript-eslint/no-require-imports */
import { test, expect } from "@playwright/test";
import { freshModule } from "../services/_fresh-module";

const STORE = require.resolve("../../src/lib/agent/subagents/store");

test("a fresh instance is returned, and the worker keeps the original", () => {
  const original = require(STORE);
  const fresh = freshModule<object>(STORE);
  expect(fresh).not.toBe(original);
  expect(require(STORE), "a later require must get the instance every other module is bound to").toBe(original);
});
