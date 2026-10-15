import { test, expect } from "@playwright/test";
import os from "node:os";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import type { EventRecord } from "@/lib/events/types";
import type { Agent, AgentRunResult, SubAgentEvent } from "@/lib/agent/subagents/types";
import * as eventsApi from "@/lib/events/api";
import * as eventStore from "@/lib/events/store";
import { _resetKernelForTests } from "@/lib/events/kernel";
import { _resetDispatchForTests } from "@/lib/events/dispatch";
import {
  registerGitLabTriageHandler,
  _resetGitLabTriageRegistrationForTests,
  GITLAB_TRIAGE_HANDLER_ID,
  GITLAB_ISSUE_EVENT_PATTERN,
} from "../triage/handler";
import { _setTriageLayerForTests, type TriageLayer } from "../triage/dispatch";

// R7 — one handler, two triggers.
//
// The handler used to subscribe to the EXACT type `gitlab.issue.opened`, and a
// comment on an issue did nothing at all. The skill's resume branch was
// therefore dead code: nothing in BOS could ever re-dispatch an issue that was
// already open. Subscribing to the PREFIX `gitlab.issue.*` is what makes it
// live — and the prefix is also what makes the two assertions below different
// questions rather than one: it must pick up `gitlab.issue.noted` WITHOUT
// picking up `gitlab.mr.opened`, which Q1 keeps out of this handler.
//
// The executor is driven the way the KERNEL drives it — pulled out of the core
// executor registry it registered itself into — rather than by calling an
// exported function that the kernel might not be reaching. The task the run
// receives is the observable that says which of the two shapes was built.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/handler.test.ts

// os.tmpdir(), not a `.tmp` beside this file: `.gitignore`'s temp-root rule is
// `tests/**/.tmp*/`, and this suite lives under `src/`, so a local one would
// show up as untracked noise in every `git status` after a run.
const TMP_ROOT = join(os.tmpdir(), "bos-gitlab-handler");
let counter = 0;

/** An isolated kernel store, so registering here cannot touch the real one. */
function useKernel(label: string) {
  const dir = join(TMP_ROOT, `${label}-${process.pid}-${++counter}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  eventStore.setStoreRoot(dir);
  _resetKernelForTests();
  _resetDispatchForTests();
  _resetGitLabTriageRegistrationForTests();
  return {
    cleanup: async () => {
      await eventStore.shutdownStore();
      _resetKernelForTests();
      _resetDispatchForTests();
      _resetGitLabTriageRegistrationForTests();
      _setTriageLayerForTests(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type CoreExecutor = (r: EventRecord) => Promise<{ result?: unknown } | void>;

/** The executor the kernel would call, from the registry the handler wrote it
 *  into — the same lookup `dispatch.ts` does. */
function registeredExecutor(): CoreExecutor {
  const g = globalThis as unknown as { __bosEventDispatch?: { coreExecutors: Map<string, CoreExecutor> } };
  const fn = g.__bosEventDispatch?.coreExecutors.get(GITLAB_TRIAGE_HANDLER_ID);
  if (!fn) throw new Error("the gitlab triage handler registered no core executor");
  return fn;
}

const AGENT: Agent = {
  id: "gitlab-issue-agent",
  name: "Gitlab Issue Agent",
  description: "triage",
  type: "local",
  systemPrompt: "",
};

function record(type: string, payload: Record<string, unknown>): EventRecord {
  return {
    id: `evt-${++counter}`,
    type,
    payload,
    source: { appId: "gitlab", name: "GitLab" },
    ts: Date.now(),
    sequence: 1,
    summary: "s",
  };
}

const OPENED = record("gitlab.issue.opened", {
  projectId: 42,
  projectPath: "acme/analytical-engine",
  iid: 17,
  title: "Crash when opening the punch-card reader",
  labels: ["Bug"],
  author: { name: "Ada Lovelace", username: "ada" },
  url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17",
  description: "Feed two cards at once.",
});

const NOTED = record("gitlab.issue.noted", {
  projectId: 42,
  projectPath: "acme/analytical-engine",
  iid: 17,
  note: "It is a Model 5 reader.",
  author: { name: "Ada Lovelace", username: "ada" },
  url: "https://gitlab.example.com/acme/analytical-engine/-/issues/17#note_555",
});

/**
 * A triage layer whose run SIGNALS rather than being polled for: the test
 * awaits the promise the stub resolves, so there is no sleep and no race with
 * the executor's deliberately detached dispatch.
 *
 * `seedConversation` is stubbed rather than left out: the resume path (R8)
 * seeds the per-issue ghost conversation BEFORE the run, and a real seed here
 * would write a conversation file outside this test's isolated kernel dir.
 */
function signallingLayer(): { layer: TriageLayer; started: Promise<string>; seeded: string[] } {
  let resolveTask: (task: string) => void = () => {};
  const started = new Promise<string>((resolve) => {
    resolveTask = resolve;
  });
  const seeded: string[] = [];
  const layer: TriageLayer = {
    seedConversation: async (conversationId) => {
      seeded.push(conversationId);
    },
    getAgent: async () => AGENT,
    readState: async () => ({ connected: true, services: { webhooks: { enabled: true, config: {} } }, scopeOverrides: {} }),
    emit: async () => undefined,
    runSubAgent: async (_agent, task, opts) => {
      resolveTask(task);
      const event: SubAgentEvent = { type: "tool_result", name: "mcp_tool_call", result: "{}", ok: true };
      opts?.onEvent?.(event);
      return {
        agent: AGENT.name,
        type: "local",
        task,
        output: "done",
        steps: 1,
        toolCalls: [],
        runId: "run-1",
        endedReason: "completed",
      } as AgentRunResult;
    },
  };
  return { layer, started, seeded };
}

test.describe("gitlab-issue-triage registration (FR-009, R7)", () => {
  test("registers ONE core headless handler for the gitlab.issue.* prefix", async () => {
    const k = useKernel("register");
    try {
      await registerGitLabTriageHandler();

      const reg = eventStore.listHandlers().find((h) => h.handlerId === GITLAB_TRIAGE_HANDLER_ID);
      expect(reg, "the handler registered").toBeTruthy();
      expect(reg!.eventType).toBe(GITLAB_ISSUE_EVENT_PATTERN);
      expect(reg!.eventType).toBe("gitlab.issue.*");
      expect(reg!.mode).toBe("headless");
      expect(reg!.ownerId).toBe("core");
      expect(reg!.declaredBy).toBe("core");
    } finally {
      await k.cleanup();
    }
  });

  test("the prefix picks up BOTH triggers and still leaves merge requests alone (Q1)", async () => {
    const k = useKernel("prefix-match");
    try {
      await registerGitLabTriageHandler();
      const idsFor = (type: string) => eventStore.listHandlersForType(type).map((h) => h.handlerId);

      expect(idsFor("gitlab.issue.opened")).toContain(GITLAB_TRIAGE_HANDLER_ID);
      expect(idsFor("gitlab.issue.noted")).toContain(GITLAB_TRIAGE_HANDLER_ID);
      // A merge request gets no built-in workflow; a `gitlab.*` pattern would
      // have swept it in, which is why the prefix stops at `issue`.
      expect(idsFor("gitlab.mr.opened")).not.toContain(GITLAB_TRIAGE_HANDLER_ID);
    } finally {
      await k.cleanup();
    }
  });

  test("a user's disable survives a re-registration (no `enabled` is passed)", async () => {
    const k = useKernel("enabled-preserved");
    try {
      await registerGitLabTriageHandler();
      await eventsApi.setEnabled(GITLAB_TRIAGE_HANDLER_ID, "core", false);

      // What a restart does.
      _resetGitLabTriageRegistrationForTests();
      await registerGitLabTriageHandler();

      const reg = eventStore.listHandlers().find((h) => h.handlerId === GITLAB_TRIAGE_HANDLER_ID);
      expect(reg!.enabled, "re-registering must not re-enable it").toBe(false);
    } finally {
      await k.cleanup();
    }
  });
});

test.describe("the executor dispatches on the record's type", () => {
  test("gitlab.issue.opened builds the FRESH task", async () => {
    const k = useKernel("exec-opened");
    try {
      await registerGitLabTriageHandler();
      const { layer, started } = signallingLayer();
      _setTriageLayerForTests(layer);

      const ack = await registeredExecutor()(OPENED);
      expect(ack, "the executor prompt-acks rather than awaiting the run").toMatchObject({
        result: { dispatched: true },
      });

      const task = await started;
      expect(task).toContain("A new GitLab issue was opened");
      expect(task).not.toContain("A human commented");
    } finally {
      await k.cleanup();
    }
  });

  test("gitlab.issue.noted builds the RESUME task", async () => {
    const k = useKernel("exec-noted");
    try {
      await registerGitLabTriageHandler();
      const { layer, started, seeded } = signallingLayer();
      _setTriageLayerForTests(layer);

      await registeredExecutor()(NOTED);

      const task = await started;
      expect(task).toContain("A human commented on GitLab issue #17");
      expect(task).toContain("It is a Model 5 reader.");
      expect(task).not.toContain("A new GitLab issue was opened");
      // R8 — the resume runs conversation-bound, so the ghost conversation is
      // seeded on the way through the handler, not only in a dispatcher unit.
      expect(seeded).toEqual(["c-gitlab-issue-42-17"]);
    } finally {
      await k.cleanup();
    }
  });

  test("a gitlab.issue.* type with no task shape is acked and NOT dispatched", async () => {
    const k = useKernel("exec-unknown");
    try {
      await registerGitLabTriageHandler();
      let ran = false;
      const { layer } = signallingLayer();
      _setTriageLayerForTests({
        ...layer,
        runSubAgent: async (...args) => {
          ran = true;
          return layer.runSubAgent(...args);
        },
      });

      const ack = await registeredExecutor()(record("gitlab.issue.closed", { projectId: 42, iid: 17 }));

      // Subscribing to a prefix means future `gitlab.issue.*` types arrive
      // here. Guessing a task shape for one would be worse than ignoring it:
      // running the fresh pipeline on a closed issue would restart finished
      // work and re-comment on it.
      expect(ack).toMatchObject({ result: { dispatched: false } });
      await new Promise((r) => setImmediate(r));
      expect(ran).toBe(false);
    } finally {
      await k.cleanup();
    }
  });
});
