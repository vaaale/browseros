import "server-only";
import { promises as fs } from "fs";

// "Does this path exist?" — one policy. Only ENOENT (nothing there) and ENOTDIR
// (a path segment is a file, so nothing can be there) mean "no"; any other
// failure — permissions, I/O — is an error, not an absence. A bare
// `try { await fs.access(p); return true } catch { return false }` answered
// "no" for all of them, and was copied into half a dozen modules.

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

/** The result of `op`, or undefined when its path is not there — the same
 *  policy as pathExists: only ENOENT and ENOTDIR are an absence; any other
 *  failure is thrown. For `readFile`, `lstat`, `readlink`, `readdir`, … */
export async function orAbsent<T>(op: Promise<T>): Promise<T | undefined> {
  try {
    return await op;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}
