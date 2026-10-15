import { stopRig } from "./rig/rig.mjs";

// Always, including after a failing run — and VERIFIED. A teardown nobody
// checks is how a hand-assembled run deleted two feature branches and nobody
// noticed for hours.
export default async function globalTeardown(): Promise<void> {
  if (process.env.BOS_E2E_RIG_OWNED !== "1") return;
  const result = await stopRig();
  if (result.clean === false) {
    // Loud: the suite passing is not worth a changed host.
    throw new Error(`the e2e run changed the host — see the diff above`);
  }
}
