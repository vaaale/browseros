import { test, expect } from "@playwright/test";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { deriveLegacyType, legacySourceFor, legacyFriendlySummary } from "@/lib/events/legacy-mapping";
import { isValidEventType, isValidRegistrationType, typeMatches } from "@/lib/events/types";
import { hashPayload, markDelivery, _resetDeliveryRing } from "../../../webhooks/verify";

// T029 — the cross-cutting edges the GitLab integration leans on that live
// OUTSIDE its own module: the event-type mapping (ADR-2), the framework's
// dedup ring (FR-008), and the `authless` connected-by-default coercion
// (ADR-1). Each is a place where a regression would look like a GitLab bug
// but is actually a platform one.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/platform.test.ts

test.describe("gitlab event-type mapping (ADR-2)", () => {
  test("the three IntegrationEvent kinds map to the documented kernel types", () => {
    expect(deriveLegacyType("gitlab/webhooks", "issue-opened")).toBe("gitlab.issue.opened");
    expect(deriveLegacyType("gitlab/webhooks", "mr-opened")).toBe("gitlab.mr.opened");
    expect(deriveLegacyType("gitlab/webhooks", "issue-noted")).toBe("gitlab.issue.noted");
  });

  test("every mapped type is a valid kernel event type", () => {
    expect(isValidEventType("gitlab.issue.opened")).toBe(true);
    expect(isValidEventType("gitlab.mr.opened")).toBe(true);
    expect(isValidEventType("gitlab.issue.noted")).toBe(true);
    expect(isValidEventType("com.bos.gitlab.triage.failed")).toBe(true);
  });

  // R7's one-handler-two-triggers move. The prefix has to be a legal
  // REGISTRATION type (it is not a legal EVENT type — nothing emits `.*`), and
  // it has to match both triggers while still leaving merge requests alone,
  // which is the constraint Q1 put on this handler in the first place.
  test("the `gitlab.issue.*` registration pattern covers both triggers and no more", () => {
    expect(isValidRegistrationType("gitlab.issue.*")).toBe(true);
    expect(isValidEventType("gitlab.issue.*")).toBe(false);
    expect(typeMatches("gitlab.issue.*", "gitlab.issue.opened")).toBe(true);
    expect(typeMatches("gitlab.issue.*", "gitlab.issue.noted")).toBe(true);
    expect(typeMatches("gitlab.issue.*", "gitlab.mr.opened")).toBe(false);
  });

  test("the source carries the display name, not the slug", () => {
    expect(legacySourceFor("gitlab/webhooks")).toEqual({ appId: "gitlab", name: "GitLab" });
  });

  test("the summary reads like a GitLab reference", () => {
    const issue = { iid: 17, title: "Crash on double feed" };
    expect(legacyFriendlySummary("gitlab/webhooks", "issue-opened", issue)).toBe("issue #17 Crash on double feed");
    const mr = { iid: 5, title: "Guard the reader" };
    expect(legacyFriendlySummary("gitlab/webhooks", "mr-opened", mr)).toBe("MR !5 Guard the reader");
  });

  test("a note summarises as the comment it is, and names the issue it re-enters", () => {
    // The note text itself is deliberately NOT in the summary: summaries are
    // capped at 140 chars and shown in a list, and the useful key here is which
    // issue woke the agent up.
    expect(legacyFriendlySummary("gitlab/webhooks", "issue-noted", { iid: 17, note: "any answer" })).toBe(
      "comment on issue #17",
    );
    expect(legacyFriendlySummary("gitlab/webhooks", "issue-noted", {})).toBe("comment on issue #?");
  });

  test("an unmapped gitlab kind still derives a systematic type", () => {
    expect(deriveLegacyType("gitlab/webhooks", "pipeline-failed")).toBe("com.bos.gitlab.webhooks.pipeline-failed");
  });
});

test.describe("retried delivery is acknowledged but not re-emitted (FR-008)", () => {
  test("a byte-identical redelivery hits the ring", () => {
    _resetDeliveryRing();
    const body = JSON.stringify({ object_kind: "issue", object_attributes: { iid: 17, action: "open" } });
    const digest = hashPayload("gitlab", "webhooks", "", body);
    expect(markDelivery(digest)).toBe(false); // first delivery → process
    expect(markDelivery(digest)).toBe(true); // GitLab's retry → ack, emit nothing
    _resetDeliveryRing();
  });

  test("a different issue in the same project is a different delivery", () => {
    _resetDeliveryRing();
    const one = hashPayload("gitlab", "webhooks", "", JSON.stringify({ iid: 17 }));
    const two = hashPayload("gitlab", "webhooks", "", JSON.stringify({ iid: 18 }));
    expect(markDelivery(one)).toBe(false);
    expect(markDelivery(two)).toBe(false);
    _resetDeliveryRing();
  });
});

test.describe("authless integrations are connected by default (ADR-1)", () => {
  // `readState` resolves its file through `dataDir()` on every call, so pointing
  // BOS_DATA_DIR at an empty temp directory gives a deployment with no state at
  // all — which is exactly the case the coercion has to get right (a user who
  // has never touched the GitLab panel must still be able to enable the
  // webhook, and the receiver's `!state.connected` gate must not 404).
  let previous: string | undefined;
  let tmp: string;

  test.beforeAll(async () => {
    previous = process.env.BOS_DATA_DIR;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bos-gitlab-authless-"));
    process.env.BOS_DATA_DIR = tmp;
  });

  test.afterAll(async () => {
    if (previous === undefined) delete process.env.BOS_DATA_DIR;
    else process.env.BOS_DATA_DIR = previous;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test("a never-connected gitlab reads back as connected", async () => {
    await import("@/lib/integrations"); // register the manifests
    const { readState } = await import("../../../state/store");
    expect((await readState("gitlab")).connected).toBe(true);
  });

  test("an OAuth integration is unaffected — it stays disconnected until it connects", async () => {
    await import("@/lib/integrations");
    const { readState } = await import("../../../state/store");
    expect((await readState("gsuite")).connected).toBe(false);
    expect((await readState("telegram")).connected).toBe(false);
  });

  test("an unknown integration id does not get coerced", async () => {
    const { readState } = await import("../../../state/store");
    expect((await readState("not-an-integration")).connected).toBe(false);
  });
});
