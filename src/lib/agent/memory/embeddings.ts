import "server-only";
import * as vfs from "@/os/vfs";
import { agentEmbeddingsFile } from "./paths";
import {
  embedTexts,
  resolveEmbeddingEndpoint,
  EmbeddingsNotConfiguredError,
  EmbeddingsRequestError,
} from "@/lib/agent/embeddings";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";

// Per-agent embedding cache (028-memory-curation-retrieval, T3, ADR-3). Dense
// vectors are expensive to compute and cheap to cache — this wraps BOS's one
// embeddings call (`embedTexts`, 065) with a sidecar JSON file keyed by the
// entry's content-hash id (topics.ts's hashId). Because the id IS a hash of
// the entry's clean text, recompute-on-text-change (FR-013) falls out by
// construction: unchanged text -> same id -> cache hit; changed text -> new
// id -> miss -> recompute. Never inlined into a topic .md (would pollute the
// human-readable file and count toward its budget).

/** Memory search's bound per request (028 FR-016): an unreachable or
 *  non-embedding endpoint must degrade the search, not hang it. */
const MEMORY_EMBEDDING_TIMEOUT_MS = 8_000;

interface CachedEmbedding {
  model: string;
  dim: number;
  vector: number[];
}

interface EmbeddingCacheFile {
  model: string;
  entries: Record<string, CachedEmbedding>;
}

function emptyCache(): EmbeddingCacheFile {
  return { model: "", entries: {} };
}

/** The agent's embedding cache — empty when there is none. A pure cache: a
 *  damaged one is discarded and rebuilt (re-embedding costs calls, never
 *  data), but logged so a recurring cause is visible. */
async function readCache(agentId: string): Promise<EmbeddingCacheFile> {
  let raw: string;
  try {
    raw = await vfs.readText(agentEmbeddingsFile(agentId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyCache();
    throw err;
  }
  const parsed = parseJsonOrUndefined(raw) as Partial<EmbeddingCacheFile> | null | undefined;
  if (!parsed || typeof parsed !== "object") {
    logger().warn("memory.embeddings", `embedding cache for ${agentId} is damaged — rebuilding it`, { bytes: raw.length });
    return emptyCache();
  }
  return { model: parsed.model ?? "", entries: parsed.entries ?? {} };
}

async function writeCache(agentId: string, cache: EmbeddingCacheFile): Promise<void> {
  await vfs.writeText(agentEmbeddingsFile(agentId), JSON.stringify(cache));
}

// Per-agent write serialization, so two searches' cache writes (and a prune)
// don't clobber each other.
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(agentId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(agentId, run.then(() => undefined, () => undefined));
  return run;
}

/** The dense vectors one search needs: the query's, and each candidate
 *  entry's — from the cache, or computed. The query and every cache miss go in
 *  ONE call to the one embeddings function (065 FR-003): one request on the
 *  one-model host (G-5) where there used to be eleven concurrent ones. A cached
 *  vector computed under a since-changed embedding MODEL is a miss.
 *
 *  `null` is memory's degradation DECISION (028 FR-016), made here, on the
 *  typed errors: not configured → `null`, silently (embeddings are simply
 *  off); the request failed → `null`, with the warning and its cause; and
 *  anything else — a cache that cannot be read or written — propagates. The
 *  8 s bound is memory's own: a search must not hang on a dead endpoint. */
export async function denseVectors(
  agentId: string,
  query: string,
  entries: readonly { id: string; text: string }[],
): Promise<{ query: number[]; entries: Map<string, number[]> } | null> {
  let model: string;
  try {
    model = (await resolveEmbeddingEndpoint()).model;
  } catch (err) {
    if (err instanceof EmbeddingsNotConfiguredError) return null;
    throw err;
  }

  const cache = await readCache(agentId);
  const vectors = new Map<string, number[]>();
  const misses: { id: string; text: string }[] = [];
  for (const e of entries) {
    const cached = cache.entries[e.id];
    if (cached && cached.model === model) vectors.set(e.id, cached.vector);
    else if (!misses.some((m) => m.id === e.id)) misses.push(e);
  }

  let result;
  try {
    result = await embedTexts([query, ...misses.map((m) => m.text)], {
      caller: `memory:${agentId}`,
      timeoutMs: MEMORY_EMBEDDING_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof EmbeddingsNotConfiguredError) return null;
    if (err instanceof EmbeddingsRequestError) {
      logger().warn("memory.embeddings", "embedding request failed — search degrades to keyword + recency + importance", {
        agentId,
        model,
        kind: err.kind,
        error: err.message,
      });
      return null;
    }
    throw err;
  }
  const [queryVector, ...fresh] = result.vectors;
  // The model changed between the cache read and the call: the hits are
  // another model's vectors, so only what this call computed counts.
  if (result.model !== model) vectors.clear();

  if (misses.length > 0) {
    await withLock(agentId, async () => {
      const current = await readCache(agentId);
      current.model = result.model;
      misses.forEach((m, i) => {
        current.entries[m.id] = { model: result.model, dim: fresh[i].length, vector: fresh[i] };
      });
      await writeCache(agentId, current);
    });
  }
  misses.forEach((m, i) => vectors.set(m.id, fresh[i]));
  return { query: queryVector, entries: vectors };
}

/** Drop cached vectors for ids no longer present in any current topic entry
 *  (bounds the cache file; ADR-3). Best-effort — called lazily by a slow-loop
 *  pass or after a search, never inline on the write path. */
export async function pruneEmbeddingCache(agentId: string, validIds: ReadonlySet<string>): Promise<void> {
  await withLock(agentId, async () => {
    const cache = await readCache(agentId);
    let changed = false;
    for (const id of Object.keys(cache.entries)) {
      if (!validIds.has(id)) {
        delete cache.entries[id];
        changed = true;
      }
    }
    if (changed) await writeCache(agentId, cache);
  });
}
