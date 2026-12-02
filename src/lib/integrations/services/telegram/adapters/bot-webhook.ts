import "server-only";
import type { NextRequest } from "next/server";
import type { WebhookHandler } from "../../../webhooks/handler";
import type { WebhookConfig, WebhookReceiveResult, WebhookSecrets } from "../../../webhooks/types";
import { IntegrationConfigError, IntegrationError } from "../../../errors";
import { syncRoutingSecrets } from "../../../webhooks/routing-index";
import { verifyEchoedSecret } from "../../../webhooks/verify";
import { acceptedSecrets } from "../../../webhooks/accepted-secrets";
import { readBotToken } from "../auth";
import { telegramFetch } from "../client";
import { updateToEvent, type TelegramUpdate } from "./bot";
import { logger } from "@/lib/logging";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// Telegram webhook handler.
//
// Verification: Telegram's `setWebhook` accepts a `secret_token` (1–256 chars,
// charset [A-Za-z0-9_-]). When set, every incoming push carries the header
//   X-Telegram-Bot-Api-Secret-Token: <secret>
// The receiver rejects requests without a matching header.
//
// A secret token is ALWAYS registered: `extras.secretToken` if the user typed
// one, otherwise the framework-minted `WebhookSecrets.primary` (hex — a subset
// of Telegram's allowed charset) that `enableWebhook` guarantees exists before
// calling onEnable. This is load-bearing beyond verification: on a
// Bastion-fronted multi-user deployment the delivery carries no cookie and no
// Authorization header, so the secret header is the ONLY thing Bastion can
// route by. onEnable therefore also records sha256(secret) in the
// credentials-index companion file (034-secrets-authentication) under the
// service name "telegram-webhook"; Bastion resolves the header against that
// index and forwards the request to this container, where verify() stays the
// authoritative check. The write/revoke policy itself lives in
// webhooks/routing-index.ts and is shared with every other echoed-secret
// provider — it was hand-written here first, and the GitLab handler then
// shipped without it and 401'd every delivery at the gateway.
//
// ROTATION RE-REGISTERS. The secret Telegram echoes is the one last handed to
// `setWebhook`, so `onSecretsRotated` calls it again with the new effective
// secret and moves the routing-index entry to it. Without that hook, Telegram
// kept sending the original secret: accepted as `previous` for the hour after
// a rotation (webhooks/accepted-secrets.ts), then refused — while the index
// never named the new secret (tests/integrations/telegram-webhook-rotation.test.ts,
// tests/integrations/webhook-rotation-grace.test.ts). A user-typed
// `extras.secretToken` stays the effective secret through any rotation.
//
// Payload: Telegram POSTs the raw Update JSON — same shape as one element of
// the `getUpdates` response. We translate it into a BOS IntegrationEvent via
// the shared `updateToEvent`, so long-poll and webhook produce identical
// downstream events.

/** Credentials-index service name for Bastion webhook routing — named in the
 *  gateway contract's WEBHOOK_PROVIDERS too (bastion/src/gateway-contract.cjs). */
export const TELEGRAM_ROUTING_SERVICE = "telegram-webhook";

interface TelegramWebhookExtras {
  /** Optional shared secret expected in `X-Telegram-Bot-Api-Secret-Token`.
   *  Overrides the framework-minted WebhookSecrets.primary when set. */
  secretToken?: string;
  /** Update types to receive (see https://core.telegram.org/bots/api#update). */
  allowedUpdates?: string[];
  /** Cached URL the last `setWebhook` call registered. Used for display. */
  registeredUrl?: string;
  /** sha256 of the secret last written to the credentials index — kept so
   *  disable (and a later enable with a different secret) can remove exactly
   *  the entry this handler created. Not secret material: it is the same
   *  value the index itself stores in plaintext. */
  routingSecretHash?: string;
}

/** The secret Telegram should echo back on every delivery: the user-typed
 *  override when present, else the framework-minted primary. */
function effectiveSecretToken(extras: TelegramWebhookExtras, secrets: WebhookSecrets | null): string | undefined {
  return extras.secretToken?.trim() || secrets?.primary;
}

/** The receiver URL Telegram is told to POST to. */
function receiverUrl(origin?: string): string {
  const resolvedOrigin = (origin ?? process.env.NEXT_PUBLIC_APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
  return `${resolvedOrigin}/api/integrations/webhooks/telegram/bot`;
}

export class TelegramBotWebhookHandler implements WebhookHandler {
  async verify(input: {
    req: NextRequest;
    body: string;
    secrets: WebhookSecrets | null;
    config: WebhookConfig;
  }): Promise<boolean> {
    const extras = (input.config.extras ?? {}) as TelegramWebhookExtras;
    const userToken = extras.secretToken?.trim();
    // No secret exists anywhere (a legacy config enabled before secrets were
    // minted, or secrets deleted): refuse. Accepting every request here let
    // any POST in as a Telegram update — one the agent router acts on.
    if (!userToken && acceptedSecrets(input.secrets).length === 0) {
      logger().warn("integrations.telegram.webhook", "delivery refused: the webhook has no secret token — rotate its secret (or disable and re-enable it) in Settings → Integrations → Telegram → Bot → Webhook");
      return false;
    }
    // The user-typed override, plus the framework secrets through the one
    // acceptance rule — the previous one only for the hour after a rotation
    // (webhooks/accepted-secrets.ts), which is why rotation re-registers.
    return verifyEchoedSecret({
      provided: input.req.headers.get("x-telegram-bot-api-secret-token"),
      secrets: input.secrets,
      extra: [userToken],
    });
  }

  async receive(input: {
    req: NextRequest;
    body: string;
    config: WebhookConfig;
  }): Promise<WebhookReceiveResult> {
    // Not JSON, or not an Update: acknowledged with no event — a 500 would only
    // make Telegram retry a body that can never parse. Logged, not silent.
    const update = parseJsonOrUndefined(input.body) as TelegramUpdate | undefined;
    if (!update || typeof update.update_id !== "number") {
      logger().warn("integrations.telegram.webhook", "delivery is not a Telegram Update — acknowledged, nothing emitted", { bytes: input.body.length });
      return { events: [] };
    }
    // Fire agent routing alongside notification emission. Dynamic import keeps
    // the module graph acyclic (agent-router imports client/auth from this
    // service). routeUpdate never throws.
    const { routeUpdate } = await import("../agent-router");
    await routeUpdate(update);
    // Muted-chat filter: drop events whose chat has been muted locally (see
    // notification-handler / user-cache). Framework webhook receiver emits
    // whatever we return here directly into the shared notifications inbox.
    const { filterMutedEvents } = await import("../notification-handler");
    const events = await filterMutedEvents([updateToEvent(update)]);
    return { events };
  }

  async onEnable(input: {
    integrationId: string;
    serviceId: string;
    config: WebhookConfig;
    origin?: string;
  }): Promise<void> {
    const { readWebhookSecrets } = await import("../../../webhooks/store");
    const secrets = await readWebhookSecrets(input.integrationId, input.serviceId);
    await this.register(input.integrationId, input.serviceId, input.config, secrets, receiverUrl(input.origin));
  }

  /** "Rotate secret": hand Telegram the new secret and route by it.
   *
   *  The replaced secret's grace ending (`reason: "previous-expired"`, the
   *  integrations daemon's sweep) changes nothing here: only the secret
   *  Telegram echoes is ever routed, and Telegram was handed the new one when
   *  the rotation happened. */
  async onSecretsRotated(input: {
    integrationId: string;
    serviceId: string;
    config: WebhookConfig | undefined;
    secrets: WebhookSecrets;
    reason: "rotated" | "previous-expired";
  }): Promise<void> {
    if (input.reason !== "rotated" || !input.config) return;
    const extras = (input.config.extras ?? {}) as TelegramWebhookExtras;
    if (!input.config.enabled) {
      // Off: `setWebhook` would switch the bot's polling off, and a delivery
      // would 404 anyway. onDisable already revoked the routing entry; revoke
      // any it left behind so nothing routes to a webhook that is off.
      if (extras.routingSecretHash) {
        await syncRoutingSecrets({ service: TELEGRAM_ROUTING_SERVICE, secrets: [], recordedHashes: [extras.routingSecretHash] });
        const { writeWebhookConfig } = await import("../../../webhooks/store");
        const rest: TelegramWebhookExtras = { ...extras };
        delete rest.routingSecretHash;
        await writeWebhookConfig(input.integrationId, input.serviceId, { ...input.config, extras: { ...rest } as Record<string, unknown> });
      }
      return;
    }
    // Re-register at the URL Telegram already has; there is no request here
    // to derive an origin from.
    await this.register(input.integrationId, input.serviceId, input.config, input.secrets, extras.registeredUrl ?? receiverUrl());
  }

  /** Register `url` with Telegram under the effective secret, then make that
   *  secret — and only it — routable, and persist what was registered. */
  private async register(
    integrationId: string,
    serviceId: string,
    config: WebhookConfig,
    secrets: WebhookSecrets | null,
    url: string,
  ): Promise<void> {
    const token = await readBotToken();
    if (!token) {
      throw new Error(
        "Cannot enable Telegram webhook — bot token missing. Connect the bot first in Settings → Integrations → Telegram.",
      );
    }
    const extras = (config.extras ?? {}) as TelegramWebhookExtras;
    const secretToken = effectiveSecretToken(extras, secrets);
    if (!secretToken) {
      // verify() refuses every delivery without one, so registering would
      // only produce a webhook that can never receive.
      throw new IntegrationConfigError(
        "Cannot register the Telegram webhook without a secret token — rotate its secret in Settings → Integrations → Telegram → Bot → Webhook.",
        { integrationId: "telegram" },
      );
    }
    const body: Record<string, unknown> = { url, secret_token: secretToken };
    if (extras.allowedUpdates?.length) body.allowed_updates = extras.allowedUpdates;
    const registered = await telegramFetch<boolean>(token, "setWebhook", body);
    // Telegram can accept the call (`ok: true`) yet refuse the registration
    // (`result: false`) — e.g. unreachable host or bad certificate. The
    // refusal's cause is only reported via getWebhookInfo's last_error_message,
    // so fetch it and fail loudly instead of persisting a dead webhook.
    if (registered === false) {
      const info = await telegramFetch<{ last_error_message?: string }>(token, "getWebhookInfo");
      const detail = info?.last_error_message ?? "Telegram did not report an error description";
      throw new IntegrationError(
        "telegram_webhook_registration_failed",
        `setWebhook: Telegram refused to register ${url} — ${detail}`,
        { integrationId: "telegram" },
      );
    }
    // Record the secret in the Bastion routing companion index so a fronted
    // deployment can resolve the delivery's header to this container. A secret
    // that changed since the last enable has its stale entry dropped in the
    // same step — a revoked secret must stop routing immediately.
    const [routingSecretHash] = await syncRoutingSecrets({
      service: TELEGRAM_ROUTING_SERVICE,
      secrets: [secretToken],
      recordedHashes: extras.routingSecretHash ? [extras.routingSecretHash] : [],
    });
    // Persist the registered URL (for display) + the index hash (for teardown).
    const { writeWebhookConfig } = await import("../../../webhooks/store");
    await writeWebhookConfig(integrationId, serviceId, {
      ...config,
      extras: { ...extras, registeredUrl: url, routingSecretHash } as Record<string, unknown>,
    });
  }

  async onDisable(input: { integrationId: string; serviceId: string }): Promise<void> {
    const token = await readBotToken();
    if (token) {
      try {
        await telegramFetch<boolean>(token, "deleteWebhook", { drop_pending_updates: false });
      } catch (err) {
        // A deliberate containment (see disableWebhook in webhooks/manager.ts):
        // the receiver already 404s and the routing entry is revoked below, so
        // a Telegram-side failure only means Telegram keeps trying a URL that
        // refuses it. Logged with its cause so the user can re-run disable.
        logger().warn("integrations.telegram.webhook", "deleteWebhook failed; the webhook is off in BOS but Telegram may keep delivering until it is disabled again", {
          error: (err as Error).message,
        });
      }
    }
    // Clear the registered URL from extras so the UI reflects the state, and
    // remove the routing index entry so Bastion stops routing the secret.
    const { readWebhookConfig, writeWebhookConfig } = await import("../../../webhooks/store");
    const current = await readWebhookConfig(input.integrationId, input.serviceId);
    if (!current) return;
    const extras: TelegramWebhookExtras = { ...((current.extras ?? {}) as TelegramWebhookExtras) };
    await syncRoutingSecrets({
      service: TELEGRAM_ROUTING_SERVICE,
      secrets: [],
      recordedHashes: extras.routingSecretHash ? [extras.routingSecretHash] : [],
    });
    delete extras.registeredUrl;
    delete extras.routingSecretHash;
    await writeWebhookConfig(input.integrationId, input.serviceId, {
      ...current,
      extras: { ...extras } as Record<string, unknown>,
    });
  }
}
