import { NextRequest, NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/http/same-origin";
import { loadedPlugins } from "@/lib/bos-plugins/ledger";
import { onItemEvent, readItemEventsSince } from "@/lib/bos-plugins/events";

export const dynamic = "force-dynamic";
// Long-lived stream: this route outlives any normal request budget.
export const maxDuration = 3600;

const KEEPALIVE_MS = 15_000;

// GET /api/plugin-events/<itemId>?since=<seq>&epoch=<e> — the item's plugin
// events for its own app (057 FR-020, design §3.10): NDJSON, replay then tail.
//
//   {"type":"hello","epoch":"…","oldest":41,"latest":2040}
//   {"type":"gap","missed":40}          (null: the cursor is from another epoch)
//   {"type":"event","seq":41,"event":{…}}
//
// A thin delegate over src/lib/bos-plugins/events.ts. The stream ends when the
// client hangs up or the item is uninstalled (its ring is dropped).
export async function GET(req: NextRequest, ctx: { params: Promise<{ itemId: string }> }) {
  if (!isSameOriginRequest(req)) return NextResponse.json({ error: "plugin events are for BOS's own pages" }, { status: 403 });
  const { itemId } = await ctx.params;
  if (!loadedPlugins().has(itemId)) return NextResponse.json({ error: `no plugin is loaded for item "${itemId}"` }, { status: 404 });

  const params = new URL(req.url).searchParams;
  const sinceText = params.get("since") ?? "0";
  const since = Number(sinceText);
  if (!Number.isSafeInteger(since) || since < 0) {
    return NextResponse.json({ error: `since must be a sequence number (0 or more), not "${sinceText}"` }, { status: 400 });
  }
  const epoch = params.get("epoch") ?? undefined;

  const encoder = new TextEncoder();
  let cancelled: () => void = () => undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (line: object) => controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      // The replay and the subscription happen in one synchronous turn and an
      // emit is synchronous, so no event can fall between them.
      const replay = readItemEventsSince(itemId, since, epoch);
      send({ type: "hello", epoch: replay.epoch, oldest: replay.oldest, latest: replay.latest });
      if (replay.gap) send({ type: "gap", missed: replay.gap.missed });
      for (const e of replay.events) send({ type: "event", seq: e.seq, event: e.event });

      const keepalive = setInterval(() => send({ type: "ping" }), KEEPALIVE_MS);
      const stop = () => {
        if (closed) return false;
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        req.signal.removeEventListener("abort", close);
        return true;
      };
      // The client hung up, or the item was uninstalled: end the stream. A
      // reader that cancelled has ended it already — that is `stop` alone.
      const close = () => {
        if (stop()) controller.close();
      };
      const unsubscribe = onItemEvent(itemId, (e) => send({ type: "event", seq: e.seq, event: e.event }), close);
      req.signal.addEventListener("abort", close, { once: true });
      if (req.signal.aborted) close();
      cancelled = stop;
    },
    cancel() {
      cancelled();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
