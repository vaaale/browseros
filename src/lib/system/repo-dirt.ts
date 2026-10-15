// Attributing new dirt in BOS's live checkout to the command that caused it.
//
// `run_command`'s local backend (forced in bastion mode — the user container IS
// the sandbox, see run-command.ts) runs with the whole container filesystem
// writable, including BOS's own git checkout. An agent debugging an item's e2e
// wrote `okf-item-pw.config.ts` into it; nothing noticed until the user tried
// to promote hours later and the Supervisor's pre-flight refused over an
// untracked file nobody remembered creating.
//
// The fix is not to detect dirt at promote time — the Supervisor already does
// that. It is to tell the ACTOR, on its next step, while it still knows what it
// was doing and can undo it.
//
// Framework-free and I/O-free: the git calls live in the caller, so the
// attribution rule is unit-testable on its own.

/** Porcelain lines present AFTER but not BEFORE — i.e. caused by this command.
 *
 *  The delta, never the absolute state: a developer's own checkout is
 *  legitimately dirty while they work, and warning about their files on every
 *  command is noise that trains everyone to ignore the warning. */
export function newlyDirtyPaths(before: string, after: string): string[] {
  const seen = new Set(
    (before || "")
      .split("\n")
      .map((l) => l.trimEnd())
      .filter(Boolean),
  );
  return (after || "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l && !seen.has(l));
}

/** One git working tree this command changed. `kind` decides what the agent is
 *  told, because the two cost different things and are cleaned up differently. */
export interface DirtyTree {
  root: string;
  label: string;
  /** "source" = BOS's own checkout; "coupled" = a repo a promote merges into.
   *  Required, with no default: a tree described as the wrong kind sends the
   *  agent to clean a tree it never touched. */
  kind: "source" | "coupled";
  lines: string[];
}

/** What the agent is told. `undefined` when it changed nothing — a warning that
 *  fires on every command is one nobody reads.
 *
 *  Accepts bare porcelain lines too, which is the BOS-checkout case this started
 *  as — the shape the tool result still carries for that tree. */
export function repoDirtiedWarning(dirt: DirtyTree[] | string[]): string | undefined {
  const trees: DirtyTree[] = (dirt as unknown[]).every((d) => typeof d === "string")
    ? (dirt as string[]).length
      ? [{ root: "/app", label: "/app", kind: "source", lines: dirt as string[] }]
      : []
    : (dirt as DirtyTree[]).filter((t) => t.lines.length);
  if (!trees.length) return undefined;

  return trees
    .map((t) =>
      t.kind === "source"
        ? `WARNING: this command modified BOS's live source checkout at ${t.label}:\n` +
          t.lines.map((l) => `  ${l}`).join("\n") +
          `\n${t.label} is the running BOS checkout, not a scratch directory. Anything left there ` +
          `blocks the next promote ("base checkout has uncommitted changes") and may be discarded ` +
          `without warning by the Supervisor's safety gate. Undo it now — remove the files you created, ` +
          `or revert the files you edited — and do the work under /workspace or /tmp instead.`
        : // A coupled repo is NOT BOS's source, and saying so would send the
          // agent to clean the wrong tree. It is the canonical checkout the
          // running system serves from — an installed item lives there through
          // its symlink (035) — and the one a promote has to merge into.
          `WARNING: this command modified ${t.label}, the canonical checkout of a repo a promote MERGES INTO:\n` +
          t.lines.map((l) => `  ${l}`).join("\n") +
          `\nThese edits are outside any feature branch. A promote commits tracked ones onto that repo's ` +
          `default branch with a generated message, and an untracked file the merge would overwrite stops ` +
          `the merge outright. If this was scratch or test output, remove it now. If it was real work, it ` +
          `belongs on the feature branch — redo it there (an item's tests run on a branch: buildstudio_run_tests).`,
    )
    .join("\n\n");
}
