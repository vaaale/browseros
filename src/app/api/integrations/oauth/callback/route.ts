import { NextRequest } from "next/server";
import "@/lib/integrations";
import { getOAuthManager } from "@/lib/integrations/oauth/manager";
import { oauthCallbackPage } from "@/lib/integrations/oauth/callback-page";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/integrations/oauth/callback?code=…&state=…
// Consumes the redirect from the provider and renders the popup's answer page
// (`oauthCallbackPage`), which posts the result back to the BOS window that
// opened it. Does not depend on the opener still being there.

const MESSAGE_TYPE = "bos-oauth";

function failed(message: string, code?: string) {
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
  if (providerError) return failed(`Provider returned error: ${providerError}`, providerError);
  if (!code || !state) return failed("Callback missing code or state parameter.");
  try {
    const result = await getOAuthManager().handleCallback({ code, state, origin: url.origin });
    return oauthCallbackPage({
      message: { type: MESSAGE_TYPE, ok: true, integrationId: result.integrationId, grantedScopes: result.grantedScopes },
      heading: `Connected — ${result.integrationId}`,
      paragraphs: ["You may close this window.", `Granted scopes: ${result.grantedScopes.join(" ")}`],
      status: 200,
    });
  } catch (err) {
    // The page IS the report: the error goes to the opener and on screen.
    return failed((err as Error).message, (err as { code?: string }).code);
  }
}
