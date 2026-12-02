import "server-only";
import type { AttemptBody } from "./types";
import type { TurnStep } from "@/lib/assistant/turn/pipeline";

/** Mark one of the turn's steps from inside a converter (060 FR-001).
 *
 *  A call that is not a conversation turn — a title, a summary, an item's
 *  `sdk.llm.complete` — carries no pipeline and simply does the work: the
 *  nine-step order is a property of a TURN, not of every request BOS makes.
 *
 *  `run` is optional because two of the converter's steps are the code that
 *  follows them rather than a block to wrap: the conversion is the body being
 *  built, and the stream is the SDK call whose result is consumed by the rest
 *  of the function. Marking them in place is honest about where they are; a
 *  wrapper around half a function would not be. */
export function turnStep<T>(body: Pick<AttemptBody, "pipeline">, name: TurnStep, run?: () => Promise<T>): Promise<T | undefined> {
  const work = run ?? (async () => undefined);
  return body.pipeline ? body.pipeline.step(name, work) : work();
}
