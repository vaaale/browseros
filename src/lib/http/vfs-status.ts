import { MimeDatabaseMissing } from "@/lib/mime/database";

/** The HTTP status of a failed VFS request: "not there" (404) is not "broken"
 *  (500) is not "asked wrongly" (400). Answering 400 to everything made a client
 *  parse the error text to tell a missing file from a failing disk. One policy for
 *  every route that reads a VFS path (the fs route, the associations routes). */
export function statusFor(err: unknown): number {
  if (err instanceof MimeDatabaseMissing) return 500; // the host, not the request
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return 404;
  if (code === "EACCES" || code === "EPERM" || code === "EIO" || code === "ENOSPC" || code === "EROFS") return 500;
  return 400; // a path that escapes the VFS, a directory read as a file, …
}
