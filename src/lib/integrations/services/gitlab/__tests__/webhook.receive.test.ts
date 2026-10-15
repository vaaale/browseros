import { test, expect } from "@playwright/test";
import type { NextRequest } from "next/server";
import { GitLabWebhookHandler, GITLAB_DESCRIPTION_LIMIT, GITLAB_NOTE_LIMIT } from "../adapters/webhook";
import type { WebhookConfig } from "../../../webhooks/types";
import {
  issuePayload,
  mrPayload,
  notePayload,
  agentNotePayload,
  mrNotePayload,
  issueUpdatePayload,
  pushPayload,
} from "./payloads";

// T009 — `receive` is the projection AND half of the loop prevention.
//
// The `action === "open"` filter is what stops the agent's own RELABELS (which
// GitLab sends back as `issue` hooks with `action:"update"`) from re-triggering
// triage — asserted here, not just documented.
//
// NOTES are the deliberate exception (R7 / FR-022). A comment is how a human
// drives the pipeline from GitLab — answering a `Needs Input` question, giving
// feedback on a `Needs Review` deliverable — so a note on an ISSUE now emits
// `issue-noted` and re-enters the agent. The agent's own comment looks
// identical on the wire (same shape, same fields), which is precisely why the
// receiver cannot tell them apart and loop prevention for notes moved into the
// agent: it recognizes its own GitLab identity and no-ops (FR-020).
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/webhook.receive.test.ts

const CONFIG: WebhookConfig = { enabled: true };
const REQ = { headers: new Headers() } as unknown as NextRequest;

const handler = new GitLabWebhookHandler();

async function receive(payload: unknown) {
  return handler.receive({ req: REQ, body: JSON.stringify(payload), config: CONFIG });
}

test.describe("GitLabWebhookHandler.receive", () => {
  test("a newly opened issue emits exactly one issue-opened event with the full projection", async () => {
    const { events } = await receive(issuePayload());
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.type).toBe("issue-opened");
    expect(ev.service).toBe("gitlab/webhooks");
    expect(typeof ev.timestamp).toBe("number");
    expect(ev.data).toMatchObject({
      projectId: 42,
      projectPath: "acme/analytical-engine",
      iid: 17,
      title: "Crash when opening the punch-card reader",
      labels: ["Bug", "needs-triage"],
      author: { name: "Ada Lovelace", username: "ada" },
      url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17",
      description: "Steps to reproduce: feed two cards at once.",
    });
    // Issue projections carry no branch fields.
    expect(ev.data.sourceBranch).toBeUndefined();
    expect(ev.data.targetBranch).toBeUndefined();
  });

  test("a newly opened merge request emits mr-opened with the branches", async () => {
    const { events } = await receive(mrPayload());
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("mr-opened");
    expect(events[0].data).toMatchObject({
      projectId: 42,
      iid: 5,
      title: "Guard the card reader against double feeds",
      sourceBranch: "fix/double-feed",
      targetBranch: "main",
    });
  });

  test("labels given as plain strings are normalized the same way", async () => {
    const { events } = await receive(issuePayload({ object_attributes: { labels: ["Feature", "ui"] } }));
    expect(events[0].data.labels).toEqual(["Feature", "ui"]);
  });

  test("a missing labels array projects to an empty list, not undefined", async () => {
    const { events } = await receive(issuePayload({ object_attributes: { labels: undefined } }));
    expect(events[0].data.labels).toEqual([]);
  });

  test("an oversized description is truncated so the payload stays bounded", async () => {
    const huge = "x".repeat(GITLAB_DESCRIPTION_LIMIT * 3);
    const { events } = await receive(issuePayload({ object_attributes: { description: huge } }));
    const description = events[0].data.description as string;
    expect(description.length).toBeLessThanOrEqual(GITLAB_DESCRIPTION_LIMIT + 1);
    expect(description.startsWith("x".repeat(64))).toBe(true);
    expect(description.endsWith("…")).toBe(true);
  });

  // ── Comment-driven re-entry (R7 / FR-022) ────────────────────────────────

  test("a comment on an issue emits exactly one issue-noted event with the note projection", async () => {
    const { events } = await receive(notePayload());
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.type).toBe("issue-noted");
    expect(ev.service).toBe("gitlab/webhooks");
    expect(typeof ev.timestamp).toBe("number");
    expect(ev.data).toMatchObject({
      projectId: 42,
      projectPath: "acme/analytical-engine",
      iid: 17,
      note: "It is a Model 5 reader, and it only happens with mixed-thickness cards.",
      author: { name: "Ada Lovelace", username: "ada" },
      url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17#note_555",
    });
  });

  // The field this pins is the one an implementer guesses wrong. GitLab's note
  // hook has NO `noteable_iid`: `object_attributes.noteable_id` is the issue's
  // GLOBAL id (900 here) and the project-scoped number the agent needs for
  // every MCP call (17) is only on the top-level `issue` object. Reading
  // `noteable_id` as the iid would send the agent to a different issue, or to
  // none at all.
  // R8 (T040) — the GATE SIGNAL. Without the issue's current labels on the
  // note event, a consumer cannot tell a comment on a human-waiting gate from
  // a comment on a work stage, and the `object_attributes` a note hook carries
  // describe the COMMENT and hold no labels at all. Same top-level `issue`
  // object as the iid, and wrong in the same way if guessed.
  test("the note projection carries the issue's CURRENT labels (R8 / FR-022)", async () => {
    const { events } = await receive(notePayload());
    expect(events[0].data.issueLabels).toEqual(["Bug", "Spec Drafted"]);
  });

  test("an issue with no labels projects an empty list, not undefined", async () => {
    const { events } = await receive(notePayload({ issue: { labels: [] } }));
    expect(events[0].data.issueLabels).toEqual([]);
    const missing = await receive(notePayload({ issue: { labels: undefined } }));
    expect(missing.events[0].data.issueLabels).toEqual([]);
  });

  test("the iid comes from the top-level issue object, never from noteable_id", async () => {
    const { events } = await receive(notePayload());
    expect(events[0].data.iid).toBe(17);
    expect(events[0].data.iid).not.toBe(900);
  });

  test("a note whose author is the agent still emits — the receiver cannot tell them apart", async () => {
    const { events } = await receive(agentNotePayload());
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("issue-noted");
    // The distinction that stops the loop is made later, by the agent.
    expect(events[0].data.author).toMatchObject({ username: "bos-bot" });
  });

  test("a comment on a merge request emits nothing — re-entry is issues only", async () => {
    expect((await receive(mrNotePayload())).events).toEqual([]);
  });

  test("a note on any other noteable type emits nothing", async () => {
    for (const noteable_type of ["Snippet", "Commit", "", undefined]) {
      expect((await receive(notePayload({ object_attributes: { noteable_type } }))).events).toEqual([]);
    }
  });

  test("an oversized note is truncated so the payload stays bounded", async () => {
    const huge = "y".repeat(GITLAB_NOTE_LIMIT * 3);
    const { events } = await receive(notePayload({ object_attributes: { note: huge } }));
    const note = events[0].data.note as string;
    expect(note.length).toBeLessThanOrEqual(GITLAB_NOTE_LIMIT + 1);
    expect(note.endsWith("…")).toBe(true);
  });

  test("a sparse note payload still projects defensively", async () => {
    const { events } = await receive({
      object_kind: "note",
      project: { id: 7 },
      object_attributes: { noteable_type: "Issue", note: "hi" },
      issue: { iid: 3 },
    });
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({
      projectId: 7,
      iid: 3,
      note: "hi",
      url: "",
      author: { name: "", username: "" },
    });
  });

  // ── Loop prevention (FR-020, ADR-9) ──────────────────────────────────────

  test("the agent's own relabel (issue action=update) emits nothing", async () => {
    expect((await receive(issueUpdatePayload())).events).toEqual([]);
  });

  test("issue close/reopen are accepted but are not new-item triggers", async () => {
    for (const action of ["close", "reopen"]) {
      expect((await receive(issuePayload({ object_attributes: { action } }))).events).toEqual([]);
    }
  });

  test("a merge request that is not action=open emits nothing", async () => {
    expect((await receive(mrPayload({ object_attributes: { action: "merge" } }))).events).toEqual([]);
  });

  test("an unrelated object_kind (push) emits nothing", async () => {
    expect((await receive(pushPayload())).events).toEqual([]);
  });

  test("malformed JSON emits nothing rather than throwing a 500", async () => {
    const result = await handler.receive({ req: REQ, body: "{not json", config: CONFIG });
    expect(result.events).toEqual([]);
  });

  test("a JSON body that is not an object emits nothing", async () => {
    expect((await receive("just a string")).events).toEqual([]);
    expect((await receive(null)).events).toEqual([]);
  });

  test("a self-hosted payload missing optional fields still projects defensively", async () => {
    const { events } = await receive({
      object_kind: "issue",
      project: { id: 7 },
      object_attributes: { iid: 3, action: "open", title: "Sparse" },
    });
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({
      projectId: 7,
      iid: 3,
      title: "Sparse",
      labels: [],
      description: "",
      url: "",
      author: { name: "", username: "" },
    });
  });
});
