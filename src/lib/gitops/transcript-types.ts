// The shape of one recorded git invocation — framework-free on purpose, so the
// Settings UI (client) and the recorder (server-only transcript.ts) share it
// without the client importing a server module.

export interface GitInvocation {
  /** As it would be typed: `git push origin master --follow-tags`. The
   *  credential plumbing BOS prepends (`-c credential.helper=…`) is not part of
   *  it, and any `user:secret@` in a URL is masked. */
  command: string;
  cwd?: string;
  /** git's exit code; -1 when git could not be started at all. */
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}
