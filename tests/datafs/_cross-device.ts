import { join } from "path";
import { mkdtempSync, rmSync, writeFileSync, linkSync, unlinkSync } from "fs";
import { tmpdir } from "os";

/**
 * A directory that is on a DIFFERENT filesystem from `from`, or null when this
 * machine offers none. Verified by actually attempting the link rather than by
 * comparing `statfs` — the kernel rule being reproduced (`do_linkat` rejecting
 * a cross-MOUNT link) is not visible in a filesystem type.
 *
 * Shared by the two probe tests that need a real mount boundary
 * (probe-clone-root, probe-clone-source): the subtlety above is precisely the
 * thing that gets lost when a helper like this is copied.
 */
export function crossDeviceRoot(from: string): string | null {
  const probeSrc = join(from, ".xdev-probe");
  writeFileSync(probeSrc, "x");
  try {
    for (const candidate of ["/dev/shm", "/run/shm", tmpdir()]) {
      let root: string;
      try {
        root = mkdtempSync(join(candidate, "bos-xdev-"));
      } catch (err) {
        // Candidate absent, read-only or not writable on this machine: try the next.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES" || code === "EROFS" || code === "EPERM") continue;
        throw err;
      }
      const link = join(root, "probe.lnk");
      try {
        linkSync(probeSrc, link);
        unlinkSync(link); // same device after all — not the pair we need
        rmSync(root, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EXDEV") return root;
        rmSync(root, { recursive: true, force: true });
      }
    }
    return null;
  } finally {
    rmSync(probeSrc, { force: true });
  }
}
