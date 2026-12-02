import { NextRequest, NextResponse } from "next/server";
import { getSecretsStore } from "@/lib/integrations/secrets/store";
import { readJsonBody } from "@/lib/http/json-body";
import { getProviderOAuthToken, deleteProviderOAuthToken, getProviderAccount } from "@/lib/gitops/git-credential-helper";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface ProviderStatus {
  id: string;
  name: string;
  connected: boolean;
  connectedAs?: string;
  hasClientCredentials: boolean;
}

async function getProviderStatus(providerId: string, providerName: string): Promise<ProviderStatus> {
  const store = getSecretsStore();

  // No catch: a secrets store that cannot be read is an error the tab shows,
  // not "no credentials" (it read as "not connected" and invited a reconnect).
  const hasClientCredentials = !!(await store.get("git_remote_oauth", `${providerId}:client`));

  // OAuth is provider-wide, so connection state is a single provider-scoped
  // token lookup rather than a per-remote scan.
  const token = await getProviderOAuthToken(providerId);
  const connected = !!token?.access_token;
  // Recorded at connect (GitLab); a token connected before that has none.
  const connectedAs = connected ? (await getProviderAccount(providerId))?.username : undefined;

  return { id: providerId, name: providerName, connected, connectedAs, hasClientCredentials };
}

export async function GET() {
  try {
    const providers = await Promise.all([
      getProviderStatus("github", "GitHub"),
      getProviderStatus("gitlab", "GitLab"),
    ]);
    return NextResponse.json({ providers });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<Record<string, unknown>>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    const body = parsed.body;
    const { action, providerId } = body as {
      action?: string;
      providerId?: string;
      clientId?: string;
      clientSecret?: string;
    };

    if (action === "set-credentials" && providerId) {
      if (providerId !== "github" && providerId !== "gitlab") {
        return NextResponse.json({ error: `Unsupported provider '${providerId}'.` }, { status: 400 });
      }
      const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
      const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
      if (!clientId || !clientSecret) {
        return NextResponse.json({ error: "clientId and clientSecret are required." }, { status: 400 });
      }
      const store = getSecretsStore();
      await store.set("git_remote_oauth", `${providerId}:client`, { clientId, clientSecret });
      return NextResponse.json({ ok: true });
    }

    if (action === "disconnect" && providerId) {
      const store = getSecretsStore();

      // Drop the provider-wide OAuth token (and its account) and the stored
      // client credentials. A failure is the action's: a disconnect that
      // reported success while the token stayed would be the worse outcome.
      await deleteProviderOAuthToken(providerId);
      await store.delete("git_remote_oauth", `${providerId}:client`);

      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
