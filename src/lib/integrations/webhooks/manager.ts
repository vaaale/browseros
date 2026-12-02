import "server-only";
import { getWebhookHandler, listWebhookHandlers } from "./registry";
import { logger } from "@/lib/logging";
import { previousSecretAccepted } from "./accepted-secrets";
import {
  deleteWebhookSecrets,
  dropPreviousWebhookSecret,
  ensureWebhookSecret,
  readWebhookConfig,
  readWebhookSecrets,
  writeWebhookConfig,
} from "./store";
import type { WebhookConfig, WebhookSecrets } from "./types";

// Lifecycle façade for webhooks. The Settings UI + PATCH route call these:
//   - `enableWebhook(...)` — persist config, mint secret if missing, call
//     handler.onEnable (which may hit the provider to register the push).
//   - `disableWebhook(...)` — flip enabled=false + call handler.onDisable
//     (which may call the provider's tear-down endpoint).
//   - `rotateSecret(...)` — mint a new primary secret, demote the previous.
//   - `deleteWebhook(...)` — full teardown: disable + delete secrets.
//
// All three helpers return a small snapshot the UI can render, keeping the
// PATCH route logic trivial.

export interface WebhookSnapshot {
  config: WebhookConfig | undefined;
  hasSecret: boolean;
  /** URL the user should paste into the provider's push-subscription config. */
  url: string;
  /** Base URL derived from NEXT_PUBLIC_APP_ORIGIN, for display. */
  origin: string;
}

function computeOrigin(origin?: string): string {
  return (origin ?? process.env.NEXT_PUBLIC_APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
}

/** Absolute URL the provider should POST to for this service. */
export function webhookUrl(integrationId: string, serviceId: string, origin?: string): string {
  return `${computeOrigin(origin)}/api/integrations/webhooks/${encodeURIComponent(integrationId)}/${encodeURIComponent(serviceId)}`;
}

export async function getSnapshot(integrationId: string, serviceId: string, origin?: string): Promise<WebhookSnapshot> {
  const config = await readWebhookConfig(integrationId, serviceId);
  const secrets = await readWebhookSecrets(integrationId, serviceId);
  return {
    config,
    hasSecret: secrets !== null,
    url: webhookUrl(integrationId, serviceId, origin),
    origin: computeOrigin(origin),
  };
}

export async function enableWebhook(input: {
  integrationId: string;
  serviceId: string;
  patch?: Partial<WebhookConfig>;
  origin?: string;
  /**
   * Mint a secret if none exists yet. Default `true`, which is right for a
   * webhook BOS registers with the provider itself (Gmail's Pub/Sub push,
   * Telegram's `setWebhook`): those calls need the secret to exist before
   * `onEnable` runs.
   *
   * A MANUALLY registered webhook is the opposite case. The user pastes the
   * URL and the token into the provider's settings by hand, and the token is
   * revealed exactly once — so minting one at enable time creates a secret
   * nobody will ever see, which then silently 401s every delivery. Those
   * integrations pass `false` and let the explicit "Generate token" (a stock
   * rotate) mint the first one; "enabled, no token" is a real, safe state that
   * rejects everything until a token exists.
   */
  mintSecret?: boolean;
}): Promise<WebhookSnapshot> {
  const handler = getWebhookHandler(input.integrationId, input.serviceId);
  const config = await writeWebhookConfig(input.integrationId, input.serviceId, {
    ...input.patch,
    enabled: true,
  });
  if (input.mintSecret !== false) {
    await ensureWebhookSecret(input.integrationId, input.serviceId);
  }
  if (handler?.onEnable) {
    await handler.onEnable({
      integrationId: input.integrationId,
      serviceId: input.serviceId,
      config,
      origin: input.origin,
    });
  }
  return getSnapshot(input.integrationId, input.serviceId, input.origin);
}

export async function disableWebhook(input: {
  integrationId: string;
  serviceId: string;
  origin?: string;
}): Promise<WebhookSnapshot> {
  const handler = getWebhookHandler(input.integrationId, input.serviceId);
  await writeWebhookConfig(input.integrationId, input.serviceId, { enabled: false });
  if (handler?.onDisable) {
    // NOT best-effort, despite the temptation: `enabled:false` is already
    // persisted above (so the receiver 404s regardless), and what remains in
    // onDisable is REVOCATION — tearing down the provider subscription and
    // removing the Bastion routing-index entry that lets a delivery reach this
    // container at all. A swallowed failure there leaves a withdrawn secret
    // routable and tells the user it is gone (AGENTS.md §1.2: logging alone is
    // not enough for an irreversible or security-relevant step). A handler
    // that genuinely wants to tolerate one leg of its own teardown does so
    // explicitly, inside itself — as TelegramBotWebhookHandler does around its
    // `deleteWebhook` call — rather than having tolerance imposed on all of it.
    await handler.onDisable({
      integrationId: input.integrationId,
      serviceId: input.serviceId,
    });
  }
  return getSnapshot(input.integrationId, input.serviceId, input.origin);
}

export async function rotateSecret(input: {
  integrationId: string;
  serviceId: string;
}): Promise<{ secrets: WebhookSecrets; snapshot: WebhookSnapshot }> {
  const handler = getWebhookHandler(input.integrationId, input.serviceId);
  const secrets = await ensureWebhookSecret(input.integrationId, input.serviceId, { force: true });
  // A manually registered webhook (`mintSecret:false`) gets its FIRST token
  // here, not in enableWebhook — so this is the only point at which a handler
  // can react to the secret it must make routable. Failures propagate: a
  // token the user is about to paste into the provider but that cannot route
  // is worse than a visible error they can retry.
  if (handler?.onSecretsRotated) {
    const config = await readWebhookConfig(input.integrationId, input.serviceId);
    await handler.onSecretsRotated({
      integrationId: input.integrationId,
      serviceId: input.serviceId,
      config,
      secrets,
      reason: "rotated",
    });
  }
  const snapshot = await getSnapshot(input.integrationId, input.serviceId);
  return { secrets, snapshot };
}

export async function deleteWebhook(input: {
  integrationId: string;
  serviceId: string;
}): Promise<void> {
  await disableWebhook(input);
  await deleteWebhookSecrets(input.integrationId, input.serviceId);
}

/**
 * Retire every `previous` webhook secret whose grace window is over: the
 * handler first makes exactly the primary routable (`onSecretsRotated`,
 * reason `"previous-expired"` — GitLab drops the replaced token's hash from
 * the Bastion's credentials index), THEN the store forgets it. In that order,
 * so a handler that fails leaves `previous` in place and the next sweep tries
 * again; `verify` refuses the expired secret from the first second regardless
 * (it reads the same rule), so the sweep is about the routing index and the
 * store, not about acceptance.
 *
 * A SWEEP, run by the integrations daemon's tick (one elected process, every
 * 15 s), rather than "at the next write": a webhook that is rotated once and
 * then left alone is never written again, and its replaced token would route
 * to this container for as long as the deployment lives.
 *
 * One webhook's failure does not stop the others; each is logged with its
 * cause and returned to the caller.
 */
export async function retireExpiredPreviousSecrets(
  now: number = Date.now(),
): Promise<Array<{ integrationId: string; serviceId: string; error: Error }>> {
  const failures: Array<{ integrationId: string; serviceId: string; error: Error }> = [];
  for (const { integrationId, serviceId } of listWebhookHandlers()) {
    try {
      const secrets = await readWebhookSecrets(integrationId, serviceId);
      if (!secrets?.previous || previousSecretAccepted(secrets, now)) continue;
      const retired: WebhookSecrets = { primary: secrets.primary, rotatedAt: secrets.rotatedAt };
      const handler = getWebhookHandler(integrationId, serviceId);
      if (handler?.onSecretsRotated) {
        const config = await readWebhookConfig(integrationId, serviceId);
        await handler.onSecretsRotated({ integrationId, serviceId, config, secrets: retired, reason: "previous-expired" });
      }
      await dropPreviousWebhookSecret(integrationId, serviceId, secrets);
      logger().info("integrations.webhooks", "retired the replaced webhook secret — its grace window is over", { integrationId, serviceId });
    } catch (err) {
      logger().error("integrations.webhooks", "could not retire an expired webhook secret; the next sweep retries", err, { integrationId, serviceId });
      failures.push({ integrationId, serviceId, error: err as Error });
    }
  }
  return failures;
}
