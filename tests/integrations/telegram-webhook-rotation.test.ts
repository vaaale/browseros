// Reproduction: rotating the Telegram webhook's secret never told Telegram, and
// the second rotation cut every delivery off.
//
// TelegramBotWebhookHandler (src/lib/integrations/services/telegram/adapters/
// bot-webhook.ts) had no `onSecretsRotated`. Rotate (Settings → Webhook →
// Rotate secret, i.e. POST …/webhook {action:"rotate"}) minted a new primary
// and demoted the old one to `previous` — but the secret Telegram echoes is the
// one handed to `setWebhook`, and nothing called it again, nor updated the
// Bastion routing index. After one rotation Telegram's deliveries still passed,
// as `previous`; after the second, the secret Telegram sends was in neither
// slot and every delivery was refused — while the routing index still named
// the original secret and never the new ones.
//
// Expected behaviour: a rotation re-registers the webhook with Telegram under
// the new secret and moves the routing-index entry to it, so the secret
// Telegram sends is always one BOS accepts and routes. A user-chosen
// `secretToken` is what Telegram keeps getting (a rotation does not replace
// it). A rotation while the webhook is off touches neither Telegram nor the
// index — a `setWebhook` would switch the bot's polling off.
//
// Run: npm run test:unit -- tests/integrations/telegram-webhook-rotation.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as webhookAction } from "../../src/app/api/integrations/[id]/services/[serviceId]/webhook/route";
import { connectTestBot, deliverWebhook, openTelegramSandbox, stubTelegramApi, textUpdate, type TelegramStub } from "./_telegram-fixture";

const sha256 = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

async function action(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new NextRequest("http://bos.test/api/integrations/telegram/services/bot/webhook", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  const res = await webhookAction(req, { params: Promise.resolve({ id: "telegram", serviceId: "bot" }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The secret Telegram echoes: the one in its most recent `setWebhook`. */
function telegramsSecret(api: TelegramStub): string {
  const last = api.calls.filter((c) => c.method === "setWebhook").pop();
  expect(last, "setWebhook was called").toBeTruthy();
  return String(last!.body.secret_token);
}

async function indexEntries(dir: string): Promise<Record<string, { service: string }>> {
  const raw = await fs.readFile(path.join(dir, "system", "credentials-index.json"), "utf8");
  return (JSON.parse(raw) as { entries: Record<string, { service: string }> }).entries;
}

let updateId = 1;
const deliver = (secret: string) =>
  deliverWebhook("telegram", "bot", JSON.stringify(textUpdate({ updateId: updateId++, fromId: 1, chatId: 1, text: "hi" })), {
    "x-telegram-bot-api-secret-token": secret,
  });

test.describe("rotating the Telegram webhook secret", () => {
  test("re-registers with Telegram and moves the routing entry, so deliveries keep arriving after any number of rotations", async () => {
    const { dir, dispose } = openTelegramSandbox("tg-rotate");
    const api = stubTelegramApi();
    try {
      await connectTestBot();
      expect((await action({ action: "enable", browserOrigin: "https://bos.example.com" })).status).toBe(200);
      const original = telegramsSecret(api);

      let previous = original;
      for (let round = 1; round <= 2; round++) {
        const rotated = await action({ action: "rotate" });
        expect(rotated.status, `rotation ${round}`).toBe(200);
        const primary = String(rotated.body.primary);

        expect(telegramsSecret(api), `rotation ${round}: Telegram has the new secret`).toBe(primary);
        expect(api.calls.filter((c) => c.method === "setWebhook").pop()!.body.url).toBe(
          "https://bos.example.com/api/integrations/webhooks/telegram/bot",
        );
        const entries = await indexEntries(dir);
        expect(entries[sha256(primary)]?.service).toBe("telegram-webhook");
        expect(entries[sha256(previous)], `rotation ${round}: the replaced secret no longer routes`).toBeUndefined();

        expect((await deliver(telegramsSecret(api))).status, `rotation ${round}: Telegram's delivery`).toBe(200);
        previous = primary;
      }
      expect((await deliver(original)).status).toBe(401);
    } finally {
      api.restore();
      await dispose();
    }
  });

  test("a user-chosen secretToken stays what Telegram gets", async () => {
    const { dir, dispose } = openTelegramSandbox("tg-rotate-user-token");
    const api = stubTelegramApi();
    try {
      await connectTestBot();
      await action({ action: "enable", browserOrigin: "https://bos.example.com", patch: { extras: { secretToken: "my-own_token-1" } } });
      await action({ action: "rotate" });
      await action({ action: "rotate" });
      expect(telegramsSecret(api)).toBe("my-own_token-1");
      expect((await indexEntries(dir))[sha256("my-own_token-1")]?.service).toBe("telegram-webhook");
      expect((await deliver("my-own_token-1")).status).toBe(200);
    } finally {
      api.restore();
      await dispose();
    }
  });

  test("a rotation while the webhook is off calls nothing and routes nothing", async () => {
    const { dir, dispose } = openTelegramSandbox("tg-rotate-disabled");
    const api = stubTelegramApi();
    try {
      await connectTestBot();
      await action({ action: "enable", browserOrigin: "https://bos.example.com" });
      await action({ action: "disable" });
      const setWebhooksBefore = api.calls.filter((c) => c.method === "setWebhook").length;

      const rotated = await action({ action: "rotate" });
      expect(rotated.status).toBe(200);
      expect(api.calls.filter((c) => c.method === "setWebhook")).toHaveLength(setWebhooksBefore);
      expect(Object.values(await indexEntries(dir)).filter((e) => e.service === "telegram-webhook")).toEqual([]);
    } finally {
      api.restore();
      await dispose();
    }
  });
});
