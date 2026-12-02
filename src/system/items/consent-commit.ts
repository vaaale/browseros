import "server-only";
import { execFile, type ExecFileError } from "@/lib/process";

// THE binding of a consent to the version it was asked about (apps/marketplace-app
// FR-020, SC-007: what a Trust grants is what the dialog showed).
//
// A consent question — an install's or a sync's 409 `plugin-consent-required` —
// describes one commit of the marketplace's repository, and names it (`commit`).
// The trusted repeat sends that commit back, and the answer counts for THAT
// commit only: the sync moves to it and no further, the install installs only
// while the clone is at it. Anything else — upstream gained commits since, a
// force-push dropped the one asked about, a sync moved the clone under an install
// — is a new question about what is there now.
//
// It used to be `trust: true` alone: "Trust and update" re-fetched and
// fast-forwarded to whatever the remote held at click time, so whoever controls
// the remote could push between the dialog and the click, and the code — and the
// declared uses — the user never saw ran as consented
// (tests/apps/consent-bound-to-commit.test.ts).

/** A full commit id, SHA-1 or SHA-256. Never a ref: a ref names whatever it
 *  points at when it is read, which is the defect this module exists to end. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The user's answer to a consent question, as the request carries it. */
export interface ConsentAnswer {
  trust?: boolean;
  /** The commit the question described — its 409's `commit`. */
  commit?: unknown;
}

/** The commit a request consents to; `undefined` when it does not trust. A
 *  `trust` that names no commit consents to nothing in particular, and is
 *  refused — the route answers 400. */
export function consentedCommit(answer: ConsentAnswer): string | undefined {
  if (!answer.trust) return undefined;
  if (typeof answer.commit !== "string" || !COMMIT_ID.test(answer.commit)) {
    throw new Error(
      "trust must name the commit the consent question described (its `commit`) — a consent counts only for the version it was asked about.",
    );
  }
  return answer.commit;
}

/** The commit `ref` names in `repo`, now. What a consent question describes. */
export async function commitAt(repo: string, ref: string): Promise<string> {
  const { stdout } = await execFile("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repo, timeout: 60_000 });
  return String(stdout).trim();
}

async function gitPredicate(repo: string, args: string[]): Promise<boolean> {
  try {
    await execFile("git", args, { cwd: repo, timeout: 60_000 });
    return true;
  } catch (err) {
    if ((err as ExecFileError).code === 1) return false;
    throw err;
  }
}

/** A reviewed commit is still eligible only while it is on the upstream
 *  history and advancing the current clone to it would be a fast-forward. */
export async function canAdvanceToConsent(repo: string, commit: string, upstream: string): Promise<boolean> {
  if (!(await gitPredicate(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{commit}`]))) return false;
  return (await gitPredicate(repo, ["merge-base", "--is-ancestor", "HEAD", commit])) &&
    (await gitPredicate(repo, ["merge-base", "--is-ancestor", commit, upstream]));
}
