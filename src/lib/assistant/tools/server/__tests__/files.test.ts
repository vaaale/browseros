// VFS CRUD file tools × real container paths (self-heal case 0053).
//   npm run test:unit -- src/lib/assistant/tools/server/__tests__/files.test.ts
//
// The defect: `files.ts` ships ONE shared guard, `rejectContainerPath`, whose
// docstring promises it is the "shared guard for every VFS file tool". It was
// wired into the five search/edit tools only (file_edit, file_patch,
// file_search, file_grep, file_glob — covered by
// tests/assistant/file-container-path.test.ts, case 0026) and was ABSENT from
// the six CRUD tools. So a real on-disk container path handed to a CRUD tool
// came back as a VFS-shaped outcome that reads as a typo:
//
//     file_read  ({path: "/worktrees/bos/…/project.json"})  →  bare ENOENT
//     file_list  ({path: "/app/data/foo"})                  →  listing/ENOENT
//     file_mkdir ({path: "/tmp/somewhere"})                 →  "Created folder …"
//
// A capable agent reads that as transient/typo and retries the IDENTICAL wrong
// call — the 2× loop case 0053 recorded on `file_read`. The fix wires the
// existing guard into all six, before the `vfs.*` call. Nothing about the
// guard, the predicate, or the diagnostic changes.
//
// On the unfixed base every test in "the six CRUD tools" section below fails;
// every test in "no false positives" passes before and after (FR-008).

import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";
import { fileTools, isRealContainerPath, containerPathDiagnostic } from "../files";
import type { ToolContext } from "../../../tools";

const RUN_ID = "run-crud-container-path";
const ctx = { conversationId: RUN_ID, runId: RUN_ID, agentId: "ephemeral-test" } as unknown as ToolContext;

// The EXACT call from case 0053: the agent wanted a spec store's project.json
// and pasted the preview worktree's real on-disk path into `file_read`.
const CASE_0053 = "/worktrees/bos/052-spec-tree-delete/specs/user-specs/project.json";

async function run(tool: string, input: Record<string, unknown>): Promise<string> {
  const raw = await fileTools()[tool].execute!(input, ctx);
  return typeof raw === "string" ? raw : raw.text;
}

/** `serverTool` turns a throw into the in-band `Error: <tool>: <message>` the
 *  model sees, so the rejection is asserted in that exact envelope: the
 *  message part must EQUAL `containerPathDiagnostic(path)` — not merely
 *  resemble it — which is what pins each tool to the one shared diagnostic. */
function expectRejected(raw: string, tool: string, path: string): void {
  expect(raw, `${tool} must reject '${path}' with the shared namespace diagnostic`)
    .toBe(`Error: ${tool}: ${containerPathDiagnostic(path)}`);
  expect(raw).toContain("is a real on-disk container path, not a VFS path");
}

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("files-crud-container-path");
});
test.afterEach(async () => {
  await env.cleanup();
});

// ── The six CRUD tools reject a real container path ──────────────────────────

// T001 / SC-001 — the regression that reproduces case 0053 exactly.
test("file_read on the case-0053 worktree path explains the namespace instead of a bare ENOENT", async () => {
  expect(isRealContainerPath(CASE_0053), "the case-0053 path is a container path").toBe(true);

  const raw = await run("file_read", { path: CASE_0053 });

  expectRejected(raw, "file_read", CASE_0053);
  // The failure the agent looped on: an ENOENT reads as a typo, so it retried.
  expect(raw).not.toMatch(/no such file or directory/i);
  expect(raw).toContain("run_command");
});

test("file_list on a container path rejects instead of listing or ENOENT-ing", async () => {
  expectRejected(await run("file_list", { path: "/app/data/foo" }), "file_list", "/app/data/foo");
});

test("file_write on a container path rejects instead of writing a VFS lookalike", async () => {
  const path = "/worktrees/bos/self-heal-0053/x.txt";
  expectRejected(await run("file_write", { path, content: "hi" }), "file_write", path);
});

test("file_mkdir on a container path rejects instead of reporting 'Created folder …'", async () => {
  const raw = await run("file_mkdir", { path: "/tmp/somewhere" });
  expectRejected(raw, "file_mkdir", "/tmp/somewhere");
  // The worst shape of this bug: a cheerful success for a path that was never
  // the caller's target (AGENTS.md §1.2 — a plausible value beats no value).
  expect(raw).not.toContain("Created folder");
});

test("file_delete on a container path rejects instead of reporting 'Deleted …'", async () => {
  const raw = await run("file_delete", { path: "/home/user/stuff" });
  expectRejected(raw, "file_delete", "/home/user/stuff");
  expect(raw).not.toContain("Deleted /home");
});

test("file_rename rejects on `path` — the FIRST container path wins", async () => {
  const raw = await run("file_rename", { path: "/var/log/a.log", to: "/var/log/b.log" });
  // Names `path`, never `to`: the guard runs in order and stops at the first.
  expectRejected(raw, "file_rename", "/var/log/a.log");
  expect(raw).not.toContain("b.log");
});

test("file_rename reaches the `to` check when `path` is clean, and names `to`", async () => {
  const raw = await run("file_rename", { path: "/Specs/user-specs/x.md", to: "/var/log/b.log" });
  expectRejected(raw, "file_rename", "/var/log/b.log");
  expect(raw).not.toContain("x.md");
});

// ── No false positives: a clean VFS path behaves exactly as before (FR-008) ──

test("file_read on a clean VFS path never yields the namespace diagnostic", async () => {
  // A /Specs path (the clean equivalent of what case 0053 was actually after)
  // and a plain VFS path: both must keep their ordinary VFS outcome.
  for (const path of ["/Specs/user-specs/project.json", "/Documents/never-written.md"]) {
    expect(isRealContainerPath(path), `${path} is not a container path`).toBe(false);
    expect(await run("file_read", { path })).not.toContain("not a VFS path");
  }
});

test("file_list on a clean VFS path still lists, and defaults to '/'", async () => {
  const root = await run("file_list", {});
  expect(root).not.toContain("not a VFS path");
  expect(JSON.parse(root), "the defaulted '/' listing is still a JSON array").toBeInstanceOf(Array);

  const missing = await run("file_list", { path: "/Documents/no-such-dir" });
  expect(missing).not.toContain("not a VFS path");
});

test("file_write / file_mkdir / file_rename / file_delete still work end-to-end on clean VFS paths", async () => {
  // 'workspace'-prefixed names that are NOT container roots, so this also
  // pins the guard's no-false-positive edge for the CRUD half.
  const file = "/Documents/workspace-lab/app-notes.md";
  const moved = "/Documents/workspace-lab/application-notes.md";

  expect(await run("file_mkdir", { path: "/Documents/workspace-lab" })).toContain("Created folder");
  expect(await run("file_write", { path: file, content: "alpha\n" })).toContain(`Wrote ${file}`);
  expect(await run("file_read", { path: file })).toBe("alpha\n");
  expect(await run("file_rename", { path: file, to: moved })).toContain(`Renamed ${file} to ${moved}`);
  expect(await run("file_list", { path: "/Documents/workspace-lab" })).toContain("application-notes.md");
  expect(await run("file_delete", { path: moved })).toContain(`Deleted ${moved}`);

  // …and none of the six went anywhere near the diagnostic.
  for (const out of [
    await run("file_list", { path: "/Documents" }),
    await run("file_mkdir", { path: "/Documents/workspace-lab" }),
  ]) {
    expect(out).not.toContain("not a VFS path");
  }
});
