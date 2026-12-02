// The unit run's global setup (playwright.unit.config.ts): starts from empty
// scratch dirs, so what the teardown finds there is THIS run's — a run killed
// half-way (an OOM, a ^C) never ran its fixtures' cleanups, and its debris is
// not a leak of the next run's (tests/_test-scratch.ts).
import { clearScratch, TESTS_DIR } from "./_test-scratch";

export default async function globalSetup(): Promise<void> {
  clearScratch(TESTS_DIR);
}
