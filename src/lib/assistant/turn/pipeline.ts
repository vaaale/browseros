import "server-only";

// THE order of one model turn (060 FR-001).
//
// This is a LIST, not nine statements in sequence, and that is the whole point.
// The order between these steps is the contract — compaction must see the
// injections' size but must not be able to compact them away, the record must
// be of the body that was actually sent, and so on — and a sequence of
// statements can be reordered by an innocent edit with nothing to notice.
//
// The steps do not live in one function, and pretending they could would be
// the lie this module exists to prevent: the loop owns the transcript, the cue
// replay and the injection COMPUTATION; `model-turn.ts` owns compaction and
// the injection INSERTION; the three converters own the provider body and the
// stream. A single `runTurnPipeline(stages)` call could only ever have
// described one of those layers.
//
// So the turn carries a SEQUENCER through all three instead. Each layer runs
// its work inside `step(name, …)`, and a step that is not the next one in this
// list is refused where it happens — with the name of the step that was
// expected. The order is enforced at runtime, across the layers it actually
// spans, rather than hoped for in review (060 T022a).

/** The nine steps, in the only order they may run (060 design §3.0). */
export const TURN_STEPS = [
  "transcript",
  // Suppressed cue names are filtered before anything reads the transcript,
  // or a suppressed cue reaches the model anyway (FR-020).
  "cue-replay",
  // COMPUTED before compaction so the budget can reserve their size…
  "injections-computed",
  "compaction",
  // …and INSERTED after it, so compaction cannot drop them. One point for
  // both makes either the budget wrong or the injection compactable (ADR-4).
  "injections-inserted",
  "provider-conversion",
  // The record is of the body that was actually SENT, so it sits between
  // conversion and the stream (FR-013).
  "record-request",
  "stream",
  "record-response",
] as const;

export type TurnStep = (typeof TURN_STEPS)[number];

/** Where one ATTEMPT begins. A reply cut at the output budget is continued by
 *  a second request (spec 056), so everything from the conversion onwards runs
 *  again — with the same transcript, the same compaction and the same
 *  injections. Allowing the sequence to restart here is what makes a
 *  continuation expressible without loosening the rest of the order. */
const ATTEMPT_START = TURN_STEPS.indexOf("provider-conversion");

/** A step ran out of turn. */
export class TurnPipelineOrderError extends Error {
  constructor(got: string, expected: string) {
    super(`the turn pipeline must run ${TURN_STEPS.join(" → ")}; reached ${JSON.stringify(got)} where ${JSON.stringify(expected)} was next`);
    this.name = "TurnPipelineOrderError";
  }
}

/** A turn that stopped before it finished its steps. */
export class TurnPipelineIncompleteError extends Error {
  constructor(readonly ran: readonly TurnStep[]) {
    super(`the turn pipeline stopped after ${ran.length ? ran.join(" → ") : "(nothing)"}; it must reach ${TURN_STEPS[TURN_STEPS.length - 1]}`);
    this.name = "TurnPipelineIncompleteError";
  }
}

export interface TurnPipeline {
  /** Run one step's work, in its place. Returns whatever the work returns, so
   *  a layer wraps its existing code rather than being restructured around
   *  this. */
  step<T>(name: TurnStep, run: () => Promise<T>): Promise<T>;
  /** The steps that have run, in order — for a test, and for an error. */
  ran(): readonly TurnStep[];
  /** Refuse a turn that never reached the end. */
  assertComplete(): void;
}

/** Start one model turn.
 *
 *  Refusing rather than sorting: a layer that runs its step in the wrong place
 *  has a bug worth seeing, and silently accepting it would hide the one thing
 *  this module exists to protect. */
/** Set by a test to watch what the PRODUCT's turns actually do. The seam
 *  exists because the alternative — asserting the steps from inside the loop —
 *  would be the loop checking itself, and because nothing else can see across
 *  the three layers a turn spans. */
let observer: ((ran: readonly TurnStep[]) => void) | undefined;

export function _setTurnStepObserverForTests(fn: ((ran: readonly TurnStep[]) => void) | undefined): void {
  observer = fn;
}

export function beginTurn(): TurnPipeline {
  const ran: TurnStep[] = [];
  let next = 0;
  return {
    step: async (name, run) => {
      const expected = TURN_STEPS[next];
      if (name !== expected) {
        // A continuation restarts at the attempt boundary; anything else is
        // out of order.
        const restarting = next === TURN_STEPS.length && name === TURN_STEPS[ATTEMPT_START];
        if (!restarting) throw new TurnPipelineOrderError(name, expected ?? "(the turn is finished)");
        next = ATTEMPT_START;
      }
      next++;
      ran.push(name);
      const out = await run();
      if (next === TURN_STEPS.length) observer?.(ran);
      return out;
    },
    ran: () => ran,
    assertComplete: () => {
      if (next !== TURN_STEPS.length) throw new TurnPipelineIncompleteError(ran);
    },
  };
}
