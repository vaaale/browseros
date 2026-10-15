import { test, expect } from "@playwright/test";
import Module from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 032-self-heal-pin (GitLab issue #52) — reproduction and contract.
//
//   Bug: the self-heal card's "Pin & open preview" button did
//        `launch("settings", { tab: "self-modification", branch })` — it opened
//        the Settings app instead of doing the Supervisor work its label
//        promises, leaving the user to hunt for the version controls.
//
//   Contract (spec FR-001..FR-004): the click issues an idempotent `activate`
//   for the case's branch through the shared `supervisorPost` client; only when
//   that reports the preview `ready` does it `pin` the preview and reload the
//   window; a busy flag is raised for the duration and cleared either way.
//
//   Run: npm run test:unit -- tests/self-heal/preview-pin.test.ts
//
// Loading the component under test needs one accommodation. The unit runner
// resolves `react` under `--conditions=react-server` (see
// playwright.unit.config.ts), and that build of React has no `createContext` —
// so any module that eagerly touches it explodes at import time. `lucide-react`
// does exactly that from its top level, so it is stubbed for the single
// `require` below and the loader is restored immediately afterwards (this
// worker is reused by other test files). Nothing else about the module is
// faked: the handler, `supervisorPost` and `fetch` are all the real ones.

const SUT_PATH = "../../src/apps/build-studio/selfheal/PreviewStatus";

const lucideStub = new Proxy(
  {},
  { get: () => () => null },
) as Record<string, unknown>;

type Loader = { _load: (request: string, ...rest: unknown[]) => unknown };

// Playwright's TS transform compiles this suite to CJS and hooks module
// compilation, so a `createRequire` require goes through it exactly like the
// static imports above — and, unlike a static import, it happens after the
// loader patch below is in place.
const localRequire = Module.createRequire(__filename);

function requireWithLucideStubbed(): typeof import("../../src/apps/build-studio/selfheal/PreviewStatus") {
  const loader = Module as unknown as Loader;
  const real = loader._load;
  loader._load = function (request: string, ...rest: unknown[]) {
    if (request === "lucide-react") return lucideStub;
    return real.apply(this, [request, ...rest]);
  };
  try {
    return localRequire(SUT_PATH) as typeof import("../../src/apps/build-studio/selfheal/PreviewStatus");
  } finally {
    loader._load = real;
  }
}

const { pinAndOpenPreview } = requireWithLucideStubbed();

const BRANCH = "bos/testfixture-self-heal-pin";

interface Call {
  path: string;
  body: Record<string, unknown>;
}

/** Stub `fetch` rather than `supervisorPost` itself: the test then proves the
 *  handler goes through the one shared Supervisor control surface (FR-006)
 *  and hits the documented endpoints, not merely that it called a function. */
function stubSupervisor(responses: Record<string, unknown>): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).replace("/__supervisor/", "");
    calls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
    const reply = responses[path];
    if (reply === undefined) throw new Error(`unexpected Supervisor call: ${path}`);
    return new Response(JSON.stringify(reply), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

function spies() {
  const opening: boolean[] = [];
  let reloads = 0;
  return {
    opening,
    setOpening: (v: boolean) => void opening.push(v),
    reload: () => void (reloads += 1),
    get reloads() {
      return reloads;
    },
  };
}

test("a ready preview is pinned and the window reloads — no Settings navigation", async () => {
  const { calls, restore } = stubSupervisor({
    activate: { ok: true, branch: BRANCH, state: "ready" },
    pin: { ok: true },
  });
  const s = spies();
  try {
    await pinAndOpenPreview({ branch: BRANCH, setOpening: s.setOpening, reload: s.reload });
  } finally {
    restore();
  }

  expect(calls.map((c) => c.path)).toEqual(["activate", "pin"]);
  expect(calls[0].body).toEqual({ branch: BRANCH });
  expect(calls[1].body).toEqual({ version: "preview", branch: BRANCH });
  expect(s.reloads).toBe(1);
  expect(s.opening).toEqual([true, false]);
});

test("a preview that is still building is not pinned and the window is not reloaded", async () => {
  const { calls, restore } = stubSupervisor({ activate: { ok: true, branch: BRANCH, state: "building" } });
  const s = spies();
  try {
    await pinAndOpenPreview({ branch: BRANCH, setOpening: s.setOpening, reload: s.reload });
  } finally {
    restore();
  }

  expect(calls.map((c) => c.path)).toEqual(["activate"]);
  expect(s.reloads).toBe(0);
  expect(s.opening).toEqual([true, false]);
});

test("a failed activate neither pins nor reloads, and the button is left retryable", async () => {
  const { calls, restore } = stubSupervisor({ activate: { ok: false, error: "no such branch" } });
  const s = spies();
  try {
    await pinAndOpenPreview({ branch: BRANCH, setOpening: s.setOpening, reload: s.reload });
  } finally {
    restore();
  }

  expect(calls.map((c) => c.path)).toEqual(["activate"]);
  expect(s.reloads).toBe(0);
  expect(s.opening).toEqual([true, false]);
});

test("a failed pin does not reload, and the button is left retryable", async () => {
  const { calls, restore } = stubSupervisor({
    activate: { ok: true, branch: BRANCH, state: "ready" },
    pin: { ok: false, error: "preview is not ready" },
  });
  const s = spies();
  try {
    await pinAndOpenPreview({ branch: BRANCH, setOpening: s.setOpening, reload: s.reload });
  } finally {
    restore();
  }

  expect(calls.map((c) => c.path)).toEqual(["activate", "pin"]);
  expect(s.reloads).toBe(0);
  expect(s.opening).toEqual([true, false]);
});

test("a case with no active feature branch makes no Supervisor call at all", async () => {
  const { calls, restore } = stubSupervisor({});
  const s = spies();
  try {
    await pinAndOpenPreview({ branch: undefined, setOpening: s.setOpening, reload: s.reload });
  } finally {
    restore();
  }

  expect(calls).toEqual([]);
  expect(s.opening).toEqual([]);
  expect(s.reloads).toBe(0);
});

test("the card no longer navigates to the Settings app, and keeps the FR-024 footnote", () => {
  const source = readFileSync(join(__dirname, "..", "..", "src/apps/build-studio/selfheal/PreviewStatus.tsx"), "utf8");
  // SC-003: the old failure mode (Settings → "Repositories") must not be
  // reachable from this card any more.
  expect(source).not.toContain("launch(");
  // FR-005: promotion stays in the Topbar; this card only ever says so, and
  // never grows a Promote/Discard control of its own.
  expect(source).toContain("Promote and Discard live in the Topbar");
  expect(source).not.toContain('supervisorPost("promote');
  expect(source).not.toContain('supervisorPost("discard');
});
