import "server-only";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { lookup as dnsLookup } from "node:dns/promises";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { isBlockedHostName, isPrivateAddress, ipVersion, unbracket } from "./address";

// THE fetch for a URL a user or an agent named — the Browser app's proxy and
// the agent's local web_fetch both go through it, so they cannot disagree
// about what is reachable (001-desktop-shell FR-040, FR-041).
//
// `fetch(url, { redirect: "follow" })` cannot be guarded: it resolves the name
// itself, after any check, and follows redirects without asking. So this does
// each step itself, per hop:
//
//   1. the scheme is http(s) and the name is not a local one;
//   2. the name is resolved ONCE, and every address it resolves to must be
//      public (./address.ts) — one private answer refuses the hop;
//   3. the connection is made to the address that was checked, never to the
//      name, so a second resolution (DNS rebinding) has nothing to change;
//   4. a redirect is not followed by the client; its target goes back to 1,
//      up to MAX_REDIRECTS hops.
//
// A refusal is a `RefusedTargetError`, so a caller can tell "you may not fetch
// that" (the proxy's 403) from "it could not be fetched" (a 502).

export const MAX_REDIRECTS = 10;
const IDLE_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** The target, or a hop on the way to it, is not one a server-side fetch may reach. */
export class RefusedTargetError extends Error {
  readonly code = "TARGET_REFUSED";
  constructor(readonly url: string, reason: string) {
    super(`${url} is blocked: ${reason}`);
    this.name = "RefusedTargetError";
  }
}

/** A resolved address, as `dns.lookup(host, { all: true })` gives it. */
export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Where a connection to a vetted address actually goes. Identity in
 *  production; a test maps its "public" addresses onto loopback servers. */
export interface DialTarget {
  host: string;
  port: number;
}

/** The two things a test may replace: name resolution and the dial. */
export interface TestNetwork {
  lookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  dial?: (address: string, port: number) => DialTarget;
}

let testNetwork: TestNetwork | null = null;

/** Replace name resolution and/or the dial for this process; returns the restore. */
export function _setNetworkForTests(network: TestNetwork): () => void {
  testNetwork = network;
  return () => {
    testNetwork = null;
  };
}

async function resolve(hostname: string): Promise<ResolvedAddress[]> {
  if (testNetwork?.lookup) return testNetwork.lookup(hostname);
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
}

function dial(address: string, port: number): DialTarget {
  return testNetwork?.dial ? testNetwork.dial(address, port) : { host: address, port };
}

/** Check one hop; the address to connect to, or a refusal. */
async function vet(url: URL): Promise<string> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RefusedTargetError(url.href, `only http and https are fetched, not ${url.protocol}`);
  }
  const host = unbracket(url.hostname);
  if (isBlockedHostName(host)) throw new RefusedTargetError(url.href, `${host} is a local or private host`);
  if (ipVersion(host) !== 0) return host;
  const addresses = await resolve(host);
  if (addresses.length === 0) throw new Error(`${host} did not resolve to any address`);
  const inside = addresses.find((a) => isPrivateAddress(a.address));
  if (inside) throw new RefusedTargetError(url.href, `${host} resolves to the private address ${inside.address}`);
  return addresses[0].address;
}

export interface PublicFetchInit {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface PublicFetchResult {
  /** The final hop's response, its status as the upstream gave it. */
  response: Response;
  /** The URL that answered — the last hop of any redirects. */
  url: string;
}

/** GET `url` if it, and every hop it redirects through, is public. */
export async function fetchPublic(url: string | URL, init: PublicFetchInit = {}): Promise<PublicFetchResult> {
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const address = await vet(current);
    const res = await exchange(current, address, init);
    const location = res.headers.location;
    if (REDIRECT_STATUSES.has(res.statusCode ?? 0) && location) {
      res.resume();
      if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS}) from ${new URL(url).href}`);
      current = new URL(location, current);
      continue;
    }
    return { response: toResponse(res), url: current.href };
  }
}

/** One request to one vetted address, no redirect following. */
function exchange(url: URL, address: string, init: PublicFetchInit): Promise<http.IncomingMessage> {
  const secure = url.protocol === "https:";
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  const host = unbracket(url.hostname);
  const target = dial(address, port);
  const createConnection = (): net.Socket =>
    secure
      ? tls.connect({
          host: target.host,
          port: target.port,
          // The certificate is checked against the NAME the user asked for,
          // while the socket goes to the address that was vetted.
          servername: ipVersion(host) === 0 ? host : undefined,
          checkServerIdentity: (_h, cert) => tls.checkServerIdentity(host, cert),
          ALPNProtocols: ["http/1.1"],
        })
      : net.connect({ host: target.host, port: target.port });
  const request = secure ? https.request : http.request;
  return new Promise((resolvePromise, reject) => {
    const req = request({
      method: "GET",
      protocol: url.protocol,
      host,
      port,
      path: `${url.pathname}${url.search}`,
      headers: { "Accept-Encoding": "gzip, deflate, br", ...init.headers },
      createConnection,
      signal: init.signal,
    });
    req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error(`no answer from ${url.host} in ${IDLE_TIMEOUT_MS / 1000}s`)));
    req.on("response", resolvePromise);
    req.on("error", reject);
    req.end();
  });
}

/** The upstream answer as a WHATWG Response, decoded the way fetch decodes. */
function toResponse(res: http.IncomingMessage): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const status = res.statusCode ?? 502;
  if (NULL_BODY_STATUSES.has(status)) {
    res.resume();
    return new Response(null, { status, statusText: res.statusMessage, headers });
  }
  let body: Readable = res;
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip()
    : encoding === "deflate" ? zlib.createInflate()
    : encoding === "br" ? zlib.createBrotliDecompress()
    : null;
  if (decoder) {
    body = res.pipe(decoder);
    res.on("error", (err) => decoder.destroy(err));
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage, headers });
}
