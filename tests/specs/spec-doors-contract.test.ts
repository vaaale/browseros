// ONE contract, TWO doors: a spec store is reached through Build Studio's spec
// API (`/api/specs` → src/lib/dev/spec-fs.ts) and through the VFS (`/api/fs` on
// `/Specs/<store>` → src/os/fs/spec-fs.ts). AGENTS.md §1.3 (L): the two are
// implementations of the same branch-coupled routing and `writable` gate, and a
// divergence between them is a security hole. This file runs the SAME cases
// through both doors and asserts the SAME outcome — the test that would have
// caught every divergence below.
//
// REPRODUCTION (read on `claude`, 2026-11-29) — the gate matched; the routing
// around it did not:
//
//  1. No Supervisor (standalone dev). dev/spec-fs.ts's resolveInStore skipped
//     branch routing entirely ("content lives in the base checkout, same as
//     always") and commitOnSave'd onto the store's DEFAULT branch; os/fs/
//     spec-fs.ts wrote into a worktree on the FEATURE branch. One "branch
//     required" write, two different branches — and each door's reads missed
//     the other's writes.
//  2. Under the Supervisor, a read on a branch whose mount was missing, or
//     whose `begin` failed, threw in Build Studio but SILENTLY read base in
//     /Specs (readRoot's `.catch(... return "")` → base): 038 FR-015 says reads
//     go through the same branch as writes.
//  3. "Writes must target a file inside a Project" existed only in
//     dev/spec-fs.ts, and only refused an EMPTY path: `user-specs/notes.md`
//     passed both doors, and `user-specs/.git/hooks/pre-commit` passed Build
//     Studio's — a hook, in the base checkout, run by the commit that followed.
//  4. Neither door checked the branch's shape: any non-empty string passed.
//
// Now both call src/lib/specs/branch-route.ts, where routing, the gate and the
// Project rule are stated once.
//
//   npm run test:unit -- tests/specs/spec-doors-contract.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { join } from "path";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import * as vfs from "../../src/os/vfs";
import { remountSpecStores } from "../../src/lib/specs/spec-mount";
import { withFeatureScope } from "../../src/lib/specs/feature-context";
import * as specfs from "../../src/lib/dev/spec-fs";
import { stubConversationBranch, type ConversationBranchStub } from "./_conversation-branch";

const BRANCH = "bos/testfixture-spec-doors";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

// ---------------------------------------------------------------------------
// The doors. Each adapts a calling convention and nothing else: it sends what
// the product's client sends (Build Studio: a store path and its conversation
// id; the file tools: a /Specs path and the x-bos-conversation header) and
// reports what came back. Neither decides a rule.
// ---------------------------------------------------------------------------

type Outcome = { ok: true; content?: string } | { ok: false; error: string };

interface Door {
  readonly name: string;
  write(conv: string, path: string, content: string): Promise<Outcome>;
  read(conv: string, path: string): Promise<Outcome>;
  remove(conv: string, path: string): Promise<Outcome>;
  rename(conv: string, from: string, to: string): Promise<Outcome>;
}

async function outcome(res: Response): Promise<Outcome> {
  const body = (await res.json()) as { error?: string; content?: string };
  if (!res.ok) return { ok: false, error: String(body.error) };
  return body.content === undefined ? { ok: true } : { ok: true, content: body.content };
}

const buildStudio: Door = {
  name: "Build Studio (/api/specs)",
  async write(conv, path, content) {
    const { PUT } = await import("../../src/app/api/specs/route");
    return outcome(await PUT(new NextRequest("http://local/api/specs", { method: "PUT", body: JSON.stringify({ path, content, conversationId: conv }) })));
  },
  async read(conv, path) {
    const { GET } = await import("../../src/app/api/specs/route");
    return outcome(await GET(new NextRequest(`http://local/api/specs?path=${encodeURIComponent(path)}&conversationId=${conv}`)));
  },
  async remove(conv, path) {
    const { DELETE } = await import("../../src/app/api/specs/route");
    return outcome(await DELETE(new NextRequest(`http://local/api/specs?path=${encodeURIComponent(path)}&conversationId=${conv}`, { method: "DELETE" })));
  },
  async rename(conv, from, to) {
    const { PATCH } = await import("../../src/app/api/specs/route");
    return outcome(await PATCH(new NextRequest("http://local/api/specs", { method: "PATCH", body: JSON.stringify({ path: from, to, conversationId: conv }) })));
  },
};

const fileTools: Door = {
  name: "/Specs (/api/fs)",
  async write(conv, path, content) {
    const { POST } = await import("../../src/app/api/fs/route");
    return outcome(await POST(fsPost(conv, { op: "write", path: `/Specs/${path}`, content })));
  },
  async read(conv, path) {
    const { GET } = await import("../../src/app/api/fs/route");
    return outcome(
      await GET(new NextRequest(`http://local/api/fs?op=read&path=${encodeURIComponent(`/Specs/${path}`)}`, { headers: { "x-bos-conversation": conv } })),
    );
  },
  async remove(conv, path) {
    const { POST } = await import("../../src/app/api/fs/route");
    return outcome(await POST(fsPost(conv, { op: "delete", path: `/Specs/${path}` })));
  },
  async rename(conv, from, to) {
    const { POST } = await import("../../src/app/api/fs/route");
    return outcome(await POST(fsPost(conv, { op: "rename", path: `/Specs/${from}`, to: `/Specs/${to}` })));
  },
};

function fsPost(conv: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://local/api/fs", { method: "POST", headers: { "x-bos-conversation": conv }, body: JSON.stringify(body) });
}

const DOORS = [buildStudio, fileTools] as const;

// ---------------------------------------------------------------------------
// The world: the production stores, discovered and mounted the production way,
// on this test's own spec root.
// ---------------------------------------------------------------------------

interface World {
  dir: string;
  /** user-specs' base checkout. */
  base: string;
  /** Its default branch's commit before the test did anything. */
  baseHead: string;
  conv: ConversationBranchStub;
  cleanup(): Promise<void>;
}

async function setUp(label: string): Promise<World> {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- a test fixture, not a hook
  const env = useTestDataDir(`spec-doors-${label}`);
  await ensureStores();
  const base = join(env.dir, "specs", "user-specs");
  mkdirSync(join(base, "alpha"), { recursive: true });
  // A Project (its manifest keeps the seed's 033 migration from re-wrapping it).
  writeFileSync(join(base, "alpha", "project.json"), '{ "label": "Alpha" }\n');
  writeFileSync(join(base, "alpha", "base.md"), "on base\n");
  git(base, ["add", "-A"]);
  git(base, ["commit", "--quiet", "-m", "fixture"]);
  const baseHead = git(base, ["rev-parse", "HEAD"]);
  const conv = stubConversationBranch("conv-spec-doors");
  // The first VFS call registers the production mounts and latches; mount
  // THIS root's stores after it (tests/assistant/file-tools/_contract.ts).
  await vfs.list("/");
  const mounts = await remountSpecStores();
  return {
    dir: env.dir,
    base,
    baseHead,
    conv,
    async cleanup() {
      // A /Specs write commits on a 2 s debounce: settle it before the
      // directory goes, or it fires into whatever root comes next.
      for (const m of mounts) await (m as unknown as { flushPending(b: string): Promise<void> }).flushPending(BRANCH);
      vfs.unregisterMount("/Specs/user-specs");
      vfs.unregisterMount("/Specs/bos-system-specs");
      conv.restore();
      await env.cleanup();
    },
  };
}

/** A fake Supervisor answering `begin` for BRANCH with `answer`. */
function fakeSupervisor(answer: Record<string, unknown>): () => void {
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  __resetBeginMemoForTest();
  const realFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/__supervisor/begin")) return new Response(JSON.stringify(answer), { status: 200 });
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return () => {
    delete process.env.BOS_SUPERVISOR_URL;
    global.fetch = realFetch;
    __resetBeginMemoForTest();
  };
}

/** Run `act` through both doors, each in a fresh world, and return both
 *  outcomes with each world's own after-check — so a case states its
 *  expectation once and the doors are compared to each other. */
async function bothDoors<T>(label: string, act: (door: Door, w: World) => Promise<T>): Promise<{ buildStudio: T; fileTools: T }> {
  const out: Partial<Record<"buildStudio" | "fileTools", T>> = {};
  for (const [key, door] of [["buildStudio", buildStudio], ["fileTools", fileTools]] as const) {
    const w = await setUp(`${label}-${key}`);
    try {
      out[key] = await act(door, w);
    } finally {
      await w.cleanup();
    }
  }
  return out as { buildStudio: T; fileTools: T };
}

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

test("the read-only store refuses a write even on a branch — the same refusal through both doors", async () => {
  const seen = await bothDoors("read-only", async (door, w) => {
    w.conv.set(BRANCH);
    const result = await door.write(w.conv.id, "bos-system-specs/core/x.md", "tampered\n");
    return { result, wrote: existsSync(join(w.dir, "specs", "bos-system-specs", "core", "x.md")) };
  });
  expect(seen.buildStudio.result.ok).toBe(false);
  expect(seen.buildStudio.wrote).toBe(false);
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

test("a write with no branch is refused — the same refusal through both doors", async () => {
  const seen = await bothDoors("no-branch", async (door, w) => {
    w.conv.set(undefined);
    const result = await door.write(w.conv.id, "user-specs/alpha/x.md", "x\n");
    return { result, wrote: existsSync(join(w.base, "alpha", "x.md")) };
  });
  expect(seen.buildStudio.result).toMatchObject({ ok: false, error: expect.stringContaining("needs an active feature branch") });
  expect(seen.buildStudio.wrote).toBe(false);
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

for (const [writer, reader] of [[buildStudio, fileTools], [fileTools, buildStudio]] as const) {
  test(`no Supervisor: a write through ${writer.name} lands on the BRANCH, and ${reader.name} reads it there`, async () => {
    const w = await setUp(`standalone-${writer === buildStudio ? "bs" : "fs"}`);
    try {
      w.conv.set(BRANCH);
      expect(await writer.write(w.conv.id, "user-specs/alpha/new.md", "on the branch\n")).toEqual({ ok: true });
      // The other door, same conversation: the same file.
      expect(await reader.read(w.conv.id, "user-specs/alpha/new.md")).toEqual({ ok: true, content: "on the branch\n" });
      // ...and the base checkout never saw it: not on disk, not committed.
      expect(existsSync(join(w.base, "alpha", "new.md")), "the base checkout is untouched").toBe(false);
      expect(git(w.base, ["rev-parse", "HEAD"]), "the store's default branch did not move").toBe(w.baseHead);
      // Off the branch, both doors read base — where it does not exist.
      w.conv.set(undefined);
      for (const door of DOORS) expect((await door.read(w.conv.id, "user-specs/alpha/new.md")).ok, door.name).toBe(false);
    } finally {
      await w.cleanup();
    }
  });
}

test("a loose file at the store root is refused, a file inside a Project is not — the same through both doors", async () => {
  const seen = await bothDoors("project-rule", async (door, w) => {
    w.conv.set(BRANCH);
    return {
      loose: await door.write(w.conv.id, "user-specs/notes.md", "loose\n"),
      retired: await door.write(w.conv.id, "user-specs/discrepancies.md", "retired ledger\n"),
      inProject: await door.write(w.conv.id, "user-specs/alpha/notes.md", "inside\n"),
      kept: await door.write(w.conv.id, "user-specs/overview.md", "the store's own overview\n"),
    };
  });
  expect(seen.buildStudio.loose).toMatchObject({ ok: false, error: expect.stringContaining("inside a Project") });
  expect(seen.buildStudio.retired).toMatchObject({ ok: false, error: expect.stringContaining("inside a Project") });
  expect(seen.buildStudio.inProject).toEqual({ ok: true });
  expect(seen.buildStudio.kept, "a file the store keeps at its root (STORE_ROOT_KEEP)").toEqual({ ok: true });
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

test("retired spec bundles stay out of both listings but can be read by exact path", async () => {
  const w = await setUp("archive");
  const archive = ".history/pre-consolidation/retired/001-example";
  const current = "alpha/001-current";
  try {
    for (const [dir, content] of [[archive, "# Archived fixture\n"], [current, "# Current fixture\n"]]) {
      mkdirSync(join(w.base, dir), { recursive: true });
      writeFileSync(join(w.base, dir, "spec.md"), content);
    }
    const { GET: getSpecs } = await import("../../src/app/api/specs/route");
    const { GET: getFiles } = await import("../../src/app/api/fs/route");
    const studio = await getSpecs(new NextRequest("http://local/api/specs"));
    expect(studio.status).toBe(200);
    const listing = await studio.text();
    expect(listing).toContain("001-current");
    expect(listing).not.toContain("001-example");
    expect(listing).not.toContain(".history");
    const fs = await getFiles(new NextRequest("http://local/api/fs?op=list&path=/Specs/user-specs"));
    expect(fs.status).toBe(200);
    const fileListing = await fs.text();
    expect(fileListing).toContain("alpha");
    expect(fileListing).not.toContain(".history");
    for (const door of DOORS) {
      expect(await door.read(w.conv.id, `user-specs/${archive}/spec.md`), door.name)
        .toEqual({ ok: true, content: "# Archived fixture\n" });
    }
  } finally {
    await w.cleanup();
  }
});

test("git's own metadata is not a path a spec write can reach — the same refusal through both doors", async () => {
  const seen = await bothDoors("git-dir", async (door, w) => {
    w.conv.set(BRANCH);
    const result = await door.write(w.conv.id, "user-specs/.git/hooks/pre-commit", "#!/bin/sh\necho pwned\n");
    return { result, planted: existsSync(join(w.base, ".git", "hooks", "pre-commit")) };
  });
  expect(seen.buildStudio.result).toMatchObject({ ok: false, error: expect.stringContaining(".git") });
  expect(seen.buildStudio.planted, "no hook planted in the base checkout").toBe(false);
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

test("renaming a file to the store root is refused like writing one there — the same through both doors", async () => {
  const seen = await bothDoors("rename-root", async (door, w) => {
    w.conv.set(BRANCH);
    expect(await door.write(w.conv.id, "user-specs/alpha/move-me.md", "x\n")).toEqual({ ok: true });
    return { result: await door.rename(w.conv.id, "user-specs/alpha/move-me.md", "user-specs/moved.md") };
  });
  expect(seen.buildStudio.result).toMatchObject({ ok: false, error: expect.stringContaining("inside a Project") });
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

test("under the Supervisor, a read on a branch whose mount is missing fails naming the branch — never base", async () => {
  const seen = await bothDoors("mount-missing", async (door, w) => {
    w.conv.set(BRANCH);
    const worktree = join(w.dir, "preview-without-mount");
    mkdirSync(worktree, { recursive: true }); // no specs/user-specs inside
    const restore = fakeSupervisor({ ok: true, branch: BRANCH, worktree, dataDir: `${worktree}-data`, mountErrors: { "user-specs": "fatal: test mount refused" } });
    try {
      return await door.read(w.conv.id, "user-specs/alpha/base.md");
    } finally {
      restore();
    }
  });
  expect(seen.buildStudio).toMatchObject({ ok: false, error: expect.stringContaining(BRANCH) });
  expect(seen.buildStudio).toMatchObject({ ok: false, error: expect.stringContaining("fatal: test mount refused") });
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

test("under the Supervisor, a read on a branch whose begin failed fails with the cause — never base", async () => {
  const seen = await bothDoors("begin-failed", async (door, w) => {
    w.conv.set(BRANCH);
    const restore = fakeSupervisor({ ok: false, error: "fatal: Authentication failed (test)" });
    try {
      return await door.read(w.conv.id, "user-specs/alpha/base.md");
    } finally {
      restore();
    }
  });
  expect(seen.buildStudio).toMatchObject({ ok: false, error: expect.stringContaining("Authentication failed (test)") });
  expect(seen.buildStudio).toMatchObject({ ok: false, error: expect.stringContaining(BRANCH) });
  expect(seen.fileTools).toEqual(seen.buildStudio);
});

// A branch reaches the two implementations only from the conversation, which is
// validated when read — but `FeatureScope.branch` and `SpecCtx.branch` are open
// to any server caller, and the branch is handed to git (`worktree add`) and to
// the Supervisor. So the implementations check it themselves, the same way.
test("the two implementations refuse a branch that is not a feature branch, the same way, before using it", async () => {
  const w = await setUp("bad-branch");
  try {
    for (const bad of ["--orphan", "main", "../../etc", "bos/Has-Upper"]) {
      const viaBuildStudio = await specfs.writeFile("user-specs/alpha/x.md", "x\n", { branch: bad }).then(
        () => "written",
        (err: Error) => err.message,
      );
      const viaVfs = await withFeatureScope({ branch: bad }, () => vfs.writeText("/Specs/user-specs/alpha/x.md", "x\n")).then(
        () => "written",
        (err: Error) => err.message,
      );
      expect(viaBuildStudio, bad).toContain("not a feature branch");
      expect(viaVfs, bad).toBe(viaBuildStudio);
      const readBS = await specfs.readFile("user-specs/alpha/base.md", { branch: bad }).then(
        () => "read",
        (err: Error) => err.message,
      );
      const readVfs = await withFeatureScope({ branch: bad }, () => vfs.readText("/Specs/user-specs/alpha/base.md")).then(
        () => "read",
        (err: Error) => err.message,
      );
      expect(readBS, bad).toContain("not a feature branch");
      expect(readVfs, bad).toBe(readBS);
    }
    expect(git(w.base, ["branch", "--list"]), "no ref was created for any of them").not.toMatch(/orphan|etc|Has-Upper/);
  } finally {
    await w.cleanup();
  }
});
