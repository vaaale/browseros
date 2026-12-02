// The SERVER decides which feature branch a spec operation runs on — from the
// conversation — never the request (005 FR-012, 038 FR-014; 003-feature-branch-
// coupling FR-026/FR-029).
//
// REPRODUCTION (read on `claude`, 2026-11-29). Every one of these accepted a
// branch named by whoever sent the request, unvalidated:
//
//   src/lib/specs/feature-context.ts   scopeFromHeaders:      headers.get("x-bos-feature-branch")
//                                      scopeFromSearchParams: params.get("branch")
//   src/app/api/specs/route.ts         PUT/PATCH: body.branch   DELETE: ?branch=
//                                      GET: ?liveBranch=        POST: body.branch (project ops, set-method)
//   src/app/api/marketplace/route.ts   adopt-spec: body.branch
//
// So a request naming ANY branch wrote, read and deleted on it — including one
// that is not the conversation's, and one no conversation has. Nothing in the
// client sends the header or the query parameter; Build Studio sends
// `branch` in the body only because it had no other way to say "my chat's
// branch". The server can read that itself: Build Studio now sends its
// conversation id, as the VFS routes' `x-bos-conversation` header and
// `POST /api/apps` (FR-026) already do.
//
// Driven through the route handlers, against a fake Supervisor that gives each
// branch its own mount — so "which branch did it land on" is a directory.
//
//   npm run test:unit -- tests/specs/server-resolves-feature-branch.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { encodeBranchDir } from "../../src/lib/specs/feature-id";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import { stubConversationBranch } from "./_conversation-branch";
import * as vfs from "../../src/os/vfs";
import { remountSpecStores } from "../../src/lib/specs/spec-mount";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { registerClone } from "../fixtures/registered-marketplace";

/** The conversation's branch — the one every operation must land on. */
const OURS = "bos/testfixture-srv-conv";
/** A branch the REQUEST names, which nothing may land on. */
const NAMED = "bos/testfixture-srv-named";
const CONV = "conv-server-resolves-branch";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A spec-store repo with `alpha/only.md` committed, saying `label`. */
function storeRepo(dir: string, label: string): string {
  mkdirSync(join(dir, "alpha"), { recursive: true });
  git(dir, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(dir, "alpha", "only.md"), `${label}\n`);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "--quiet", "-m", "seed"]);
  return dir;
}

/** CONV is on OURS; every other conversation has no branch. */
function stubConversation(branch = OURS): () => void {
  const conv = stubConversationBranch(CONV);
  conv.set(branch);
  return conv.restore;
}

/** A fake Supervisor that mounts each fixture branch's user-specs at its own
 *  directory. Returns the two mounts and a restore. */
function stubSupervisor(root: string): { mountOf: (branch: string) => string; restore: () => void } {
  const worktreeOf = (branch: string) => join(root, "previews", encodeBranchDir(branch));
  const mountOf = (branch: string) => join(worktreeOf(branch), "specs", "user-specs");
  for (const b of [OURS, NAMED]) storeRepo(mountOf(b), `on ${b}`);
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  __resetBeginMemoForTest();
  const realFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/__supervisor/begin")) {
      const { branch } = JSON.parse(String(init?.body ?? "{}")) as { branch?: string };
      if (branch !== OURS && branch !== NAMED) {
        return new Response(JSON.stringify({ ok: false, error: `no fixture for ${branch}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, branch, worktree: worktreeOf(branch), dataDir: `${worktreeOf(branch)}-data` }), { status: 200 });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return {
    mountOf,
    restore: () => {
      delete process.env.BOS_SUPERVISOR_URL;
      global.fetch = realFetch;
      __resetBeginMemoForTest();
    },
  };
}

async function world(label: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- a test fixture, not a hook
  const env = useTestDataDir(`srv-branch-${label}`);
  await ensureStores();
  // Base's copy of the file each branch also has, saying which copy it is.
  const base = join(env.dir, "specs", "user-specs");
  mkdirSync(join(base, "alpha"), { recursive: true });
  writeFileSync(join(base, "alpha", "only.md"), "on base\n");
  // A Project, so the seed's one-time "wrap loose content into a default
  // Project" migration (033) leaves it where it is.
  writeFileSync(join(base, "alpha", "project.json"), '{ "label": "Alpha" }\n');
  git(base, ["add", "-A"]);
  git(base, ["commit", "--quiet", "-m", "fixture"]);
  const restoreConv = stubConversation();
  const sup = stubSupervisor(env.dir);
  return {
    ...env,
    base,
    mountOf: sup.mountOf,
    cleanup: async () => {
      sup.restore();
      restoreConv();
      await env.cleanup();
    },
  };
}

const json = (body: unknown) => JSON.stringify(body);
const specsReq = (method: string, query = "", body?: unknown) =>
  new NextRequest(`http://local/api/specs${query}`, { method, ...(body !== undefined ? { body: json(body) } : {}) });

test.describe("/api/specs", () => {
  test("PUT writes on the conversation's branch — a branch named in the body is ignored", async () => {
    const w = await world("put");
    try {
      const { PUT } = await import("../../src/app/api/specs/route");
      const res = await PUT(specsReq("PUT", "", { path: "user-specs/alpha/a.md", content: "x\n", conversationId: CONV, branch: NAMED }));
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      expect(readFileSync(join(w.mountOf(OURS), "alpha", "a.md"), "utf8")).toBe("x\n");
      expect(existsSync(join(w.mountOf(NAMED), "alpha", "a.md")), "nothing lands on the branch the request named").toBe(false);
    } finally {
      await w.cleanup();
    }
  });

  test("PUT, DELETE and PATCH that name a branch but no conversation are refused, and touch nothing", async () => {
    const w = await world("no-conv");
    try {
      const { PUT, DELETE, PATCH } = await import("../../src/app/api/specs/route");
      const named = w.mountOf(NAMED);
      for (const [what, call] of [
        ["PUT", () => PUT(specsReq("PUT", "", { path: "user-specs/alpha/a.md", content: "x\n", branch: NAMED }))],
        ["DELETE", () => DELETE(specsReq("DELETE", `?path=${encodeURIComponent("user-specs/alpha/only.md")}&branch=${encodeURIComponent(NAMED)}`))],
        ["PATCH", () => PATCH(specsReq("PATCH", "", { path: "user-specs/alpha/only.md", to: "user-specs/alpha/moved.md", branch: NAMED }))],
      ] as const) {
        const res = await call();
        expect(res.status, what).toBe(400);
        expect((await res.json()).code, what).toBe("branch_required");
      }
      expect(existsSync(join(named, "alpha", "a.md"))).toBe(false);
      expect(readFileSync(join(named, "alpha", "only.md"), "utf8")).toBe(`on ${NAMED}\n`);
      expect(existsSync(join(named, "alpha", "moved.md"))).toBe(false);
    } finally {
      await w.cleanup();
    }
  });

  test("POST's project ops take the branch from the conversation, not the body", async () => {
    const w = await world("post");
    try {
      const { POST } = await import("../../src/app/api/specs/route");
      const refused = await POST(specsReq("POST", "", { op: "create-project", store: "user-specs", name: "Beta", branch: NAMED }));
      expect(refused.status).toBe(400);
      expect(existsSync(join(w.mountOf(NAMED), "beta"))).toBe(false);

      const ok = await POST(specsReq("POST", "", { op: "create-project", store: "user-specs", name: "Beta", conversationId: CONV, branch: NAMED }));
      expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
      expect(existsSync(join(w.mountOf(OURS), "beta", "project.json"))).toBe(true);
      expect(existsSync(join(w.mountOf(NAMED), "beta"))).toBe(false);
    } finally {
      await w.cleanup();
    }
  });

  test("history restore writes on the conversation's branch, never on a branch named in the body", async () => {
    const w = await world("history");
    try {
      const { POST } = await import("../../src/app/api/specs/history/route");
      const ref = git(w.base, ["rev-parse", "HEAD"]);
      const restore = (body: Record<string, unknown>) =>
        POST(new NextRequest("http://local/api/specs/history", { method: "POST", body: json({ path: "user-specs/alpha/only.md", ref, ...body }) }));
      const named = await restore({ branch: NAMED });
      expect(named.status).toBe(400);
      expect(readFileSync(join(w.mountOf(NAMED), "alpha", "only.md"), "utf8")).toBe(`on ${NAMED}\n`);

      const conv = await restore({ conversationId: CONV, branch: NAMED });
      expect(conv.status, JSON.stringify(await conv.clone().json())).toBe(200);
      // (Compared trimmed: `git show` output reaches the restore trimmed — a
      // separate matter from which branch it lands on.)
      expect(readFileSync(join(w.mountOf(OURS), "alpha", "only.md"), "utf8").trimEnd(), "base's version, restored on OUR branch").toBe("on base");
      expect(readFileSync(join(w.mountOf(NAMED), "alpha", "only.md"), "utf8")).toBe(`on ${NAMED}\n`);
    } finally {
      await w.cleanup();
    }
  });

  test("run-tests runs on the conversation's branch, never on a branch named in the body", async () => {
    const w = await world("run-tests");
    try {
      const { POST } = await import("../../src/app/api/specs/run-tests/route");
      const run = (body: Record<string, unknown>) =>
        POST(new NextRequest("http://local/api/specs/run-tests", { method: "POST", body: json({ featurePath: "user-specs/alpha", ...body }) }));
      const named = await run({ branch: NAMED });
      expect(named.status).toBe(400);
      expect((await named.json()).error).toMatch(/needs an active feature branch/);
      // With the conversation, the run is about ITS branch (whose preview this
      // fake Supervisor does not run — so it stops there, naming it).
      const conv = await run({ conversationId: CONV, branch: NAMED });
      const err = String((await conv.json()).error);
      expect(err).toContain(OURS);
      expect(err).not.toContain(NAMED);
    } finally {
      await w.cleanup();
    }
  });

  test("GET reads the live copy of the conversation's branch; ?liveBranch= names nothing", async () => {
    const w = await world("get");
    try {
      const { GET } = await import("../../src/app/api/specs/route");
      const path = encodeURIComponent("user-specs/alpha/only.md");
      const viaConv = await GET(specsReq("GET", `?path=${path}&conversationId=${CONV}`));
      expect((await viaConv.json()).content).toBe(`on ${OURS}\n`);
      const viaNamed = await GET(specsReq("GET", `?path=${path}&liveBranch=${encodeURIComponent(NAMED)}`));
      expect((await viaNamed.json()).content).toBe("on base\n");
    } finally {
      await w.cleanup();
    }
  });
});

test.describe("/api/fs", () => {
  /** The production mounts, on THIS test's spec root (see
   *  tests/assistant/file-tools/_contract.ts for why the first call comes first). */
  async function mountStores(): Promise<void> {
    await vfs.list("/");
    await remountSpecStores();
  }

  test("the x-bos-feature-branch header is not a branch: a write naming one with no conversation is refused", async () => {
    const w = await world("fs-header");
    try {
      await mountStores();
      const { POST } = await import("../../src/app/api/fs/route");
      const write = (headers: Record<string, string>) =>
        POST(new NextRequest("http://local/api/fs", { method: "POST", headers, body: json({ op: "write", path: "/Specs/user-specs/alpha/h.md", content: "h\n" }) }));

      const refused = await write({ "x-bos-feature-branch": NAMED });
      expect(refused.status).toBe(400);
      expect(existsSync(join(w.mountOf(NAMED), "alpha", "h.md"))).toBe(false);

      const ok = await write({ "x-bos-conversation": CONV, "x-bos-feature-branch": NAMED });
      expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
      expect(readFileSync(join(w.mountOf(OURS), "alpha", "h.md"), "utf8")).toBe("h\n");
      expect(existsSync(join(w.mountOf(NAMED), "alpha", "h.md"))).toBe(false);
    } finally {
      await w.cleanup();
    }
  });

  test("the ?branch= query parameter is not a branch: /api/fs/raw reads base, ?conversationId= reads the conversation's", async () => {
    const w = await world("fs-raw");
    try {
      await mountStores();
      const { GET } = await import("../../src/app/api/fs/raw/route");
      const path = encodeURIComponent("/Specs/user-specs/alpha/only.md");
      const named = await GET(new NextRequest(`http://local/api/fs/raw?path=${path}&branch=${encodeURIComponent(NAMED)}`));
      expect(await named.text()).toBe("on base\n");
      const conv = await GET(new NextRequest(`http://local/api/fs/raw?path=${path}&conversationId=${CONV}`));
      expect(await conv.text()).toBe(`on ${OURS}\n`);
    } finally {
      await w.cleanup();
    }
  });
});

test.describe("/api/marketplace adopt-spec", () => {
  // No Supervisor here: adopting is an item write, which the fake above does
  // not model — and the question is only WHICH branch the server takes.
  const ADOPT = "bos/testfixture-srv-adopt";
  const MARKETPLACE = "testfixture-srv-market";

  function layOut(dataDir: string): void {
    const root = join(dataDir, "marketplace", MARKETPLACE);
    mkdirSync(join(root, "items", "blocks", "spec"), { recursive: true });
    writeFileSync(join(root, "items", "blocks", "spec", "spec.md"), "# Blocks\n");
    writeFileSync(
      join(root, "marketplace.json"),
      json({ id: MARKETPLACE, name: "Fixture", version: "0.1.0", items: [{ id: "blocks", name: "Blocks", spec: { path: "items/blocks/spec", version: "0.0.0" } }] }),
    );
    // Registered, as every marketplace an op names must be (config/marketplaces.json).
    registerClone(dataDir, MARKETPLACE);
  }

  test("a branch named in the body is not the branch; the conversation's is", async () => {
    const env = useTestDataDir("srv-branch-adopt");
    const restoreConv = stubConversation(ADOPT);
    try {
      makeMarketplace(env.dir, "own");
      await setBranchScope(ADOPT, { kind: "marketplace-item", marketplaceId: "own" });
      layOut(env.dir);
      const { POST } = await import("../../src/app/api/marketplace/route");
      const adopt = (extra: Record<string, unknown>) =>
        POST(new NextRequest("http://local/api/marketplace", { method: "POST", body: json({ op: "adopt-spec", id: MARKETPLACE, itemId: "blocks", ...extra }) }));

      const refused = await adopt({ branch: ADOPT });
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toMatch(/feature branch/i);
      expect(existsSync(join(env.dir, "user-marketplaces", "own", "items", "blocks"))).toBe(false);

      const ok = await adopt({ conversationId: CONV });
      expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
      expect((await ok.json()).adopted.id).toBe("blocks");
    } finally {
      restoreConv();
      await env.cleanup();
    }
  });
});
