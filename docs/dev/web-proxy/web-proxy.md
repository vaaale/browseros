# Web proxy (the Browser app's engine)

The Browser app renders external pages through a path‑based proxy on BOS's own
origin, so they display inside an iframe without cross‑origin breakage — and in an
**opaque‑origin sandbox**, so a page is never BOS (002-browser-app FR-008).

---

## Path-based scheme (`src/lib/proxy-path.ts`)

`https://host/a/b.js` → `/api/proxy/https/host/a/b.js` (`PROXY_PREFIX =
"/api/proxy/"`; the scheme is its own path segment, **no `//`**). Path‑based (not
`?url=`) so the browser's own **relative** resolution — including ES‑module imports
— maps back through the proxy. `toProxyPath()` builds it; `fromProxySegments()`
reconstructs the target.

---

## The route (`src/app/api/proxy/[[...path]]/route.ts`)

`GET` only, `force-dynamic`, `maxDuration = 60`, `MAX_BYTES = 6 MiB`:

1. `resolveTarget` reconstructs the URL from the path (preserving trailing slash) or
   the legacy `?url=`.
2. Reject non‑http(s) (400).
3. Fetch upstream through **`fetchPublic`**, the SSRF guard below (browser‑like UA). A
   refused target or hop is **403**; a fetch that failed (DNS, connection, too many
   redirects) is **502** naming the cause.
4. **text/html** → `rewriteHtml`; **text/css** → `rewriteCss`, both against the URL
   that finally answered; otherwise bytes through unchanged. The answer carries the
   **upstream's status** (FR‑039) — a 404 page is a 404. All responses
   `Cache-Control: no-store`.
5. **Every** answer — any type, the proxy's own 400/403/502 included — carries
   `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`,
   `X-Content-Type-Options: nosniff` and `Access-Control-Allow-Origin: *` (see
   below). The tokens are `UNTRUSTED_APP_SANDBOX` (`src/os/app-sandbox.ts`), the
   same string the Browser's frame uses.

---

## The sandbox: a proxied page is never BOS

A proxied page is served from BOS's own origin (`/api/proxy/…`). Framed with
`allow-same-origin` — as it was until 2026‑11 — that is no sandbox at all: the page
could `parent.fetch("/api/fs", …)`, read `parent.document` and BOS's
localStorage, start runs, and `src/proxy.ts`'s cross‑site guard saw every one of
those requests as `same-origin`. A plain link to `/api/proxy/https/evil.example/`
ran the page at BOS's origin with no frame at all.

So the page gets an opaque origin twice over: the Browser's frame has no
`allow-same-origin`, and the proxy's CSP sandbox applies however the URL is opened
(`tests/net/proxy-sandbox.test.ts`). What that changes for a page:

- **Its dynamic requests are CORS requests.** The shim's rerouted fetch/XHR, its
  `<script type="module">` and its web fonts go from an opaque origin (`Origin:
  null`, `Sec-Fetch-Site: cross-site`) to BOS, so every proxy answer allows any
  origin to read it, never with credentials. That opens nothing of the user's:
  the proxy forwards no cookie or header of theirs, reaches only public hosts, and
  is the only route that sends it. It does let another site read a public page
  through a BOS without the Bastion (a box it can reach — Chrome's local network
  access check stands in front of that). The Bastion requires a session or a
  Browser proxy ticket.
- **`document.cookie`, `localStorage` and `sessionStorage` throw `SecurityError`**
  in an opaque origin. A site that touches them unguarded breaks; before, it was
  reading and writing BOS's own storage. The proxy never relayed a site's
  `Set-Cookie` either, so nothing a site signs you in with persists.
- **Behind the Bastion, the frame carries a five-minute proxy ticket.** The
  first load from the BOS desktop uses its session and redirects to a signed
  ticket path. Rewritten HTML, CSS and dynamic requests retain the prefix.
  Relative resources inherit it from the document URL. Bastion checks the
  signature and live session, strips the ticket from the forwarded path, and
  sends it to BOS only for rewriting. The shared gateway contract limits this
  claim to proxy GETs at both Bastion and the Supervisor. Proxy responses send
  `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. Reload the Browser
  window through its toolbar for a fresh ticket.

---

## Rewriting (`src/lib/proxy-rewrite.ts`, server‑only)

- `proxify(value, base)` — resolves a URL against `base` and routes it back through
  the proxy (skips `data:`/`blob:`/`javascript:`/`mailto:`/`tel:`/`#`/already‑proxied).
- `rewriteHtml` — strips CSP `<meta>` and `<base>`, rewrites `src/href/action/poster`,
  and injects a **runtime shim** that monkey‑patches `fetch`/`XHR.open` so the page's
  **dynamic** requests are proxied too.
- `rewriteCss` — rewrites `url(...)` and `@import`.

---

## SSRF guard (`src/lib/ssrf/`)

One guard for every server-side fetch of a URL a user or an agent named: the
proxy **and** the agent's local `web_fetch` (`fetchResource`/`fetchText` in
`src/lib/net.ts`) both fetch through `fetchPublic` (`fetch-public.ts`). It does
each step itself, because `fetch(url, { redirect: "follow" })` resolves the name
after any check and follows redirects without asking:

1. **Per hop**, the scheme must be http(s) and the name not a local one
   (`isBlockedHostName`: `localhost`, `*.localhost`, `*.local/.home/.internal/.home.arpa`,
   or a private IP literal).
2. The name is resolved **once**, and **every** address it resolves to must be public
   (`isPrivateAddress`, `address.ts`, framework-free): loopback, RFC‑1918, CGNAT
   `100.64/10`, link‑local `169.254/16` (cloud metadata) and `fe80::/10`,
   unique‑local `fc00::/7`, multicast, unspecified and reserved blocks are refused,
   and an IPv6 address embedding an IPv4 one (mapped `::ffff:`, IPv4‑compatible,
   NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) is judged by the address it embeds.
   One private answer refuses the hop.
3. The connection goes to the **checked address**, never back to the name — so a
   second resolution (DNS rebinding) has nothing to change. TLS still verifies the
   certificate against the name.
4. Redirects (301/302/303/307/308) are followed by `fetchPublic` itself, each hop
   back through 1–3, at most `MAX_REDIRECTS` (10).

A refusal is a `RefusedTargetError` (`<url> is blocked: <why>`), so a caller tells
"may not" (403) from "could not" (502). Tests replace name resolution and the dial
through `_setNetworkForTests` — a test resolves a name to a public test address and
dials it to a loopback server, so nothing leaves the machine
(`tests/net/proxy-private-targets.test.ts`, `tests/net/web-fetch-private-targets.test.ts`).

`/api/media-proxy` (html-viewer media) deliberately does **not** use this guard —
it exists to reach LAN media servers. What bounds it instead: it answers only
BOS's own pages, relays only image (not SVG), video and audio, and every answer is
inert (`default-src 'none'; sandbox`, nosniff) — see
[actions & tools](../assistant/actions-and-tools.md).

---

## In the browser app

`src/apps/browser/index.tsx` normalizes the address bar (URL vs. bare host vs.
DuckDuckGo search), renders `toProxyPath(current)` in a **sandboxed** iframe
(`sandbox={UNTRUSTED_APP_SANDBOX}`: `allow-scripts allow-forms allow-popups`, **no
`allow-same-origin`**), and offers back/forward/reload/home + "open original in a
new tab". The address bar shows what was typed or launched; a link followed
inside the page does not update it (the app never read the frame's location).

---

## Scope & boundaries

- **In scope:** ordinary HTML/CSS/JS pages.
- **Out of scope:** DRM/streaming video; **WebSockets are not proxied**.
- **Different trust tier from automation.** This proxy is guarded by
  `fetchPublic`. **Browser automation** ([here](../automation/browser-automation.md))
  drives a real browser that makes its **own** requests and **bypasses** this guard —
  containment there relies on the sandbox.
