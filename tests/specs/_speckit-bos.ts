// spec-kit's BOS flavor (090): today's 12-phase pipeline, moved from the pack's
// root to `flavors/bos/` when the root became upstream's vanilla spec-kit.
// Tests that mean "BOS's spec-kit pipeline" read it here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";

export const SPEC_KIT_BOS_ROOT = join(process.cwd(), "seed", "method-packs", "spec-kit", "flavors", "bos");

export function loadSpeckitBos(): MethodDescriptor {
  return JSON.parse(readFileSync(join(SPEC_KIT_BOS_ROOT, "method.json"), "utf8")) as MethodDescriptor;
}
