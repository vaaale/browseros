import "server-only";
import type { NextRequest } from "next/server";
import type { WebhookHandler } from "../../../webhooks/handler";
import type { WebhookConfig, WebhookReceiveResult, WebhookSecrets } from "../../../webhooks/types";
import { IntegrationConfigError } from "../../../errors";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";
import { GmailAdapter } from "./gmail";

// Gmail push handler.
//
// Verification: Google Pub/Sub push subscriptions authenticate to the
// receiver by attaching a Google-signed OIDC ID token in the `Authorization`
// header (`Bearer <jwt>`). We validate that JWT via Google's tokeninfo
// endpoint — zero extra deps, one network hop per webhook.
//
// The tokeninfo endpoint returns the decoded token when valid; we check:
//   - `iss` is `https://accounts.google.com` or `accounts.google.com`
//   - `aud` matches the audience we requested when creating the subscription
//     (stored in `WebhookConfig.extras.audience`; the audience is set by the
//     user in GCP when they configure the push subscription).
//   - `email` matches the configured push service account
//     (`extras.pushServiceAccount`), and Google says it is verified.
//
// BOTH ARE REQUIRED. A Google signature alone proves nothing about the sender:
// any Google service account can mint an ID token for any audience it names,
// and the audience is a string anyone can guess (Pub/Sub's own default is the
// push endpoint's URL). Only the service-account email pins the token to the
// user's subscription. These checks used to apply only "when set", so an
// unconfigured receiver accepted a token from anyone; now a push is refused,
// and enabling push fails, until both are configured
// (tests/integrations/webhook-verification-required.test.ts).
//
// Payload: Google Pub/Sub push messages have the shape
//   {
//     message: { data: <base64>, messageId, publishTime, attributes? },
//     subscription: "projects/<id>/subscriptions/<name>"
//   }
// For Gmail, `data` is base64 of `{ emailAddress, historyId }`. We translate
// each push into a synthetic `new_email_history` event carrying the
// historyId; the scheduler / caller can then diff against the last known
// history via gmail.users.history.list.

interface PushEnvelope {
  message: {
    data?: string;
    messageId?: string;
    publishTime?: string;
    attributes?: Record<string, string>;
  };
  subscription?: string;
}

interface GmailHistoryPayload {
  emailAddress?: string;
  historyId?: string;
}

interface GmailWebhookExtras {
  /**
   * Full Pub/Sub topic path (`projects/<id>/topics/<name>`). Required for
   * `onEnable` to call gmail.users.watch. Set from the Settings UI.
   */
  topicName?: string;
  /**
   * Push subscription id / name (informational — for display + tear-down).
   */
  subscriptionId?: string;
  /**
   * `aud` claim we expect on inbound JWTs. Google embeds the value the user
   * set when they created the push subscription. Required: without it every
   * push is refused.
   */
  audience?: string;
  /**
   * Expected `email` claim (i.e. push service-account email). Required: the
   * receiver refuses tokens issued by any other account, and every push while
   * it is unset.
   */
  pushServiceAccount?: string;
  /**
   * Label id filter passed to `users.watch`. Default: `["INBOX"]`.
   */
  labelIds?: string[];
  /**
   * Cached `historyId` returned from the last `watch` call. Used as the
   * starting point for history diffs (Phase 3 will fill this in).
   */
  lastHistoryId?: string;
}

/** What a push must be verified against — both, or the push is refused. */
function missingVerification(extras: GmailWebhookExtras): string[] {
  const missing: string[] = [];
  if (!extras.audience?.trim()) missing.push("Audience");
  if (!extras.pushServiceAccount?.trim()) missing.push("Push service account");
  return missing;
}

/** Verify a Google-signed OIDC token via the tokeninfo endpoint. A failure to
 *  reach Google — the request failing, or Google answering 5xx — throws (the
 *  receiver logs it and answers 503, so Pub/Sub retries); a token Google
 *  refuses (4xx), or whose claims do not match, is `false`. */
async function verifyGoogleToken(
  bearer: string,
  expected: { audience: string; serviceAccount: string },
): Promise<boolean> {
  const url = new URL("https://oauth2.googleapis.com/tokeninfo");
  url.searchParams.set("id_token", bearer);
  const res = await fetch(url, { method: "GET" });
  if (res.status >= 500) {
    throw new Error(`Google's tokeninfo endpoint answered ${res.status} — the push could not be verified`);
  }
  if (!res.ok) return false;
  const claims = parseJsonOrUndefined(await res.text()) as
    | {
        iss?: string;
        aud?: string;
        email?: string;
        email_verified?: string | boolean;
        exp?: string | number;
      }
    | undefined;
  if (!claims) return false;
  const iss = claims.iss ?? "";
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") return false;
  if (claims.aud !== expected.audience) return false;
  if (claims.email !== expected.serviceAccount) return false;
  // Verified emails: Google's ID tokens include email_verified as boolean-ish.
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!verified) return false;
  const exp = typeof claims.exp === "string" ? Number(claims.exp) : claims.exp;
  if (typeof exp === "number" && exp * 1000 < Date.now()) return false;
  return true;
}

/** Pub/Sub's standard base64 → utf-8 (Buffer.from never throws on a string). */
function b64decode(input: string): string {
  return Buffer.from(input, "base64").toString("utf8");
}

/**
 * Call `gmail.users.watch` to bind Gmail to a Pub/Sub topic. Idempotent — a
 * new call resets the delivery. Returns the new historyId so the caller can
 * cache it for later diffing.
 */
async function callWatch(
  adapter: GmailAdapter,
  topicName: string,
  labelIds: string[] | undefined,
): Promise<{ historyId?: string; expiration?: string }> {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/watch";
  const body = JSON.stringify({
    topicName,
    labelIds: labelIds ?? ["INBOX"],
    labelFilterAction: "include",
  });
  const res = await adapter.authedFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!res.ok) {
    throw new Error(`gmail.users.watch failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { historyId?: string; expiration?: string };
}

/** Call `gmail.users.stop` to tear down push delivery. */
async function callStop(adapter: GmailAdapter): Promise<void> {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/stop";
  const res = await adapter.authedFetch(url, { method: "POST" });
  if (!res.ok && res.status !== 204) {
    throw new Error(`gmail.users.stop failed: ${res.status} ${await res.text()}`);
  }
}

export class GmailWebhookHandler implements WebhookHandler {
  async verify(input: {
    req: NextRequest;
    body: string;
    secrets: WebhookSecrets | null;
    config: WebhookConfig;
  }): Promise<boolean> {
    const auth = input.req.headers.get("authorization") ?? "";
    const match = auth.match(/^bearer\s+(.+)$/i);
    if (!match) return false;
    const extras = (input.config.extras ?? {}) as GmailWebhookExtras;
    const missing = missingVerification(extras);
    if (missing.length > 0) {
      logger().warn("integrations.gsuite.gmail-webhook", `push refused: set ${missing.join(" and ")} in Settings → Integrations → GSuite → Gmail → Webhook`);
      return false;
    }
    return verifyGoogleToken(match[1], {
      audience: extras.audience!.trim(),
      serviceAccount: extras.pushServiceAccount!.trim(),
    });
  }

  async receive(input: {
    req: NextRequest;
    body: string;
    config: WebhookConfig;
  }): Promise<WebhookReceiveResult> {
    // A body that is not JSON is acknowledged with no event — a 500 would only
    // make Google retry a delivery that can never parse.
    const env = parseJsonOrUndefined(input.body) as PushEnvelope | undefined;
    if (!env?.message?.data) {
      // Empty push (Google's health check) — ack with 200 and no events.
      return { events: [] };
    }
    // Malformed payload — ack anyway so Google doesn't retry forever.
    const payload = parseJsonOrUndefined(b64decode(env.message.data)) as GmailHistoryPayload | undefined;
    if (!payload?.historyId) return { events: [] };
    return {
      events: [
        {
          type: "gmail_history",
          service: "gsuite/gmail",
          timestamp: env.message.publishTime ? Date.parse(env.message.publishTime) : Date.now(),
          data: {
            historyId: payload.historyId,
            emailAddress: payload.emailAddress,
            messageId: env.message.messageId,
            subscription: env.subscription,
          },
        },
      ],
    };
  }

  async onEnable(input: {
    integrationId: string;
    serviceId: string;
    config: WebhookConfig;
  }): Promise<void> {
    const extras = (input.config.extras ?? {}) as GmailWebhookExtras;
    if (!extras.topicName) {
      throw new Error(
        "Gmail webhook requires `extras.topicName` (GCP Pub/Sub topic). Configure it in Settings → Integrations → GSuite → Gmail → Webhook.",
      );
    }
    // Refuse before asking Gmail to push: without both, every push is refused.
    const missing = missingVerification(extras);
    if (missing.length > 0) {
      throw new IntegrationConfigError(
        `Gmail push needs the ${missing.join(" and ")} its pushes are verified against — set them in Settings → Integrations → GSuite → Gmail → Webhook (the push subscription's audience, and the service account it authenticates as).`,
        { integrationId: "gsuite" },
      );
    }
    const adapter = new GmailAdapter();
    const res = await callWatch(adapter, extras.topicName, extras.labelIds);
    if (res.historyId) {
      // Cache the historyId back into the config so a future push can be diffed.
      const { writeWebhookConfig } = await import("../../../webhooks/store");
      await writeWebhookConfig(input.integrationId, input.serviceId, {
        ...input.config,
        extras: { ...extras, lastHistoryId: res.historyId },
      });
    }
  }

  async onDisable(): Promise<void> {
    const adapter = new GmailAdapter();
    await callStop(adapter);
  }
}
