import { test, expect } from "@playwright/test";
import type { NextRequest } from "next/server";
import { GitLabWebhookHandler } from "../adapters/webhook";
import type { WebhookConfig, WebhookSecrets } from "../../../webhooks/types";

// T008 — GitLab authenticates a delivery with a PLAIN string match on the
// `X-Gitlab-Token` header (its documented scheme — not HMAC). The one rule
// that is easy to get wrong and expensive when wrong:
//
//   TelegramBotWebhookHandler.verify returns TRUE when no secret exists
//   anywhere ("legacy config enabled before secrets were minted — accept
//   every request rather than bricking the webhook").
//
// GitLab must NOT copy that: `mintSecret:false` (ADR-1b) means "enabled, no
// token" is a NORMAL state here, reached by every user between clicking
// Enable and clicking Generate token. Accept-all in that window would make
// the receiver briefly open to the internet.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/webhook.verify.test.ts

const CONFIG: WebhookConfig = { enabled: true };

function reqWithToken(token?: string): NextRequest {
  const headers = new Headers();
  if (token !== undefined) headers.set("X-Gitlab-Token", token);
  return { headers } as unknown as NextRequest;
}

function secrets(primary: string, previous?: string): WebhookSecrets {
  return { primary, previous, rotatedAt: Date.now() };
}

test.describe("GitLabWebhookHandler.verify", () => {
  const handler = new GitLabWebhookHandler();

  test("accepts the current primary token", async () => {
    const ok = await handler.verify({
      req: reqWithToken("s3cret-primary"),
      body: "{}",
      secrets: secrets("s3cret-primary"),
      config: CONFIG,
    });
    expect(ok).toBe(true);
  });

  test("accepts the previous token during the rotation grace window", async () => {
    const ok = await handler.verify({
      req: reqWithToken("older-token"),
      body: "{}",
      secrets: secrets("fresh-token", "older-token"),
      config: CONFIG,
    });
    expect(ok).toBe(true);
  });

  test("rejects a wrong token", async () => {
    const ok = await handler.verify({
      req: reqWithToken("not-the-token"),
      body: "{}",
      secrets: secrets("s3cret-primary"),
      config: CONFIG,
    });
    expect(ok).toBe(false);
  });

  test("rejects a missing header", async () => {
    const ok = await handler.verify({
      req: reqWithToken(),
      body: "{}",
      secrets: secrets("s3cret-primary"),
      config: CONFIG,
    });
    expect(ok).toBe(false);
  });

  test("rejects when NO candidate secret exists — never accept-all", async () => {
    expect(
      await handler.verify({ req: reqWithToken("anything"), body: "{}", secrets: null, config: CONFIG }),
    ).toBe(false);
    expect(
      await handler.verify({ req: reqWithToken(), body: "{}", secrets: null, config: CONFIG }),
    ).toBe(false);
    // An empty-string primary is "no token", not "the empty token".
    expect(
      await handler.verify({ req: reqWithToken(""), body: "{}", secrets: secrets(""), config: CONFIG }),
    ).toBe(false);
  });

  test("a token of a different length does not throw (timing-safe compare needs equal buffers)", async () => {
    const ok = await handler.verify({
      req: reqWithToken("short"),
      body: "{}",
      secrets: secrets("a-considerably-longer-secret"),
      config: CONFIG,
    });
    expect(ok).toBe(false);
  });
});
