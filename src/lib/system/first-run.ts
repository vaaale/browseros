import "server-only";
import { readNamespace } from "@/lib/config/store";
import { hasCredentials } from "@/lib/agent/provider";

/** Is this BOS on its first run — setup not completed and no AI credentials
 *  yet? THE rule: it opens the setup wizard (`GET /api/system/setup`) and it
 *  admits the wizard's one-time steps (`/api/system/setup/repos`'s system
 *  store), so nothing the wizard may do outlives the wizard. */
export async function isFirstRun(): Promise<boolean> {
  const sys = await readNamespace("system");
  return !sys.setupComplete && !(await hasCredentials());
}
