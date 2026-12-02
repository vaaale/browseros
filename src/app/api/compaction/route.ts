import { NextResponse, type NextRequest } from "next/server";
import { readSidecar } from "@/lib/agent/compaction/sidecar";
import { lastMeasure } from "@/lib/agent/compaction/measure";
import { formNewBlocks } from "@/lib/agent/compaction/summarize";
import { logger } from "@/lib/logging";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const COMPONENT = "compaction";

function logEvent(level: "info" | "warn" | "error", conv: string, msg: string, data?: Record<string, unknown>): void {
  logger().log({ level, component: COMPONENT, conversation: conv, msg, ...(data ? { data } : {}) });
}

/** GET /api/compaction?conv=<id> — the sidecar view, and how the last turn was
 *  measured (`measure`: counted with its ratio and counts, or estimated and
 *  why — 022 Amendment A FR-030). 404 only when there is neither: Layer 1
 *  writes no sidecar, so a measured conversation may have none. */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const conv = (url.searchParams.get("conv") || "").trim();
  if (!conv) return NextResponse.json({ error: "missing ?conv=<id>" }, { status: 400 });
  try {
    const sidecar = await readSidecar(conv);
    const measure = lastMeasure(conv);
    if (!sidecar && !measure) {
      logEvent("info", conv, "api.get-miss");
      return NextResponse.json({ error: "no sidecar" }, { status: 404 });
    }
    logEvent("info", conv, "api.get", { blockCount: sidecar?.blockOrder.length ?? 0 });
    return NextResponse.json({
      conv,
      blocks: sidecar ? sidecar.blockOrder.map((id) => sidecar.blocks[id]).filter(Boolean) : [],
      groupedMessageCount: sidecar ? Object.keys(sidecar.projections).length : 0,
      lock: sidecar?.lock,
      updatedAt: sidecar?.updatedAt,
      stats: sidecar?.stats,
      ...(measure ? { measure } : {}),
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

/** POST /api/compaction?conv=<id> — force block formation now. A cross-site
 *  caller is refused before it gets here, by src/proxy.ts. */
export async function POST(req: NextRequest) {
  const url = new URL(req.url);
  const conv = (url.searchParams.get("conv") || "").trim();
  if (!conv) return NextResponse.json({ error: "missing ?conv=<id>" }, { status: 400 });
  try {
    const result = await formNewBlocks(conv, { manual: true });
    logEvent("info", conv, "api.post", { outcome: "skipped" in result ? result.reason : "applied" });
    return NextResponse.json(result);
  } catch (err) {
    logEvent("error", conv, "api.post failed", { error: (err as Error).message });
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
