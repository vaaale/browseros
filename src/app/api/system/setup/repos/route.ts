import "server-only";
import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { specsRoot } from "@/os/specs-dir";
import { ensureRepo, commitAll } from "@/lib/gitfs/store";
import { detectProvider } from "@/lib/specs/repositories";
import { addRemote, fetchRepo, adoptRemote } from "@/lib/gitops/git-ops";
import { addRemoteConfig } from "@/lib/gitops/remote-config";
import { assertAllowedRemote } from "@/lib/gitops/remote-policy";
import { SYSTEM_STORE_ID } from "@/lib/specs/stores";
import { SYSTEM_MANIFEST, writeStoreManifest } from "@/lib/specs/seed";
import { isFirstRun } from "@/lib/system/first-run";
import { updateHostedItems } from "@/system/items/update";
import type { ItemUpdateResult } from "@/system/items/update-summary";

export const dynamic = "force-dynamic";

async function hasRemote(dir: string): Promise<boolean> {
  let config: string;
  try {
    config = await fs.readFile(path.join(dir, ".git", "config"), "utf8");
  } catch (err) {
    // Not a git repo yet: no remote. A config that cannot be read is an error.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  return config.includes("[remote ");
}

/** Clone/adopt a remote into a git repo at `dir`, then register it in the
 *  remote-config store under `filesystem`. Idempotent: skips addRemote if
 *  the remote already exists. The adoption moves `dir` inside THE item update
 *  (src/system/items/update.ts): any item already installed from it runs the
 *  adopted code at once. */
async function cloneInto(
  dir: string,
  url: string,
  branch: string,
  filesystem: string,
): Promise<ItemUpdateResult> {
  // THE allow-list (remote-url.ts), before anything is created or fetched.
  await assertAllowedRemote({ url });
  await fs.mkdir(dir, { recursive: true });
  await ensureRepo(dir);
  if (!await hasRemote(dir)) {
    await addRemote(dir, "origin", url);
  }
  await fetchRepo(dir, "origin", branch, undefined);
  const { items } = await updateHostedItems(dir, { target: `origin/${branch}`, source: filesystem }, () =>
    adoptRemote(dir, "origin", branch),
  );
  addRemoteConfig({
    name: "origin",
    url,
    provider: detectProvider(url),
    authType: "token",
    autoPush: false,
    defaultBranch: branch || undefined,
    filesystem,
  });
  return items;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json() as { op?: string; url?: string; branch?: string; id?: string };
    const { op, url = "", branch = "" } = body;

    // ── bos-specs ─────────────────────────────────────────────────────────────
    // The first run's only: adopting a remote replaces the read-only system
    // store — BOS's constitution with it — so after the wizard it is refused,
    // and the store's remotes are changed where every other repository's are.
    if (op === "bos-specs") {
      if (!(await isFirstRun())) {
        return NextResponse.json(
          { error: `Setup is complete, so the system specs (${SYSTEM_STORE_ID}) are not re-cloned here. Change their remote in Settings → Repositories (BOS specs → Show remotes).` },
          { status: 409 },
        );
      }
      const specsDir = path.join(specsRoot(), SYSTEM_STORE_ID);

      if (url) {
        await cloneInto(specsDir, url, branch || "master", SYSTEM_STORE_ID);
        // The system manifest, over the one adoption may have brought.
        await writeStoreManifest(specsDir, SYSTEM_MANIFEST);
        await commitAll(specsDir, "setup: adopt remote specs");
      }
      // If no URL: the seed already ran at startup — nothing to do.
      return NextResponse.json({ ok: true });
    }

    // ── a marketplace of the user's (071) ────────────────────────────────────
    // One op per marketplace the user listed in step 4 — through the same add
    // Settings → Repositories uses. Listing none creates none: BOS never makes
    // a marketplace the user did not ask for (Clarify Q1).
    if (op === "marketplace") {
      const { addWritableMarketplace } = await import("@/lib/marketplace/writable-admin");
      const id = String((body as { id?: unknown }).id ?? "");
      const marketplace = await addWritableMarketplace({ id, ...(url ? { url, branch: branch || undefined } : {}) });
      return NextResponse.json({ ok: true, id: marketplace.id });
    }

    return NextResponse.json({ error: `Unknown op '${String(op)}'` }, { status: 400 });
  } catch (e) {
    // A URL the allow-list refused is the caller's to fix; anything else is ours.
    const status = (e as { code?: string }).code === "INVALID_URL" ? 400 : 500;
    return NextResponse.json({ error: (e as Error).message }, { status });
  }
}
