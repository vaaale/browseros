# Browser

The **Browser** app lets you view external web pages **inside** BOS. Pages are
loaded through a built‑in **proxy** so they render in a window without the usual
cross‑origin errors.

---

## Using it

- **Address bar** — type a URL or a search term and press Enter:
  - A full URL (`https://…`) loads directly.
  - A bare domain (e.g. `example.com`) is treated as a host.
  - Anything else becomes a **web search** (via DuckDuckGo).
- **Back / Forward** — navigate your history within the window.
- **Reload** — refresh the current page.
- **Home** — return to the start page.
- **Open original in a new tab** — the ↗ button opens the real page in your actual
  browser tab (outside the proxy).

The window title updates to show the current site's hostname.

---

## How the proxy works (and why)

External pages are fetched and rewritten by BOS so they can display inside a BOS
window. The proxy rewrites links, styles, and scripts to keep loading through BOS,
and renders the page inside a sandboxed frame that keeps it **apart from BOS**: a
page you open here cannot read or change your files, settings, conversations or
anything else of BOS's — not in the window, and not when its proxied address is
opened in a tab of its own.

You can also ask the **assistant** to "open `<url>` in the browser" and it will
launch this app pointed at that page.

On a Bastion deployment, a page can load resources for five minutes after you
open it. Use the Browser's **Reload** button to renew access when it expires.

---

## Limits & things to know

The proxy is built for **normal web pages**. Out of scope:

- **DRM / streaming video** sites (e.g. video platforms) won't play.
- **WebSockets** are not proxied, so apps that rely on live socket connections
  won't fully work.

- **Local and private addresses are refused.** The proxy runs on the BOS server, so
  it will not load `localhost`, your LAN (`192.168.…`, `10.…`, `*.local`), or any
  other private address — not by name, not through a public name that points at
  one, and not by a redirect to one. Such a page answers "This host is blocked by
  the browser proxy". Use **Open original in a new tab** for a LAN page.
- **Error pages read as errors.** A page that is not found or failed comes back
  with its real status (404, 500, …), not as a normal page.

- **Sites cannot keep you signed in.** A page here has no cookies or local storage
  of its own; a site that needs them to work (sign‑ins, saved preferences) may not.
- **On a multi‑user (Bastion) deployment, a page loads without its images, styles
  and scripts, and a link clicked inside it fails** — those loads are not signed in
  to your BOS. Use **Open original in a new tab** there.

If a page misbehaves inside the proxy, use **Open original in a new tab** to view
it directly.

---

## Browser app vs. browser *automation*

This app is for **you** to *view* pages. There is a separate, more powerful
capability — **browser automation** — that lets the **assistant** drive a real
browser to *act* on pages (fill forms, click, extract data). That is off by
default and configured under **Settings → Browser Automation**; see
[Browser automation](../settings/browser-automation.md).
