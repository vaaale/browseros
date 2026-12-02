// Files BOS writes INSIDE an asset directory (`data/agents/<id>/`,
// `data/skills/<id>/`) that are BOS's bookkeeping ABOUT the asset, not part of
// the asset.
//
// One list, in one place, because two subsystems have to agree on it:
//
//   - the agent/skill stores WRITE these (seed revisions, one-time migration
//     markers), so a migration runs exactly once per install;
//   - bundled-asset seeding HASHES an asset directory to decide whether the
//     user edited an installed agent/skill, and must therefore EXCLUDE them.
//
// When those two disagreed, BOS's own migration marker counted as a user edit:
// `backfillLegacyAllowlists()` writes `.capabilities-migrated` into every
// directory under `data/agents/`, including agents installed from a marketplace
// item — so the next reconciliation pass saw a changed directory and reported
// "this agent was edited since it was installed" on an agent nobody had
// touched. Accepting the update deleted the marker, the next boot rewrote it,
// and the prompt returned forever.
//
// One entry is the USER's, not BOS's: an item agent's permission overlay
// (`.permissions.json`, 068 FR-001). It is about the copy rather than part of
// it for the same reason — "hash differs" must mean the user changed the
// agent's CONTENT (its prompt, name, description), never that they allowed it
// an MCP server, or every permission the item needs turns its next update into
// "keep yours or replace" (FR-002). An update replaces the definition and keeps
// it (bundledAssets' copyAsset); an uninstall removes it (C-3).
//
// A new marker MUST be added here, not declared privately beside the code that
// writes it. `tests/services/bundled-assets.test.ts` runs the real agent store's
// migrations over an installed bundled agent and asserts no conflict is raised,
// so a marker that skips this list fails there rather than in a user's Settings.

/** Records which item an asset was installed from, and what was installed. */
export const PROVENANCE_FILE = ".installed-from.json";

/** Which revision of BOS's own seed produced this copy (agent + skill stores). */
export const SEED_REV_FILE = ".seed-rev";

/** One-time migration markers, each guarding a backfill in subagents/store.ts.
 *  `.capabilities-migrated` guarded the "every tool" backfill 072 deleted:
 *  nothing writes or reads it any more, but copies on disk still carry it, so
 *  it stays bookkeeping — hashed as content, it would mark every such agent as
 *  edited by the user. */
export const CAPABILITIES_MIGRATED_MARKER = ".capabilities-migrated";
export const CONFLICT_TOOLS_BACKFILL_MARKER = ".conflict-tools-backfilled";
export const SELF_HEAL_TOOLS_BACKFILL_MARKER = ".self-heal-tools-backfilled";
export const BROWSER_TOOLS_BACKFILL_MARKER = ".browser-tools-backfilled";
export const REVIEWER_MODE1_TOOLS_BACKFILL_MARKER = ".reviewer-mode1-tools-backfilled";
export const METHOD_TOOLS_BACKFILL_MARKER = ".method-tools-backfilled";
export const REVIEWER_WRITE_TOOLS_REVOKED_MARKER = ".reviewer-write-tools-revoked";
export const GITLAB_TRIAGE_TOOLS_REVOKED_MARKER = ".gitlab-triage-tools-revoked";

/** The user's permission changes to an item's agent (068 FR-001, C-1): kept
 *  beside BOS's copy of the item's AGENT.md so an update of the item replaces
 *  the definition and keeps them. */
export const AGENT_PERMISSIONS_FILE = ".permissions.json";

export const ASSET_BOOKKEEPING_FILES: readonly string[] = [
  PROVENANCE_FILE,
  SEED_REV_FILE,
  CAPABILITIES_MIGRATED_MARKER,
  CONFLICT_TOOLS_BACKFILL_MARKER,
  SELF_HEAL_TOOLS_BACKFILL_MARKER,
  BROWSER_TOOLS_BACKFILL_MARKER,
  REVIEWER_MODE1_TOOLS_BACKFILL_MARKER,
  METHOD_TOOLS_BACKFILL_MARKER,
  REVIEWER_WRITE_TOOLS_REVOKED_MARKER,
  GITLAB_TRIAGE_TOOLS_REVOKED_MARKER,
  AGENT_PERMISSIONS_FILE,
];

/**
 * Is this filename BOS's bookkeeping rather than asset content?
 *
 * Matched by NAME at any depth, like the provenance exclusion it generalises.
 * Deliberately an explicit list and not "any dotfile": an item may legitimately
 * ship a `.gitignore` or `.env.example` inside a skill, and silently excluding
 * those would let an update overwrite a file the user had edited — the precise
 * failure the content hash exists to prevent.
 */
export function isAssetBookkeeping(fileName: string): boolean {
  return ASSET_BOOKKEEPING_FILES.includes(fileName);
}
