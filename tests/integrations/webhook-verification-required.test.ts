// Reproduction: two webhook receivers accepted deliveries when their
// verification was not configured.
//
// Telegram — src/lib/integrations/services/telegram/adapters/bot-webhook.ts:
//
//   // No secret exists anywhere (legacy config …) — accept every request
//   if (candidates.length === 0) return true;
//
// so a webhook enabled without a secret (a legacy config, or secrets deleted)
// took any POST as a Telegram update — and an update reaches the agent router.
//
// Gmail — src/lib/integrations/services/gsuite/adapters/gmail-webhook.ts:
//
//   if (expected.audience && claims.aud !== expected.audience) return false;
//   if (expected.serviceAccount && claims.email !== expected.serviceAccount) return false;
//
// so with no audience and no push service account set, ANY Google-signed ID
// token passed — and anyone can mint one (any Google service account can sign
// an ID token for any audience it names). An audience alone is no better: the
// audience is a string the minter chooses, and Pub/Sub's own default is the
// push endpoint's URL. Only the service-account email pins the sender.
//
// Expected behaviour: a webhook is only live with its verification configured.
// Telegram refuses every delivery while no secret exists; Gmail refuses every
// push unless both the audience and the push service account are set (and
// match), and enabling Gmail push without them fails naming both.
//
// Google's tokeninfo endpoint is a stand-in here — nothing leaves the process.
//
// Run: npm run test:unit -- tests/integrations/webhook-verification-required.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mutateState } from "../../src/lib/integrations/state/store";
import { writeWebhookConfig } from "../../src/lib/integrations/webhooks/store";
import { enableWebhook } from "../../src/lib/integrations/webhooks/manager";
import { connectTestBot, deliverWebhook, openTelegramSandbox, stubTelegramApi, textUpdate } from "./_telegram-fixture";

const PUSH_ACCOUNT = "gmail-push@my-project.iam.gserviceaccount.com";
const AUDIENCE = "https://bos.example.com/api/integrations/webhooks/gsuite/gmail";

/** A stand-in for Google: tokeninfo answers with `claims` for any token;
 *  every other Google call is recorded and refused. */
function stubGoogle(claims: Record<string, unknown>): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/tokeninfo") {
      return new Response(JSON.stringify(claims), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`unexpected request to ${url.hostname}${url.pathname}`);
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

function pushBody(historyId: string): string {
  const data = Buffer.from(JSON.stringify({ emailAddress: "me@example.com", historyId })).toString("base64");
  return JSON.stringify({ message: { data, messageId: `m-${historyId}`, publishTime: "2026-11-29T10:00:00Z" }, subscription: "projects/p/subscriptions/s" });
}

const future = () => Math.floor(Date.now() / 1000) + 3600;

async function gmailConnected(extras: Record<string, unknown>): Promise<void> {
  await mutateState("gsuite", (prev) => ({ ...prev, connected: true }));
  await writeWebhookConfig("gsuite", "gmail", { enabled: true, extras: { topicName: "projects/p/topics/t", ...extras } });
}

test.describe("Telegram: no secret, no deliveries", () => {
  test("a webhook enabled with no secret anywhere refuses a POST", async () => {
    const { dispose } = openTelegramSandbox("wh-required-telegram");
    const api = stubTelegramApi();
    try {
      await connectTestBot();
      // A legacy config: enabled, but no secret was ever minted.
      await writeWebhookConfig("telegram", "bot", { enabled: true });
      const res = await deliverWebhook("telegram", "bot", JSON.stringify(textUpdate({ updateId: 1, fromId: 1, chatId: 1, text: "hi" })), {});
      expect(res.status).toBe(401);
    } finally {
      api.restore();
      await dispose();
    }
  });
});

test.describe("Gmail: a push is verified against both the audience and the push service account", () => {
  const anyGoogleToken = { iss: "https://accounts.google.com", aud: "whatever-the-minter-chose", email: "someone@else.iam.gserviceaccount.com", email_verified: true, exp: future() };

  test("with neither configured, a Google-signed token from anyone is refused", async () => {
    const { dispose } = openTelegramSandbox("wh-required-gmail-none");
    const google = stubGoogle(anyGoogleToken);
    try {
      await gmailConnected({});
      const res = await deliverWebhook("gsuite", "gmail", pushBody("100"), { authorization: "Bearer minted-by-anyone" });
      expect(res.status).toBe(401);
    } finally {
      google.restore();
      await dispose();
    }
  });

  test("with only the audience configured, a token minted for that audience by another account is refused", async () => {
    const { dispose } = openTelegramSandbox("wh-required-gmail-aud");
    const google = stubGoogle({ ...anyGoogleToken, aud: AUDIENCE });
    try {
      await gmailConnected({ audience: AUDIENCE });
      const res = await deliverWebhook("gsuite", "gmail", pushBody("101"), { authorization: "Bearer minted-for-our-url" });
      expect(res.status).toBe(401);
    } finally {
      google.restore();
      await dispose();
    }
  });

  test("with both configured, the push service account's token is accepted", async () => {
    const { dispose } = openTelegramSandbox("wh-required-gmail-ok");
    const google = stubGoogle({ iss: "https://accounts.google.com", aud: AUDIENCE, email: PUSH_ACCOUNT, email_verified: true, exp: future() });
    try {
      await gmailConnected({ audience: AUDIENCE, pushServiceAccount: PUSH_ACCOUNT });
      const res = await deliverWebhook("gsuite", "gmail", pushBody("102"), { authorization: "Bearer from-pubsub" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { emitted?: number }).emitted).toBe(1);
    } finally {
      google.restore();
      await dispose();
    }
  });

  test("enabling Gmail push without the audience and push service account fails naming both, before calling Google", async () => {
    const { dispose } = openTelegramSandbox("wh-required-gmail-enable");
    const google = stubGoogle(anyGoogleToken);
    try {
      await mutateState("gsuite", (prev) => ({ ...prev, connected: true }));
      const enable = enableWebhook({ integrationId: "gsuite", serviceId: "gmail", patch: { extras: { topicName: "projects/p/topics/t" } } });
      await expect(enable).rejects.toThrow(/audience/i);
      await expect(enable).rejects.toThrow(/push service account/i);
      expect(google.calls.filter((c) => c.startsWith("gmail.googleapis.com"))).toEqual([]);
    } finally {
      google.restore();
      await dispose();
    }
  });
});
