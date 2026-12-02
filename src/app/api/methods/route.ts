import { NextResponse } from "next/server";
import { listMethods } from "@/lib/specs/method/registry";
import { ensureBuiltinMethod } from "@/lib/specs/method/resolve";
import { ensureInstalledMethodPacks } from "@/lib/specs/method/install";
import { toMethodSummary } from "@/lib/specs/method/types";
import { logger } from "@/lib/logging/server-logger";

const COMPONENT = "api.methods";

export const dynamic = "force-dynamic";

// GET /api/methods -> { methods }  — installed spec methods, as client-safe
// summaries (045 FR-009/FR-014). The full descriptor, rule DSL included, stays
// server-side: shipping it to the browser would invite evaluating it there.
export async function GET() {
  ensureBuiltinMethod();
  // Installed packs, in THIS module instance — see ensureInstalledMethodPacks.
  // CONTAINED, deliberately: the list is still answered with what IS
  // registered, so the method picker opens. But never silently — a failed pass
  // makes every installed pack read as missing, and the log is where the cause
  // is (`.catch(() => {})` here hid it).
  await ensureInstalledMethodPacks().catch((err: unknown) => {
    logger().error(COMPONENT, "installed method packs could not be registered; listing what is registered", err);
  });
  return NextResponse.json({ methods: listMethods().map(toMethodSummary) });
}
