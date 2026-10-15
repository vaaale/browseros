// Shared "legacy IntegrationEvent → event kernel" mapping, used by both the
// one-time migration (migrate-integrations.ts) and the live re-pointed
// emitters (from-integration-event.ts). No "server-only" import — pure
// string logic, safe to import from either.

function slug(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}

// Known legacy `service:type` pairs mapped onto the mockup's naming
// convention; anything else falls back to a systematic com.bos.<integration>.
// <service>.<type> derivation.
const KNOWN_TYPES: Record<string, string> = {
  "gsuite/gmail:new_email": "com.bos.gsuite.email.received",
  "gsuite/calendar:new_event": "com.bos.gsuite.calendar.event",
  // GitLab is webhook-only and its three event types are the feature's public
  // contract — handlers (the built-in triage dispatcher, or a Workflow-app
  // consumer the user points at the same type) subscribe to these exact
  // strings, so they are pinned here rather than left to the systematic
  // `com.bos.<integration>.<service>.<kind>` derivation.
  //
  // The two `gitlab.issue.*` names are load-bearing as a PAIR: the triage
  // handler subscribes to that prefix so one handler covers both a new issue
  // and a comment on one (R7). A systematic derivation would have produced
  // `com.bos.gitlab.webhooks.issue-noted`, outside the prefix.
  "gitlab/webhooks:issue-opened": "gitlab.issue.opened",
  "gitlab/webhooks:mr-opened": "gitlab.mr.opened",
  "gitlab/webhooks:issue-noted": "gitlab.issue.noted",
};

const KNOWN_NAMES: Record<string, string> = {
  gsuite: "GSuite",
  telegram: "Telegram",
  gitlab: "GitLab",
};

export function deriveLegacyType(service: string, kind: string): string {
  const known = KNOWN_TYPES[`${service}:${kind}`];
  if (known) return known;
  const [integrationId, serviceId] = service.split("/");
  return `com.bos.${slug(integrationId || "integrations")}.${slug(serviceId || "service")}.${slug(kind || "event")}`;
}

export function legacySourceFor(service: string): { appId: string; name: string } {
  const [integrationId] = service.split("/");
  const appId = slug(integrationId || "integrations");
  return { appId, name: KNOWN_NAMES[appId] ?? appId };
}

/** A friendlier summary than the generic JSON-stringify fallback for the
 *  well-known shapes (Gmail/Telegram) — everything else falls through to
 *  deriveSummary()'s truncated-stringify default. */
export function legacyFriendlySummary(service: string, kind: string, data: Record<string, unknown>): string | undefined {
  if (service === "gsuite/gmail" && kind === "new_email") {
    const from = typeof data.from === "string" ? data.from : "unknown sender";
    const subject = typeof data.subject === "string" && data.subject ? data.subject : "(no subject)";
    return `${subject} — ${from}`;
  }
  if (service === "gsuite/calendar" && kind === "new_event") {
    const title = typeof data.summary === "string" ? data.summary : typeof data.title === "string" ? data.title : "New event";
    return title;
  }
  if (service === "gitlab/webhooks" && (kind === "issue-opened" || kind === "mr-opened")) {
    const iid = typeof data.iid === "number" ? data.iid : "?";
    const title = typeof data.title === "string" && data.title ? data.title : "(no title)";
    // GitLab's own shorthand: `#` for an issue, `!` for a merge request.
    return kind === "issue-opened" ? `issue #${iid} ${title}` : `MR !${iid} ${title}`;
  }
  if (service === "gitlab/webhooks" && kind === "issue-noted") {
    const iid = typeof data.iid === "number" ? data.iid : "?";
    // Deliberately not the note's text: a summary is capped at 140 chars and
    // read in a list, where the useful fact is which issue woke the agent.
    return `comment on issue #${iid}`;
  }
  const message = (data as { message?: { text?: unknown; chat?: { title?: unknown } } }).message;
  if (service.startsWith("telegram") && message) {
    const text = typeof message.text === "string" ? message.text : "(no text)";
    const chatTitle = typeof message.chat?.title === "string" ? message.chat.title : undefined;
    return chatTitle ? `${chatTitle}: ${text}` : text;
  }
  return undefined;
}
