import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { orAbsent, pathExists } from "@/os/path-exists";
import { logger } from "@/lib/logging";
import type { Agent, AgentType, AgentVisibility } from "./types";
import { parseFrontmatter, buildFrontmatter, asString, asList, asBool } from "./markdown";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { CAPABILITIES } from "@/lib/agent/capabilities-registry";
import { reconcileInstalledItemAssets, itemAgentCopies } from "@/system/marketplace/install/bundledAssets";
import { ownerOf } from "@/os/chats-dir";
import { applyOverlay, overlayFor, PERMISSION_FIELDS, type PermissionLists, type PermissionOverlay } from "@/lib/agent/agent-permissions";
import { AgentPermissionsDamagedError, readAgentPermissions, updateAgentPermissions } from "./permissions-file";
// Marker filenames are declared centrally (`@/os/asset-bookkeeping`) because
// bundled-asset seeding hashes these same directories to decide whether the USER
// edited an installed agent. A marker declared privately here counts as content
// there, and BOS's own migration then reports itself as a user edit.
import {
  CONFLICT_TOOLS_BACKFILL_MARKER,
  SELF_HEAL_TOOLS_BACKFILL_MARKER,
  BROWSER_TOOLS_BACKFILL_MARKER,
  REVIEWER_MODE1_TOOLS_BACKFILL_MARKER,
  METHOD_TOOLS_BACKFILL_MARKER,
  REVIEWER_WRITE_TOOLS_REVOKED_MARKER,
  GITLAB_TRIAGE_TOOLS_REVOKED_MARKER,
} from "@/os/asset-bookkeeping";
import { archiveSeededDir, decideSeedAction, readSeedStamp, seedRev, writeSeedStamp } from "@/lib/agent/seed-sync";
import { agentRoots, collisionsAmong, shadowedPackAgents, type AgentCollision, type AgentRoot, type ProviderAgentRoot, type ProviderOutput, type ShadowedPackAgent } from "./roots";

/** Resolved per call, NOT captured at module scope. `dataDir()` is env-driven
 *  (`BOS_DATA_DIR`) and BOS changes it at runtime — a feature-branch data clone
 *  and a per-user container both point it elsewhere — so a module-scope constant
 *  serves whatever path was current the first time this module was imported. */
function agentsDir(): string {
  return path.join(dataDir(), "agents");
}
/** Agents moved aside by seed reconciliation (never deleted) — see seed-sync.ts.
 *  Per call, like agentsDir(): computed at module load it was whichever data
 *  dir was current when this module was first imported. */
function archiveDir(): string {
  return path.join(agentsDir(), ".archive");
}

// Folder id of the shared "default prompt" template. Not a runnable agent — its
// body is prepended to any agent whose useDefaultPrompt is true. Managed via
// Settings → Agents → Default Agent; filtered out of the normal agent list.
export const DEFAULT_PROMPT_AGENT_ID = "default_agent";

// Root of the seed directory. Each subfolder contains an AGENT.md that is
// copied into data/agents/. Reconciled rather than merely backfilled: a copy
// BOS wrote and nobody has edited since tracks the seed (updated in place, or
// archived when the seed drops the id); anything locally edited is left alone.
// See seed-sync.ts for the .seed-rev mechanism and its one-time migration cost.
const SEED_DIR = path.join(process.cwd(), "seed", "agents");

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `agent-${Date.now().toString(36)}`;
}

// ── Seed loading ─────────────────────────────────────────────────────────────

/** Returns all agent ids present in the seed directory. */
async function listSeedIds(): Promise<string[]> {
  const entries = (await orAbsent(fs.readdir(SEED_DIR, { withFileTypes: true }))) ?? [];
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/**
 * Reconcile one seed agent into data/agents/: write it when absent, refresh it
 * when BOS's own copy is untouched and the seed has moved on, and never touch a
 * locally edited one (Settings → Agents edits, capability changes, and the
 * allowlist backfills below all count as edits, which is the point).
 */
async function applySeedAgent(id: string): Promise<string | null> {
  const seedRaw = await orAbsent(fs.readFile(path.join(SEED_DIR, id, "AGENT.md"), "utf8"));
  if (seedRaw === undefined) return null;
  const dir = path.join(agentsDir(), id);
  const liveRaw = await orAbsent(fs.readFile(path.join(dir, "AGENT.md"), "utf8"));
  const action = decideSeedAction({
    inSeed: true,
    liveRev: liveRaw === undefined ? undefined : seedRev([liveRaw]),
    stamp: await readSeedStamp(dir),
    seedRev: seedRev([seedRaw]),
  });
  if (action !== "seed" && action !== "update") return null;
  await fs.mkdir(dir, { recursive: true });
  await writeFileAtomic(path.join(dir, "AGENT.md"), seedRaw);
  // Refreshing an agent restores the seed's own frontmatter — so the named
  // backfills below must run over it again, and their per-agent marker (which
  // exists to make them one-shot) has to go with it.
  if (action === "update") {
    await fs.rm(path.join(dir, CONFLICT_TOOLS_BACKFILL_MARKER), { force: true });
  }
  return id;
}

/**
 * Stamp the agents just written, AFTER the migrations that rewrite them. The
 * `live` half of the stamp must describe the final bytes on disk, not what
 * `applySeedAgent` wrote — otherwise every seeded agent reads as locally
 * modified on the next boot and nothing ever updates again.
 */
async function stampSeededAgents(ids: string[]): Promise<void> {
  for (const id of ids) {
    const dir = path.join(agentsDir(), id);
    const [seedRaw, liveRaw] = await Promise.all([
      orAbsent(fs.readFile(path.join(SEED_DIR, id, "AGENT.md"), "utf8")),
      orAbsent(fs.readFile(path.join(dir, "AGENT.md"), "utf8")),
    ]);
    if (seedRaw === undefined || liveRaw === undefined) continue;
    await writeSeedStamp(dir, { seed: seedRev([seedRaw]), live: seedRev([liveRaw]) });
  }
}

/**
 * Archive agents BOS seeded that the seed no longer ships — the deletion half
 * of reconciliation. Only ever touches a copy that is provably still BOS's own
 * (stamped and unedited); anything the user made theirs stays.
 */
async function archiveDroppedSeedAgents(seedIds: string[]): Promise<void> {
  // An unreadable or empty seed directory must never read as "everything was
  // deleted" — that would archive the whole agent set on a broken deployment.
  if (seedIds.length === 0) return;
  const shipped = new Set(seedIds);
  const entries = (await orAbsent(fs.readdir(agentsDir(), { withFileTypes: true }))) ?? [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (shipped.has(entry.name) || isProtectedAgentId(entry.name)) continue;
    const dir = path.join(agentsDir(), entry.name);
    const liveRaw = (await orAbsent(fs.readFile(path.join(dir, "AGENT.md"), "utf8"))) ?? null;
    const action = decideSeedAction({
      inSeed: false,
      liveRev: liveRaw === null ? undefined : seedRev([liveRaw]),
      stamp: await readSeedStamp(dir),
    });
    if (action === "archive") await archiveSeededDir(dir, archiveDir(), entry.name);
  }
}

function toMarkdown(a: Agent): string {
  return buildFrontmatter(
    {
      name: a.name,
      description: a.description,
      type: a.type,
      model: a.model,
      subagent_type: a.subagentType,
      tools: a.tools,
      skills: a.skills,
      mcp: a.mcp,
      methods: a.methods,
      deferredTools: a.deferredTools,
      useDefaultPrompt: a.useDefaultPrompt,
      // Written only when they are not the default, so an edited copy keeps
      // what it was — a delegate-only agent saved in Settings must not become
      // picker-visible, nor an item's agent delegatable (057 FR-016).
      visibility: a.visibility && a.visibility !== "picker" ? a.visibility : undefined,
      discovery: a.discovery === false ? false : undefined,
    },
    a.systemPrompt,
  );
}

const VISIBILITIES: readonly AgentVisibility[] = ["picker", "delegate-only", "item"];

function fromMarkdown(id: string, src: string): Agent {
  const { meta, body } = parseFrontmatter(src);
  const type = (asString(meta.type) === "claude" ? "claude" : "local") as AgentType;
  return {
    id,
    name: asString(meta.name) || id,
    description: asString(meta.description) || "",
    type,
    systemPrompt: body,
    tools: asList(meta.tools),
    skills: asList(meta.skills),
    mcp: asList(meta.mcp),
    methods: asList(meta.methods),
    deferredTools: asList(meta.deferredTools),
    useDefaultPrompt: asBool(meta.useDefaultPrompt),
    model: asString(meta.model),
    subagentType: asString(meta.subagent_type),
    ...(VISIBILITIES.includes(asString(meta.visibility) as AgentVisibility) ? { visibility: asString(meta.visibility) as AgentVisibility } : {}),
    ...(asBool(meta.discovery) === false ? { discovery: false } : {}),
  };
}


// Tracked PER DATA ROOT, not per process. `dataDir()` is env-driven and BOS
// changes it at runtime (a feature-branch data clone, a per-user container), so
// a single boolean meant only the FIRST root ever got seeded — after switching
// roots, the seeded agents/skills would silently never appear there.
const seededRoots = new Set<string>();
async function ensureSeed(): Promise<void> {
  const root = agentsDir();
  if (seededRoots.has(root)) return;
  seededRoots.add(root);
  await fs.mkdir(root, { recursive: true });
  // Reconcile every seed agent (including default_agent): seed what's missing,
  // refresh what BOS wrote and nobody edited, archive what the seed dropped.
  // A locally edited agent is never written to — user edits always win.
  const seedIds = await listSeedIds();
  const written: string[] = [];
  for (const id of seedIds) {
    const wrote = await applySeedAgent(id);
    if (wrote) written.push(wrote);
  }
  await archiveDroppedSeedAgents(seedIds);
  // Marketplace items may bundle their own agents (040-okf-knowledge-base).
  // Reconciled here, not only at install time, because an already-installed
  // item that gains an agent would otherwise never surface it — nobody
  // reinstalls an item they already have. Same additive contract as the seed
  // agents above: never overwrites a locally-modified copy.
  await reconcileInstalledItemAssets();
  // 035: a pre-existing data/agents/devops/AGENT.md (from any prior install)
  // is never re-seeded — applySeedAgent returns early when the destination
  // exists — so it would silently lack the conflict_* tools and every
  // escalation would fail at the first tool call. Backfill the ids explicitly.
  await backfillConflictTools();
  // 031: the same problem for self-healing. The autonomous fix pipeline runs as
  // the build-studio agent and reports through `self_heal_complete_fix` /
  // `self_heal_request_decision`; the Diagnostician is the conversation-reviewer
  // agent and writes through `submit_diagnostics_report`. A pre-existing copy of
  // either agent would lack all of them, so a diagnosed fix could be built and
  // then never reported — the mechanism would look broken rather than absent.
  await backfillSelfHealTools();
  // Browser automation v2: same problem again for the browser_* driving tools.
  // A pre-existing assistant (seeded before the redesign) would silently lack
  // every browser tool, so Settings → Browser Automation would toggle a feature
  // the main agent cannot reach.
  await backfillBrowserTools();
  // The reviewer's query pair (this change) — same reason as every grant above.
  await backfillReviewerMode1Tools();
  // 073/074: Build Studio's agent says where it works (the run then has the
  // method that governs it) and updates a method's upstream. Same additive,
  // marker-guarded grant.
  await backfillAgentTools(METHOD_TOOLS_BACKFILL_MARKER, { "build-studio": ["workspace_select", "methods_update"] });
  // The other direction, once: the Diagnostician (conversation-reviewer) was
  // seeded with write and delegation tools its prompt and the self-heal spec
  // deny it. The seed no longer grants them; an installed copy the seed will
  // not refresh — and the backfills above make this one read as edited — has
  // them taken back here.
  await revokeAgentTools(REVIEWER_WRITE_TOOLS_REVOKED_MARKER, REVIEWER_REVOKED_TOOL_IDS);
  // And once for the Gitlab Issue Agent, which ran on issue text anyone can
  // write while holding a shell, memory, the web and a browser.
  await revokeAgentTools(GITLAB_TRIAGE_TOOLS_REVOKED_MARKER, GITLAB_TRIAGE_REVOKED);
  // LAST: the backfills above rewrite the files applySeedAgent just wrote,
  // so the stamp has to describe the bytes that ended up on disk. Stamping any
  // earlier makes every seeded agent look locally edited on the next boot.
  await stampSeededAgents(written);
}

/** Tool ids the conflict-resolution pipeline needs (035). */
const CONFLICT_TOOL_IDS = [
  "conflict_read",
  "conflict_write",
  "conflict_decision",
  "conflict_status",
  "conflict_complete",
  "conflict_abandon",
] as const;

/** Additive, idempotent, and marker-guarded, exactly like the allowlist
 *  migration above: a user who later removes these ids keeps them removed. */
async function backfillConflictTools(): Promise<void> {
  const agentDir = path.join(agentsDir(), "devops");
  const marker = path.join(agentDir, CONFLICT_TOOLS_BACKFILL_MARKER);
  if (await pathExists(marker)) return;

  const file = path.join(agentDir, "AGENT.md");
  const src = await orAbsent(fs.readFile(file, "utf8"));
  if (src === undefined) return; // no devops agent on this install — the seed will bring the new one
  const agent = fromMarkdown("devops", src);
  const missing = CONFLICT_TOOL_IDS.filter((id) => !agent.tools?.includes(id));
  if (missing.length > 0) {
    await writeFileAtomic(file, toMarkdown({ ...agent, tools: [...missing, ...(agent.tools ?? [])] }));
  }
  await writeBackfillMarker(marker);
}

/** The one-shot marker of an additive backfill. Its failure is logged with the
 *  cause, not thrown — a contained step: the grant itself is written, and a
 *  missing marker only means the next start grants it again. */
async function writeBackfillMarker(marker: string): Promise<void> {
  try {
    await writeFileAtomic(marker, "1");
  } catch (err) {
    logger().error("agents.store", `could not record ${marker}; the next start applies the grant again`, err);
  }
}

/** Tool ids each agent needs for the self-healing mechanism to function (031). */
const SELF_HEAL_TOOL_IDS: Record<string, readonly string[]> = {
  "build-studio": ["self_heal_request_decision", "self_heal_complete_fix", "self_heal_status"],
  "conversation-reviewer": ["submit_diagnostics_report", "app_list", "query_events", "get_event"],
  assistant: ["self_heal_request", "self_heal_status"],
};

/**
 * The one additive tool backfill. A deployment seeded before a tool existed
 * keeps its old AGENT.md forever (`applySeedAgent` never overwrites), so each
 * new capability that an agent MUST have ships with a marker-guarded grant.
 *
 * Marker-guarded rather than "add if missing" on every read, because the two
 * are not the same promise: once the marker is down, a user who removes one of
 * these ids keeps it removed. Re-granting it on the next boot would make the
 * Settings → Agents tool list unwritable for exactly the tools BOS cares about.
 *
 * Extracted from the three byte-identical copies that preceded it (conflict_*,
 * self_heal_*, browser_*); each still has its OWN marker — that is what makes
 * them independent migrations rather than one that can only run once.
 */
async function backfillAgentTools(marker: string, grants: Record<string, readonly string[]>): Promise<void> {
  for (const [id, toolIds] of Object.entries(grants)) {
    const agentDir = path.join(agentsDir(), id);
    const markerPath = path.join(agentDir, marker);
    if (await pathExists(markerPath)) continue; // already backfilled for this agent

    const file = path.join(agentDir, "AGENT.md");
    const src = await orAbsent(fs.readFile(file, "utf8"));
    if (src === undefined) continue; // not installed here — the seed brings the new definition
    const agent = fromMarkdown(id, src);
    const missing = toolIds.filter((toolId) => !agent.tools?.includes(toolId));
    if (missing.length > 0) {
      await writeFileAtomic(file, toMarkdown({ ...agent, tools: [...(agent.tools ?? []), ...missing] }));
    }
    await writeBackfillMarker(markerPath);
  }
}

/** Additive, idempotent and marker-guarded (031). */
async function backfillSelfHealTools(): Promise<void> {
  await backfillAgentTools(SELF_HEAL_TOOLS_BACKFILL_MARKER, SELF_HEAL_TOOL_IDS);
}

/** What a Mode-1 behavioural review needs to be worth running at all.
 *
 *  The query pair, because without it the reviewer can only read a conversation
 *  as prose through `conversation_page`, which returns a whole turn however
 *  large it is — the 277k-token page that made a production review fetch the
 *  same page fourteen times and never see it.
 *
 *  `self_heal_request`, because without it a correct finding's only destination
 *  is a markdown file nothing reads. Escalation, deliberately, rather than an
 *  edit tool: self-heal is already the one pipeline that classifies scope,
 *  requires a test and puts the exact edit in front of the user. */
const REVIEWER_MODE1_TOOL_IDS: Record<string, readonly string[]> = {
  "conversation-reviewer": ["conversation_query", "conversation_event", "self_heal_request"],
};

async function backfillReviewerMode1Tools(): Promise<void> {
  await backfillAgentTools(REVIEWER_MODE1_TOOLS_BACKFILL_MARKER, REVIEWER_MODE1_TOOL_IDS);
}

/** What the Diagnostician must not hold (031 FR-007; its own prompt: "read-only
 *  except for their one report file … delegates to nothing"). Its job is to
 *  read, report and escalate (`self_heal_request`); these write the user's
 *  files, memory or scratchpad, open windows, or hand work to another agent —
 *  and a failure signature it is asked to diagnose is text an attacker can
 *  shape. */
const REVIEWER_REVOKED_TOOL_IDS: Record<string, AgentRevocation> = {
  "conversation-reviewer": {
    tools: [
      "file_write",
      "file_edit",
      "file_patch",
      "agent_delegate",
      "dev_delegate",
      "app_spec_create",
      "memory_save",
      "scratchpad_write",
      "scratchpad_edit",
      "scratchpad_delete",
      "bos_app_launch",
      "web_view",
    ],
  },
};

/** What the Gitlab Issue Agent must not hold (spec 002 FR-024): its runs read
 *  GitLab text anyone with access to the project wrote, and the pipeline needs
 *  none of these — a shell, memory, the web, the scratchpad, BOS-source reads,
 *  or a browser (the playwright MCP server). The dispatcher's per-run ceiling
 *  (integrations/services/gitlab/triage/run-tools.ts) bounds every triage run
 *  regardless; this takes the grants out of the agent's own definition. */
const GITLAB_TRIAGE_REVOKED: Record<string, AgentRevocation> = {
  "gitlab-issue-agent": {
    tools: [
      "run_command",
      "memory_search",
      "memory_save",
      "memory_recall",
      "memory_replace",
      "memory_remove",
      "web_search",
      "web_fetch",
      "scratchpad_write",
      "scratchpad_read",
      "scratchpad_edit",
      "scratchpad_delete",
      "bos_source_search",
      "bos_source_read",
      "bos_source_list",
      "dev_git_status",
      "agent_list",
    ],
    mcp: ["playwright"],
  },
};

/** Tool ids (from `tools` and `deferredTools`) and MCP server ids (from `mcp`)
 *  to take out of one agent. */
interface AgentRevocation {
  tools: readonly string[];
  mcp?: readonly string[];
}

/** The subtractive twin of `backfillAgentTools`: takes tool ids (and MCP
 *  server ids) out of an installed agent's lists, once. Marker-guarded for the
 *  same reason — a user who grants one back afterwards keeps it — and it
 *  touches nothing else in the lists. A grant BOS made and should not have is BOS's to take back; the
 *  seed refresh alone cannot, because it never writes a copy that reads as
 *  edited. */
async function revokeAgentTools(marker: string, revocations: Record<string, AgentRevocation>): Promise<void> {
  for (const [id, revocation] of Object.entries(revocations)) {
    const agentDir = path.join(agentsDir(), id);
    const markerPath = path.join(agentDir, marker);
    if (await pathExists(markerPath)) continue;

    const file = path.join(agentDir, "AGENT.md");
    const src = await orAbsent(fs.readFile(file, "utf8"));
    if (src === undefined) continue; // not installed here — the seed brings the new definition
    const agent = fromMarkdown(id, src);
    const toolIds = revocation.tools;
    const mcpIds = revocation.mcp ?? [];
    const kept = {
      tools: agent.tools?.filter((t) => !toolIds.includes(t)),
      deferredTools: agent.deferredTools?.filter((t) => !toolIds.includes(t)),
      mcp: agent.mcp?.filter((m) => !mcpIds.includes(m)),
    };
    if (
      kept.tools?.length !== agent.tools?.length ||
      kept.deferredTools?.length !== agent.deferredTools?.length ||
      kept.mcp?.length !== agent.mcp?.length
    ) {
      await writeFileAtomic(file, toMarkdown({ ...agent, ...kept }));
      logger().info("agents.store", `revoked tools from agent ${id}`, {
        revoked: toolIds.filter((t) => agent.tools?.includes(t) || agent.deferredTools?.includes(t)),
        revokedMcp: mcpIds.filter((m) => agent.mcp?.includes(m)),
      });
    }
    await writeBackfillMarker(markerPath);
  }
}

/** Tool ids the browser-automation redesign adds (004 v2) — the stateful
 *  browser driving tools, granted to the main assistant. */
const BROWSER_TOOL_IDS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_hover",
  "browser_select_option",
  "browser_handle_dialog",
  "browser_wait_for",
  "browser_evaluate",
  "browser_save_page",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_resize",
  "browser_tabs",
  "browser_close",
] as const;

/** Additive, idempotent, and marker-guarded (004 v2). */
async function backfillBrowserTools(): Promise<void> {
  await backfillAgentTools(BROWSER_TOOLS_BACKFILL_MARKER, { assistant: BROWSER_TOOL_IDS });
}

/** Every capability id: what a new agent is given when its creator names no
 *  tools (`createSubAgent`). A named list, so it obeys the one allow-list rule
 *  (072) — nothing READS an absent list as this. */
const ALL_CAPABILITY_IDS: string[] = CAPABILITIES.map((c) => c.id);


/** 048 T004 — provider results, cached on (packId, max mtime over watch[]).
 *
 *  NOT a boolean and NOT per-process. `ensureSeed` above already learned that
 *  the hard way: it keys its guard on a Set of data roots because `dataDir()`
 *  is env-driven and BOS moves it at runtime (a feature-branch data clone, a
 *  per-user container), so a single flag meant only the FIRST root was ever
 *  seeded.
 *
 *  This is a CORRECTNESS mechanism, not a performance one. A stale entry means
 *  an agent BMB just authored does not appear, which reads to a user as BMB
 *  being broken rather than as a cache being stale — so when the mtime scan is
 *  ambiguous (an unreadable path, an empty `watch`), we RE-RESOLVE rather than
 *  serve what we have. */
const providerCache = new Map<string, { stamp: string; output: ProviderOutput }>();

export function __resetProviderCacheForTest(): void {
  providerCache.clear();
}

/** Max mtime across the root's watched paths, or null when it cannot be
 *  determined — which forces a re-resolve. */
async function watchStamp(root: ProviderAgentRoot): Promise<string | null> {
  if (root.watch.length === 0) return null; // nothing to key on ⇒ never cache
  let newest = 0;
  for (const target of root.watch) {
    try {
      newest = Math.max(newest, await newestMtime(target));
    } catch (err) {
      // Ambiguous ⇒ re-resolve (never a stale agent list). A path that is not
      // there is ordinary; anything else is worth knowing about.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") logger().warn("agents.store", `could not stat ${target} for ${root.packId}'s agents`, { error: (err as Error).message });
      return null;
    }
  }
  return `${root.watch.length}:${newest}`;
}

/** Newest mtime at or under `target`. Directories are walked, because a pack's
 *  agents live in files BELOW the directory the root points at — stat'ing the
 *  directory alone misses an edit to a file inside it on most filesystems. */
async function newestMtime(target: string): Promise<number> {
  const st = await fs.stat(target);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of await fs.readdir(target, { withFileTypes: true })) {
    newest = Math.max(newest, await newestMtime(path.join(target, entry.name)));
  }
  return newest;
}

async function resolveProvider(root: ProviderAgentRoot): Promise<ProviderOutput> {
  const stamp = await watchStamp(root);
  const hit = providerCache.get(root.packId);
  if (stamp !== null && hit && hit.stamp === stamp) return hit.output;

  let output: ProviderOutput;
  try {
    output = await root.resolve();
  } catch (err) {
    // One pack's broken provider must not take every other agent with it: its
    // agents are missing, logged with the cause, and not cached — the next
    // listing asks it again.
    logger().error("agents.store", `the agent provider of ${root.packId} failed; its agents are not listed`, err);
    return { agents: [] };
  }
  if (stamp !== null) providerCache.set(root.packId, { stamp, output });
  else providerCache.delete(root.packId);
  return output;
}

/** One agent offered by a root, with its body deferred.
 *
 *  THE single place either root kind is interpreted (048 T003). Four call
 *  sites previously read `root.path` directly — `idsIn`, `listAgentsAcrossRoots`,
 *  and `agentRootCollisions`/`shadowedPackAgentReport` through `idsIn`. A
 *  provider root has no `path` at all, so rather than four
 *  `kind === "provider"` branches (the four-copies-of-the-leaf-rule shape 045
 *  had to undo), every consumer goes through `entriesIn` below. */
interface RootEntry {
  id: string;
  /** Resolves the agent, or null when it cannot be read. */
  load: () => Promise<Agent | null>;
}

/** Everything a root offers. Providers are invoked here — at DISCOVERY, never
 *  at boot (FR-002) — and their result cached on (root, max mtime of watch[]). */
async function entriesIn(root: AgentRoot): Promise<RootEntry[]> {
  if (root.kind === "provider") {
    const output = await resolveProvider(root);
    return output.agents
      .filter((a) => a.id !== DEFAULT_PROMPT_AGENT_ID)
      .map((a) => ({ id: a.id, load: async () => a }));
  }
  const dirs = (await orAbsent(fs.readdir(root.path, { withFileTypes: true }))) ?? [];
  return dirs
    .filter((d) => d.isDirectory())
    // `.archive/` holds agents seed reconciliation moved aside — not agents.
    .filter((d) => !d.name.startsWith("."))
    .filter((d) => d.name !== DEFAULT_PROMPT_AGENT_ID)
    .map((d) => ({
      id: d.name,
      load: async () => {
        // A directory without an AGENT.md is not an agent; one that cannot be
        // read is an error, not an absence.
        const src = await orAbsent(fs.readFile(path.join(root.path, d.name, "AGENT.md"), "utf8"));
        return src === undefined ? null : fromMarkdown(d.name, src);
      },
    }));
}

/** Agent ids in one root, excluding archives and the default-prompt template. */
async function idsIn(root: AgentRoot): Promise<string[]> {
  return (await entriesIn(root)).map((e) => e.id);
}

/** Ids offered by more than one installed pack (FR-001a). Surfaced to the
 *  picker rather than resolved silently by precedence. */
export async function agentRootCollisions(): Promise<AgentCollision[]> {
  const roots = agentRoots();
  return collisionsAmong(await Promise.all(roots.map(async (root) => ({ root, ids: await idsIn(root) }))));
}

/** Pack agents hidden by a higher-precedence local copy (046 FR-010). */
export async function shadowedPackAgentReport(): Promise<ShadowedPackAgent[]> {
  const roots = agentRoots();
  return shadowedPackAgents(await Promise.all(roots.map(async (root) => ({ root, ids: await idsIn(root) }))));
}

// WHO SEES WHAT (057 design §3.9) — one place. Every list is the one merge
// across all roots by precedence (FR-001: a `data/agents/` copy shadows a
// pack's, which shadows `seed/agents/`), filtered by each agent's effective
// visibility — its own frontmatter's, else its root's.

/** The agent picker: `picker` agents only. */
export async function listSubAgents(): Promise<Agent[]> {
  return (await listResolvableAgents()).filter((a) => a.visibility === "picker");
}

/** Every agent that can be DELEGATED to: all but an item's own (`item`).
 *
 *  Delegate-only agents included (FR-001b): an agent a pack's own driver
 *  delegates to must resolve even though it is absent from the picker — a
 *  hidden agent that cannot be delegated to is not hidden, it is broken. An
 *  item's agent is the exception by design: it runs only in its item's own
 *  conversations (057 FR-016, SC-005). find_agent, agent_list and the method
 *  packs' role check read this. */
export async function listDelegatableAgents(): Promise<Agent[]> {
  return (await listResolvableAgents()).filter((a) => a.visibility !== "item");
}

/** Every agent, item agents included — what getAgent searches: prompt
 *  composition, gates and MCP allow-lists must find an item agent for its own
 *  runs, and the surface-agent backstop must not let a surface agent take its
 *  id. Delegation refuses one separately (refuseItemAgent). An item's copy
 *  whose permission overlay is damaged is left out (it runs nowhere until it
 *  is fixed; `getAgent` names why — see resolveAgents). */
export async function listResolvableAgents(): Promise<Agent[]> {
  return (await resolveAgents()).filter((r) => !r.item?.damaged).map((r) => r.agent);
}

/** One resolved agent, and — for the item copy that won resolution — what the
 *  composition knows about it. */
interface ResolvedAgent {
  /** The EFFECTIVE agent: for an item's copy, its definition with the user's
   *  overlay applied; for a damaged overlay, its definition alone. */
  agent: Agent;
  item?: {
    itemId: string;
    /** data/agents/<id> — the copy. */
    dir: string;
    /** The definition's lists: what the item ships. */
    defaults: PermissionLists;
    /** Its overlay could not be read. */
    damaged?: AgentPermissionsDamagedError;
  };
}

/** The five permission lists of an agent as it is defined. */
function permissionListsOf(a: Agent): PermissionLists {
  return { tools: a.tools ?? [], skills: a.skills ?? [], mcp: a.mcp ?? [], deferredTools: a.deferredTools ?? [], methods: a.methods ?? [] };
}

/** THE composition point (068 ADR-3): every agent across the roots, and for
 *  each item copy that won — the one in data/agents whose provenance names its
 *  item (`itemAgentCopies`, 057) — its definition with the user's permission
 *  overlay applied. Every reader of tools/skills/mcp/deferredTools (the
 *  run's gate, the prompt, the MCP gateway, `sdk.mcp`, Settings) gets its agent
 *  through here, so each sees the user's allowance without knowing an overlay
 *  exists.
 *
 *  A damaged overlay fails CLOSED and says why — a containment decision: that
 *  agent is resolved on nothing (`getAgent` throws its error, naming the file),
 *  Settings lists it with the cause, and every other agent is unaffected.
 *  Running it on its defaults would be "damaged = no overlay"; failing every
 *  listing for one file would take the whole assistant down. */
async function resolveAgents(): Promise<ResolvedAgent[]> {
  await ensureSeed();
  await ensurePackAgentRoots();
  const agents = await listAgentsAcrossRoots(agentRoots());
  const copies = new Map((await itemAgentCopies(undefined, { edited: false })).map((c) => [c.id, c]));
  return Promise.all(
    agents.map(async (agent): Promise<ResolvedAgent> => {
      // Only the copy that wins — the one in data/agents — is the item's.
      const copy = agent.sourceDir === path.join(agentsDir(), agent.id) ? copies.get(agent.id) : undefined;
      if (!copy) return { agent };
      const item = { itemId: copy.itemId, dir: copy.dir, defaults: permissionListsOf(agent) };
      const own: Agent = { ...agent, itemId: copy.itemId };
      let overlay: PermissionOverlay | undefined;
      try {
        overlay = await readAgentPermissions(copy.dir);
      } catch (err) {
        if (!(err instanceof AgentPermissionsDamagedError)) throw err;
        return { agent: own, item: { ...item, damaged: err } };
      }
      return { agent: overlay ? { ...own, ...applyOverlay(item.defaults, overlay) } : own, item };
    }),
  );
}

/** The resolved agent `idOrName` names: by exact id, or — `byName` — also by
 *  id or name, case-insensitive (getAgent's rule). */
async function resolveOne(idOrName: string, byName: boolean): Promise<ResolvedAgent | undefined> {
  const key = idOrName.toLowerCase();
  return (await resolveAgents()).find((r) =>
    byName ? r.agent.id.toLowerCase() === key || r.agent.name.toLowerCase() === key : r.agent.id === idOrName,
  );
}

/** The agent, or its overlay's damage as the error. */
function effectiveOf(r: ResolvedAgent | undefined): Agent | undefined {
  if (r?.item?.damaged) throw r.item.damaged;
  return r?.agent;
}

/** One agent as Settings → Agents lists it. */
export interface AgentListing extends Agent {
  /** The item it was copied from — BOS's own record (its provenance), never
   *  the agent's claim — and whether that item is still installed. */
  item?: { id: string; name: string; installed: boolean };
  /** An item's copy the user changed: kept when its item is uninstalled. */
  edited?: boolean;
  /** An item's copy: the lists the item ships (its definition's), beside the
   *  effective ones above — what Settings marks "Yours" against (068 FR-003). */
  itemDefaults?: PermissionLists;
  /** An item's copy whose permission overlay cannot be read: why (068 ADR-3).
   *  It is listed with its item's defaults, and runs nowhere until fixed. */
  permissionsError?: string;
}

/** Settings → Agents: every agent, with what it is (FR-016a) — an item's
 *  copy with its item, whether the user edited its CONTENT, the lists the item
 *  ships (`itemDefaults`, 068 FR-003) and, when its overlay is damaged, why
 *  (listed on its defaults, so Settings can show the cause on it). */
export async function listAllAgents(): Promise<AgentListing[]> {
  const resolved = await resolveAgents();
  const edited = new Map((await itemAgentCopies()).map((c) => [c.id, c.edited]));
  const items = new Map<string, Promise<{ id: string; name: string; installed: boolean }>>();
  const itemOf = (itemId: string) => {
    if (!items.has(itemId)) items.set(itemId, itemView(itemId));
    return items.get(itemId)!;
  };
  return Promise.all(
    resolved.map(async ({ agent, item }) => {
      if (!item) return agent;
      return {
        ...agent,
        item: await itemOf(item.itemId),
        edited: edited.get(agent.id) ?? false,
        itemDefaults: item.defaults,
        ...(item.damaged ? { permissionsError: item.damaged.message } : {}),
      };
    }),
  );
}

/** An item as Settings names it: id, display name, whether it is installed. */
export async function itemView(itemId: string): Promise<{ id: string; name: string; installed: boolean }> {
  const { getInstalledItem } = await import("@/system/items/installed");
  const { getItemDisplayName, titleCaseItemId } = await import("@/lib/marketplace/item-manifest");
  const item = await getInstalledItem(itemId);
  return { id: itemId, name: item ? await getItemDisplayName(item) : titleCaseItemId(itemId), installed: !!item };
}

/** An item's agent is never delegated to (057 FR-016, SC-005): the refusal a
 *  delegation answers with, naming the item — undefined for any other agent.
 *  Called where every delegation starts: delegateToAgent (agent_delegate,
 *  dev_delegate), runSubAgent (the scheduler, Telegram, GitLab triage) and the
 *  delegate route, before it opens its stream. */
export async function refuseItemAgent(agent: Agent, caller: string): Promise<string | undefined> {
  if (agent.visibility !== "item") return undefined;
  return `Error: ${caller}: ${await belongsToItem(agent)}; it cannot be delegated to`;
}

/** An item agent's place, in words: `"<id>" belongs to the item <Name> and
 *  runs only in that item's own conversations`. */
async function belongsToItem(agent: Agent): Promise<string> {
  const itemId = (await itemOfAgent(agent.id)) ?? agent.packId?.split(":")[0];
  const name = itemId ? (await itemView(itemId)).name : "an item";
  return `"${agent.id}" belongs to the item ${name} and runs only in that item's own conversations`;
}

/** An item's agent runs only in its item's own conversations (057 FR-016, 062
 *  A-8): the refusal for a run of `agentId` in `conversationId`, or undefined
 *  when it may run there — any agent that is not an item's, or an item's in a
 *  conversation that item owns. */
export async function refuseItemAgentOutside(agentId: string, conversationId: string): Promise<string | undefined> {
  const agent = await getAgent(agentId);
  if (agent?.visibility !== "item") return undefined;
  const owner = ownerOf(conversationId);
  if (owner !== "bos" && (await itemOfAgent(agent.id)) === owner.item) return undefined;
  return belongsToItem(agent);
}

/** Whose agent is `agentId` (062 ADR-4): the item whose copy, in
 *  data/agents/<agentId>, its provenance names — BOS's own record, never the
 *  agent's claim. Matched by EXACT id, never getAgent's name match. An edited
 *  copy is still its item's; a user's own agent that declined the item's copy
 *  (no `contentHash`) is not. Undefined: not an item's agent. */
export async function itemOfAgent(agentId: string): Promise<string | undefined> {
  const copy = (await itemAgentCopies(undefined, { edited: false })).find((c) => c.id === agentId);
  return copy?.itemId;
}

/** Make sure this module instance knows that the BUILT-IN pack contributes
 *  agents, before asking `agentRoots()` what they are.
 *
 *  HERE rather than in the routes, because the routes are not the only callers:
 *  `agent_list`, delegation and the picker all arrive through the two functions
 *  above, and a registration only some entry points perform is the bug this
 *  fixes — /api/subagents called neither ensure and the picker was therefore
 *  missing spec-kit's agents (then architect, architect-reviewer, ui-designer
 *  and devil-s-advocate — BOS's own seeded agents since 089), while a
 *  delegation from the boot instance resolved them fine.
 *
 *  THE BUILT-IN PACK ONLY. Re-running INSTALLED-pack discovery from a read path
 *  was the first attempt and is wrong: `uninstallMethodPack` unregisters a
 *  pack's roots in memory but leaves the item on disk, so a rediscovery pass
 *  triggered by merely LISTING agents brings the uninstalled pack's agents back
 *  (tests/specs/method-modules.test.ts catches exactly this). spec-kit cannot
 *  be uninstalled — `BuiltinMethodUninstallError` — so re-registering it can
 *  never contradict a user's decision.
 *
 *  Consequence, stated rather than hidden: an INSTALLED pack's agents are still
 *  only visible in an instance that registered them (boot, install, or any
 *  method resolution, which calls `ensureInstalledMethodPacks`). Closing that
 *  needs uninstall to invalidate the discovery memo so rediscovery is
 *  authoritative — a separate change, not one to make from a listing function. */
async function ensurePackAgentRoots(): Promise<void> {
  const { ensureBuiltinMethod } = await import("@/lib/specs/method/resolve");
  ensureBuiltinMethod();
}

async function listAgentsAcrossRoots(roots: AgentRoot[]): Promise<Agent[]> {
  const agents: Agent[] = [];
  const claimed = new Set<string>();
  for (const root of roots) {
    for (const entry of await entriesIn(root)) {
      if (claimed.has(entry.id)) continue; // an earlier (higher-precedence) root won
      const agent = await entry.load();
      if (!agent) continue;
      agents.push({
        ...agent,
        visibility: agent.visibility ?? root.visibility,
        sourceRoot: root.label,
        ...(root.kind === "dir" ? { sourceDir: path.join(root.path, entry.id) } : {}),
        ...(root.packId ? { packId: root.packId } : {}),
      });
      claimed.add(entry.id);
    }
  }
  return agents;
}

/** The shared default-prompt template (its body is prepended to agents whose
 *  useDefaultPrompt is true). Read and edited only via Settings → Agents →
 *  Default Agent — NOT surfaced by listSubAgents. */
export async function getDefaultPromptAgent(): Promise<Agent | undefined> {
  await ensureSeed();
  const src = await orAbsent(fs.readFile(path.join(agentsDir(), DEFAULT_PROMPT_AGENT_ID, "AGENT.md"), "utf8"));
  return src === undefined ? undefined : fromMarkdown(DEFAULT_PROMPT_AGENT_ID, src);
}

/** Rewrite the shared default-prompt template's body (and optionally its meta).
 *  Kept minimal: the template is a body-first document — description is the only
 *  frontmatter a user might reasonably want to edit. */
export async function setDefaultPromptAgent(input: { systemPrompt: string; description?: string }): Promise<Agent> {
  await ensureSeed();
  const existing = await getDefaultPromptAgent();
  const updated: Agent = {
    id: DEFAULT_PROMPT_AGENT_ID,
    name: existing?.name || "Default",
    description: input.description ?? existing?.description ?? "Shared default prompt.",
    type: "local",
    systemPrompt: input.systemPrompt,
  };
  await fs.mkdir(path.join(agentsDir(), DEFAULT_PROMPT_AGENT_ID), { recursive: true });
  await writeFileAtomic(path.join(agentsDir(), DEFAULT_PROMPT_AGENT_ID, "AGENT.md"), toMarkdown(updated));
  return updated;
}

/** Resolve one agent by id or name, for DELEGATION and prompt composition.
 *
 *  Resolves across DELEGATABLE roots, not just picker-visible ones (048
 *  FR-001b). This previously went through `listSubAgents()`, which filters to
 *  `visibility === "picker"` — so a `delegate-only` agent was absent from the
 *  picker AND unreachable by `agent_delegate`, i.e. undeliverable. That is the
 *  exact failure FR-001b names: a hidden agent that cannot be delegated to is
 *  not hidden, it is broken.
 *
 *  It made BMM's entire cast (five personas, all delegate-only by design)
 *  impossible to reach. The unit test missed it by asserting against
 *  `listDelegatableAgents()` directly rather than through this function, which
 *  is the path a real delegation takes. */
export async function getAgent(idOrName: string): Promise<Agent | undefined> {
  return effectiveOf(await resolveOne(idOrName, true));
}

/** One agent by its EXACT id — never the name match `getAgent` also makes.
 *  For callers that hold an id BOS gave out (an item's `sdk.mcp` `as`, a
 *  Settings link). Like getAgent, an item agent whose overlay is damaged is
 *  that error, never "no such agent" (which `sdk.mcp` would report as the
 *  wrong cause). */
export async function getAgentById(id: string): Promise<Agent | undefined> {
  return effectiveOf(await resolveOne(id, false));
}

/** Where an edit of `agent` is written (057 Q-11): a pack's agent goes to that
 *  pack's overlay (`data/method-packs/<pack>/agents/<id>/`, 048 — the root that
 *  exists to shadow a pack), so it stays a customisation of the pack and keeps
 *  its place; written to data/agents it became a permanent fork above the
 *  overlay that never received a pack upgrade. Everything else is
 *  data/agents/<id>. */
export function agentWriteDir(agent: Agent): string {
  if (agent.packId) return path.join(dataDir(), "method-packs", agent.packId.split(":")[0], "agents", agent.id);
  return path.join(agentsDir(), agent.id);
}

async function writeAgent(agent: Agent): Promise<void> {
  const dir = agentWriteDir(agent);
  await fs.mkdir(dir, { recursive: true });
  await writeFileAtomic(path.join(dir, "AGENT.md"), toMarkdown(agent));
}

/** An agent is created under an id another agent already holds. Creating
 *  never replaces: `createSubAgent` wrote over `data/agents/<id>/AGENT.md`
 *  whatever was there — a seeded agent's prompt and permissions included. */
export class AgentExistsError extends Error {
  constructor(readonly id: string) {
    super(`An agent with the id "${id}" already exists — choose another name, or edit that agent in Settings → Agents.`);
    this.name = "AgentExistsError";
  }
}

export async function createSubAgent(input: {
  name: string;
  description: string;
  type?: AgentType;
  systemPrompt: string;
  tools?: string[];
  deferredTools?: string[];
  skills?: string[];
  mcp?: string[];
  methods?: string[];
  model?: string;
  subagentType?: string;
}): Promise<Agent> {
  await ensureSeed();
  const id = slugify(input.name);
  // Every root an agent resolves from (a seeded or item agent, a pack's), and
  // a folder that holds no agent yet: either way, the id is taken.
  if ((await resolveOne(id, false)) || (await pathExists(path.join(agentsDir(), id)))) throw new AgentExistsError(id);
  // An absent list is none (072), and a new agent with no tools would be mute:
  // one created without a tools list is given every tool, written explicitly.
  // Its skills and MCP servers start empty — none until the user allows some.
  // Callers that want a locked-down agent pass tools: []. An AGENT creating
  // one never reaches this default: `agent_create` names the creator's own.
  const tools = input.tools ?? [...ALL_CAPABILITY_IDS];
  const agent: Agent = { id, type: input.type ?? "local", ...input, tools };
  await fs.mkdir(path.join(agentsDir(), id), { recursive: true });
  await writeFileAtomic(path.join(agentsDir(), id, "AGENT.md"), toMarkdown(agent));
  return agent;
}

export async function removeSubAgent(idOrName: string): Promise<void> {
  const agent = await getAgent(idOrName);
  if (agent) await fs.rm(path.join(agentsDir(), agent.id), { recursive: true, force: true });
}

// NOTE: there is deliberately no global "active agent". Each conversation carries
// its own agent id (per-conversation), which is the ONLY source of truth. Agent
// resolution for a request requires that explicit id (see composeInstructions) —
// there is no mutable global to fall back to.

/** What of an agent is its CONTENT (068 FR-002, ADR-4): what an item update
 *  replaces, and what makes an item's copy "edited". `useDefaultPrompt` changes
 *  the prompt the agent runs with, so it is content too (S-8). */
export type AgentContentChange = Partial<Pick<Agent, "name" | "description" | "systemPrompt" | "useDefaultPrompt">>;

/** THE writer of an agent (068 ADR-4): every setter below is one line over
 *  it. Resolves the agent once (getAgent's id-or-name rule) and returns it
 *  effective.
 *
 *  An ITEM's copy keeps two things apart: a permission change goes to the
 *  user's overlay (`.permissions.json`, a diff against the item's defaults),
 *  a content change to AGENT.md — written from the copy's DEFINITION, never
 *  from the effective agent. Writing the effective agent is the trap: one
 *  prompt save would bake the overlay into the definition, the "Yours" diff
 *  would vanish, and an uninstall would no longer remove it (C-3). Any other
 *  agent keeps both in its AGENT.md (C-1). */
export async function saveAgentChange(
  id: string,
  change: { content?: AgentContentChange; permissions?: Partial<PermissionLists> },
): Promise<Agent | undefined> {
  const resolved = await resolveOne(id, true);
  if (!resolved) return undefined;
  const content = change.content ?? {};
  const permissions = Object.fromEntries(
    PERMISSION_FIELDS.filter((f) => change.permissions?.[f] !== undefined).map((f) => [f, change.permissions![f]]),
  ) as Partial<PermissionLists>;
  // Nothing to change is not a write: a rewrite would still normalise the file.
  if (!Object.keys(content).length && !Object.keys(permissions).length) return effectiveOf(resolved);
  if (!resolved.item) {
    const updated: Agent = { ...resolved.agent, ...content, ...permissions };
    await writeAgent(updated);
    return updated;
  }

  const { dir } = resolved.item;
  const file = path.join(dir, "AGENT.md");
  let definition = fromMarkdown(resolved.agent.id, await fs.readFile(file, "utf8"));
  if (Object.keys(content).length) {
    definition = { ...definition, ...content };
    await writeFileAtomic(file, toMarkdown(definition));
  }
  const defaults = permissionListsOf(definition);
  let overlay: PermissionOverlay | undefined;
  if (Object.keys(permissions).length) {
    await updateAgentPermissions(dir, (current) => (overlay = overlayFor(defaults, permissions, current)));
  } else if (resolved.item.damaged) {
    // The content is saved; what the agent may reach is still unreadable.
    throw resolved.item.damaged;
  } else {
    overlay = await readAgentPermissions(dir);
  }
  const { visibility, sourceRoot, sourceDir, packId, itemId } = resolved.agent;
  return { ...definition, visibility, sourceRoot, sourceDir, itemId, ...(packId ? { packId } : {}), ...applyOverlay(defaults, overlay) };
}

/** Replace an agent's system prompt (its instructions/personality), preserving its metadata. */
export async function setAgentSystemPrompt(id: string, systemPrompt: string): Promise<Agent | undefined> {
  return saveAgentChange(id, { content: { systemPrompt } });
}

/** Update an agent's capability allowlists (tools/skills/mcp/deferredTools).
 *  Only provided classes are changed. Every list is read with the one rule
 *  (072): it permits exactly what it names; deferredTools is the agent's sole
 *  (no registry-wide default) deferred-tool list. */
export async function setAgentCapabilities(id: string, caps: Partial<PermissionLists>): Promise<Agent | undefined> {
  const permissions = Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined)) as Partial<PermissionLists>;
  return saveAgentChange(id, { permissions });
}

/** Toggle whether the shared default prompt (default_agent template) is
 *  prepended to this agent's personality. */
export async function setAgentUseDefaultPrompt(id: string, value: boolean): Promise<Agent | undefined> {
  return saveAgentChange(id, { content: { useDefaultPrompt: value } });
}

/** Update an agent's name and/or description without touching its system prompt
 *  or capability allowlists. Fields left undefined are preserved as-is. */
export async function setAgentMeta(
  id: string,
  meta: { name?: string; description?: string },
): Promise<Agent | undefined> {
  return saveAgentChange(id, {
    content: {
      ...(typeof meta.name === "string" ? { name: meta.name } : {}),
      ...(typeof meta.description === "string" ? { description: meta.description } : {}),
    },
  });
}

/** The default assistant agent cannot be deleted — the main chat's personality
 *  slot points at it. Callers should surface this to the user rather than trap
 *  the error. */
export class ProtectedAgentError extends Error {
  constructor(id: string) {
    super(`Agent "${id}" is protected and cannot be deleted.`);
    this.name = "ProtectedAgentError";
  }
}

export function isProtectedAgentId(id: string): boolean {
  return id === DEFAULT_AGENT_ID;
}

/** Delete a sub-agent by id, rejecting the default assistant. Resolves the
 *  id/name the same way removeSubAgent does. */
export async function deleteSubAgent(idOrName: string): Promise<void> {
  const agent = await getAgent(idOrName);
  if (!agent) return;
  if (isProtectedAgentId(agent.id)) throw new ProtectedAgentError(agent.id);
  await fs.rm(path.join(agentsDir(), agent.id), { recursive: true, force: true });
}
