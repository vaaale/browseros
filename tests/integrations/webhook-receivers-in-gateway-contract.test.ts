// The gateway contract's webhook receivers are BOS's real ones.
//
//   npm run test:unit -- tests/integrations/webhook-receivers-in-gateway-contract.test.ts
//
// A request the Bastion routes by a webhook provider's secret may reach only
// that provider's receiver route, as WEBHOOK_PROVIDERS declares it
// (bastion/src/gateway-contract.cjs) — and the container's front door refuses
// anything else again. So if BOS's receiver for a provider moved, or its
// handler recorded its secret under another credentials-index service, every
// delivery would be refused 403 with nothing else wrong. Both halves are held
// here to the code that serves them: the route a handler is registered at
// (webhookUrl), and the service its routing secret is recorded under.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { WEBHOOK_PROVIDERS } from "../../bastion/src/gateway-contract.cjs";
import { getWebhookHandler } from "../../src/lib/integrations/webhooks/registry";
import { webhookUrl } from "../../src/lib/integrations/webhooks/manager";
import { GITLAB_ROUTING_SERVICE } from "../../src/lib/integrations/services/gitlab/adapters/webhook";
import { TELEGRAM_ROUTING_SERVICE } from "../../src/lib/integrations/services/telegram/adapters/bot-webhook";

const RECEIVER = /^\/api\/integrations\/webhooks\/([^/]+)\/([^/]+)$/;

test("every webhook provider's receiver is a registered handler's own route", () => {
  for (const provider of WEBHOOK_PROVIDERS) {
    const m = RECEIVER.exec(provider.path);
    expect(m, provider.path).not.toBeNull();
    const [, integrationId, serviceId] = m!;
    expect(getWebhookHandler(integrationId, serviceId), provider.path).toBeDefined();
    expect(new URL(webhookUrl(integrationId, serviceId, "https://bos.example")).pathname).toBe(provider.path);
  }
});

test("each provider's service is the one its handler records the routing secret under", () => {
  const recordedBy: Record<string, string> = {
    "x-gitlab-token": GITLAB_ROUTING_SERVICE,
    "x-telegram-bot-api-secret-token": TELEGRAM_ROUTING_SERVICE,
  };
  for (const provider of WEBHOOK_PROVIDERS) {
    expect(recordedBy[provider.header], provider.header).toBe(provider.service);
  }
});
