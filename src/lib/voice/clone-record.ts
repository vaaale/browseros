import "server-only";
import path from "path";
import type { ConversationOwner } from "@/os/chats-dir";
import { canonicalDataDir } from "@/os/data-dir";
import { readJsonFile } from "@/os/json-file";
import { writeFileAtomic } from "@/os/atomic-write";
import { withLock } from "@/lib/locks/file-lock";

// The CLONE RECORD (066 design ADR-8) — what core alone knows of a cloned
// voice: the name it was given, the VFS path it was made from (the engine got
// only the bytes) and who made it (an app may delete only its own, C-9).
// `<canonical data>/voice/cloned-voices.json`: conversations reference these
// voices across previews, so it is canonical data, written atomically under a
// cross-process lock; a damaged record is an error, never "no clones".
// Read by the library (voices.ts) and the setter's label snapshot
// (conversation-voice.ts).

export interface CloneEntry {
  engine: string;
  id: string;
  label: string;
  reference: string;
  createdBy: ConversationOwner;
  createdAt: number;
}

const RECORD_LOCK = "voice/cloned-voices";
const RECORD_VERSION = 1;
const recordPath = () => path.join(canonicalDataDir(), "voice", "cloned-voices.json");

export async function readCloneRecord(): Promise<CloneEntry[]> {
  const file = recordPath();
  const raw = (await readJsonFile(file, `cloned voices record ${file}`)) as { version?: unknown; voices?: unknown } | undefined;
  if (raw === undefined) return [];
  if (raw.version !== RECORD_VERSION) {
    throw new Error(`cloned voices record ${file} has version ${JSON.stringify(raw.version)}; this BrowserOS reads version ${RECORD_VERSION}`);
  }
  if (!Array.isArray(raw.voices)) throw new Error(`cloned voices record ${file} is damaged: "voices" is not a list`);
  return raw.voices as CloneEntry[];
}

/** Read-modify-write the record, under the one cross-process lock. */
export async function updateCloneRecord(change: (entries: CloneEntry[]) => CloneEntry[]): Promise<void> {
  await withLock(
    RECORD_LOCK,
    { waitMs: 2_000, busy: (h) => new Error(`the cloned voices record is being written by ${h ? `pid ${h.pid} on ${h.host}` : "another process"}`) },
    async () => {
      const next = change(await readCloneRecord());
      await writeFileAtomic(recordPath(), JSON.stringify({ version: RECORD_VERSION, voices: next }, null, 2));
    },
  );
}
