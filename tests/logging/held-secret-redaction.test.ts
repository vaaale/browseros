// Every secret BOS HOLDS is redacted from the log, not only the config fields
// declared `secret: true` (004-central-logging FR-005a — "every secret BOS
// holds", the coordinator's extension of declared-secret-redaction.test.ts).
//
//   npm run test:unit -- tests/logging/held-secret-redaction.test.ts
//
// The reproduction. `currentSecretValues()` read only the config registry's
// secret fields (and a service's `secretFields`). Every other secret BOS keeps
// went into the log as it was whenever it sat under a key whose name did not
// give it away — a message, an error, `value`:
//   - the voice OpenAI key (voice-config.json — not a declared config field);
//   - the encrypted store (data/integrations/secrets.json): a git remote's
//     token, a provider's OAuth access and refresh tokens, an SSH key and its
//     passphrase, an integration's OAuth tokens and client secret, a webhook's
//     signing secret;
//   - an MCP server's apiKey, its credential headers and environment;
//   - Dev Harness's pasted credential files (Claude, OpenCode, Vertex).
// Each is saved through the product's own writer, logged under a key that does
// not mark it, and looked for in what the local sink wrote. What around a
// secret is NOT one — a scope, a client id, an `Accept` header — is kept.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { logger } from "../../src/lib/logging";
import { _resetSecretValuesForTests } from "../../src/lib/config/secret-values";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { getSecretsStore } from "../../src/lib/integrations/secrets/store";
import { setRemoteToken, setProviderOAuthToken, setRemoteSshKey } from "../../src/lib/gitops/git-credential-helper";
import { ensureWebhookSecret, readWebhookSecrets } from "../../src/lib/integrations/webhooks/store";
import { addMcpServer } from "../../src/lib/mcp/store";
import { writeClaudeCreds, writeOpenCodeAuth } from "../../src/lib/devharness/harness-config";
import { PATCH as voicePatch } from "../../src/app/api/voice/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("held-secret-redaction");
  _resetKeyCache();
});
test.afterEach(async () => {
  _resetSecretValuesForTests();
  _resetKeyCache();
  await env.cleanup();
});

/** Log each value under keys that do not mark it, and answer what was stored. */
async function logged(values: string[]): Promise<string> {
  for (const v of values) logger().info("fixture.held", `the value is ${v}`, { value: v, nested: [{ body: `x ${v} y` }] });
  await logger().flush();
  const dir = join(env.dir, "logs");
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("");
}

function expectRedacted(lines: string, secrets: string[]): void {
  expect(lines).toContain("fixture.held");
  for (const s of secrets) expect(lines, s).not.toContain(s);
}

test("the voice OpenAI key, saved in Settings → Voice", async () => {
  const key = "sk-fixture-voice-0001-abcdef";
  const res = await voicePatch(new NextRequest("http://bos.test/api/voice", { method: "PATCH", body: JSON.stringify({ patch: { openai: { apiKey: key } } }) }));
  expect(res.status).toBe(200);
  expectRedacted(await logged([key]), [key]);
});

test("a git remote's token, a provider's OAuth tokens and an SSH key with its passphrase", async () => {
  const token = "glpat-fixture-remote-0002";
  const access = "fixture-oauth-access-0003";
  const refresh = "fixture-oauth-refresh-0004";
  const keyData = "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-ssh-key-body-0005\n-----END OPENSSH PRIVATE KEY-----";
  const passphrase = "fixture-ssh-passphrase-0006";
  await setRemoteToken("origin", token);
  await setProviderOAuthToken("gitlab", { access_token: access, refresh_token: refresh, expires_at: 1 });
  await setRemoteSshKey("origin", keyData, passphrase);
  const lines = await logged([token, access, refresh, keyData, passphrase]);
  expectRedacted(lines, [token, access, refresh, "fixture-ssh-key-body-0005", passphrase]);
});

test("an integration's OAuth tokens and client secret — but not its scopes or client id", async () => {
  const access = "ya29.fixture-integration-access-0007";
  const clientSecret = "fixture-client-secret-0008";
  const clientId = "fixture-client-id-0009.apps.example.com";
  const scope = "https://www.googleapis.com/auth/gmail.readonly";
  await getSecretsStore().set("gsuite", "tokens", { access_token: access, refresh_token: "fixture-integration-refresh-0010", expires_at: 1, granted_scopes: [scope] });
  await getSecretsStore().set("gsuite", "oauth_client", { client_id: clientId, client_secret: clientSecret, auth_uri: "https://accounts.example.com/o/oauth2/auth" });
  const lines = await logged([access, clientSecret, clientId, scope]);
  expectRedacted(lines, [access, clientSecret]);
  expect(lines).toContain(clientId);
  expect(lines).toContain(scope);
});

test("a webhook's signing secret", async () => {
  await ensureWebhookSecret("gitlab", "issues");
  const { primary } = (await readWebhookSecrets("gitlab", "issues"))!;
  expectRedacted(await logged([primary]), [primary]);
});

test("an MCP server's apiKey, credential headers and environment — but not its other headers", async () => {
  const apiKey = "fixture-mcp-apikey-0011";
  const header = "fixture-mcp-private-token-0012";
  const envToken = "fixture-mcp-env-token-0013";
  await addMcpServer({
    name: "fixture-mcp",
    transport: "http",
    endpoint: "http://127.0.0.1:9/mcp",
    apiKey,
    headers: { "Private-Token": header, Accept: "application/json" },
    env: { GITHUB_TOKEN: envToken, LOG_FORMAT: "structured-json" },
  });
  const lines = await logged([apiKey, header, envToken, "application/json", "structured-json"]);
  expectRedacted(lines, [apiKey, header, envToken]);
  expect(lines).toContain("application/json");
  expect(lines).toContain("structured-json");
});

test("Dev Harness's pasted credential files", async () => {
  const claudeAccess = "sk-ant-oat01-fixture-claude-0014";
  const opencodeKey = "sk-fixture-opencode-0015";
  writeClaudeCreds(JSON.stringify({ claudeAiOauth: { accessToken: claudeAccess, refreshToken: "sk-ant-ort01-fixture-0016", expiresAt: 1, scopes: ["user:inference"] } }));
  writeOpenCodeAuth(JSON.stringify({ anthropic: { type: "api", key: opencodeKey } }));
  expectRedacted(await logged([claudeAccess, opencodeKey]), [claudeAccess, opencodeKey]);
});
