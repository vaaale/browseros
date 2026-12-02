// Reproduction: rotating a webhook secret never retired the old one.
//
// `ensureWebhookSecret({ force: true })` (src/lib/integrations/webhooks/store.ts)
// demoted the old primary to `previous` and stamped `rotatedAt` — and nothing
// ever read `rotatedAt`. GitLab's `verify` accepted `[previous, primary]` and
// Telegram's `[secretToken, primary, previous]` forever, and GitLab kept the
// previous hash in the Bastion's routing index forever. So a token the user
// rotated BECAUSE it leaked kept working, at the gateway and at the receiver,
// until the next rotation — the opposite of what Rotate promises, and of the
// "short grace window" docs/usage/integrations/gitlab.md and 002's SC-005
// state.
//
// Expected:
//  - the previous secret is accepted for PREVIOUS_SECRET_GRACE_MS (one hour)
//    after the rotation, through the one acceptance rule every echoed-secret
//    handler verifies with, and refused after it — GitLab and Telegram alike;
//  - once the hour is over, the integrations daemon's tick retires it: the
//    previous secret leaves the store and its hash leaves the routing index,
//    the primary's stays;
//  - Telegram, which registers its secret with Telegram itself, re-registers
//    the NEW primary on rotate (it went on sending the old one, which only
//    verified because `previous` never expired) and stops routing the old;
//  - a Telegram webhook with no secret at all rejects every delivery (it
//    accepted every one: anyone could post a forged update to the bot's agent).
//
// Time is moved by rewriting `rotatedAt` in the store, the field the rule
// reads — the receiver and the daemon run as in the product.
//
//   npm run test:unit -- tests/integrations/webhook-rotation-grace.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { getSecretsStore } from "../../src/lib/integrations/secrets/store";
import { mutateState } from "../../src/lib/integrations/state/store";
import { enableWebhook, rotateSecret } from "../../src/lib/integrations/webhooks/manager";
import { readWebhookSecrets } from "../../src/lib/integrations/webhooks/store";
import { PREVIOUS_SECRET_GRACE_MS } from "../../src/lib/integrations/webhooks/accepted-secrets";
import { _resetDeliveryRing } from "../../src/lib/integrations/webhooks/verify";
import type { WebhookSecrets } from "../../src/lib/integrations/webhooks/types";
import { tick } from "../../src/lib/integrations/scheduler/daemon";
import { POST } from "../../src/app/api/integrations/webhooks/[integrationId]/[serviceId]/route";

const HOUR = 60 * 60 * 1000;

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("webhook-rotation-grace");
  _resetKeyCache();
  _resetDeliveryRing();
});
test.afterEach(async () => {
  _resetKeyCache();
  _resetDeliveryRing();
  await env.cleanup();
});

const sha256 = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

async function indexEntries(): Promise<Record<string, { service: string }>> {
  const file = path.join(env.dir, "system", "credentials-index.json");
  const raw = await fs.readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return '{"entries":{}}';
    throw err;
  });
  return (JSON.parse(raw) as { entries: Record<string, { service: string }> }).entries;
}

/** Move the last rotation `ago` ms into the past — the clock the rule reads. */
async function rotatedAgo(integrationId: string, serviceId: string, ago: number): Promise<void> {
  const secrets = (await readWebhookSecrets(integrationId, serviceId))!;
  await getSecretsStore().set(integrationId, `webhook:${serviceId}`, { ...secrets, rotatedAt: Date.now() - ago } satisfies WebhookSecrets);
}

function deliver(integrationId: string, serviceId: string, body: string, headers: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = { headers: { get: (n: string) => lower[n.toLowerCase()] ?? null }, text: async () => body } as unknown as NextRequest;
  return POST(req, { params: Promise.resolve({ integrationId, serviceId }) });
}

test("the grace window is one hour", () => {
  expect(PREVIOUS_SECRET_GRACE_MS).toBe(HOUR);
});

test.describe("GitLab", () => {
  let n = 0;
  const issue = () =>
    JSON.stringify({
      object_kind: "issue",
      project: { id: 1, path_with_namespace: "a/b" },
      object_attributes: { iid: ++n, title: `t${n}`, action: "update", url: "https://gitlab.example.com/a/b/-/issues/1" },
    });

  async function twoTokens(): Promise<{ old: string; current: string }> {
    await enableWebhook({ integrationId: "gitlab", serviceId: "webhooks", mintSecret: false });
    const old = (await rotateSecret({ integrationId: "gitlab", serviceId: "webhooks" })).secrets.primary;
    const current = (await rotateSecret({ integrationId: "gitlab", serviceId: "webhooks" })).secrets.primary;
    return { old, current };
  }

  test("the replaced token verifies during the hour after Rotate, and is refused after it", async () => {
    const { old, current } = await twoTokens();

    expect((await deliver("gitlab", "webhooks", issue(), { "x-gitlab-token": old })).status).toBe(200);

    await rotatedAgo("gitlab", "webhooks", HOUR + 1000);
    expect((await deliver("gitlab", "webhooks", issue(), { "x-gitlab-token": old })).status, "a rotated-out token must stop working").toBe(401);
    expect((await deliver("gitlab", "webhooks", issue(), { "x-gitlab-token": current })).status).toBe(200);
  });

  test("after the hour the daemon retires the replaced token: out of the store and out of the routing index", async () => {
    const { old, current } = await twoTokens();
    expect((await indexEntries())[sha256(old)], "routable during the grace window").toBeTruthy();

    await tick();
    expect((await indexEntries())[sha256(old)], "the tick does not retire it early").toBeTruthy();

    await rotatedAgo("gitlab", "webhooks", HOUR + 1000);
    await tick();

    expect((await indexEntries())[sha256(old)]).toBeUndefined();
    expect((await indexEntries())[sha256(current)]?.service).toBe("gitlab-webhook");
    const stored = await readWebhookSecrets("gitlab", "webhooks");
    expect(stored?.primary).toBe(current);
    expect(stored?.previous).toBeUndefined();
  });
});

test.describe("Telegram", () => {
  const BOT_TOKEN = "12345:TEST_TOKEN_abcdefghijklmnopqrst";
  let n = 0;
  const update = () => JSON.stringify({ update_id: ++n, message: { message_id: n, date: 1758240000, chat: { id: 42, type: "private" }, text: "hi" } });

  function stubTelegram(): { setWebhookTokens: string[]; restore: () => void } {
    const setWebhookTokens: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (method === "setWebhook") setWebhookTokens.push(String(body.secret_token));
      if (method !== "setWebhook" && method !== "deleteWebhook") throw new Error(`unexpected Telegram method: ${method}`);
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    return { setWebhookTokens, restore: () => (globalThis.fetch = original) };
  }

  async function connect(): Promise<void> {
    await getSecretsStore().set("telegram", "bot_token", { token: BOT_TOKEN });
    await mutateState("telegram", (prev) => ({ ...prev, connected: true }));
  }

  test("Rotate registers the NEW token with Telegram; the old one verifies for the hour, then is refused", async () => {
    const api = stubTelegram();
    try {
      await connect();
      await enableWebhook({ integrationId: "telegram", serviceId: "bot", origin: "https://bos.example.com" });
      const old = (await readWebhookSecrets("telegram", "bot"))!.primary;
      const current = (await rotateSecret({ integrationId: "telegram", serviceId: "bot" })).secrets.primary;

      expect(api.setWebhookTokens.at(-1), "Telegram must be told the new token, or it keeps sending the old one").toBe(current);
      expect((await indexEntries())[sha256(current)]?.service).toBe("telegram-webhook");

      expect((await deliver("telegram", "bot", update(), { "x-telegram-bot-api-secret-token": old })).status).toBe(200);
      await rotatedAgo("telegram", "bot", HOUR + 1000);
      expect((await deliver("telegram", "bot", update(), { "x-telegram-bot-api-secret-token": old })).status).toBe(401);
      expect((await deliver("telegram", "bot", update(), { "x-telegram-bot-api-secret-token": current })).status).toBe(200);

      await tick();
      expect((await indexEntries())[sha256(old)]).toBeUndefined();
      expect((await readWebhookSecrets("telegram", "bot"))?.previous).toBeUndefined();
    } finally {
      api.restore();
    }
  });

  test("a webhook with no secret at all rejects every delivery", async () => {
    await connect();
    // A webhook enabled before secrets were minted: config on, no secret.
    await mutateState("telegram", (prev) => ({
      ...prev,
      services: { ...prev.services, bot: { enabled: true, config: { webhook: { enabled: true } } } },
    }));
    expect(await readWebhookSecrets("telegram", "bot")).toBeNull();

    expect((await deliver("telegram", "bot", update(), {})).status).toBe(401);
    expect((await deliver("telegram", "bot", update(), { "x-telegram-bot-api-secret-token": "anything" })).status).toBe(401);
  });
});
