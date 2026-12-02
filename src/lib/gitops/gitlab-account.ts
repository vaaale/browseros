import "server-only";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// Who a GitLab OAuth token acts as: `GET <instance>/api/v4/user` (any token
// with `read_user` or `api`, both of which BOS's GitLab connect requests).
// The instance is the self-hosted one configured with the client credentials,
// else gitlab.com — the same origin the token was issued by.

const GITLAB_COM = "https://gitlab.com";

/** The username `accessToken` acts as. Throws, naming GitLab's answer, when it
 *  cannot be read — a connect that cannot say who it connected is not done. */
export async function fetchGitLabUsername(instanceUrl: string | undefined, accessToken: string): Promise<string> {
  const base = (instanceUrl ?? "").trim().replace(/\/+$/, "") || GITLAB_COM;
  const res = await fetch(`${base}/api/v4/user`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitLab did not say which account the token is (HTTP ${res.status}): ${text.slice(0, 200)}`);
  const body = parseJsonOrUndefined(text) as { username?: unknown } | undefined;
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  if (!username) throw new Error("GitLab's /api/v4/user answered without a username");
  return username;
}
