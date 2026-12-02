// dev_git_status never reports "nothing changed" for a branch whose changes
// could not be read (093).
//
//   npm run test:unit -- tests/gitops/git-status-candidate-error.test.ts
//
// The Supervisor's previewChanges caught a failed `git diff` as an empty file
// list; it now answers `{ ok: false, error }`. But the tool read any answer
// without `ok` as `candidate: null` — "no pending candidate" — which is the same
// wrong answer one layer up: the agent concludes its delegated edit is not
// there, and re-applies it. The error is the answer.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import type { ToolContext } from "../../src/lib/assistant/tools";

test("a candidate whose changes the Supervisor could not read is reported as that, not as no candidate", async () => {
  const prevUrl = process.env.BOS_SUPERVISOR_URL;
  const realFetch = global.fetch;
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  global.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/__supervisor/preview-changes")) {
      return new Response(JSON.stringify({ ok: false, error: "cannot read what bos/testfixture-gitstatus changes (git diff claude...bos/testfixture-gitstatus): unknown revision" }), { status: 500 });
    }
    throw new Error(`unexpected fetch in test: ${String(input)}`);
  }) as typeof fetch;
  try {
    const { gitTools } = await import("../../src/lib/assistant/tools/server/git");
    const ctx = { signal: new AbortController().signal, conversationId: "", agentId: "t", runId: "r", onEvent: () => undefined } as ToolContext;
    const out = JSON.parse(String(await gitTools().dev_git_status.execute!({}, ctx)));
    expect(out.candidate).toBeNull();
    expect(out.candidateError).toMatch(/cannot read what bos\/testfixture-gitstatus changes/);
  } finally {
    global.fetch = realFetch;
    if (prevUrl === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prevUrl;
  }
});
