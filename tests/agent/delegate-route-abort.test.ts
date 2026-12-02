// FR-084 (Workflow Manager scope-add 003, design §27.3 / ADR-24): the delegate
// route stops its sub-agent when the caller goes away.
//
//   npm run test:unit -- tests/agent/delegate-route-abort.test.ts
//
// Reproduction. src/app/api/subagents/delegate/route.ts builds its NDJSON
// response as
//
//     const stream = new ReadableStream<Uint8Array>({ start(controller) { … runSubAgent(…) … } });
//
// — `start()` and nothing else. When the Workflow Manager aborts its request
// (Cancel run, a step timeout, a service restart), Next cancels that stream,
// and nothing tells the run: the BOS-side agent keeps working to the end. A
// cancelled workflow kept spending tokens and GPU, and a RESUMED step could run
// beside its own orphan.
//
// The scripted turn below streams for ten minutes. The run must leave the run
// registry (it unregisters when its loop ends) long before that once the
// caller cancels — via the stream, or via the request's own abort signal.

import "../services/_stub-server-only";
import { test } from "@playwright/test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { pinDataDir } from "../_pin-data-dir";

process.env.BOS_E2E_SCRIPTED = "1";

// 600 deltas, one per second: the run cannot end on its own during the test.
const LONG_TURN = `@@e2e ${JSON.stringify({ turns: [{ text: "x".repeat(600), deltas: 600, delayMs: 1000 }] })}`;

function useTempDataDir(): () => void {
  const data = mkdtempSync(join(tmpdir(), "delegate-abort-"));
  const unpin = pinDataDir(data);
  return () => {
    unpin();
    rmSync(data, { recursive: true, force: true });
  };
}

/** Read NDJSON lines until `run_started` arrives; return its runId and the reader. */
async function startDelegation(signal?: AbortSignal) {
  const { POST } = await import("../../src/app/api/subagents/delegate/route");
  const res = await POST(
    new NextRequest("http://local/api/subagents/delegate", {
      method: "POST",
      body: JSON.stringify({
        task: LONG_TURN,
        contentOnly: true,
        ephemeral: { name: "Abort Probe", systemPrompt: "You stream.", tools: [] },
      }),
      ...(signal ? { signal } : {}),
    }),
  );
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    assert.ok(!done, "the stream ended before run_started");
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line) as { type?: string; runId?: string };
      if (ev.type === "run_started" && ev.runId) return { runId: ev.runId, reader };
    }
  }
}

/** Resolve once the run has left the registry — i.e. its loop has ended. */
async function runEnds(runId: string): Promise<void> {
  const { hasRun } = await import("../../src/lib/agent/subagents/run-registry");
  while (hasRun(runId)) await new Promise((r) => setTimeout(r, 50));
}

test.describe("FR-084: the delegate route stops its agent when the caller leaves", () => {
  test.setTimeout(30_000);

  test("cancelling the response stream aborts the run", async () => {
    const restore = useTempDataDir();
    try {
      const { runId, reader } = await startDelegation();
      const { hasRun } = await import("../../src/lib/agent/subagents/run-registry");
      assert.ok(hasRun(runId), "the run is registered while it streams");
      await reader.cancel();
      await runEnds(runId);
    } finally {
      restore();
    }
  });

  test("aborting the request aborts the run", async () => {
    const restore = useTempDataDir();
    try {
      const controller = new AbortController();
      const { runId } = await startDelegation(controller.signal);
      controller.abort();
      await runEnds(runId);
    } finally {
      restore();
    }
  });
});
