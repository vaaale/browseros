// The HTTP face of the headless-run registry: `POST /api/subagents/<runId>/abort`.
//
// `abortHeadlessRun` is the only thing that can stop a fire-and-forget headless
// run from outside itself, and until this route existed it was reachable only by
// IMPORT — so a consumer that launched a run and kept nothing but its id (a
// background service, a scheduled job) had no way to stop it. The route is that
// way, and it is platform-generic: it knows nothing of any service or job store.
//
// Driven through the real exported handler against the real registry, not
// through `abortHeadlessRun` directly (AGENTS.md §1.1 — the product calls the
// route). The three things the route is responsible for on top of the registry:
// awaiting Next's `params` promise, turning the registry's boolean into a body,
// and refusing an empty id rather than treating "" as a run.
//
//   npm run test:unit -- tests/agent/subagent-abort-route.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/subagents/[id]/abort/route";
import {
  _resetRunRegistryForTests,
  hasRun,
  registerRun,
} from "../../src/lib/agent/subagents/run-registry";

/** Call the route exactly as Next does: a request, and `params` as a PROMISE. */
async function abort(runId: string) {
  const req = new NextRequest(`http://localhost/api/subagents/${runId}/abort`, { method: "POST" });
  const res = await POST(req, { params: Promise.resolve({ id: runId }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test.describe("POST /api/subagents/[id]/abort", () => {
  test.beforeEach(() => _resetRunRegistryForTests());
  test.afterEach(() => _resetRunRegistryForTests());

  test("aborts a live run, fires its handle, and clears the registry", async () => {
    let aborts = 0;
    registerRun("run-http-1", { abort: () => aborts++, agentId: "developer" });

    const { status, body } = await abort("run-http-1");

    expect(status).toBe(200);
    expect(body).toEqual({ aborted: true, runId: "run-http-1" });
    // The handle actually ran — a route that returned `aborted: true` without
    // reaching the registry would leave the run editing the worktree.
    expect(aborts).toBe(1);
    expect(hasRun("run-http-1")).toBe(false);
  });

  test("is idempotent: a second abort of the same run reports no live run", async () => {
    let aborts = 0;
    registerRun("run-http-2", { abort: () => aborts++ });

    expect((await abort("run-http-2")).body).toMatchObject({ aborted: true });
    const second = await abort("run-http-2");

    // Not an error — a finished run is a normal outcome for a caller that is
    // racing the run's own completion (R14: report the truth, don't claim a kill).
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ aborted: false, runId: "run-http-2" });
    expect(aborts).toBe(1);
  });

  test("an unknown runId is 200 {aborted:false}, not 404", async () => {
    const { status, body } = await abort("never-started");
    expect(status).toBe(200);
    expect(body).toEqual({ aborted: false, runId: "never-started" });
  });

  test("an empty id is a client error, never a lookup", async () => {
    // "" must not reach the registry: an empty-id entry can never exist
    // (`registerRun` refuses it), so answering `{aborted:false}` would dress a
    // malformed URL up as a finished run.
    const req = new NextRequest("http://localhost/api/subagents//abort", { method: "POST" });
    const res = await POST(req, { params: Promise.resolve({ id: "" }) });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "runId is required" });
  });

  test("aborting one run over HTTP takes its whole family, and nobody else's", async () => {
    // ADR-11's cascade is the registry's job, but it has to survive the route:
    // the nested Developer CLI run is the one actually editing the worktree.
    const calls: string[] = [];
    registerRun("bs", { abort: () => calls.push("bs") });
    registerRun("dev", { abort: () => calls.push("dev"), parentRunId: "bs" });
    registerRun("stranger", { abort: () => calls.push("stranger") });

    expect((await abort("bs")).body).toMatchObject({ aborted: true });

    expect(calls.sort()).toEqual(["bs", "dev"]);
    expect(hasRun("stranger")).toBe(true);
  });
});
