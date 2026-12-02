import "server-only";
import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import * as vfs from "@/os/vfs";
import { conversationLocation, type ConversationLocation } from "./conversation-location";
import type { Attachment, ChatMessage } from "./messages";

// Where a tool-produced image lives, and how it gets there.
//
// An `Attachment` carries two representations of the same image: `data` (raw
// base64, what model-turn.ts needs to build a provider image block) and
// `vfsPath` (where the bytes actually live, what the UI renders from). This
// module is the ONLY place that converts between them, because the conversion
// is a policy — where the file goes, how it is named, what the transcript is
// allowed to contain — and a policy copied into a second tool is a policy that
// will eventually disagree with itself.
//
// The split exists because the two consumers want opposite things:
//
//   - the MODEL needs the bytes, every turn, inline;
//   - the TRANSCRIPT must not hold them. /Documents/Chats/<id>.json is read in
//     full on every conversation open, and base64 is ~1.37x the file size: one
//     1.7 MB render becomes 2.3 MB of JSON string, forever, per image.
//
// So the bytes are written once to the VFS, the persisted message keeps only
// the path, and the loader puts `data` back before the loop hands history to
// the model.

const ATTACHMENTS_DIR = "/Attachments";

// WHERE an attachment's bytes go follows WHERE its conversation goes (059
// FR-002a). The two are below the storage seam together, because a transcript
// stored privately whose images sit in the user's Files app is not private.
//
// The ref in the transcript says which: ABSOLUTE (`/Attachments/<digest>.png`)
// is the VFS — every value written before 059 — and RELATIVE
// (`attachments/<digest>.png`) is inside the conversation's own directory.
// Backward-compatible by construction: no migration, no version field, and the
// field keeps its name, since renaming it would touch the UI, the sanitizer and
// every tool that builds an attachment for no behavioural gain (design ADR-3).

const ITEM_ATTACHMENTS_SUBDIR = "attachments";

function isVfsRef(ref: string): boolean {
  return ref.startsWith("/");
}

/** Resolve a relative ref against its conversation's own directory, refusing
 *  one that climbs out. A ref BOS wrote can never contain "..", so one that
 *  does is a corrupt or hand-edited transcript — a failure, not an absence. */
function itemRefToPath(loc: Extract<ConversationLocation, { kind: "item" }>, ref: string): string {
  const abs = path.resolve(loc.dir, ref);
  if (abs !== loc.dir && !abs.startsWith(loc.dir + path.sep)) {
    throw new Error(`attachment ref ${JSON.stringify(ref)} escapes conversation directory ${loc.dir}`);
  }
  return abs;
}

// Extension by MIME, so the file is openable from the Files app and the raw
// route serves it with the right Content-Type (src/lib/files/serve.ts reads the
// extension, not any stored metadata).
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
};

function extensionFor(mimeType: string): string {
  return EXT_BY_MIME[mimeType.trim().toLowerCase()] ?? "bin";
}

/**
 * Write each attachment's bytes into the VFS and return attachments that name
 * where they went.
 *
 * Content-addressed: the filename is a digest of the bytes, so calling a tool
 * twice with the same output writes one file rather than accumulating a copy
 * per call. Already-persisted attachments (a `vfsPath` is set) pass through
 * untouched — this is safe to call more than once on the same list.
 *
 * Failures are NOT swallowed. A VFS write that fails means the image has no
 * home, and the caller's tool surfaces that to the model as an in-band tool
 * error (agent-loop.ts) — which is recoverable. Quietly falling back to an
 * inline-only attachment would instead produce a transcript that looks fine
 * and is megabytes larger than it claims to be.
 */
export async function persistAttachments(attachments: Attachment[], conversationId: string): Promise<Attachment[]> {
  if (!attachments.length) return attachments;
  const loc = await conversationLocation(conversationId);
  if (loc.kind === "item") await fs.mkdir(loc.attachmentsDir, { recursive: true });
  else await vfs.mkdir(ATTACHMENTS_DIR);

  const out: Attachment[] = [];
  for (const a of attachments) {
    if (a.vfsPath || !a.data) {
      out.push(a);
      continue;
    }
    const bytes = Buffer.from(a.data, "base64");
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const name = `${digest}.${extensionFor(a.mimeType)}`;
    if (loc.kind === "item") {
      await fs.writeFile(path.join(loc.attachmentsDir, name), bytes);
      out.push({ ...a, vfsPath: `${ITEM_ATTACHMENTS_SUBDIR}/${name}` });
    } else {
      const vfsPath = `${ATTACHMENTS_DIR}/${name}`;
      await vfs.writeBuffer(vfsPath, bytes);
      out.push({ ...a, vfsPath });
    }
  }
  return out;
}

/**
 * The transcript form of a message list: an attachment whose bytes are already
 * in the VFS keeps its path and drops its `data`.
 *
 * Deliberately keyed on `vfsPath` rather than on the attachment's type, so an
 * attachment that was never persisted (a tool that builds one by hand) still
 * round-trips through the file exactly as it did before — just inline, as it
 * always was.
 */
export function withoutPersistedBytes(messages: ChatMessage[]): ChatMessage[] {
  let dirty = false;
  const next = messages.map((m) => {
    if (!m.attachments?.some((a) => a.vfsPath && a.data)) return m;
    dirty = true;
    return {
      ...m,
      attachments: m.attachments.map((a) => {
        if (!a.vfsPath || !a.data) return a;
        const { data: _data, ...rest } = a;
        void _data;
        return rest;
      }),
    };
  });
  return dirty ? next : messages;
}

/**
 * The model form: read each persisted attachment's bytes back so model-turn.ts
 * can build an image block from `data`.
 *
 * A missing file is an expected absence — the user can delete anything under
 * the VFS, including an old render — and leaves the attachment pathed but
 * data-less, which every consumer already tolerates (the UI still renders a
 * broken file as the Files-app link it is; the provider conversion filters on
 * `data`). Any OTHER failure propagates: a permission error or a corrupt mount
 * reported as "the image simply isn't there any more" is the kind of plausible
 * wrong answer that hides a real fault.
 */
export async function withRehydratedBytes(messages: ChatMessage[], conversationId: string): Promise<ChatMessage[]> {
  if (!messages.some((m) => m.attachments?.some((a) => a.vfsPath && !a.data))) return messages;
  const loc = await conversationLocation(conversationId);
  return Promise.all(
    messages.map(async (m) => {
      if (!m.attachments?.some((a) => a.vfsPath && !a.data)) return m;
      const attachments = await Promise.all(
        m.attachments.map(async (a) => {
          if (!a.vfsPath || a.data) return a;
          try {
            const bytes =
              isVfsRef(a.vfsPath) || loc.kind !== "item"
                ? await vfs.readBuffer(a.vfsPath)
                : await fs.readFile(itemRefToPath(loc, a.vfsPath));
            return { ...a, data: bytes.toString("base64") };
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return a;
            throw err;
          }
        }),
      );
      return { ...m, attachments };
    }),
  );
}
