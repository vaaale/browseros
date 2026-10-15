// Recorded-shape GitLab webhook bodies, trimmed to the fields the receiver
// reads (plus a couple it must ignore). Field names and nesting mirror
// GitLab's documented webhook payloads — see
// https://docs.gitlab.com/ee/user/project/integrations/webhook_events.html.

export function issuePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { object_attributes: attrs, ...top } = over;
  return {
    object_kind: "issue",
    event_type: "issue",
    user: { name: "Ada Lovelace", username: "ada", id: 7 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 900,
      iid: 17,
      title: "Crash when opening the punch-card reader",
      description: "Steps to reproduce: feed two cards at once.",
      state: "opened",
      action: "open",
      url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17",
      labels: [{ id: 1, title: "Bug" }, { id: 2, title: "needs-triage" }],
      ...(attrs as Record<string, unknown> | undefined),
    },
    ...top,
  };
}

export function mrPayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { object_attributes: attrs, ...top } = over;
  return {
    object_kind: "merge_request",
    event_type: "merge_request",
    user: { name: "Grace Hopper", username: "grace", id: 9 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 1200,
      iid: 5,
      title: "Guard the card reader against double feeds",
      description: "Closes #17.",
      state: "opened",
      action: "open",
      url: "https://gitlab.example.com/acme/analytical-engine/-/merge_requests/5",
      source_branch: "fix/double-feed",
      target_branch: "main",
      labels: [{ id: 1, title: "Bug" }],
      ...(attrs as Record<string, unknown> | undefined),
    },
    ...top,
  };
}

/**
 * A comment on an issue, as GitLab sends it (`object_kind: "note"`). Drives
 * the R7 re-entry path.
 *
 * The field layout is the part worth pinning, because the obvious guess is
 * wrong. Verified against GitLab's own hook builder
 * (`lib/gitlab/hook_data/note_builder.rb`, `SAFE_HOOK_ATTRIBUTES`) and the
 * "Comment on an issue" example in the webhook-events docs:
 *
 *   - `object_attributes` describes the COMMENT — `note`, `noteable_type`,
 *     `noteable_id` (the issue's global/database id), `url`.
 *   - There is **no `noteable_iid`**. The project-scoped issue number the
 *     agent needs for every MCP call lives on the TOP-LEVEL `issue` object.
 *   - The comment's author is the TOP-LEVEL `user`, not `issue.author`.
 */
export function notePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { object_attributes: attrs, issue, ...top } = over;
  return {
    object_kind: "note",
    event_type: "note",
    user: { name: "Ada Lovelace", username: "ada", id: 7 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 555,
      note: "It is a Model 5 reader, and it only happens with mixed-thickness cards.",
      noteable_type: "Issue",
      noteable_id: 900,
      action: "create",
      url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17#note_555",
      ...(attrs as Record<string, unknown> | undefined),
    },
    issue: {
      id: 900,
      iid: 17,
      title: "Crash when opening the punch-card reader",
      // R8: the issue's CURRENT labels ride on the top-level `issue` too —
      // `object_attributes` describes the comment and carries none.
      labels: [
        { id: 1, title: "Bug" },
        { id: 2, title: "Spec Drafted" },
      ],
      ...(issue as Record<string, unknown> | undefined),
    },
    ...top,
  };
}

/** The agent's own comment, echoed back by GitLab. Structurally identical to a
 *  human's — which is exactly why loop prevention for notes cannot be
 *  structural and lives in the agent instead (R7 / FR-020). */
export function agentNotePayload(): Record<string, unknown> {
  return notePayload({
    user: { name: "BOS", username: "bos-bot", id: 11 },
    object_attributes: { note: "**Needs Review.** I produced: a proposed fix." },
  });
}

/** A comment on a MERGE REQUEST. Same `object_kind`, different
 *  `noteable_type` — and MRs get no built-in workflow (Q1), so this one must
 *  not re-enter anything. */
export function mrNotePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { object_attributes: attrs, ...top } = over;
  return {
    object_kind: "note",
    event_type: "note",
    user: { name: "Grace Hopper", username: "grace", id: 9 },
    project: { id: 42, name: "analytical-engine", path_with_namespace: "acme/analytical-engine" },
    object_attributes: {
      id: 556,
      note: "Looks good to me.",
      noteable_type: "MergeRequest",
      noteable_id: 1200,
      action: "create",
      url: "https://gitlab.example.com/acme/analytical-engine/-/merge_requests/5#note_556",
      ...(attrs as Record<string, unknown> | undefined),
    },
    merge_request: { id: 1200, iid: 5, title: "Guard the card reader against double feeds" },
    ...top,
  };
}

/** The agent's own relabel, echoed back by GitLab as an `issue` `update` hook. */
export function issueUpdatePayload(): Record<string, unknown> {
  return issuePayload({ object_attributes: { action: "update" } });
}

export function pushPayload(): Record<string, unknown> {
  return {
    object_kind: "push",
    event_name: "push",
    ref: "refs/heads/main",
    project: { id: 42, path_with_namespace: "acme/analytical-engine" },
  };
}
