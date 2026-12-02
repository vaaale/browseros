// Which hosts and addresses a server-side fetch of a user-given URL may reach
// — framework-free and pure, so it is testable on its own and readable by
// anyone. The ONE policy: `fetchPublic` (./fetch-public.ts) applies it to
// every hop's name and to every address the name resolves to, and both the
// Browser app's proxy and the agent's web_fetch fetch through it (001-desktop-
// shell FR-040, FR-041).

/** Names that never denote the public internet, refused before any lookup. A
 *  convenience, not the guard: the guard is the resolved address. */
export function isBlockedHostName(hostname: string): boolean {
  const h = unbracket(hostname).toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".home") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return true;
  return ipVersion(h) !== 0 && isPrivateAddress(h);
}

/** `[::1]` → `::1`: a URL's `hostname` keeps the brackets of an IPv6 literal. */
export function unbracket(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** 4, 6, or 0 when `s` is not an IP literal (a zone id `%eth0` is allowed on v6). */
export function ipVersion(s: string): 4 | 6 | 0 {
  if (parseIPv4(s)) return 4;
  if (parseIPv6(s)) return 6;
  return 0;
}

/**
 * Is this address anything but a public unicast one? Loopback, private
 * (RFC 1918), CGNAT, link-local, unique-local, multicast, unspecified and the
 * reserved blocks — and an IPv6 address that embeds an IPv4 one (mapped,
 * IPv4-compatible, NAT64, 6to4) is judged by the address it embeds. Anything
 * that does not parse is refused: an address the guard cannot read is not one
 * it has checked.
 */
export function isPrivateAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return isPrivateIPv4(v4);
  const v6 = parseIPv6(address);
  if (v6) return isPrivateIPv6(v6);
  return true;
}

function isPrivateIPv4([a, b, c]: number[]): boolean {
  if (a === 0) return true; //                      0.0.0.0/8      "this network"
  if (a === 10) return true; //                     10.0.0.0/8     private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; //                    127.0.0.0/8    loopback
  if (a === 169 && b === 254) return true; //       169.254.0.0/16 link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24  IETF protocol assignments
  if (a === 192 && b === 168) return true; //       192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; //                     224/4 multicast, 240/4 reserved, broadcast
  return false;
}

function isPrivateIPv6(h: number[]): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  const embedded = () => [h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff];
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0) {
    if (h5 === 0xffff) return isPrivateIPv4(embedded()); //     ::ffff:a.b.c.d  mapped
    if (h5 === 0) {
      if (h6 === 0 && (h7 === 0 || h7 === 1)) return true; //  ::, ::1
      return isPrivateIPv4(embedded()); //                       ::a.b.c.d       IPv4-compatible
    }
  }
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateIPv4(embedded()); //                         64:ff9b::/96    NAT64
  }
  if (h0 === 0x2002) return isPrivateIPv4([h1 >> 8, h1 & 0xff, h2 >> 8, h2 & 0xff]); // 6to4
  if (h0 === 0x2001 && h1 === 0) return true; //                 2001::/32       Teredo
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // 100::/64 discard
  if ((h0 & 0xfe00) === 0xfc00) return true; //                  fc00::/7        unique-local
  if ((h0 & 0xffc0) === 0xfe80) return true; //                  fe80::/10       link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; //                  fec0::/10       site-local
  if ((h0 & 0xff00) === 0xff00) return true; //                  ff00::/8        multicast
  return false;
}

/** Dotted-quad only — the form `dns.lookup` returns and a WHATWG URL
 *  normalises every IPv4 spelling (`0x7f.1`, `2130706433`) to. */
function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** Eight 16-bit groups, `::` expanded, a trailing dotted quad folded in. */
function parseIPv6(input: string): number[] | null {
  const s = input.replace(/%.*$/, "");
  if (!s.includes(":") || /[^0-9a-fA-F:.]/.test(s)) return null;
  let tail: number[] = [];
  let body = s;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = parseIPv4(dotted[2]);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    body = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = body.split("::");
  if (halves.length > 2) return null;
  const group = (part: string) => (part === "" ? [] : part.split(":"));
  const head = group(halves[0]);
  const rest = halves.length === 2 ? group(halves[1]) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  const zeros = new Array(8 - known).fill(0);
  return [...head.map((g) => parseInt(g, 16)), ...zeros, ...rest.map((g) => parseInt(g, 16)), ...tail];
}
