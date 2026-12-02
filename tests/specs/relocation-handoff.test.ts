// 046 T001 — the relocation hand-off (FR-008b, SC-005a). THE GATE.
//
// 046 moves four agents and the driver skill out of `seed/` and into the
// spec-kit pack. On the first boot after that upgrade, a deployment still has
// `data/` copies of all of them, seeded from the OLD location. What happens to
// those copies is the entire risk of this feature, and the two kinds behave
// DIFFERENTLY:
//
//   agents — DISCOVERED from the pack root in place. `archiveDroppedSeedAgents`
//            moves the stale `data/agents/<id>` aside and 045's root precedence
//            then supplies the pack's copy. The archive firing IS the hand-off;
//            suppressing it would pin the stale copy forever, because
//            applySeedAgent never runs for an id absent from `seed/`.
//
//   skills — were COPIED by a dedicated step until 073, which made a method's
//            skills read in place and took them out of the library entirely
//            (tests/agent/method-skills-out-of-library.test.ts). What remains
//            here is the agents' half.
//
// This lands BEFORE any relocation: once assets move, the pre-relocation `data/`
// state cannot be reproduced from the tree to copy from.
//
// All three decideSeedAction branches are covered because deployments genuinely
// differ — this machine has 14 of 18 `data/agents/` stamped and 0 of 5
// `data/skills/`.
//   npm run test:unit -- tests/specs/relocation-handoff.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { decideSeedAction, seedRev } from "../../src/lib/agent/seed-sync";


// ---------------------------------------------------------------------------
// The three decideSeedAction branches, stated as the contract 046 relies on
// ---------------------------------------------------------------------------

test("stamped + unedited + dropped from seed ⇒ `archive` — the branch the hand-off needs", () => {
  // THE load-bearing branch. If this returns anything else, the stale data/
  // copy is never moved aside and the pack's version is permanently shadowed
  // by 045's root precedence (data/ wins over a pack root, by design).
  const body = "# build-studio\n";
  const rev = seedRev([body]);
  expect(decideSeedAction({ inSeed: false, liveRev: rev, stamp: { seed: "old-seed-rev", live: rev } })).toBe("archive");
});

test("UNSTAMPED ⇒ `local`, never `archive` — so no hand-off happens on its own", () => {
  // The `local` guard fires BEFORE the archive branch, so an unstamped copy is
  // spared. That is correct (it might be the deployment's own work) but it
  // means the relocation does NOT complete by itself on such a deployment —
  // the dedicated seeding step has to reach a destination that is still
  // present, and report a conflict rather than clobbering it.
  expect(decideSeedAction({ inSeed: false, liveRev: seedRev(["x"]), stamp: undefined })).toBe("local");
});

test("EDITED ⇒ `local` — the same terminal state as unstamped", () => {
  expect(
    decideSeedAction({ inSeed: false, liveRev: seedRev(["edited"]), stamp: { seed: "s", live: seedRev(["original"]) } }),
  ).toBe("local");
});

// ---------------------------------------------------------------------------
// The skill half: what the dedicated seeding step does in each state
// ---------------------------------------------------------------------------
