import "server-only";
import { promises as fs } from "fs";
import * as vfs from "@/os/vfs";
import { hostPath } from "@/os/vfs";
import { logger } from "@/lib/logging";
import { runToolLoop, type LlmTool } from "@/lib/agent/llm";
import { hasCredentials } from "@/lib/agent/provider";
import { patchSkill, getSkill } from "@/lib/agent/skills/store";
import { touchSkill } from "@/lib/agent/skills/usage";
import { ensureSystemJob, type HandlerRunResult } from "@/lib/scheduler/engine";
import type { JobDefinition } from "@/lib/scheduler/types";
import { registerInternalRef } from "./internal-handler";
import {
  createEpisode,
  getEpisode,
  updateEpisode,
  type EpisodeSection,
  type EpisodeUpdate,
} from "./episodes";
import { getWatermarkEntry, setWatermark } from "./watermarks";
import { getFeedbackScanAt, setFeedbackScanAt } from "./feedback-scan";
import { getMemoryLoopsConfig } from "./config";
import { nudgeSkillScore } from "@/lib/agent/skills/improve";
import { startSelfImprove } from "@/lib/agent/self-improve";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import {
  type AnyMessage,
  renderMessages as renderSlice,
  segmentIntoTurns,
  chunkTurns,
} from "@/lib/agent/conversation-chunking";
import { CHATS_DIR } from "@/os/chats-dir";
import { readConversationFile } from "@/lib/assistant/conversation-store";
import { keptVersionsOf } from "@/lib/assistant/alternatives";
import { stringifyOrString } from "@/lib/safe-parse";
import { skillInScope, skillsLoadedIn } from "@/lib/agent/skills/skills-used";
import { backgroundPromptPlan, type BackgroundPromptPlan } from "@/lib/agent/compaction/v2";
import { estimateTextTokens } from "@/lib/agent/compaction/estimate";

// Thumbs-up score reinforcement per skill used in a well-rated turn.
const THUMBS_UP_NUDGE = 0.5;

// Fast loop (spec 021 §Fast loop). Runs as a System JobDefinition every ~2 min
// through the Unified Job Engine, scans idle conversations, and writes/updates
// an episode file per conversation. Toolset is deliberately restricted to
// `episode_write` + `skill_patch` — the fast loop MUST NOT create skills, and
// MUST NOT touch USER.md / MEMORY.md / topics (those are the slow loop's job).

const LOG = "memory.fast-loop";

export const FAST_LOOP_JOB_ID = "system:memory.fast-loop";
export const FAST_LOOP_HANDLER_REF = "memory.fast-loop";


// ── Embedded system prompt (FR-021) ───────────────────────────────────────
// Bundled at specs/bos-system-specs/021-memory-loops/prompts/fast-loop-system.md
// and inlined here per FR-021. Any wording change is a spec change.
export const FAST_LOOP_SYSTEM_PROMPT = [
  "You are the fast-loop reviewer, analyzing recent conversation turns to extract episodic memories. Your job is to review ONLY the new turns since the last review (after the watermark) and update the episode file with lessons learned.",
  "",
  "## Scope",
  "- You see only the transcript slice after the watermark.",
  "- Do NOT re-review old content; focus on what's new.",
  "- The existing episode body is provided for context; preserve its sections and add/update only where needed.",
  "",
  "## Output Requirements",
  "Update the episode with these sections (create if missing, update if present):",
  "- Task & outcome — what the user was trying to accomplish, whether it succeeded, and the key steps taken.",
  "- What worked / what failed — approaches or tools that worked; dead ends, errors encountered.",
  "- Corrections received — explicit user corrections and mid-conversation clarifications.",
  "- Durable lesson candidates — lessons worth saving to long-term memory (tentative; consolidation decides).",
  "- Profile suggestions — observations about the user (SUGGESTIONS only; DO NOT write to USER.md).",
  "",
  "## Restrictions",
  "- NO skill creation. If a complex novel task was solved, record it in `skillCandidates` for the slow loop.",
  "- NO writes to USER.md/MEMORY.md/topics. Episodic only.",
  "- NO re-reviewing old turns.",
  "",
  "## Anti-Patterns (Do NOT Harden These)",
  "- Transient failures (network hiccups, temporary API errors that resolved themselves).",
  "- Negative tool claims (\"I can't do X\" when the tool later succeeded or the user worked around it).",
  "- Resolved errors that were caught and fixed within the same conversation.",
  "- One-off narratives not generalizable to future tasks.",
  "",
  "## Tools",
  "You have access ONLY to:",
  "- episode_write(sections) — update the episode file. `sections` maps any of the section headers above to markdown content.",
  "- skill_patch(id, find, replace) — patch an existing skill ONLY if it was explicitly corrected in the session. Never patch for minor stylistic variations.",
  "",
  "You do NOT have skill_create, memory_add_entry, memory_replace_entry, topic_create, or any raw file write.",
  "",
  "'Nothing to save' is valid: for a smooth session with no corrections and no new technique, make no tool calls and reply 'Nothing to save.'",
].join("\n");

// ── Configuration ────────────────────────────────────────────────────────

const DEFAULTS = {
  idleThresholdSec: 300,
  turnCap: 40,
  minNewTurns: 4,
  intervalMinutes: 2,
};

// ── Conversation scanning ────────────────────────────────────────────────
// AnyMessage/segmentIntoTurns/chunkTurns/renderSlice now live in
// @/lib/agent/conversation-chunking (imported above) — shared with the
// conversation-review tools so both this loop and a reviewer agent chunk a
// transcript into turns exactly the same way.

interface ConversationFileShape {
  id?: string;
  title?: string;
  createdAt?: number;
  agentId?: string;
  messages?: AnyMessage[];
  alternatives?: unknown;
}

export interface ConversationRef {
  id: string;
  title: string;
  path: string;
  /** The agent this conversation belongs to — memory is written to its store. */
  agentId: string;
  messages: AnyMessage[];
  /** The kept, inactive versions of its replies (spec 064), each a reply of
   *  its own. Not part of the transcript — never reviewed as one — but their
   *  ratings are the user's, and are read. */
  inactiveReplies: AnyMessage[][];
  /** Last-mtime as ms since epoch — used as the idle timer. */
  mtimeMs: number;
}

async function listChatFiles(): Promise<{ id: string; path: string; mtimeMs: number }[]> {
  try {
    const entries = await vfs.list(CHATS_DIR);
    const files = entries.filter((e) => e.type === "file" && e.name.endsWith(".json"));
    const out: { id: string; path: string; mtimeMs: number }[] = [];
    for (const e of files) {
      let mtimeMs = e.modified ?? 0;
      if (!mtimeMs) {
        try {
          mtimeMs = (await fs.stat(await hostPath(e.path))).mtimeMs;
        } catch (err) {
          // Deleted since the listing. (Reading 0 here would have made it
          // look idle forever — the most eligible conversation of all.)
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
      }
      out.push({ id: e.name.replace(/\.json$/, ""), path: e.path, mtimeMs });
    }
    return out;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** The conversation, or null when it was deleted since the listing. A file
 *  that cannot be read or parsed throws (the shared conversation reader's
 *  policy) — the caller records it and moves on to the next conversation. */
async function readConversation(id: string, path: string, mtimeMs: number): Promise<ConversationRef | null> {
  const parsed = (await readConversationFile(id)) as ConversationFileShape | undefined;
  if (!parsed) return null;
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const agentId = typeof parsed.agentId === "string" && parsed.agentId.trim() ? parsed.agentId.trim() : DEFAULT_AGENT_ID;
  return {
    id: parsed.id ?? id,
    title: typeof parsed.title === "string" ? parsed.title : "Conversation",
    path,
    agentId,
    messages,
    inactiveReplies: keptVersionsOf(parsed.alternatives),
    mtimeMs,
  };
}

function messageId(m: AnyMessage, fallbackIndex: number): string {
  if (typeof m.id === "string" && m.id) return m.id;
  return String(fallbackIndex);
}

function findWatermarkIndex(messages: AnyMessage[], watermark: string | null): number {
  if (!watermark) return -1;
  // Try id-based first (canonical), then numeric-index fallback.
  for (let i = 0; i < messages.length; i++) {
    if (typeof messages[i].id === "string" && messages[i].id === watermark) return i;
  }
  const idx = Number.parseInt(watermark, 10);
  if (Number.isFinite(idx)) return Math.max(-1, Math.min(messages.length - 1, idx));
  return -1;
}

function countAssistantTurns(messages: AnyMessage[]): number {
  let n = 0;
  for (const m of messages) if (m?.role === "assistant") n += 1;
  return n;
}

interface EligibilityResult {
  eligible: boolean;
  reason: "idle" | "turn-cap" | "closed" | "insufficient-turns" | "no-new-turns";
  newSlice: AnyMessage[];
  fromIndex: number;
}

function evaluateEligibility(
  conv: ConversationRef,
  watermark: string | null,
  now: number,
  cfg: { idleThresholdSec: number; turnCap: number; minNewTurns: number },
): EligibilityResult {
  const messages = conv.messages;
  const wmIdx = findWatermarkIndex(messages, watermark);
  const newSlice = messages.slice(wmIdx + 1);

  if (newSlice.length === 0) {
    return { eligible: false, reason: "no-new-turns", newSlice, fromIndex: wmIdx + 1 };
  }
  const newAssistantTurns = countAssistantTurns(newSlice);
  if (newAssistantTurns < cfg.minNewTurns) {
    // Turn cap can still force us to review long unreviewed backlogs.
    if (newSlice.length >= cfg.turnCap) {
      return { eligible: true, reason: "turn-cap", newSlice, fromIndex: wmIdx + 1 };
    }
    return { eligible: false, reason: "insufficient-turns", newSlice, fromIndex: wmIdx + 1 };
  }
  const idleMs = now - conv.mtimeMs;
  if (idleMs >= cfg.idleThresholdSec * 1000) {
    return { eligible: true, reason: "idle", newSlice, fromIndex: wmIdx + 1 };
  }
  if (newSlice.length >= cfg.turnCap) {
    return { eligible: true, reason: "turn-cap", newSlice, fromIndex: wmIdx + 1 };
  }
  return { eligible: false, reason: "no-new-turns", newSlice, fromIndex: wmIdx + 1 };
}

// ── Transcript slice → LLM input ─────────────────────────────────────────
// renderSlice is conversation-chunking's renderMessages, imported above.

// ── Chunking for oversized reviews (context-overflow guard) ─────────────
// A large unreviewed backlog (e.g. after the fast loop was disabled for a
// while — watermarks freeze, turns pile up), one agentic turn of a hundred
// tool calls, or a single huge tool result can otherwise blow the model's
// context window in one call, since renderSlice() sends the slice verbatim.
// chunkTurns() packs the slice into chunks that each fit the budget below —
// splitting a turn between its tool-call groups, and cutting a message that
// cannot fit on its own (conversation-chunking.ts).

// Tokens reserved per chunk for the existing episode body and the skill index
// (full skill bodies) — repeated in every chunk's prompt. Intentionally
// generous; the system prompt is measured, not guessed.
const REVIEW_OVERHEAD_TOKENS = 4000;

/** How the review prompts for `slice` are sized — the shared background-prompt
 *  plan (v2.ts), less this prompt's fixed parts: counted against the
 *  provider's own count when it counts, packed with margin when it does not. */
function reviewPlan(slice: AnyMessage[]): Promise<BackgroundPromptPlan> {
  return backgroundPromptPlan(estimateTextTokens(FAST_LOOP_SYSTEM_PROMPT) + REVIEW_OVERHEAD_TOKENS, renderSlice(slice));
}

/** Below this, a chunk that still does not fit is not split again: the
 *  review's own prompt does not fit the window. */
const MIN_SPLIT_CHARS = 1000;

// ── Restricted LLM toolset ───────────────────────────────────────────────

interface FastLoopTools {
  episodeUpdates: EpisodeUpdate;
  refusedInjection: number;
  patchedSkills: string[];
}

/** `chunkSkills`: the skills this chunk loaded — the only ones `skill_patch`
 *  may change (S2). */
function buildFastLoopTools(state: FastLoopTools, chunkSkills: string[]): Record<string, LlmTool> {
  return {
    episode_write: {
      description:
        "Update the current episode file. `sections` maps section names to markdown content. Sections: 'Task & outcome', 'What worked / what failed', 'Corrections received', 'Durable lesson candidates', 'Profile suggestions'. You may also set skillCandidates (array of task-class slugs).",
      parameters: {
        type: "object",
        properties: {
          sections: {
            type: "object",
            description: "Section name → markdown body. Provide only the sections you are updating.",
          },
          skillCandidates: {
            type: "array",
            items: { type: "string" },
            description: "Task-class slugs to add to the episode for the slow loop's recurrence gate.",
          },
        },
      },
      execute: async (input) => {
        const sections = (input.sections ?? {}) as Record<string, unknown>;
        const nextSections: Partial<Record<EpisodeSection, string>> = {};
        for (const [k, v] of Object.entries(sections)) {
          if (typeof v !== "string") continue;
          nextSections[k as EpisodeSection] = v;
        }
        if (Object.keys(nextSections).length > 0) {
          state.episodeUpdates.sections = { ...(state.episodeUpdates.sections ?? {}), ...nextSections };
          logger().info(LOG, "op: episode_write", { sections: Object.keys(nextSections) });
        }
        if (Array.isArray(input.skillCandidates)) {
          const candidates = input.skillCandidates.filter((s): s is string => typeof s === "string");
          state.episodeUpdates.skillCandidates = [
            ...(state.episodeUpdates.skillCandidates ?? []),
            ...candidates,
          ];
          if (candidates.length > 0) {
            logger().info(LOG, "op: episode_write skillCandidates", { candidates });
          }
        }
        return "ok";
      },
    },
    skill_patch: {
      description:
        "Patch an EXISTING skill that was explicitly corrected during the session. `id` MUST be one of the ids in the provided existing-skills list — never invent one. Replaces the first occurrence of `find` in the skill body with `replace`. Do NOT patch for minor stylistic preferences.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          find: { type: "string" },
          replace: { type: "string" },
        },
        required: ["id", "find", "replace"],
      },
      execute: async (input) => {
        const id = String(input.id ?? "");
        const find = String(input.find ?? "");
        const replace = String(input.replace ?? "");
        // Enforced here, not only asked for in the prompt (S2): the transcript
        // is text from anywhere, and the library is shared by every agent.
        const skill = await skillInScope("skill_patch", id, chunkSkills, "this chunk of the conversation loaded");
        if (typeof skill === "string") {
          logger().warn(LOG, "op: skill_patch refused", { id, reason: skill });
          return skill;
        }
        const r = await patchSkill(skill.id, find, replace);
        if ("error" in r) {
          logger().error(LOG, "op: skill_patch failed", undefined, { id, error: r.error });
          return `Error: ${r.error}`;
        }
        await touchSkill(r.id, "patch");
        state.patchedSkills.push(r.id);
        logger().info(LOG, "op: skill_patch", { id: r.id, name: r.name });
        return `Patched "${r.name}".`;
      },
    },
  };
}

// ── Public run API ───────────────────────────────────────────────────────

export interface FastLoopRunSummary {
  ran: boolean;
  reason?: string;
  scanned: number;
  eligible: number;
  reviewed: number;
  episodesUpdated: string[];
  skillsPatched: string[];
  errors: { conversationId: string; error: string }[];
}

/** Run the fast loop over every eligible conversation. Called by the scheduler
 *  handler and by the manual trigger route. `onlyConversationId` narrows to a
 *  single conversation and waives the idle threshold (manual re-run). */
export async function runFastLoop(opts: {
  onlyConversationId?: string;
  waiveIdle?: boolean;
} = {}): Promise<FastLoopRunSummary> {
  const summary: FastLoopRunSummary = {
    ran: false,
    scanned: 0,
    eligible: 0,
    reviewed: 0,
    episodesUpdated: [],
    skillsPatched: [],
    errors: [],
  };

  const cfg = await getMemoryLoopsConfig();
  if (!cfg.fastLoop.enabled) {
    logger().info(LOG, "fast loop disabled; skipping");
    summary.reason = "fast loop disabled";
    return summary;
  }
  if (!(await hasCredentials())) {
    logger().warn(LOG, "fast loop: no AI credentials configured — cannot run");
    summary.reason = "no AI provider configured";
    return summary;
  }

  const files = await listChatFiles();
  const now = Date.now();
  // Per-agent thumbs feedback processing (independent of review eligibility).
  const scanCache = new Map<string, number>(); // agentId -> lastFeedbackScanAt (loaded once)
  const advancedScan = new Map<string, number>(); // agentId -> max feedback.at processed this run
  for (const f of files) {
    if (opts.onlyConversationId && f.id !== opts.onlyConversationId) continue;
    summary.scanned += 1;

    // One damaged conversation must not stop the pass for the others: it is
    // recorded in the summary and logged, and the pass moves on.
    let conv: ConversationRef | null;
    try {
      conv = await readConversation(f.id, f.path, f.mtimeMs);
    } catch (err) {
      summary.errors.push({ conversationId: f.id, error: (err as Error).message });
      logger().log({ level: "error", component: LOG, conversation: f.id, msg: "conversation unreadable", err: { message: (err as Error).message } });
      continue;
    }
    if (!conv || conv.messages.length === 0) continue;

    // Process new thumbs up/down BEFORE the eligibility gate — a fresh rating on
    // an otherwise-ineligible conversation must still be handled.
    await processConversationFeedback(conv, scanCache, advancedScan).catch((err) =>
      logger().log({ level: "error", component: LOG, conversation: conv.id, msg: "feedback processing failed", err: { message: (err as Error).message } }),
    );

    const wm = await getWatermarkEntry(conv.agentId, conv.id);
    const elig = evaluateEligibility(
      conv,
      wm?.messageId ?? null,
      now,
      {
        idleThresholdSec: opts.waiveIdle ? 0 : cfg.fastLoop.idleThresholdSec,
        turnCap: cfg.fastLoop.turnCap,
        minNewTurns: cfg.fastLoop.minNewTurns,
      },
    );
    if (!elig.eligible) {
      logger().debug(LOG, "conversation ineligible", {
        conversationId: conv.id,
        reason: elig.reason,
        newTurns: elig.newSlice.length,
      });
      continue;
    }
    summary.eligible += 1;
    logger().log({
      level: "info",
      component: LOG,
      conversation: conv.id,
      msg: "reviewing conversation",
      data: { agentId: conv.agentId, reason: elig.reason, newTurns: elig.newSlice.length },
    });

    try {
      await reviewSlice(conv, elig.newSlice, elig.fromIndex, summary);
      summary.reviewed += 1;
      logger().log({ level: "info", component: LOG, conversation: conv.id, msg: "conversation reviewed" });
    } catch (err) {
      summary.errors.push({ conversationId: conv.id, error: (err as Error).message });
      const e = err instanceof Error ? { message: err.message, stack: err.stack } : { message: String(err) };
      logger().log({ level: "error", component: LOG, conversation: conv.id, msg: "review failed", err: e });
    }
  }

  // Advance each agent's feedback watermark to the newest rating processed.
  for (const [agentId, at] of advancedScan) {
    const prev = scanCache.get(agentId) ?? 0;
    // Not advanced means the same ratings are processed again next run.
    if (at > prev) {
      await setFeedbackScanAt(agentId, at).catch((err) =>
        logger().error(LOG, "could not advance the feedback watermark — its ratings will be processed again", err, { agentId }),
      );
    }
  }

  summary.ran = true;
  logger().info(LOG, "fast loop run", {
    scanned: summary.scanned,
    eligible: summary.eligible,
    reviewed: summary.reviewed,
    episodesUpdated: summary.episodesUpdated.length,
    skillsPatched: summary.skillsPatched.length,
  });
  return summary;
}

// ── Thumbs feedback processing (spec 023 §Feedback) ────────────────────────

function messageSnippet(m: AnyMessage): string {
  const raw = typeof m.content === "string" ? m.content : stringifyOrString(m.content, 2);
  const t = raw.trim();
  return t.length > 800 ? `${t.slice(0, 800)}…` : t;
}

/** Skill ids used in the turn that produced message at `idx` (from the preceding
 *  user message up to and including it). */
function skillsUsedInTurn(messages: AnyMessage[], idx: number): string[] {
  let start = idx;
  while (start > 0 && messages[start - 1]?.role !== "user") start--;
  return skillsLoadedIn(messages.slice(start, idx + 1));
}

/** Turn new thumbs-down into a batched self_improve pass and thumbs-up into a
 *  score nudge for the skills used in that turn. Ratings older than the agent's
 *  feedback watermark are skipped; the newest processed `at` is recorded so the
 *  caller can advance the watermark. */
async function processConversationFeedback(
  conv: ConversationRef,
  scanCache: Map<string, number>,
  advancedScan: Map<string, number>,
): Promise<void> {
  let lastScan = scanCache.get(conv.agentId);
  if (lastScan === undefined) {
    lastScan = await getFeedbackScanAt(conv.agentId);
    scanCache.set(conv.agentId, lastScan);
  }

  const downItems: { text: string }[] = [];
  const upSkillIds = new Set<string>();
  let localMax = advancedScan.get(conv.agentId) ?? 0;

  // The transcript, then each kept version of a reply (064) as a turn of its
  // own — so a version's thumbs-up credits the skills IT used.
  for (const messages of [conv.messages, ...conv.inactiveReplies]) {
    messages.forEach((m, idx) => {
      const fb = m.feedback;
      const at = typeof fb?.at === "number" ? fb.at : 0;
      if (!fb || at <= lastScan!) return;
      if (at > localMax) localMax = at;
      if (fb.rating === "down") {
        downItems.push({ text: messageSnippet(m) });
      } else if (fb.rating === "up") {
        for (const id of skillsUsedInTurn(messages, idx)) upSkillIds.add(id);
      }
    });
  }

  if (downItems.length > 0) {
    logger().log({
      level: "info",
      component: LOG,
      conversation: conv.id,
      msg: "thumbs-down → self_improve",
      data: { agentId: conv.agentId, count: downItems.length },
    });
    startSelfImprove({ agentId: conv.agentId, conversationId: conv.id, trigger: { kind: "thumbs_down", items: downItems } });
  }

  for (const id of upSkillIds) {
    // Each skill on its own: one that cannot be nudged must not cost the rest
    // theirs. Logged with its cause.
    const r = await nudgeSkillScore(id, THUMBS_UP_NUDGE).catch((err) => {
      logger().error(LOG, "thumbs-up: could not nudge the skill's score", err, { skill: id, conversationId: conv.id });
      return null;
    });
    if (r) {
      await touchSkill(id, "use").catch((err) =>
        logger().error(LOG, "thumbs-up: could not record the skill's use", err, { skill: id, conversationId: conv.id }),
      );
      logger().log({
        level: "info",
        component: LOG,
        conversation: conv.id,
        msg: "thumbs-up → skill score nudged",
        data: { agentId: conv.agentId, skill: id, score: r.score },
      });
    }
  }

  if (localMax > (advancedScan.get(conv.agentId) ?? 0)) advancedScan.set(conv.agentId, localMax);
}

/** Review one chunk of the slice: builds the prompt (fetching the episode's
 *  CURRENT body, so a chunk always sees what the previous chunk in this same
 *  run just wrote), runs the LLM tool loop, then persists the episode update
 *  and advances the watermark to the end of this chunk. Advancing per-chunk
 *  (rather than once at the end) means a failure partway through a large
 *  backlog doesn't lose the progress already made — the next scheduled run
 *  resumes from the failed chunk instead of redoing the whole backlog. */
async function reviewChunk(
  conv: ConversationRef,
  chunk: AnyMessage[],
  chunkEndIndex: number,
  chunkLabel: string,
  plan: BackgroundPromptPlan,
): Promise<{ patchedSkills: string[] } | { tooLarge: true }> {
  const state: FastLoopTools = {
    episodeUpdates: {},
    refusedInjection: 0,
    patchedSkills: [],
  };
  const skillsMechanical = skillsLoadedIn(chunk);
  const tools = buildFastLoopTools(state, skillsMechanical);
  const existing = await getEpisode(conv.agentId, conv.id);
  const existingBody = existing
    ? Object.entries(existing.sections)
        .filter(([, v]) => v && v.trim())
        .map(([k, v]) => `## ${k}\n${v}`)
        .join("\n\n")
    : "";

  const transcript = renderSlice(chunk);

  // Patchable skills = the skills actually loaded in THIS chunk, shown WITH
  // their full body. This fixes both skill_patch failure modes: the model
  // can only reference a real, in-session id (no "skill not found"), and it can
  // copy an EXACT `find` substring from the body (no "search text not found").
  // A skill that cannot be read is left out of the patchable set (and
  // logged): the review still runs, it just cannot patch that one.
  const usedSkills = (
    await Promise.all(
      skillsMechanical.map((id) =>
        getSkill(id).catch((err) => {
          logger().warn(LOG, "fast loop: a skill used in the chunk could not be read", { skill: id, error: (err as Error).message });
          return null;
        }),
      ),
    )
  ).filter(
    (s): s is NonNullable<typeof s> => s != null,
  );
  const skillIndex = usedSkills.length
    ? [
        "Skills loaded in this conversation — the ONLY skills you may patch. `skill_patch` `id` MUST be one of these, and `find` MUST be an EXACT substring copied verbatim from the body shown below:",
        ...usedSkills.map((s) => `\n### ${s.id}: ${s.name}\n${s.content}`),
      ].join("\n")
    : "No skills were loaded in this conversation — do NOT call skill_patch.";

  const prompt = [
    `Conversation: ${conv.title || conv.id}`,
    `Existing episode body (context — do not re-review earlier content):`,
    existingBody ? existingBody : "_(new episode; no prior body)_",
    "",
    skillIndex,
    "",
    `New turns since last review:${chunkLabel}`,
    transcript,
  ].join("\n\n");

  // Counted before it is sent (022 Amendment A, FR-026): the caller splits a
  // chunk whose prompt the provider's count finds over the window.
  if (!(await plan.fits(FAST_LOOP_SYSTEM_PROMPT, prompt))) return { tooLarge: true };

  await runToolLoop({
    system: FAST_LOOP_SYSTEM_PROMPT,
    prompt,
    tools,
    maxSteps: 8,
  });

  const lastMessage = chunk[chunk.length - 1];
  const lastId = lastMessage ? messageId(lastMessage, chunkEndIndex) : String(chunkEndIndex);

  const updates: EpisodeUpdate = { ...state.episodeUpdates, watermark: lastId };
  if (skillsMechanical.length > 0) updates.skillsUsed = skillsMechanical;

  await updateEpisode(conv.agentId, conv.id, updates);
  await setWatermark(conv.agentId, conv.id, lastId);

  return { patchedSkills: state.patchedSkills };
}

async function reviewSlice(
  conv: ConversationRef,
  slice: AnyMessage[],
  fromIndex: number,
  summary: FastLoopRunSummary,
): Promise<void> {
  await createEpisode(conv.agentId, conv.id);

  const plan = await reviewPlan(slice);
  const turns = segmentIntoTurns(slice);
  const queue = chunkTurns(turns, plan.chars);

  if (queue.length > 1) {
    logger().info(LOG, "review chunked (backlog or oversized turns exceed context budget)", {
      conversationId: conv.id,
      chunks: queue.length,
      sliceMessages: slice.length,
      charBudget: plan.chars,
      measure: plan.measure,
    });
  }

  const chunked = queue.length > 1;
  let chunkStartIndex = fromIndex;
  for (let part = 1; queue.length > 0; ) {
    const chunk = queue.shift()!;
    const chunkEndIndex = chunkStartIndex + chunk.length - 1;
    const chunkLabel =
      chunked || queue.length > 0
        ? ` (part ${part} of a large backlog, split to fit the model's context window — earlier parts already updated the episode body above)`
        : "";

    const reviewed = await reviewChunk(conv, chunk, chunkEndIndex, chunkLabel, plan);
    if ("tooLarge" in reviewed) {
      // The provider's count says this prompt does not fit: review it in
      // halves instead — never send it (FR-026).
      const chars = renderSlice(chunk).length;
      if (chars <= MIN_SPLIT_CHARS) throw new Error(`the review prompt does not fit the model's context window even with ${chars} characters of transcript`);
      const halves = chunkTurns(segmentIntoTurns(chunk), Math.floor(chars / 2));
      logger().info(LOG, "review chunk split (over the window by the provider's count)", { conversationId: conv.id, part, into: halves.length });
      queue.unshift(...halves);
      continue;
    }
    for (const id of reviewed.patchedSkills) summary.skillsPatched.push(id);

    if (chunked) {
      logger().info(LOG, "review chunk done", { conversationId: conv.id, chunk: part, remaining: queue.length });
    }
    chunkStartIndex += chunk.length;
    part++;
  }

  summary.episodesUpdated.push(conv.id);
}

// ── Scheduler wiring ─────────────────────────────────────────────────────

let seededOnce = false;

/** Seed the fast-loop JobDefinition into the unified store. Idempotent (spec
 *  FR-004 / Task 2.1). Uses the caller-provided interval or the config default. */
export async function ensureFastLoopJob(): Promise<JobDefinition> {
  registerInternalRef(FAST_LOOP_HANDLER_REF, async () => runAsHandler());

  const cfg = await getMemoryLoopsConfig();
  const intervalMinutes = Math.max(1, Math.round(cfg.fastLoop.tickIntervalSec / 60) || DEFAULTS.intervalMinutes);
  const job = await ensureSystemJob({
    id: FAST_LOOP_JOB_ID,
    name: "Memory: Fast Loop",
    owner: "memory",
    handler: { kind: "internal", ref: FAST_LOOP_HANDLER_REF },
    scheduleConfig: { type: "recurring", interval: intervalMinutes, unit: "minute" },
    readOnlyFields: ["handler"],
  });
  if (!seededOnce) {
    seededOnce = true;
    logger().info(LOG, "fast-loop job seeded", { jobId: job.id, interval: intervalMinutes });
  }
  return job;
}

async function runAsHandler(): Promise<HandlerRunResult> {
  const summary = await runFastLoop();
  if (summary.errors.length > 0) {
    return {
      status: "error",
      error: summary.errors.map((e) => `${e.conversationId}: ${e.error}`).join("; "),
      output: `${summary.reviewed}/${summary.eligible} reviewed; ${summary.errors.length} error(s)`,
    };
  }
  return {
    status: "success",
    output: `scanned=${summary.scanned} eligible=${summary.eligible} reviewed=${summary.reviewed}`,
  };
}
