// Where the browser reaches a service's own network endpoint — the ONE place
// the `wsPath`/`httpPath`-if-present-else-direct-port policy lives
// (docs/dev/apps/services.md §11). Both the broker's `services:call` and its
// service sockets resolve through here, so the two can never disagree about
// where a service is.
//
// Pure and framework-free: the page location is a parameter, not `window`, so
// the policy is testable without a browser.

/** The fields of `GET /api/services/<id>/config` this policy reads. */
export interface ServiceEndpointConfig {
  runtime: { port: number; host: string } | null;
  /** Present whenever a Supervisor fronts BOS (any Docker deployment). */
  wsPath: string | null;
  httpPath: string | null;
}

/** The parts of `window.location` the policy needs. */
export interface PageLocation {
  protocol: string;
  host: string;
  hostname: string;
  origin: string;
}

function boundPort(id: string, config: ServiceEndpointConfig): number {
  const port = config.runtime?.port;
  if (typeof port !== "number") throw new Error(`service "${id}" has no bound port yet — is it running?`);
  return port;
}

/**
 * The service's WebSocket URL. A service that has not bound a port is refused
 * even when a `wsPath` exists: the Supervisor would only drop the upgrade, and
 * "is it running?" is the more useful thing to tell the app.
 */
export function serviceSocketUrl(id: string, config: ServiceEndpointConfig, page: PageLocation): string {
  const port = boundPort(id, config);
  const scheme = page.protocol === "https:" ? "wss:" : "ws:";
  return config.wsPath ? `${scheme}//${page.host}${config.wsPath}` : `${scheme}//${page.hostname}:${port}`;
}

/** The base URL (always `/`-terminated) for the service's own HTTP API. */
export function serviceHttpBase(id: string, config: ServiceEndpointConfig, page: PageLocation): string {
  const base = config.httpPath
    ? `${page.origin}${config.httpPath}`
    : `${page.protocol}//${page.hostname}:${boundPort(id, config)}/`;
  return base.endsWith("/") ? base : `${base}/`;
}
