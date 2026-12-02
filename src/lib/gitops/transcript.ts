import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { GitInvocation } from "./transcript-types";
import { shellQuote } from "@/lib/system/shell-export";
import { redactUrlCredentials } from "../../../tools/supervisor/redact.cjs";

// The git commands an operation actually ran, with what git actually said.
//
// Recorded at the ONE place every git CLI call goes through (`runGit` in
// git-ops.ts), for exactly as long as `withGitTranscript` is on the stack — so
// a Pull or Push can show the user its real `git fetch` / `git push` output
// instead of a sentence BOS composed about it. Nothing is recorded outside a
// transcript scope, and concurrent requests each get their own, because the
// scope is an AsyncLocalStorage context rather than shared state.

export type { GitInvocation } from "./transcript-types";

/** Longest stdout/stderr kept per command. A Pull/Push prints a few lines; the
 *  cap only stops one pathological command from bloating the response. */
const MAX_STREAM = 20_000;

const recorder = new AsyncLocalStorage<GitInvocation[]>();

/** Run `fn`, appending every git command it runs to `into`. The caller owns
 *  `into`, so the record survives `fn` throwing. */
export function withGitTranscript<T>(into: GitInvocation[], fn: () => Promise<T>): Promise<T> {
  return recorder.run(into, fn);
}

/** Called by runGit for every invocation; a no-op outside a transcript scope. */
export function recordGitInvocation(inv: { args: string[]; cwd?: string; exitCode: number; stdout: string; stderr: string; durationMs: number }): void {
  const into = recorder.getStore();
  if (!into) return;
  into.push({
    command: redactCredentials(["git", ...inv.args.map(shellQuote)].join(" ")),
    cwd: inv.cwd,
    exitCode: inv.exitCode,
    stdout: cap(redactCredentials(inv.stdout)),
    stderr: cap(redactCredentials(inv.stderr)),
    durationMs: inv.durationMs,
  });
}

/** Mask the userinfo of any URL: `https://alice:s3cret@host` → `https://***@host`.
 *  The one log redaction's URL rule (tools/supervisor/redact.cjs), which
 *  git-ops.log and the central log apply too. */
export function redactCredentials(text: string): string {
  return redactUrlCredentials(text);
}

function cap(s: string): string {
  return s.length <= MAX_STREAM ? s : `${s.slice(0, MAX_STREAM)}\n… (${s.length - MAX_STREAM} more characters)`;
}
