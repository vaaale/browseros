// Reproduction: a webhook verification that FAILED was answered as one that
// REFUSED — 401, and never logged.
//
//   npm run test:unit -- tests/integrations/webhook-verify-failure.test.ts
//
// The receiver (src/app/api/integrations/webhooks/[integrationId]/[serviceId]/route.ts):
//
//   let verified = false;
//   try {
//     verified = await handler.verify({ req, body, secrets, config });
//   } catch {
//     verified = false;
//   }
//   if (!verified) return 401 "Signature verification failed";
//
// So when Gmail's verify could not reach Google's tokeninfo endpoint, the push
// was refused as forged: nothing in the logs said why Gmail events stopped,
// and the 401 told Pub/Sub the credentials were wrong. And Gmail's verify
// read Google answering 5xx as "Google does not vouch for this token"
// (`if (!res.ok) return false`) — the same silent 401.
//
// Expected: a verify that throws is a failure — logged with its cause, and
// answered 503 so the provider retries; a Google 5xx is such a failure. Only a
// verify that returns false (Google refused the token: 4xx) is a 401. In
// neither case does a delivery reach the event stream.
//
// Google is a stand-in `fetch` — nothing leaves the process.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mutateState } from "../../src/lib/integrations/state/store";
import { writeWebhookConfig } from "../../src/lib/integrations/webhooks/store";
import { deliverWebhook, openTelegramSandbox } from "./_telegram-fixture";
import { captureLogs } from "../_capture-logs";

const PUSH_ACCOUNT = "gmail-push@my-project.iam.gserviceaccount.com";
const AUDIENCE = "https://bos.example.com/api/integrations/webhooks/gsuite/gmail";

/** Google's tokeninfo as `answer` decides — a Response, or a thrown error
 *  (the network failing). Any other request fails the test. */
function stubTokeninfo(answer: () => Response): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/tokeninfo") return answer();
    throw new Error(`unexpected request to ${url.hostname}${url.pathname}`);
  }) as typeof fetch;
  return () => void (globalThis.fetch = original);
}

function pushBody(historyId: string): string {
  const data = Buffer.from(JSON.stringify({ emailAddress: "me@example.com", historyId })).toString("base64");
  return JSON.stringify({ message: { data, messageId: `m-${historyId}`, publishTime: "2026-11-30T10:00:00Z" }, subscription: "projects/p/subscriptions/s" });
}

async function gmailConnected(): Promise<void> {
  await mutateState("gsuite", (prev) => ({ ...prev, connected: true }));
  await writeWebhookConfig("gsuite", "gmail", {
    enabled: true,
    extras: { topicName: "projects/p/topics/t", audience: AUDIENCE, pushServiceAccount: PUSH_ACCOUNT },
  });
}

async function deliverPush(historyId: string) {
  return captureLogs(() => deliverWebhook("gsuite", "gmail", pushBody(historyId), { authorization: "Bearer from-pubsub" }));
}

test("a verify that cannot reach Google is logged with its cause and answered 503, not 401", async () => {
  const { dispose } = openTelegramSandbox("wh-verify-throws");
  const restore = stubTokeninfo(() => {
    throw new Error("getaddrinfo EAI_AGAIN oauth2.googleapis.com");
  });
  try {
    await gmailConnected();
    const { result: res, records } = await deliverPush("200");

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: { code?: string }; emitted?: number };
    expect(body.error?.code).toBe("verify_failed");
    expect(body.emitted).toBeUndefined();
    const logged = records.filter((r) => r.level === "error");
    expect(logged).toHaveLength(1);
    expect(logged[0].msg).toContain("gsuite/gmail");
    expect((logged[0].err as { message?: string } | undefined)?.message).toContain("EAI_AGAIN");
  } finally {
    restore();
    await dispose();
  }
});

test("Google answering 5xx is a failure to verify (503), not a refused token", async () => {
  const { dispose } = openTelegramSandbox("wh-verify-google-5xx");
  const restore = stubTokeninfo(() => new Response("backend error", { status: 503 }));
  try {
    await gmailConnected();
    const { result: res, records } = await deliverPush("201");

    expect(res.status).toBe(503);
    expect(records.filter((r) => r.level === "error").map((r) => (r.err as { message?: string } | undefined)?.message ?? "")).toEqual([
      expect.stringContaining("503"),
    ]);
  } finally {
    restore();
    await dispose();
  }
});

test("a token Google refuses (4xx) is still a 401", async () => {
  const { dispose } = openTelegramSandbox("wh-verify-google-4xx");
  const restore = stubTokeninfo(() => new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 }));
  try {
    await gmailConnected();
    const { result: res, records } = await deliverPush("202");

    expect(res.status).toBe(401);
    expect(records.filter((r) => r.level === "error")).toEqual([]);
  } finally {
    restore();
    await dispose();
  }
});
