import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";
import { _resetKeyCache } from "../../../secrets/keyfile";
import { disableWebhook, enableWebhook } from "../../../webhooks/manager";
import { readState } from "../../../state/store";
import { readWebhookConfig } from "../../../webhooks/store";
import { GITLAB_WEBHOOKS_SERVICE_ID } from "../manifest";

// Reproduction: after enabling the GitLab webhook — deliveries returning 200,
// the receiver plainly working — Settings → Integrations still listed GitLab
// as "0/1 services enabled" with an amber status dot, on every reload.
//
// There are TWO "enabled" flags for the same service and they had drifted:
//
//   state.services["webhooks"].config.webhook.enabled   ← the receiver reads this
//   state.services["webhooks"].enabled                  ← the LIST reads this
//
// `writeWebhookConfig` (webhooks/store.ts) seeds a missing service entry as
// `{ enabled: false, config: {} }` and then only ever writes into
// `config.webhook`; nothing wrote the service-level flag. So enable flipped
// the first and left the second `false`, and
// IntegrationListView.tsx's `serviceSummary()` (`enabled !== false`) plus
// `integrationStatus()` (`enabled === false` ⇒ "partial"/amber) reported a
// service that was, in fact, live.
//
// The fix does NOT belong in `writeWebhookConfig`: for Telegram the `bot`
// service's own `enabled` is independent of its webhook (the bot can poll with
// the webhook off), so syncing them generically would clobber it. It belongs
// in the GitLab handler's own lifecycle hooks — receiving webhooks IS that
// service's entire purpose, so its service-level flag should track its
// webhook. See tests/integrations/telegram-webhook-service-enabled.test.ts for
// the other half of that fence.
//
// Expected behaviour: enable ⇒ service-level enabled === true (list: "1/1",
// green); disable ⇒ false (list: "0/1", amber).
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/webhook.service-enabled.test.ts

const INTEGRATION = "gitlab";
const SERVICE = GITLAB_WEBHOOKS_SERVICE_ID;

function setup(label: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- useTestDataDir is a test helper (temp-dir setup), not a React hook
  const { cleanup } = useTestDataDir(label);
  _resetKeyCache();
  return async () => {
    _resetKeyCache();
    await cleanup();
  };
}

/** The panel's Enable button: `mintSecret:false`, matching GitLabDetailView. */
async function enable(): Promise<void> {
  await enableWebhook({
    integrationId: INTEGRATION,
    serviceId: SERVICE,
    origin: "https://bos.example.com",
    mintSecret: false,
  });
}

/** Exactly what IntegrationListView.tsx renders for a one-service manifest. */
function listLine(serviceEnabled: boolean | undefined): { summary: string; dot: "green" | "amber" } {
  const enabledCount = serviceEnabled !== false ? 1 : 0;
  return {
    summary: `${enabledCount}/1 services enabled`,
    dot: serviceEnabled === false ? "amber" : "green",
  };
}

test.describe("GitLab webhook — service-level enabled flag", () => {
  test("enabling the webhook enables the service the list reads", async () => {
    const dispose = setup("gitlab-service-enabled-enable");
    try {
      await enable();

      const state = await readState(INTEGRATION);
      expect(state.services[SERVICE]?.enabled).toBe(true);
      // The receiver's flag must still be on — the two are in step, not swapped.
      expect((await readWebhookConfig(INTEGRATION, SERVICE))?.enabled).toBe(true);
      expect(listLine(state.services[SERVICE]?.enabled)).toEqual({
        summary: "1/1 services enabled",
        dot: "green",
      });
    } finally {
      await dispose();
    }
  });

  test("disabling the webhook disables the service again", async () => {
    const dispose = setup("gitlab-service-enabled-disable");
    try {
      await enable();
      await disableWebhook({ integrationId: INTEGRATION, serviceId: SERVICE });

      const state = await readState(INTEGRATION);
      expect(state.services[SERVICE]?.enabled).toBe(false);
      expect((await readWebhookConfig(INTEGRATION, SERVICE))?.enabled).toBe(false);
      expect(listLine(state.services[SERVICE]?.enabled)).toEqual({
        summary: "0/1 services enabled",
        dot: "amber",
      });
    } finally {
      await dispose();
    }
  });

  test("re-enabling after a disable restores both flags", async () => {
    const dispose = setup("gitlab-service-enabled-reenable");
    try {
      await enable();
      await disableWebhook({ integrationId: INTEGRATION, serviceId: SERVICE });
      await enable();

      const state = await readState(INTEGRATION);
      expect(state.services[SERVICE]?.enabled).toBe(true);
      expect((await readWebhookConfig(INTEGRATION, SERVICE))?.enabled).toBe(true);
    } finally {
      await dispose();
    }
  });
});
