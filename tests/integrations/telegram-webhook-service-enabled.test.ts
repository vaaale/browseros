// Fence, not a reproduction. GitLab's `webhooks` service-level `enabled` flag
// has to track its webhook (the list showed "0/1 services enabled" for a live
// receiver — see
// src/lib/integrations/services/gitlab/__tests__/webhook.service-enabled.test.ts).
// The obvious place to fix that is the generic layer:
//
//   writeWebhookConfig(...)  →  services[id] = { ...existing, enabled: patch.enabled, ... }
//
// which would be WRONG here. Telegram's `bot` service can be enabled while its
// webhook is off — that is the polling mode (`poller.ts`), and `config.webhook`
// is one transport for a service that has another. Syncing the two flags
// generically would switch the bot OFF whenever its webhook is disabled, i.e.
// exactly when the user is moving it back to polling.
//
// So the GitLab sync lives in GitLabWebhookHandler's own onEnable/onDisable,
// and this test asserts the generic path stayed generic.
//
// Run: npm run test:unit -- tests/integrations/telegram-webhook-service-enabled.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { getSecretsStore } from "../../src/lib/integrations/secrets/store";
import { disableWebhook, enableWebhook } from "../../src/lib/integrations/webhooks/manager";
import { mutateState, readState } from "../../src/lib/integrations/state/store";
import { readWebhookConfig } from "../../src/lib/integrations/webhooks/store";

const BOT_TOKEN = "12345:TEST_TOKEN_abcdefghijklmnopqrst";

/** Canned Bot API responses keyed by method name. Nothing leaves the process. */
function stubTelegramApi(responses: Record<string, unknown>): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    const payload = responses[method];
    if (payload === undefined) throw new Error(`unexpected Telegram method: ${method}`);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function setup(label: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- useTestDataDir is a test helper (temp-dir setup), not a React hook
  const { cleanup } = useTestDataDir(label);
  _resetKeyCache();
  return async () => {
    _resetKeyCache();
    await cleanup();
  };
}

test.describe("Telegram bot — service-level enabled is independent of its webhook", () => {
  test("disabling the webhook leaves the bot service enabled", async () => {
    const dispose = setup("tg-service-enabled-independent");
    const api = stubTelegramApi({
      setWebhook: { ok: true, result: true },
      deleteWebhook: { ok: true, result: true },
    });
    try {
      await getSecretsStore().set("telegram", "bot_token", { token: BOT_TOKEN });
      // The user turned the bot service on (polling mode), webhook untouched.
      await mutateState("telegram", (prev) => ({
        ...prev,
        services: { ...prev.services, bot: { enabled: true, config: {} } },
      }));

      await enableWebhook({ integrationId: "telegram", serviceId: "bot", origin: "https://bos.example.com" });
      expect((await readState("telegram")).services.bot?.enabled).toBe(true);

      // Back to polling: the webhook goes off, the SERVICE must not.
      await disableWebhook({ integrationId: "telegram", serviceId: "bot" });

      const state = await readState("telegram");
      expect(state.services.bot?.enabled).toBe(true);
      expect((await readWebhookConfig("telegram", "bot"))?.enabled).toBe(false);
    } finally {
      api.restore();
      await dispose();
    }
  });
});
