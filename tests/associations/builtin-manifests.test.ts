// 086 FR-009: every built-in app's declarations are valid under THE reader — a
// built-in is declared in TypeScript, past any install-time check, so this is the
// one place a typo in `src/apps/<id>/manifest.ts` is caught before a user's menu
// loses it.
//
//   npm run test:unit -- tests/associations/builtin-manifests.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { BUILTIN_APPS } from "../../src/os/apps";
import { readDeclarations } from "../../src/lib/associations/declarations";

test("the built-in apps are listed (this test would pass over nothing otherwise)", () => {
  expect(BUILTIN_APPS.length).toBeGreaterThan(5);
});

for (const app of BUILTIN_APPS) {
  test(`${app.id}: its declarations are valid, and normal as written`, () => {
    const d = readDeclarations(app as unknown as Record<string, unknown>, `src/apps/${app.id}/manifest.ts`);
    expect(d.fileHandlers).toEqual(app.fileHandlers ?? []);
    expect(d.eventHandlers).toEqual(app.eventHandlers ?? []);
  });
}
