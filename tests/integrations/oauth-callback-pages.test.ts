// Reproduction: reflected XSS in BOTH OAuth callback pages.
//
//   GET /api/integrations/oauth/callback?error=%3C%2Fscript%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E
//   GET /api/git-remotes/oauth/callback?error=…the same…
//
// Each page put the provider's `?error=` into an inline script as
//
//   <script>try{window.opener&&window.opener.postMessage(${JSON.stringify(json)},'*');}catch(e){}</script>
//
// and JSON.stringify does not escape `</script>`: the HTML parser ends the
// script at the attacker's `</script>` and runs the `<script>` that follows,
// on BOS's own origin — anyone who can get a BOS user to open a link runs
// script as that user. The same line posted the result to ANY opener (`'*'`),
// and posted it as a STRING (double-stringified), so the Settings listeners —
// which read `data.type` — never received it at all.
//
// Expected: data reaches an inline script only through the one serialiser
// that escapes `<`, `>`, `&`, U+2028 and U+2029 (src/lib/http/html.ts); the
// page carries a CSP whose script-src is a per-response nonce, so even a
// breakout would not run; the opener receives the result OBJECT, addressed to
// BOS's own origin.
//
// These tests drive the REAL route handlers. The two files they replace
// (tests/gitops/oauth-callback.test.ts, tests/e2e/oauth-flow.test.ts) re-
// implemented the routes in the test and asserted the copy — which is how a
// page that executed any `?error=` passed them.
//
//   npm run test:unit -- tests/integrations/oauth-callback-pages.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { getSecretsStore } from "../../src/lib/integrations/secrets/store";
import { registerIntegration, unregisterIntegration } from "../../src/lib/integrations/registry";
import { mutateState, readState } from "../../src/lib/integrations/state/store";
import { getProviderOAuthToken } from "../../src/lib/gitops/git-credential-helper";
import { jsonForInlineScript } from "../../src/lib/http/html";
import { GET as integrationsStart } from "../../src/app/api/integrations/oauth/start/route";
import { GET as integrationsCallback } from "../../src/app/api/integrations/oauth/callback/route";
import { GET as gitRemotesStart } from "../../src/app/api/git-remotes/oauth/start/route";
import { GET as gitRemotesCallback } from "../../src/app/api/git-remotes/oauth/callback/route";
import { GET as gitProviders } from "../../src/app/api/integrations/git-providers/route";

const ORIGIN = "http://bos.test";
const XSS = "</script><script>alert(1)</script>";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("oauth-callback-pages");
  _resetKeyCache();
});
test.afterEach(async () => {
  _resetKeyCache();
  await env.cleanup();
});

const callbacks = [
  { name: "integrations", path: "/api/integrations/oauth/callback", GET: integrationsCallback, type: "bos-oauth" },
  { name: "git-remotes", path: "/api/git-remotes/oauth/callback", GET: gitRemotesCallback, type: "bos-git-oauth" },
] as const;

/** Everything a browser would treat as a script element start. */
function scriptTags(html: string): string[] {
  return html.match(/<script\b[^>]*>/gi) ?? [];
}

/** The page's one inline script, its nonce, and the message it posts. */
function postedMessage(html: string): { nonce: string; message: Record<string, unknown>; target: string } {
  const m = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
  if (!m) throw new Error(`no nonce'd inline script in:\n${html}`);
  const call = m[2].match(/postMessage\(([\s\S]*),([^,()]+)\)/);
  if (!call) throw new Error(`no postMessage call in: ${m[2]}`);
  // The serialiser's output is still JSON (< is a JSON escape), so the
  // literal parses back to exactly what the route meant to send.
  return { nonce: m[1], message: JSON.parse(call[1]) as Record<string, unknown>, target: call[2].trim() };
}

function scriptNonceInCsp(res: Response): string | undefined {
  const csp = res.headers.get("content-security-policy") ?? "";
  return csp.match(/script-src[^;]*'nonce-([^']+)'/)?.[1];
}

for (const cb of callbacks) {
  test.describe(`${cb.name} callback page`, () => {
    test("a provider ?error= carrying </script> cannot open a second script", async () => {
      const res = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}?error=${encodeURIComponent(XSS)}`));
      const html = await res.text();

      expect(res.status).toBe(400);
      expect(scriptTags(html), "exactly the page's own script — none injected").toHaveLength(1);
      expect(html).not.toContain("<script>alert(1)");
      // The error still reaches the opener intact: escaped, not dropped.
      const { message } = postedMessage(html);
      expect(message.type).toBe(cb.type);
      expect(message.ok).toBe(false);
      expect(String(message.error)).toContain(XSS);
    });

    test("the page's script runs only by nonce, under a CSP that allows nothing else", async () => {
      const res = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}?error=access_denied`));
      const html = await res.text();
      const csp = res.headers.get("content-security-policy") ?? "";

      expect(csp).toContain("default-src 'none'");
      const nonce = scriptNonceInCsp(res);
      expect(nonce, "script-src names a nonce").toBeTruthy();
      expect(postedMessage(html).nonce).toBe(nonce);
      expect(csp).not.toContain("'unsafe-inline'");
      // A fresh nonce per response — a fixed one is a published bypass.
      const again = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}?error=access_denied`));
      expect(scriptNonceInCsp(again)).not.toBe(nonce);
    });

    test("the result is posted as an object, to BOS's own origin only", async () => {
      const res = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}?error=access_denied`));
      const { message, target } = postedMessage(await res.text());

      expect(typeof message).toBe("object");
      expect(message.type).toBe(cb.type);
      expect(target).toBe("window.location.origin");
    });

    test("a callback with no code or state is refused, and says so to the opener", async () => {
      const res = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}`));
      expect(res.status).toBe(400);
      const { message } = postedMessage(await res.text());
      expect(message.ok).toBe(false);
    });

    test("an unknown state is refused — nothing is exchanged", async () => {
      const res = await cb.GET(new NextRequest(`${ORIGIN}${cb.path}?code=c&state=never-issued`));
      expect(res.status).toBe(400);
      const { message } = postedMessage(await res.text());
      expect(message.ok).toBe(false);
      expect(String(message.error)).toMatch(/state/i);
    });
  });
}

test.describe("jsonForInlineScript", () => {
  test("escapes every character that can end a script or a line, and still parses as JSON", () => {
    const value = { a: "</script><!-- & >\u2028\u2029", n: 1 };
    const out = jsonForInlineScript(value);
    expect(out).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(out)).toEqual(value);
  });
});

// ── The successful flows, end to end through the real start + callback ──────

interface ProviderStub {
  base: string;
  requests: { method: string; path: string; body: string; authorization?: string }[];
  close: () => Promise<void>;
}

async function startProviderStub(answer: (req: { method: string; path: string }) => { status: number; body: unknown }): Promise<ProviderStub> {
  const requests: ProviderStub["requests"] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      requests.push({ method: req.method ?? "", path, body, authorization: req.headers.authorization });
      const out = answer({ method: req.method ?? "", path });
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test.describe("integrations: start → provider → callback", () => {
  const ID = "oauth-fixture";

  test("a granted flow stores the tokens, marks the integration connected, and tells the opener", async () => {
    const stub = await startProviderStub(({ path }) =>
      path === "/token"
        ? { status: 200, body: { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: "read write" } }
        : { status: 404, body: {} },
    );
    registerIntegration({
      id: ID,
      name: "OAuth fixture",
      version: "1.0.0",
      description: "test",
      icon: "Plug",
      services: [],
      oauthConfig: { authorizationUrl: `${stub.base}/authorize`, tokenUrl: `${stub.base}/token`, supportedScopes: ["read", "write"] },
    });
    try {
      await getSecretsStore().set(ID, "oauth_client", { clientId: "cid", clientSecret: "csecret", redirectUris: [], authUri: "", tokenUri: "" });

      const start = await integrationsStart(new NextRequest(`${ORIGIN}/api/integrations/oauth/start?integrationId=${ID}&browserOrigin=${encodeURIComponent(ORIGIN)}`));
      const { authUrl } = (await start.json()) as { authUrl: string };
      const state = new URL(authUrl).searchParams.get("state");
      expect(state).toBeTruthy();

      const res = await integrationsCallback(new NextRequest(`${ORIGIN}/api/integrations/oauth/callback?code=the-code&state=${state}`));
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(postedMessage(html).message).toEqual({ type: "bos-oauth", ok: true, integrationId: ID, grantedScopes: ["read", "write"] });
      const exchange = new URLSearchParams(stub.requests.find((r) => r.path === "/token")!.body);
      expect(exchange.get("code")).toBe("the-code");
      expect(exchange.get("redirect_uri")).toBe(`${ORIGIN}/api/integrations/oauth/callback`);
      expect(exchange.get("code_verifier")).toBeTruthy();
      expect((await getSecretsStore().get<{ access_token: string }>(ID, "tokens"))?.access_token).toBe("at-1");
      expect((await readState(ID)).connected).toBe(true);

      // Single use: the same state a second time is refused.
      const replay = await integrationsCallback(new NextRequest(`${ORIGIN}/api/integrations/oauth/callback?code=the-code&state=${state}`));
      expect(replay.status).toBe(400);
    } finally {
      unregisterIntegration(ID);
      await stub.close();
    }
  });

  test("a token exchange the provider rejects is an error page naming the provider's reason", async () => {
    const stub = await startProviderStub(() => ({ status: 400, body: { error: "invalid_grant", error_description: "code expired <b>" } }));
    registerIntegration({
      id: ID,
      name: "OAuth fixture",
      version: "1.0.0",
      description: "test",
      icon: "Plug",
      services: [],
      oauthConfig: { authorizationUrl: `${stub.base}/authorize`, tokenUrl: `${stub.base}/token`, supportedScopes: ["read"] },
    });
    try {
      await getSecretsStore().set(ID, "oauth_client", { clientId: "cid", clientSecret: "cs", redirectUris: [], authUri: "", tokenUri: "" });
      const start = await integrationsStart(new NextRequest(`${ORIGIN}/api/integrations/oauth/start?integrationId=${ID}`));
      const state = new URL(((await start.json()) as { authUrl: string }).authUrl).searchParams.get("state");

      const res = await integrationsCallback(new NextRequest(`${ORIGIN}/api/integrations/oauth/callback?code=c&state=${state}`));
      const html = await res.text();

      expect(res.status).toBe(400);
      expect(String(postedMessage(html).message.error)).toContain("code expired <b>");
      expect(html, "the provider's text is escaped in the page body").not.toContain("<b>");
    } finally {
      unregisterIntegration(ID);
      await stub.close();
    }
  });
});

test.describe("git remotes: start → GitLab → callback", () => {
  test("a granted GitLab flow stores the provider token and tells the opener", async () => {
    const stub = await startProviderStub(({ method, path }) => {
      if (method === "POST" && path === "/oauth/token") return { status: 200, body: { access_token: "glat-1", refresh_token: "glrt-1", expires_in: 7200, scope: "api read_user" } };
      if (method === "GET" && path === "/api/v4/user") return { status: 200, body: { id: 7, username: "alex" } };
      return { status: 404, body: {} };
    });
    try {
      await getSecretsStore().set("git_remote_oauth", "gitlab:client", { clientId: "cid", clientSecret: "cs", instanceUrl: stub.base });

      const start = await gitRemotesStart(
        new NextRequest(`${ORIGIN}/api/git-remotes/oauth/start?remoteName=git-oauth&provider=gitlab&browserOrigin=${encodeURIComponent(ORIGIN)}`),
      );
      const { authUrl } = (await start.json()) as { authUrl: string };
      expect(authUrl.startsWith(`${stub.base}/oauth/authorize`)).toBe(true);
      const state = new URL(authUrl).searchParams.get("state");

      const res = await gitRemotesCallback(new NextRequest(`${ORIGIN}/api/git-remotes/oauth/callback?code=gl-code&state=${state}`));
      const html = await res.text();

      expect(res.status, html).toBe(200);
      const { message } = postedMessage(html);
      expect(message).toMatchObject({ type: "bos-git-oauth", ok: true, remoteName: "git-oauth", providerName: "GitLab" });
      expect((await getProviderOAuthToken("gitlab"))?.access_token).toBe("glat-1");
      const exchange = new URLSearchParams(stub.requests.find((r) => r.path === "/oauth/token")!.body);
      expect(exchange.get("redirect_uri")).toBe(`${ORIGIN}/api/git-remotes/oauth/callback`);
    } finally {
      await stub.close();
    }
  });
});

// ── S3: the connected GitLab account is the default Approver ────────────────
//
// GitLab triage counts an approval only from an Approver (Settings →
// Integrations → GitLab → Workflow). The default is the account the user
// connected — the GitLab git provider's OAuth identity — which nothing used to
// store (`connectedAs` was always undefined). Connecting now reads it from
// GitLab and WRITES it into the Approvers list when the user has not set one;
// an absent list is never read as "the connected account" (nothing named is
// nothing permitted), and a list the user set is never overwritten.
test.describe("connecting GitLab records the account and makes it the default Approver", () => {
  async function connectGitLab(username: string): Promise<{ status: number; html: string }> {
    const stub = await startProviderStub(({ method, path }) => {
      if (method === "POST" && path === "/oauth/token") return { status: 200, body: { access_token: "glat-2", expires_in: 7200 } };
      if (method === "GET" && path === "/api/v4/user") return { status: 200, body: { id: 7, username } };
      return { status: 404, body: {} };
    });
    try {
      await getSecretsStore().set("git_remote_oauth", "gitlab:client", { clientId: "cid", clientSecret: "cs", instanceUrl: stub.base });
      const start = await gitRemotesStart(new NextRequest(`${ORIGIN}/api/git-remotes/oauth/start?remoteName=git-oauth&provider=gitlab&browserOrigin=${encodeURIComponent(ORIGIN)}`));
      const state = new URL(((await start.json()) as { authUrl: string }).authUrl).searchParams.get("state");
      const res = await gitRemotesCallback(new NextRequest(`${ORIGIN}/api/git-remotes/oauth/callback?code=c&state=${state}`));
      const user = stub.requests.find((r) => r.path === "/api/v4/user");
      expect(user?.authorization, "the identity is read with the new token").toBe("Bearer glat-2");
      return { status: res.status, html: await res.text() };
    } finally {
      await stub.close();
    }
  }

  test("with no Approvers set, the connected username becomes the one Approver, and the provider shows it", async () => {
    const { status } = await connectGitLab("Alex");
    expect(status).toBe(200);

    const config = (await readState("gitlab")).services.webhooks?.config as { approvers?: unknown } | undefined;
    expect(config?.approvers).toEqual(["Alex"]);
    const providers = (await (await gitProviders()).json()) as { providers: { id: string; connectedAs?: string }[] };
    expect(providers.providers.find((p) => p.id === "gitlab")?.connectedAs).toBe("Alex");
  });

  test("an Approvers list the user set — even an empty one — is left as it is", async () => {
    await mutateState("gitlab", (prev) => ({ ...prev, services: { ...prev.services, webhooks: { enabled: true, config: { approvers: [] } } } }));
    await connectGitLab("alex");
    expect(((await readState("gitlab")).services.webhooks?.config as { approvers?: unknown }).approvers).toEqual([]);
  });
});
