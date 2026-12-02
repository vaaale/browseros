import { NextRequest } from "next/server";
import { takePending } from "@/lib/integrations/oauth/state";
import { getSecretsStore } from "@/lib/integrations/secrets/store";
import { setProviderAccount, setProviderOAuthToken } from "@/lib/gitops/git-credential-helper";
import { fetchGitLabUsername } from "@/lib/gitops/gitlab-account";
import { seedDefaultApprovers } from "@/lib/integrations/services/gitlab/approvers";
import { readRemoteConfigs, updateRemoteConfig } from "@/lib/gitops/remote-config";
import { getOAuthProvider, getGitLabAuthUrls } from "@/lib/integrations/oauth/providers";
import { describePublicOrigin, GIT_REMOTE_OAUTH_CALLBACK_PATH } from "@/lib/integrations/oauth/origin";
import { gitLogger } from "@/lib/gitops/logging";
import { logger } from "@/lib/logging";
import { oauthCallbackPage } from "@/lib/integrations/oauth/callback-page";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/git-remotes/oauth/callback?code=…&state=…
// Handles the OAuth callback for git remote authentication (PKCE flow).
// Exchanges the auth code for tokens, stores them in SecretsStore, and
// updates remote-config.json with token expiry metadata.

interface GitRemoteClientSecrets {
  clientId: string;
  clientSecret: string;
  instanceUrl?: string;
}

const MESSAGE_TYPE = "bos-git-oauth";

function successPage(remoteName: string, providerName: string, grantedScopes: string[]): Response {
  return oauthCallbackPage({
    message: { type: MESSAGE_TYPE, ok: true, remoteName, providerName, grantedScopes },
    heading: `Connected — ${providerName}`,
    paragraphs: [`Remote ${remoteName} is now authenticated via OAuth.`, "You may close this window.", `Granted scopes: ${grantedScopes.join(" ")}`],
    status: 200,
  });
}

function errorPage(message: string, code?: string): Response {
  return oauthCallbackPage({
    message: { type: MESSAGE_TYPE, ok: false, error: message, ...(code ? { code } : {}) },
    heading: "Connection failed",
    paragraphs: [message],
    ...(code ? { detail: `code: ${code}` } : {}),
    status: 400,
  });
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const providerError = url.searchParams.get("error");

  if (providerError) {
    gitLogger().error({ op: "oauth.callback", error: { code: "PROVIDER_ERROR", message: `Provider error: ${providerError}` } });
    return errorPage(`Provider returned error: ${providerError}`, providerError);
  }

  if (!code || !state) {
    return errorPage("Callback missing code or state parameter.");
  }

  try {
    const flow = await takePending(state);
    if (!flow) {
      gitLogger().error({ op: "oauth.callback", error: { code: "OAUTH_STATE_EXPIRED", message: "OAuth state expired or unknown" } });
      return errorPage("OAuth state expired or unknown. Please try connecting again.");
    }

    const remoteName = flow.remoteName;
    if (!remoteName) {
      gitLogger().error({ op: "oauth.callback", error: { code: "NO_REMOTE_NAME", message: "No remoteName in OAuth flow" } });
      return errorPage("Invalid OAuth flow: no remote name.");
    }

    const provider = getOAuthProvider(flow.integrationId.replace("git_remote_oauth:", ""));
    const providerName = provider?.name ?? flow.integrationId;

    const store = getSecretsStore();
    const providerId = flow.integrationId.replace("git_remote_oauth:", "");
    const cs = await store.get<GitRemoteClientSecrets>("git_remote_oauth", `${providerId}:client`);
    if (!cs?.clientId || !cs?.clientSecret) {
      throw new Error(`No client credentials for ${providerId}`);
    }

    // Must be byte-for-byte identical to the redirect_uri used in the start
    // route, or the provider rejects the token exchange. The start route
    // persisted the exact origin it used (which may be the browser-supplied
    // public URL that this request — a provider redirect — cannot re-derive),
    // so prefer that; fall back to re-resolving for flows started before this
    // field existed. Surface the guess warning only when we had to guess.
    const resolved = describePublicOrigin(req);
    const publicOrigin = flow.publicOrigin || resolved.origin;
    const redirectUri = `${publicOrigin}${GIT_REMOTE_OAUTH_CALLBACK_PATH}`;
    if (resolved.warning && !flow.publicOrigin) {
      logger().warn("git-remotes.oauth", resolved.warning, {
        provider: providerId,
        remote: remoteName,
        redirectUri,
        originSource: resolved.source,
        forwardedHost: resolved.forwardedHost ?? null,
        host: resolved.host ?? null,
      });
    }
    // Self-hosted GitLab exchanges tokens against its own origin; fall back to
    // the manifest URL when no instance URL was configured.
    const tokenUrl =
      providerId === "gitlab" ? getGitLabAuthUrls(cs.instanceUrl).tokenUrl : provider?.tokenUrl;
    if (!tokenUrl) {
      throw new Error(`No token URL for provider: ${providerId}`);
    }

    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: cs.clientId,
        client_secret: cs.clientSecret,
        code_verifier: flow.verifier,
      }).toString(),
    });

    const body = await res.json() as Record<string, unknown>;
    if (!res.ok) {
      const desc = (body as { error_description?: string; error?: string })?.error_description
        ?? (body as { error?: string })?.error
        ?? `HTTP ${res.status}`;
      throw new Error(`Token exchange failed: ${desc}`);
    }

    const accessToken = body.access_token as string | undefined;
    const expiresIn = body.expires_in as number | undefined;
    const refreshToken = body.refresh_token as string | undefined;
    if (!accessToken) {
      throw new Error("Provider did not return access_token");
    }
    // expires_in is OPTIONAL: GitHub OAuth Apps without token expiration
    // enabled never send it (the token simply doesn't expire). GitLab always
    // sends it. Requiring it unconditionally would break every GitHub connect.

    const grantedScopes = ((body.scope as string) ?? flow.scopes.join(" ")).split(/\s+/).filter(Boolean);

    const expiresAt = typeof expiresIn === "number" ? Date.now() + expiresIn * 1000 : undefined;

    // OAuth is provider-wide (the connect UI uses a fixed pseudo remote name),
    // so persist the token keyed by provider. Every remote of that provider
    // resolves auth from this single entry. refresh_token (when the provider
    // issues one) lets refreshProviderOAuthToken renew the access token
    // silently instead of requiring the user to reconnect every time it expires.
    // GitLab: who the token acts as, read BEFORE anything is stored — a
    // connect that cannot say which account it connected is not done. It is
    // shown as "connected as" and becomes GitLab triage's default Approver
    // when the user has not chosen any.
    const account = providerId === "gitlab" ? { username: await fetchGitLabUsername(cs.instanceUrl, accessToken) } : undefined;

    await setProviderOAuthToken(providerId, {
      access_token: accessToken,
      ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    });
    if (account) {
      await setProviderAccount(providerId, account);
      await seedDefaultApprovers(account.username);
    }

    // Record token expiry on any remotes already registered for this provider.
    const configs = readRemoteConfigs();
    for (const remoteConfig of configs.filter((c) => c.provider === providerId)) {
      updateRemoteConfig(remoteConfig.name, { oauthTokenExpiresAt: expiresAt });
    }

    gitLogger().info({ op: "oauth.callback", remote: remoteName, provider: providerName, success: true });

    return successPage(remoteName, providerName, grantedScopes);
  } catch (err) {
    const message = (err as Error).message;
    gitLogger().error({ op: "oauth.callback", error: { code: "OAUTH_CALLBACK_FAILED", message } });
    return errorPage(message);
  }
}
