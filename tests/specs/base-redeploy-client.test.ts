// The Pull dialog's half of "a Pull of BrowserOS's own source rebuilds base"
// (tests/gitops/source-pull-redeploys-base.test.ts is the server's half, and
// tests/supervisor/base-redeploy.test.mjs the Supervisor's).
//
// A rebuild takes minutes, so the Supervisor answers `base/redeploy` with a job
// and the browser polls it — through a proxy that, while base is down, answers
// some polls with its own error page. Such a poll is not the job failing.
//   npm run test:unit -- tests/specs/base-redeploy-client.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { redeployBaseAndWait } from "../../src/lib/supervisor/client";

type Answer = { status?: number; body: string };

/** Answer the Supervisor's routes from a script; record what was asked. */
function scriptedFetch(answers: Record<string, Answer[]>) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(`${init?.method ?? "GET"} ${url}`);
    const route = Object.keys(answers).find((k) => url.startsWith(k));
    const next = route ? answers[route].shift() : undefined;
    if (!next) throw new Error(`unscripted request ${url}`);
    return new Response(next.body, { status: next.status ?? 200 });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = original; } };
}

test("starts the redeploy, polls its job through a proxy's error page, and answers with how it ended", async () => {
  const f = scriptedFetch({
    "/__supervisor/base/redeploy": [{ body: JSON.stringify({ ok: true, jobId: "j1" }) }],
    "/__supervisor/promote-status?jobId=j1": [
      { body: JSON.stringify({ ok: true, status: "running" }) },
      { status: 502, body: "<html>Bad Gateway</html>" },
      { body: JSON.stringify({ ok: true, status: "done", commit: "254452d8", mode: "prod" }) },
    ],
  });
  try {
    const r = await redeployBaseAndWait({ pollMs: 1 });
    expect(r.status).toBe("done");
    expect(r.commit).toBe("254452d8");
    expect(f.asked[0]).toBe("POST /__supervisor/base/redeploy");
    expect(f.asked.filter((a) => a.includes("promote-status"))).toHaveLength(3);
  } finally {
    f.restore();
  }
});

test("a failed rebuild comes back as the job's own error", async () => {
  const f = scriptedFetch({
    "/__supervisor/base/redeploy": [{ body: JSON.stringify({ ok: true, jobId: "j2" }) }],
    "/__supervisor/promote-status?jobId=j2": [{ body: JSON.stringify({ ok: false, status: "failed", error: "base rebuild failed at 254452d8 — base is DOWN" }) }],
  });
  try {
    const r = await redeployBaseAndWait({ pollMs: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/base is DOWN/);
  } finally {
    f.restore();
  }
});

test("a Supervisor that refuses to start the job is that refusal — nothing is polled", async () => {
  const f = scriptedFetch({
    "/__supervisor/base/redeploy": [{ status: 500, body: JSON.stringify({ ok: false, error: "base is already being rebuilt" }) }],
  });
  try {
    const r = await redeployBaseAndWait({ pollMs: 1 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/already being rebuilt/);
    expect(f.asked).toHaveLength(1);
  } finally {
    f.restore();
  }
});
