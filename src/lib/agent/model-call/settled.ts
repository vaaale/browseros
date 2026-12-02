import "server-only";
import type { Attempt, ModelCallRequest } from "./types";

// The response half of the turn record (060 FR-014). Separate from record.ts,
// which is types and the request helper and stays importable by the three
// converters — this half knows `Attempt`, which only the core assembles.

/** Record how one attempt ended: what came back, or what went wrong.
 *
 *  Called on EVERY exit of an attempt, which is the point. A recorder that
 *  only fired on success would leave an observer watching a request that never
 *  visibly finished, and the failures are the ones worth watching. */
export async function recordSettled(
  req: Pick<ModelCallRequest, "recorder" | "messageId">,
  attempt: number,
  startedAt: number,
  outcome: { attempt: Attempt } | { error: unknown },
  firstTokenAt?: number,
): Promise<void> {
  if (!req.recorder) return;
  const endedAt = Date.now();
  const base = {
    ...(req.messageId ? { messageId: req.messageId } : {}),
    attempt,
    startedAt,
    ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
    endedAt,
    durationMs: endedAt - startedAt,
  };
  if ("error" in outcome) {
    const e = outcome.error;
    await req.recorder.response({
      ...base,
      error: {
        // ModelCallError carries a `kind`; anything else is reported as the
        // error it is rather than flattened to a string that loses its type.
        kind: (e as { kind?: string })?.kind ?? (e instanceof Error ? e.name : "unknown"),
        message: e instanceof Error ? e.message : String(e),
      },
    });
    return;
  }
  const a = outcome.attempt;
  await req.recorder.response({
    ...base,
    // RAW text, cues still inline (054): what the model wrote, not what the
    // transcript keeps after the cue filter has run.
    text: a.text,
    toolCalls: a.toolCalls,
    ...(a.usage ? { usage: a.usage } : {}),
  });
}
