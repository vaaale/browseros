// Pure, framework-free helpers for developer feature branches. Usable from both
// client (elicitation card, selector) and server (delegate route, workflow
// runner).
//
// TWO PREFIXES, ONE RULE (053 FR-002/FR-002a). A feature branch is
// `<prefix><kebab-name>` with one to four lowercase dash-separated segments
// (specs/005-self-modification FR-003):
//
//   bos/   BrowserOS's own source, its built-in apps, and marketplace items —
//          everything BOS builds, previews and promotes.
//   prj/   A registered project (053): a repository BOS DRIVES but does not
//          HOST. The prefix is load-bearing rather than cosmetic — the
//          Supervisor's `isFeatureBranch` matches `bos/` only, so a `prj/*`
//          branch is invisible to preview restoration, the toolbar branch
//          list, feature-branch reclamation and `requireFeatureBranch` without
//          a single exception being written anywhere.
//
// The slug rule is shared, not copied per prefix. Two near-copies of one naming
// rule is how the two spellings of a single constant have repeatedly drifted in
// this subsystem.

export const BRANCH_PREFIXES = { bos: "bos/", project: "prj/" } as const;
export type BranchPrefix = (typeof BRANCH_PREFIXES)[keyof typeof BRANCH_PREFIXES];

const ALL_PREFIXES: readonly BranchPrefix[] = [BRANCH_PREFIXES.bos, BRANCH_PREFIXES.project];

/** Feature branches that exist, grouped by the repository holding them (053
 *  FR-007c).
 *
 *  Declared HERE, in the framework-free module, because the branch SELECTOR is
 *  a client component and the module that computes groups is `server-only`.
 *  Widening that one with a Node dependency to save an import is the mistake
 *  AGENTS.md §1.3 (I) names explicitly. */
export interface FeatureBranchGroup {
  /** The git filesystem id — `bos-src`, a marketplace id, or a store/project id. */
  repoId: string;
  /** What to show a human. */
  label: string;
  /** Branch names that exist in this repository, sorted. */
  branches: string[];
}

/** One to four lowercase dash-separated segments. Shared by every prefix. */
export const FEATURE_BRANCH_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+){0,3}$/;

/** A `bos/` feature branch, specifically.
 *
 *  Deliberately NOT widened to `prj/`: its readers mean BrowserOS. self-heal
 *  derives `bos/self-heal-<caseId>` from it, and
 *  tests/specs/test-branch-naming.test.ts uses it to police fixture names. Ask
 *  `isValidFeatureBranch(branch, BRANCH_PREFIXES.bos)` for the same question in
 *  new code; this constant stays for the two callers that embed the shape. */
export const FEATURE_BRANCH_RE = /^bos\/[a-z0-9]+(?:-[a-z0-9]+){0,3}$/;

/** Split a branch into its prefix and slug, or null when it is neither a known
 *  prefix nor a valid slug. The ONE validator — everything below is phrased in
 *  terms of it. */
export function parseFeatureBranch(branch: string): { prefix: BranchPrefix; slug: string } | null {
  const b = (branch ?? "").trim();
  const prefix = ALL_PREFIXES.find((p) => b.startsWith(p));
  if (!prefix) return null;
  const slug = b.slice(prefix.length);
  return FEATURE_BRANCH_SLUG.test(slug) ? { prefix, slug } : null;
}

/**
 * Is this a valid feature branch?
 *
 * With `prefix`, requires THAT prefix — and rejects the other's, both ways.
 * That mutual exclusion is the point of 053 FR-002b: a guard that can be
 * loosened to admit the other kind's branches is the exemption the prefix
 * exists to replace.
 *
 * Without `prefix`, accepts any known prefix. That is the right default for the
 * callers that ask "is this a feature branch at all" — recording a conversation's
 * active branch, listing declared branches — all of which must now see both.
 */
export function isValidFeatureBranch(branch: string, prefix?: BranchPrefix): boolean {
  const parsed = parseFeatureBranch(branch);
  if (!parsed) return false;
  return prefix ? parsed.prefix === prefix : true;
}

// Words that add no meaning to a branch name — dropped when deriving a slug.
const STOPWORDS = new Set([
  "a", "an", "the", "to", "of", "for", "and", "or", "in", "on", "with", "into",
  "please", "can", "you", "we", "i", "it", "this", "that", "make", "let", "lets",
  "add", "create", "build", "implement", "turn", "convert", "system", "component",
]);

/** Slugify arbitrary text into up to four lowercase dash-separated segments. */
function slugSegments(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
}

/**
 * Normalize a user-supplied name into a valid `<prefix><kebab-name>` branch, or
 * return null when nothing usable remains.
 *
 * WHICH PREFIX, in order:
 *   1. `prefix`, when given. An explicit prefix comes from the branch's RESOLVED
 *      SCOPE (the API route) and must win over anything the user typed — a name
 *      is not a place to re-decide which product a branch belongs to.
 *   2. The name's own prefix, when it already carries a known one. This is what
 *      makes a round trip lossless.
 *   3. `bos/`.
 *
 * Step 2 is not a nicety. This used to strip only `^bos/` and slugify the rest,
 * so `prj/playable-core` came back as `bos/prj-playable-core` — a DIFFERENT
 * branch, in a different repository, silently. `PATCH
 * /api/assistant/feature-branches` runs this on a conversation's active branch.
 */
export function normalizeFeatureBranch(name: string, prefix?: BranchPrefix): string | null {
  const raw = (name ?? "").trim();
  const carried = ALL_PREFIXES.find((p) => raw.toLowerCase().startsWith(p));
  const withoutPrefix = carried ? raw.slice(carried.length) : raw;
  const segments = slugSegments(withoutPrefix).slice(0, 4);
  if (segments.length === 0) return null;
  const branch = `${prefix ?? carried ?? BRANCH_PREFIXES.bos}${segments.join("-")}`;
  return isValidFeatureBranch(branch) ? branch : null;
}

/**
 * Derive a suggested branch from a task description. Drops stopwords, keeps the
 * first few meaningful words, and always returns a valid branch (falls back to
 * `<prefix>change`).
 */
export function suggestFeatureBranchName(task: string, prefix?: BranchPrefix): string {
  const meaningful = slugSegments(task).filter((w) => !STOPWORDS.has(w));
  const picked = (meaningful.length > 0 ? meaningful : slugSegments(task)).slice(0, 4);
  const p = prefix ?? BRANCH_PREFIXES.bos;
  return normalizeFeatureBranch(picked.join("-"), p) ?? `${p}change`;
}
