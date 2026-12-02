import "server-only";
import { randomBytes } from "node:crypto";
import { escapeHtml, jsonForInlineScript } from "@/lib/http/html";

// The page an OAuth provider redirects the popup to: it tells the BOS window
// that opened the popup how the connect went, and invites the user to close it.
// ONE renderer for both callbacks (`/api/integrations/oauth/callback`,
// `/api/git-remotes/oauth/callback`), because each had its own hand-written
// copy and both copies had the same hole: the provider's `?error=` reached an
// inline script through `JSON.stringify`, which leaves `</script>` intact, so a
// link to the callback ran the attacker's script on BOS's origin.
//
// Three properties, each of which alone would have stopped it:
//
// - Data reaches the script only through `jsonForInlineScript`, and text
//   reaches the body only through `escapeHtml`.
// - The response carries a CSP that runs nothing but this page's own script,
//   by a nonce minted per response (a fixed nonce is a published bypass), and
//   loads nothing at all (`default-src 'none'`).
// - The message is posted to BOS's own origin, never `'*'`: the opener is the
//   BOS window that started the flow, and nothing else should learn how it
//   went. It is posted as the OBJECT the listeners read (`data.type`) — the
//   copies posted it double-stringified, so no listener ever received it.

export interface CallbackPageInput {
  /** What the opener receives: `{ type, ok, … }`. */
  message: { type: string; ok: boolean } & Record<string, unknown>;
  /** `<title>` and heading. */
  heading: string;
  /** Paragraphs of plain text — escaped here. */
  paragraphs?: string[];
  /** Pre-formatted plain text shown under the paragraphs — escaped here. */
  detail?: string;
  status: number;
}

const BASE_STYLE =
  "body{background:#0f1117;color:#fff;font:14px -apple-system,BlinkMacSystemFont,sans-serif;padding:32px}" +
  ".card{max-width:520px;margin:0 auto;border-radius:8px;padding:24px}" +
  ".ok{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1)}" +
  ".error{background:rgba(255,80,80,0.08);border:1px solid rgba(255,80,80,0.35)}" +
  ".dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;vertical-align:middle}" +
  ".ok .dot{background:#4ade80}.error .dot{background:#f87171}" +
  "h1{font-size:16px;margin:0 0 8px}p{color:rgba(255,255,255,0.75);margin:6px 0}" +
  "pre{background:rgba(0,0,0,0.4);padding:12px;border-radius:6px;font-size:11px;white-space:pre-wrap;word-break:break-word}";

/** The popup's answer page, with its CSP. */
export function oauthCallbackPage(input: CallbackPageInput): Response {
  const nonce = randomBytes(16).toString("base64");
  const tone = input.message.ok ? "ok" : "error";
  const paragraphs = (input.paragraphs ?? []).map((p) => `<p>${escapeHtml(p)}</p>`).join("");
  const detail = input.detail ? `<pre>${escapeHtml(input.detail)}</pre>` : "";
  const html =
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(input.heading)}</title>` +
    `<style nonce="${nonce}">${BASE_STYLE}</style></head><body>` +
    `<div class="card ${tone}"><h1><span class="dot"></span>${escapeHtml(input.heading)}</h1>${paragraphs}${detail}</div>` +
    `<script nonce="${nonce}">if(window.opener)window.opener.postMessage(${jsonForInlineScript(input.message)},window.location.origin);</script>` +
    `</body></html>`;
  return new Response(html, {
    status: input.status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
