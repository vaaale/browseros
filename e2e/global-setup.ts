import { startRig } from "./rig/rig.mjs";

// The suite provisions the instance it tests (docs/plans/2026-10-11-e2e-rig.md).
//
// This used to write `setupComplete` into `process.cwd()/data` — the
// DEVELOPER's data dir — and said so: "until BOS supports a separate data dir
// (DataFS), e2e runs against the app's real data dir". That is no longer true:
// the rig owns a data dir, and seeds that flag inside it.
//
// `BOS_E2E_REUSE=1` attaches to a rig already started with
// `npm run e2e:rig start`, for iteration. It is never the default: a suite that
// silently adopts whatever is listening cannot report a trustworthy result,
// and once did (it tested a dev server that was never configured for it).
export default async function globalSetup(): Promise<void> {
  if (process.env.BOS_E2E_REUSE === "1") {
    process.env.BOS_E2E_RIG_OWNED = "0";
    return;
  }
  await startRig({ prod: process.env.BOS_E2E_PROD === "1" });
  process.env.BOS_E2E_RIG_OWNED = "1";
}
