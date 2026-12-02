// Filesystem probes for the Supervisor — one copy of each policy.
import { promises as fs } from "node:fs";

/** Whether `p` exists. ENOENT (nothing there) and ENOTDIR (a segment is a
 *  file) mean "no"; any other failure — permissions, I/O — is a FAILURE and
 *  propagates. Reporting it as absence is how a workspace that exists but
 *  cannot be read gets re-provisioned over the agent's work, and how a promote
 *  stopped warning about the config it was about to lose. */
export async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return false;
    throw e;
  }
}
