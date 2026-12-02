import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";
import { _resetKeyCache } from "../../../secrets/keyfile";
import {
  enableWebhook,
  disableWebhook,
  deleteWebhook,
  rotateSecret,
} from "../../../webhooks/manager";
import { readWebhookSecrets } from "../../../webhooks/store";
import { GITLAB_WEBHOOKS_SERVICE_ID } from "../manifest";
import { GITLAB_ROUTING_SERVICE } from "../adapters/webhook";

// Reproduction: a GitLab webhook delivery to a Bastion-fronted deployment got
// a 401 even with a freshly rotated, verbatim-pasted `X-Gitlab-Token` — in the
// preview AND, after promotion, in the base. Both are fronted by the same
// Bastion, which is the tell: the delivery never reached the receiver route.
//
// A delivery carries NO cookie and NO Authorization header, so Bastion routes
// it by hashing a recognised secret header and looking sha256(secret) up in
// every provisioned user's data/system/credentials-index.json
// (034-secrets-authentication, bastion/src/credential-routing.ts). Telegram's
// handler writes that entry in `onEnable`
// (services/telegram/adapters/bot-webhook.ts). The GitLab handler wrote
// nothing — the design note reasoned "manual registration ⇒ no provider call
// ⇒ no lifecycle hook needed", but the index write is about INBOUND ROUTING,
// not about calling GitLab. With no entry, `resolveCredential` returns null
// and Bastion answers 401 before the receiver's own `verify()` ever runs.
//
// It is also not enough to write the entry at enable time only: GitLab's
// token is minted by the explicit "Generate token" action (`rotate`), because
// `mintSecret:false` (ADR-1b) means enable deliberately mints nothing. The
// token that must route is therefore created AFTER `onEnable` has run.
//
// Expected behaviour: every token the receiver's `verify()` would accept —
// the primary AND the `previous` grace token — is routable, a token that
// verify() no longer accepts is not, and disable/delete leave no entry behind.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/webhook.routing-index.test.ts

const INTEGRATION = "gitlab";
const SERVICE = GITLAB_WEBHOOKS_SERVICE_ID;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Exactly what bastion/src/credential-routing.ts reads. */
async function readIndexEntries(dataDir: string): Promise<Record<string, { service: string }>> {
  try {
    const raw = await fs.readFile(path.join(dataDir, "system", "credentials-index.json"), "utf8");
    return (JSON.parse(raw) as { entries: Record<string, { service: string }> }).entries;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

/** Bastion's side of the contract, reproduced: would a delivery carrying this
 *  raw token resolve to this user's container? */
async function routes(dataDir: string, token: string): Promise<boolean> {
  const entries = await readIndexEntries(dataDir);
  const entry = entries[sha256(token)];
  return entry !== undefined && entry.service === GITLAB_ROUTING_SERVICE;
}

function setup(label: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- useTestDataDir is a test helper (temp-dir setup), not a React hook
  const { dir, cleanup } = useTestDataDir(label);
  _resetKeyCache();
  return {
    dir,
    dispose: async () => {
      _resetKeyCache();
      await cleanup();
    },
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

/** The panel's "Generate token" / "Rotate secret" button. */
async function rotate(): Promise<string> {
  const { secrets } = await rotateSecret({ integrationId: INTEGRATION, serviceId: SERVICE });
  expect(secrets.primary).toBeTruthy();
  return secrets.primary;
}

test.describe("GitLab webhook — Bastion routing index", () => {
  test("generating the first token makes exactly that token routable", async () => {
    const { dir, dispose } = setup("gitlab-routing-first");
    try {
      await enable();
      // Enable mints nothing (ADR-1b), so nothing is routable yet.
      expect(await readIndexEntries(dir)).toEqual({});

      const token = await rotate();

      expect(await routes(dir, token)).toBe(true);
      expect(await routes(dir, "not-the-token")).toBe(false);
    } finally {
      await dispose();
    }
  });

  test("rotation keeps the grace token routable and drops the token verify() no longer accepts", async () => {
    const { dir, dispose } = setup("gitlab-routing-rotate");
    try {
      await enable();
      const first = await rotate();
      const second = await rotate();

      // verify() accepts primary AND previous, so Bastion must route both.
      expect(await routes(dir, second)).toBe(true);
      expect(await routes(dir, first)).toBe(true);

      const third = await rotate();
      const secrets = await readWebhookSecrets(INTEGRATION, SERVICE);
      expect(secrets?.primary).toBe(third);
      expect(secrets?.previous).toBe(second);

      expect(await routes(dir, third)).toBe(true);
      expect(await routes(dir, second)).toBe(true);
      // `first` is no longer a candidate in verify() — it must stop routing.
      expect(await routes(dir, first)).toBe(false);
      expect(Object.keys(await readIndexEntries(dir))).toHaveLength(2);
    } finally {
      await dispose();
    }
  });

  test("re-enabling after a token already exists restores routing", async () => {
    const { dir, dispose } = setup("gitlab-routing-reenable");
    try {
      await enable();
      const token = await rotate();
      await disableWebhook({ integrationId: INTEGRATION, serviceId: SERVICE });
      expect(await routes(dir, token)).toBe(false);

      await enable();
      expect(await routes(dir, token)).toBe(true);
    } finally {
      await dispose();
    }
  });

  test("disabling revokes routing for every token it had registered", async () => {
    const { dir, dispose } = setup("gitlab-routing-disable");
    try {
      await enable();
      const first = await rotate();
      const second = await rotate();

      await disableWebhook({ integrationId: INTEGRATION, serviceId: SERVICE });

      expect(await readIndexEntries(dir)).toEqual({});
      expect(await routes(dir, first)).toBe(false);
      expect(await routes(dir, second)).toBe(false);
    } finally {
      await dispose();
    }
  });

  test("deleting the webhook leaves no routable token behind", async () => {
    const { dir, dispose } = setup("gitlab-routing-delete");
    try {
      await enable();
      const token = await rotate();

      await deleteWebhook({ integrationId: INTEGRATION, serviceId: SERVICE });

      expect(await readIndexEntries(dir)).toEqual({});
      expect(await routes(dir, token)).toBe(false);
      expect(await readWebhookSecrets(INTEGRATION, SERVICE)).toBeNull();
    } finally {
      await dispose();
    }
  });

  test("rotating while the webhook is disabled registers nothing", async () => {
    const { dir, dispose } = setup("gitlab-routing-disabled-rotate");
    try {
      // No enable at all — the service's webhook config is absent/disabled, so
      // the receiver 404s every delivery and nothing should be routable.
      const token = await rotate();
      expect(await routes(dir, token)).toBe(false);
    } finally {
      await dispose();
    }
  });
});
