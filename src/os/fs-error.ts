// A Node filesystem error names the HOST path it failed on —
// `ENOENT: no such file or directory, open '/home/…/data/vfs/Documents/x.md'`.
// A layer that gives its callers a namespace of its own (the VFS, a skill's
// bundled files) must not hand them that path: an agent told a file lives at a
// host path takes it to a tool that only resolves the layer's paths, and keeps
// failing there. The same error re-raised at the caller's path keeps what a
// caller decides on — `code` (ENOENT is a 404), `errno`, `syscall` — and the
// original stays the `cause`, for the server's own log.
//
// No `server-only`, no fs — unit-testable and importable by any layer.

interface SystemError extends Error {
  code: string;
  errno?: number;
  syscall: string;
}

function isSystemError(err: unknown): err is SystemError {
  const e = err as Partial<SystemError> | null;
  return err instanceof Error && typeof e?.code === "string" && typeof e.syscall === "string";
}

/** `err` re-raised to name `where` — the path as the caller addressed it — in
 *  place of the host path; `err` itself when it is not a filesystem error. */
export function fsErrorAt(err: unknown, where: string): unknown {
  if (!isSystemError(err)) return err;
  // Node's own wording, without the host path: "no such file or directory".
  const what = /^[A-Z0-9_]+: (.+?), [a-z_]+(?: '.*)?$/.exec(err.message)?.[1] ?? err.code;
  return Object.assign(new Error(`${err.code}: ${what}, ${err.syscall} ${where}`, { cause: err }), {
    code: err.code,
    errno: err.errno,
    syscall: err.syscall,
  });
}
