// The Bastion's own cookies — the ones a user's container must never see.
//
// The browser sends every cookie for the Bastion's origin on every request,
// and the Bastion forwards each request into the user's container, where item
// plugins, services and the agent's run_command run. `bos_session` is the
// Bastion's session JWT: an admin's unlocks `/admin/*`, which drives the
// Docker socket. Forwarded as-is, any code in that container could read it off
// a request and replay it against the Bastion. So the proxy removes every
// cookie named here from what it forwards, over HTTP and WebSocket alike
// (proxy.ts, forwardedHeaders), and keeps the rest — BOS's own cookies
// (`bos_pin`, an app's) are the container's business.
//
// A cookie the Bastion sets anywhere is listed here: a test scans bastion/src
// for every cookie name it sets or clears and fails on one missing from this
// list (tests/bastion/proxy-strips-bastion-cookies.test.ts).

export const BASTION_COOKIES: readonly string[] = ["bos_session", "oidc_state"];

/** A raw `Cookie` header with the Bastion's own cookies removed, or
 *  `undefined` when nothing else is left. */
export function withoutBastionCookies(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const sep = part.indexOf("=");
      const name = (sep === -1 ? part : part.slice(0, sep)).trim();
      return !BASTION_COOKIES.includes(name);
    });
  return kept.length ? kept.join("; ") : undefined;
}
