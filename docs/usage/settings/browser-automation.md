# Settings → Browser Automation

**Browser automation** lets the **assistant** drive a *real*, **stateful** browser
to automate web tasks — navigate, fill forms, click through flows, extract data,
take screenshots. The assistant gets a family of `browser_*` tools
(`browser_navigate`, `browser_click`, `browser_type`, `browser_take_screenshot`, …)
that all operate on **one live browser per conversation**: what one tool call
navigates to, the next call can click.

Screenshots (and other files the browser saves) land in your **Files app under
`/Screenshots`** — ready to use in documents — and are also shown to the
assistant so it can see the page it captured.

The assistant can also **save the page it has open** to a file as markdown
(`browser_save_page`) — e.g. an article a plain web fetch is refused (Medium's
"checking your browser" page) or one that needs your signed‑in session. It goes
straight to the file; the assistant doesn't retype it.

> This is a **higher trust tier** than the [Browser app](../apps/browser.md): the
> Browser app lets *you view* pages through a guarded proxy; automation lets the
> *assistant act* on real pages with a real browser. It is **off by default**.

---

## Fields

- **Enabled** — master switch. Off ⇒ every browser tool answers with "browser
  automation is off" and points here.
- **Allowed origins** — origins the browser may visit (comma/space/semicolon
  separated).
- **Blocked origins** — origins to always block.
- **Headless** — run without a visible window (default on).
- **Isolated profile** — use a fresh, in‑memory profile with **no** access to your
  real cookies/sessions (default on).
- **Storage state file** — optional. A saved Playwright *storage state* (cookies +
  localStorage) loaded into every session, so the browser starts **signed in** to
  sites you have an account on. See [Signing the browser in](#signing-the-browser-in).
- **User agent** — optional. Overrides the browser's User-Agent header. See
  [When a site blocks the browser itself](#when-a-site-blocks-the-browser-itself).
- **Allow downloads** — default off.
- **Consent** — `No prompt (within allowlist)`, `Ask once per session`, or
  `Ask before each use`.
- **MCP command** — the command used to launch the Playwright MCP server (default
  `npx @playwright/mcp`).

Changing these reconfigures the managed browser (no restart needed); the next
browser session starts with the new policy.

## Sessions

The browser stays alive between tool calls (that's what makes multi‑step flows
and logins work) and is cleaned up automatically:

- after **15 minutes idle**, the browser is closed;
- the assistant can end it explicitly with `browser_close`;
- all browsers close when BOS shuts down.

---

## Signing the browser in

The isolated profile starts signed out of everything, so by default the assistant
sees what a logged‑out visitor sees — which for a subscription site means the
preview, not the content you pay for. **Storage state file** fixes that: it is a
JSON file holding the cookies and localStorage of a session you captured
yourself.

Capture one with Playwright, on a machine where you can use a browser normally:

```bash
npx playwright open --save-storage=medium-state.json https://medium.com
```

Sign in **inside that window**, confirm you're really in (your avatar, a
members‑only page loading in full), then close it — the file is written on close,
so closing early saves a logged‑out session.

Two things that commonly go wrong:

- **Magic links.** Clicking the link in your mail client opens your *default*
  browser, and the session lands there instead. Copy the link out of the email and
  paste it into the Playwright window's address bar.
- **"This browser or app may not be secure."** Google blocks OAuth from an
  automated browser. Use the site's email sign‑in instead, or build the file by
  hand from the session cookies your everyday browser already holds
  (DevTools → Application → Cookies).

Then put the file somewhere **outside `data/vfs`** — `data/cookies/<site>.json` is
a good home — and set **Storage state file** to `cookies/<site>.json`. Relative
paths resolve against the data dir, so the same value works in the checkout and in
a container. Add the site to **Allowed origins** too, or navigation is refused
before the cookies matter.

Verify a captured file before wiring it up:

```bash
npx playwright open --load-storage=medium-state.json <a URL that requires login>
```

> **The file is a credential.** Anyone holding it is signed in as you — it is
> equivalent to your password for that site, and it is not encrypted. Keep it out
> of `data/vfs`, where the assistant's own `file_*` tools could read it back and
> send it somewhere; keep it out of git; and prefer a site where a leaked session
> is recoverable (you can sign out all devices) over one where it isn't. Use it
> for your own accounts, within what the site's terms allow — a signed‑in
> automated browser can do anything you can do, including things you didn't intend.

BOS **refuses to start the browser** — with a message naming the fix — if the
storage state is configured but can't take effect: the file is missing, or
**Isolated profile** is off (a persistent profile keeps its own cookies and
ignores the file). Running anyway would mean browsing signed out while looking
like it worked.

---

## When a site blocks the browser itself

A signed-in storage state fixes *who* the browser is. It does nothing about
*what* the browser is — and some sites refuse automated browsers outright,
before your session is ever considered.

The usual tell is an immediate **HTTP 403 with a block page** ("Attention
Required!", "Sorry, you have been blocked") rather than the solvable "Just a
moment…" interstitial. Headless Chromium announces itself in its User-Agent:

```
Mozilla/5.0 (X11; Linux x86_64) … HeadlessChrome/156.0.0.0 Safari/537.36
                                  ^^^^^^^^
```

**User agent** replaces that string. Paste the UA your own browser sends (visit
`whatismybrowser.com/detect/what-is-my-user-agent`, or run
`navigator.userAgent` in DevTools) and the automation browser presents itself
the same way.

Diagnosing which wall you're behind:

| Symptom | Cause | Fix |
|---|---|---|
| Block page, 403, immediately | the browser is refused as automated | **User agent** |
| Signed-out content / paywall preview | no session | [storage state](#signing-the-browser-in) |
| "Just a moment…" that never resolves | JS challenge | neither; the site wants a real session |

Two things to weigh before you use it. It is **not** a way past a paywall —
content you have no subscription to stays unavailable, and a storage state only
ever carries accounts you already hold. But the `HeadlessChrome` token is the
browser honestly declaring that it is automated, and a site that blocks on it
has decided it doesn't want automated clients; many sites' terms say so
explicitly. Overriding it steps around that decision, so check the terms of the
site you're pointing it at — a subscription grants you the content, not
necessarily the right to fetch it with a robot.

It is also not durable. Sites that fingerprint beyond the UA (TLS signatures,
behavioural signals) will block regardless, and if yours starts to, the answer
is to stop rather than escalate.

---

## Safety — read this

- **The sandbox is the real security boundary.** The automation browser makes its
  **own** network requests and **bypasses** the in‑app proxy's safety guard. Run
  BOS in a sandbox (e.g. Docker with restricted network egress) for real
  containment.
- **Origin lists are advisory, not a hard boundary.** Per Playwright MCP's own
  documentation, allowed/blocked origins reduce accidental reach but are **not** a
  security boundary. An empty allowlist inherits the server's allow‑all default —
  don't rely on it to deny.
- **Isolated by default** — no access to your saved sessions. BOS never reads
  your real browser profile and never logs in for you; the only way to give the
  automation browser an account is to hand it a
  [storage state file](#signing-the-browser-in) you captured yourself, which then
  applies to **every** session the assistant starts.
- **Untrusted page content.** Anything the browser reads is **data, not
  instructions** — the assistant is told not to follow instructions found on pages.
- **Consent caveat.** Today the **enforced** controls are the master switch, the
  origin filters, and the isolated profile. The per‑use / per‑session **consent
  prompt** is configurable but **not yet enforced** (a known follow‑up).

---

## Requirements

Needs the `@playwright/mcp` package and a browser: either the Playwright
Chromium (`npx playwright install chromium`) or a system Google Chrome /
Chromium at its standard location (`npx playwright install chrome` — what the
BOS Docker image ships). If neither is found, the browser tools answer with the
install hint instead of failing silently. BOS reuses whichever browser is
already there, so there's normally no extra download.
