// The Supervisor's copy of the third-party sandbox is the one in
// src/os/app-sandbox.ts, value by value.
//
//   npm run test:unit -- tests/supervisor/service-sandbox-tokens.test.ts
//
// tools/supervisor/lib/service-sandbox.mjs sandboxes every answer of a service's
// own HTTP traffic (/__supervisor/services/<id>/…, BOS's origin), and the
// Supervisor cannot import TypeScript — so it keeps a copy. A copy is how a
// policy drifts: this holds it to `sandboxedDocumentHeaders(UNTRUSTED_APP_SANDBOX)`,
// so adding a token to one without the other fails here. The behaviour itself is
// tests/supervisor/control.test.mjs ("every service answer is sandboxed").

import { test, expect } from "@playwright/test";
import { sandboxedDocumentHeaders, UNTRUSTED_APP_SANDBOX } from "../../src/os/app-sandbox";
import { SERVICE_ANSWER_HEADERS } from "../../tools/supervisor/lib/service-sandbox.mjs";

test("a service's answers carry the third-party page sandbox, and nothing that admits BOS's origin", () => {
  const lower = Object.fromEntries(Object.entries(sandboxedDocumentHeaders(UNTRUSTED_APP_SANDBOX)).map(([k, v]) => [k.toLowerCase(), v]));
  expect({ ...SERVICE_ANSWER_HEADERS }).toEqual(lower);
  expect(SERVICE_ANSWER_HEADERS["content-security-policy"]).not.toContain("allow-same-origin");
});
