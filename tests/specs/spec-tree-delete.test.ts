// 052 — folder deletion from the Build Studio spec tree (D2).
//
// REPRODUCTION (the half that lives on the server): right-click a plain `dir`
// or a `feature` folder in Build Studio's tree and there is no Delete at all —
// because there was no operation to wire it to. `POST /api/specs` knew four
// project ops and nothing that could remove a FOLDER with a count in front of
// it:
//
//     if (op === "create-project" || op === "rename-project" ||
//         op === "delete-project" || op === "describe-project-deletion") { … }
//
// and the bare `DELETE /api/specs?path=` that files use carries neither the
// describe/count round trip nor the unconfirmed-409 guard (ADR-2), so folding
// folders into it would have given the most destructive op in the subsystem
// the weakest confirmation discipline.
//
// These tests drive the ROUTE, not the lifecycle functions directly: the
// product reaches this through `POST /api/specs`, and the store resolution,
// the writability check and the confirm guard all live there.
//   npm run test:unit -- tests/specs/spec-tree-delete.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { createProject } from "../../src/lib/specs/projects";
import { createItemSpec } from "../../src/lib/specs/create";
import { registerMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { loadBuiltinDescriptor } from "../../src/lib/specs/method/builtin-pack";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";
import * as specfs from "../../src/lib/dev/spec-fs";
import { BRANCH_REQUIRED } from "../../src/lib/specs/error-codes";
import { POST } from "../../src/app/api/specs/route";
import { stubConversationBranch } from "./_conversation-branch";
import { branchCopy } from "./_branch-copy";

/** Every write to user-specs rides a real feature branch (020/FR-013). With no
 *  Supervisor in a unit run, the branch's copy of the store is a worktree of it
 *  on the branch (branch-route.ts) — `branchCopy(BRANCH)` — and that is where
 *  every write below lands; the base checkout never sees it. */
const BRANCH = "bos/testfixture-spec-tree-delete";

/** `branch` is the CONVERSATION's branch: the route resolves it from the
 *  conversation id (005 FR-012) and takes none from the request. */
async function post({ branch, ...body }: Record<string, unknown>) {
  const conv = stubConversationBranch();
  try {
    conv.set(typeof branch === "string" ? branch : undefined);
    const res = await POST(new NextRequest("http://local/api/specs", { method: "POST", body: JSON.stringify({ ...body, conversationId: conv.id }) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    conv.restore();
  }
}

/** A Project with one feature unit directly inside it and two more nested in a
 *  plain sub-folder — the exact shape the tree draws as project → dir →
 *  feature → file. */
async function alphaStore(): Promise<void> {
  await ensureStores();
  await createProject("user-specs", "Alpha", undefined, { branch: BRANCH });
  await specfs.writeFile("user-specs/alpha/001-one/spec.md", "# One\n", { branch: BRANCH });
  await specfs.writeFile("user-specs/alpha/drafts/002-two/spec.md", "# Two\n", { branch: BRANCH });
  await specfs.writeFile("user-specs/alpha/drafts/002-two/plan.md", "# Plan\n", { branch: BRANCH });
  await specfs.writeFile("user-specs/alpha/drafts/003-three/spec.md", "# Three\n", { branch: BRANCH });
  await specfs.writeFile("user-specs/alpha/drafts/notes.md", "scratch\n", { branch: BRANCH });
}

test("describe-dir-deletion counts the units and files under a plain folder", async () => {
  const { cleanup } = useTestDataDir("052-describe-dir");
  try {
    await alphaStore();

    const { status, body } = await post({ op: "describe-dir-deletion", path: "user-specs/alpha/drafts", branch: BRANCH });
    expect(status).toBe(200);
    const d = body.deletion as { label: string; path: string; units: number; files: number };
    expect(d.label, "the confirmation names the folder, not its store path").toBe("drafts");
    expect(d.path).toBe("user-specs/alpha/drafts");
    expect(d.units, "two feature leaves below it").toBe(2);
    expect(d.files, "spec.md + plan.md + spec.md + notes.md").toBe(4);
  } finally {
    await cleanup();
  }
});

test("describe-dir-deletion reports 0 for an empty folder — and that is still a real answer", async () => {
  // SC-004: "delete the empty folder I just made" and "delete 30 specs" must be
  // visually distinct, so 0 has to be COUNTED, never assumed.
  const { cleanup } = useTestDataDir("052-describe-empty");
  try {
    await alphaStore();
    mkdirSync(join(branchCopy(BRANCH), "alpha", "empty"), { recursive: true });

    const { status, body } = await post({ op: "describe-dir-deletion", path: "user-specs/alpha/empty", branch: BRANCH });
    expect(status).toBe(200);
    expect(body.deletion).toMatchObject({ units: 0, files: 0 });
  } finally {
    await cleanup();
  }
});

test("describe-dir-deletion refuses a path that is not there, rather than reporting 0", async () => {
  // A count that FAILED and reported 0 tells the user "this removes nothing",
  // and they confirm deleting thirty specs. A swallowed error that yields a
  // plausible value is the worst shape this can take (lifecycle.ts says so
  // about projectUnitCount; the same rule binds here).
  const { cleanup } = useTestDataDir("052-describe-missing");
  try {
    await alphaStore();
    const { status, body } = await post({ op: "describe-dir-deletion", path: "user-specs/alpha/nope", branch: BRANCH });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/nope/);
  } finally {
    await cleanup();
  }
});

test("describe-dir-deletion refuses a FILE — a file delete is the other path", async () => {
  const { cleanup } = useTestDataDir("052-describe-file");
  try {
    await alphaStore();
    const { status, body } = await post({ op: "describe-dir-deletion", path: "user-specs/alpha/drafts/notes.md", branch: BRANCH });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/not a folder/i);
  } finally {
    await cleanup();
  }
});

test("delete-dir without confirm is refused with the count — even when the count is 0 (FR-008, ADR-5)", async () => {
  const { cleanup } = useTestDataDir("052-delete-unconfirmed");
  try {
    await alphaStore();
    mkdirSync(join(branchCopy(BRANCH), "alpha", "empty"), { recursive: true });

    const full = await post({ op: "delete-dir", path: "user-specs/alpha/drafts", branch: BRANCH });
    expect(full.status).toBe(409);
    expect(full.body.deletion).toMatchObject({ units: 2 });
    expect(String(full.body.error)).toMatch(/confirm/);
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "drafts")), "nothing was removed").toBe(true);

    // No destructive fast-path at zero: an empty folder is confirmed like any
    // other (Story 3).
    const empty = await post({ op: "delete-dir", path: "user-specs/alpha/empty", branch: BRANCH });
    expect(empty.status).toBe(409);
    expect(empty.body.deletion).toMatchObject({ units: 0, files: 0 });
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "empty"))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("delete-dir with confirm removes the folder and everything in it (FR-007)", async () => {
  const { cleanup } = useTestDataDir("052-delete-confirmed");
  try {
    await alphaStore();

    const { status, body } = await post({ op: "delete-dir", path: "user-specs/alpha/drafts", confirm: true, branch: BRANCH });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "drafts")), "the folder is gone").toBe(false);
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "001-one", "spec.md")), "and its siblings are not").toBe(true);
  } finally {
    await cleanup();
  }
});

test("delete-dir with confirm removes an empty folder too", async () => {
  const { cleanup } = useTestDataDir("052-delete-empty");
  try {
    await alphaStore();
    mkdirSync(join(branchCopy(BRANCH), "alpha", "empty"), { recursive: true });

    const { status } = await post({ op: "delete-dir", path: "user-specs/alpha/empty", confirm: true, branch: BRANCH });
    expect(status).toBe(200);
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "empty"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("delete-dir rides a feature branch like every other write (FR-010)", async () => {
  const { cleanup } = useTestDataDir("052-delete-no-branch");
  try {
    await alphaStore();

    const { status, body } = await post({ op: "delete-dir", path: "user-specs/alpha/drafts", confirm: true });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/feature branch/i);
    // The client turns THIS code into a human-facing "pick a branch" message
    // rather than showing the agent-facing recovery text.
    expect(body.code).toBe(BRANCH_REQUIRED);
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "drafts"))).toBe(true);
  } finally {
    await cleanup();
  }
});

test("delete-dir cannot remove a STORE — a bare store id is not a folder", async () => {
  const { cleanup } = useTestDataDir("052-delete-store-root");
  try {
    await alphaStore();
    const { status, body } = await post({ op: "delete-dir", path: "user-specs", confirm: true, branch: BRANCH });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/folder inside/i);
    expect(existsSync(join(specsRoot(), "user-specs")), "the store survives").toBe(true);
  } finally {
    await cleanup();
  }
});

test("delete-dir is refused in a read-only store", async () => {
  const { cleanup } = useTestDataDir("052-delete-readonly");
  try {
    await ensureStores();
    const { status, body } = await post({ op: "delete-dir", path: "bos-system-specs/core-platform", confirm: true, branch: BRANCH });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/read-only/i);
  } finally {
    await cleanup();
  }
});

/** OpenSpec's real shape, trimmed to what the frozen gate needs: an archive
 *  section that `assertEditablePath` refuses every write into (047 FR-009). */
const OPENSPEC: MethodDescriptor = {
  ...loadBuiltinDescriptor(),
  id: "openspec",
  label: "OpenSpec",
  sections: [
    { rel: "changes", kind: "active", leafMarker: "proposal.md", numbering: "none" },
    { rel: "changes/archive", kind: "archive", leafMarker: "proposal.md", numbering: "none", terminal: true, terminalLabel: "Archived" },
  ],
};

test("delete-dir is refused inside a frozen section, and the folder survives", async () => {
  const { cleanup } = useTestDataDir("052-delete-frozen");
  try {
    __resetMethodsForTest();
    registerMethod(loadBuiltinDescriptor());
    registerMethod(OPENSPEC);
    await ensureStores();
    const root = join(specsRoot(), "user-specs");
    const manifest = JSON.parse(readFileSync(join(root, "spec-store.json"), "utf8"));
    writeFileSync(join(root, "spec-store.json"), JSON.stringify({ ...manifest, method: "openspec" }, null, 2));
    const archived = join(root, "changes", "archive", "2026-01-01-add-login");
    mkdirSync(archived, { recursive: true });
    writeFileSync(join(archived, "proposal.md"), "# Add login\n\nShipped.\n");

    const { status, body } = await post({
      op: "delete-dir",
      path: "user-specs/changes/archive/2026-01-01-add-login",
      confirm: true,
      branch: BRANCH,
    });
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/archive/i);
    expect(existsSync(archived), "frozen history is not removed").toBe(true);
  } finally {
    __resetMethodsForTest();
    await cleanup();
  }
});

test("delete-dir cannot be walked out of its folder — `.`, `..` and friends are refused", async () => {
  // `"user-specs/."` has a non-empty relative part, passes prepareWrite's
  // "inside a Project" check (its first segment is "."), and resolves to the
  // store ROOT — i.e. one mis-sent path removes the whole store. A
  // destructive, path-addressed op has to normalise before it trusts the
  // shape of what it was handed.
  const { cleanup } = useTestDataDir("052-delete-traversal");
  try {
    await alphaStore();
    for (const path of ["user-specs/.", "user-specs/./", "user-specs/alpha/..", "user-specs/alpha/../..", "user-specs/../user-specs"]) {
      const { status, body } = await post({ op: "delete-dir", path, confirm: true, branch: BRANCH });
      expect(status, `${path} must be refused`).toBe(400);
      expect(String(body.error), path).toMatch(/folder inside|Unknown spec store|escapes/i);
    }
    expect(existsSync(join(branchCopy(BRANCH), "alpha", "001-one", "spec.md")), "the store is intact").toBe(true);
  } finally {
    await cleanup();
  }
});

test("an ITEM store's root is protected too — prepareWrite's Project rule does not cover it", async () => {
  // Item-owned stores have no Projects, so `prepareWrite` skips the "writes
  // must target a file inside a Project" check that happens to catch a
  // root-resolving path in user-specs. Nothing else stood between
  // `"item-my-app/."` and `fs.rm(<the item's whole spec facet>, recursive)`.
  const { dir, cleanup } = useTestDataDir("052-delete-item-root");
  try {
    await ensureStores();
    // 071: an item write rides a branch tied to the marketplace it lands in.
    const marketplace = makeMarketplace(dir, "own");
    await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "own" });
    const { id } = await createItemSpec({ name: "My App", specBody: "# My App\n", branch: BRANCH });
    await specfs.writeFile(`item-${id}/research/notes.md`, "notes\n", { branch: BRANCH });
    // 092: the app's specs are `specs/`, its spec the first feature.
    const spec = join(marketplace, "items", id, "specs");

    for (const path of [`item-${id}`, `item-${id}/.`]) {
      const { status, body } = await post({ op: "delete-dir", path, confirm: true, branch: BRANCH });
      expect(status, path).toBe(400);
      expect(String(body.error), path).toMatch(/folder inside|op and path are required/i);
    }
    expect(existsSync(join(spec, `001-${id}`, "spec.md")), "the item's spec facet is intact").toBe(true);

    // A real folder INSIDE the item is deletable, which is the point of the op.
    const ok = await post({ op: "delete-dir", path: `item-${id}/research`, confirm: true, branch: BRANCH });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(existsSync(join(spec, "research"))).toBe(false);
    expect(existsSync(join(spec, `001-${id}`, "spec.md"))).toBe(true);
  } finally {
    await cleanup();
  }
});
