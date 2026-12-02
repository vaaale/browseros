import { NextResponse } from "next/server";
import { serviceRegistry } from "@/core/service/ServiceRegistry";
import { logger } from "@/lib/logging";
import { toServiceStatusView } from "@/core/service/types";

export const dynamic = "force-dynamic";

// GET only. A service is one facet of an item, installed and uninstalled with
// the item — POST /api/marketplace (install-item, uninstall-item), the one
// install and the one uninstall (057 FR-005c). This route used to install and
// uninstall services too: a second path that linked an item without the
// install's consent dialog, and left an uninstalled item's plugin running and
// its consent on record.

export async function GET() {
  try {
    const registry = serviceRegistry();
    await registry.discoverServices();
    const services = registry.getAllServices().map(toServiceStatusView);
    return NextResponse.json({ services });
  } catch (err) {
    logger().error("services.api", "GET /api/services failed", err);
    return NextResponse.json({ services: [], error: (err as Error).message }, { status: 500 });
  }
}
