// A workflow or method id from a request names a workflow or method — never a
// path (security, S5).
//
//   npm run test:unit -- tests/specs/method-id-path-traversal.test.ts
//
// The reproduction, two routes:
//
//   DELETE /api/workflows?id=../vfs/x   route.ts: readUserWorkflow(id) then
//                                       deleteUserWorkflow(id) — fs.rm(path.join(
//                                       data/workflows, id), {recursive}) — deleted
//                                       data/vfs/x if it held a parseable workflow.json;
//                                       PATCH with that id read AND rewrote it.
//   POST /api/methods/releases          releaseOp(pack) took any `pack`, registered or
//   (and the methods_update tool)       not: releasesDir = path.join(data, "method-releases",
//                                       pack), so `discard` deleted `.staging-*` and
//                                       staged.json, and `rollback` rewrote active.json,
//                                       under data/../<pack>.
//
// Now an id is one safe segment and must name an existing user workflow or a
// registered method BEFORE any path is built — in the one function each route
// and its tool share (user-workflows.ts, releases.ts).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-id-traversal");
  __resetMethodsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

/** A parseable fork file OUTSIDE data/workflows — in the user's VFS. */
function forkFileInVfs(): string {
  ensureBuiltinMethod();
  const base = getMethod("spec-kit-bos")!;
  const descriptor = { ...base, id: "x", builtin: false };
  delete (descriptor as { flavor?: unknown }).flavor;
  const dir = join(env.dir, "vfs", "x");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "workflow.json");
  writeFileSync(file, JSON.stringify({ kind: "fork", from: "spec-kit-bos", fromVersion: base.version, descriptor, baseline: base, rev: 1 }));
  return file;
}

test("DELETE /api/workflows with an id that climbs out of data/workflows deletes nothing", async () => {
  const file = forkFileInVfs();
  const { DELETE } = await import("../../src/app/api/workflows/route");
  const res = await DELETE(new Request("http://t/api/workflows?id=../vfs/x", { method: "DELETE" }) as never);
  expect(res.status).toBe(400);
  expect(existsSync(file), "the user's folder is still there").toBe(true);
});

test("PATCH /api/workflows with an id that climbs out of data/workflows neither reads nor rewrites there", async () => {
  const file = forkFileInVfs();
  const before = readFileSync(file, "utf8");
  const { PATCH } = await import("../../src/app/api/workflows/route");
  const res = await PATCH(new Request("http://t/api/workflows", {
    method: "PATCH",
    body: JSON.stringify({ id: "../vfs/x", rev: 1, op: { op: "setOptional", id: "clarify", optional: true } }),
  }) as never);
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(readFileSync(file, "utf8"), "untouched").toBe(before);
});

/** A directory under data/ that looks like a pack's release area. */
function victim(): string {
  const dir = join(env.dir, "victim");
  mkdirSync(join(dir, ".staging-1.0.0"), { recursive: true });
  writeFileSync(join(dir, "staged.json"), JSON.stringify({ version: "1.0.0" }));
  writeFileSync(join(dir, "active.json"), JSON.stringify({ active: "b", previous: "a" }));
  return dir;
}

test("POST /api/methods/releases refuses a pack that is not a registered method — discard and rollback touch nothing", async () => {
  const dir = victim();
  const { POST, GET } = await import("../../src/app/api/methods/releases/route");
  for (const op of ["discard", "rollback"]) {
    const res = await POST(new NextRequest("http://t/api/methods/releases", { method: "POST", body: JSON.stringify({ pack: "../victim", op }) }));
    expect(res.status, op).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("../victim");
  }
  expect(existsSync(join(dir, ".staging-1.0.0")), "discard removed nothing").toBe(true);
  expect(existsSync(join(dir, "staged.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "active.json"), "utf8")), "rollback rewrote nothing").toEqual({ active: "b", previous: "a" });
  const status = await GET(new NextRequest("http://t/api/methods/releases?pack=../victim"));
  expect(status.status).toBe(404);
});

test("the methods_update tool refuses the same — it shares the route's function", async () => {
  const dir = victim();
  const { projectLifecycleTools } = await import("../../src/lib/assistant/tools/server/specs");
  const ctx: ToolContext = { signal: new AbortController().signal, conversationId: "c", agentId: "a", onEvent: () => {}, elicit: async () => "", delegationDepth: 0, runId: "r" };
  const tool = projectLifecycleTools().methods_update;
  const out = String(await tool.execute({ pack: "../victim", op: "discard" }, ctx));
  expect(out).toMatch(/^Error: methods_update: .*\.\.\/victim/);
  expect(existsSync(join(dir, ".staging-1.0.0"))).toBe(true);
});

test("a registered method's releases still answer through the route", async () => {
  ensureBuiltinMethod();
  const { GET } = await import("../../src/app/api/methods/releases/route");
  const res = await GET(new NextRequest("http://t/api/methods/releases?pack=spec-kit"));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { pack: string }).pack).toBe("spec-kit");
});
