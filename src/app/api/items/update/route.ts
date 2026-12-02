import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { getGitFsInstance } from "@/lib/gitops/filesystems";
import { updateItemsMovedFrom } from "@/system/items/update";
import { describeItemUpdate } from "@/system/items/update-summary";
import { logger } from "@/lib/logging/server-logger";

// A repository that hosts installed items moved in ANOTHER process: the
// Supervisor's promote merges a feature branch into a canonical marketplace after
// base has started, so base's plugins are the old code. The Supervisor names
// the repository (a GitFS instance id — never a path) and where its checkout
// was; base runs the after-move half of the item update
// (src/system/items/update.ts): re-seed the changed items' agents, reload
// every hosted plugin, restart changed services. Same-host caller, same trust
// boundary as /api/gitfs/reconcile.

export const dynamic = "force-dynamic";

const COMMIT = /^[0-9a-f]{7,40}$/;

function refuse(status: number, code: string, message: string) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export async function POST(req: NextRequest) {
  const read = await readJsonBody<{ filesystem?: unknown; from?: unknown } | null>(req);
  if (!read.ok) return refuse(400, "INVALID_BODY", read.error);
  const { filesystem, from } = read.body ?? {};
  if (typeof filesystem !== "string" || !filesystem) return refuse(400, "MISSING_PARAMS", "filesystem (the repository's id) is required.");
  if (typeof from !== "string" || !COMMIT.test(from)) return refuse(400, "MISSING_PARAMS", "from must be the commit the repository's checkout was at.");
  try {
    const instance = await getGitFsInstance(filesystem);
    if (!instance) return refuse(404, "FILESYSTEM_NOT_FOUND", `No repository '${filesystem}' is known to BrowserOS.`);
    const items = await updateItemsMovedFrom(instance.root, from);
    const attention = describeItemUpdate(items);
    return NextResponse.json({ ok: true, ...items, ...(attention ? { message: attention } : {}) });
  } catch (err) {
    logger().error("items.update", `updating the items hosted by '${filesystem}' failed`, err);
    return refuse(500, "ITEM_UPDATE_FAILED", (err as Error).message);
  }
}
