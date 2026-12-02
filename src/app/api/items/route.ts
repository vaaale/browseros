import { NextResponse } from "next/server";
import { listInstalledItemViews } from "@/system/items/views";
import { logger } from "@/lib/logging";

// Installed items, as the shared scanner sees them — every shape, plugin-only
// items included (src/system/items/views.ts).
export const dynamic = "force-dynamic";

export type { InstalledItemView } from "@/system/items/views";

export async function GET() {
  try {
    return NextResponse.json({ items: await listInstalledItemViews() });
  } catch (err) {
    logger().error("items.api", "listing installed items failed", err);
    return NextResponse.json({ items: [], error: (err as Error).message }, { status: 500 });
  }
}
