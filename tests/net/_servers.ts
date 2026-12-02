// Loopback HTTP servers for the SSRF tests, and a test network that maps
// "public" addresses onto them. Nothing here leaves the machine: a public
// address a test resolves a name to is dialled to a loopback server through
// the network seam, never to the address itself.

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ResolvedAddress, TestNetwork } from "../../src/lib/ssrf/fetch-public";

export interface LoopbackServer {
  host: string;
  port: number;
  /** Every request path the server received, in order. */
  hits: string[];
  close: () => Promise<void>;
}

export async function startServer(
  host: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<LoopbackServer> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    host,
    port,
    hits,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

/** A network where each name resolves to the addresses given, and each listed
 *  public address is served by a loopback server. `lookups` and `dials` record
 *  what the code under test asked for. */
export function testNetwork(
  names: Record<string, string[]>,
  servedBy: Record<string, LoopbackServer>,
): TestNetwork & { lookups: string[]; dials: string[] } {
  const lookups: string[] = [];
  const dials: string[] = [];
  return {
    lookups,
    dials,
    lookup: async (hostname: string): Promise<ResolvedAddress[]> => {
      lookups.push(hostname);
      const addresses = names[hostname];
      if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
      return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    dial: (address: string, port: number) => {
      dials.push(`${address}:${port}`);
      const server = servedBy[address];
      if (!server) throw new Error(`test network: nothing serves ${address}:${port}`);
      return { host: server.host, port: server.port };
    },
  };
}
