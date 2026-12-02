import "server-only";
import { isUtf8 } from "node:buffer";

// The files of an item, as the build reads them and the install writes them —
// ONE type, ONE limits policy, and the two encodings they travel in (055 D-3,
// design §3.3 / ADR-2 / ADR-3). Before this, item files were strings only:
// readProjectDir silently skipped anything binary or over 512 KiB, so an item's
// images never shipped and nobody was told.

/** One file of an item: UTF-8 text, or bytes written unchanged. */
export type ItemFileContent = string | Uint8Array;
/** Item-root-relative path → content (e.g. "app/assets/logo.png"). */
export type ItemFiles = Record<string, ItemFileContent>;

export const ITEM_LIMITS = {
  maxFiles: 500,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
} as const;

/** An item over one of ITEM_LIMITS. The message names the limit, and for the
 *  per-file limit the file. */
export class ItemLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ItemLimitError";
  }
}

/** A JSON install request whose `files` map is malformed (a 400). */
export class ItemFilesFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ItemFilesFormatError";
  }
}

const MIB = 1024 * 1024;
const mib = (bytes: number) => `${(bytes / MIB).toFixed(1).replace(/\.0$/, "")} MiB`;

/** Accumulates file sizes against ITEM_LIMITS and throws ItemLimitError at the
 *  first one crossed. Used while walking a project (before each read, so an
 *  oversized file is never loaded) and at the install chokepoint. */
export function itemSizeBudget(): { add(relPath: string, bytes: number): void } {
  let files = 0;
  let total = 0;
  return {
    add(relPath, bytes) {
      files += 1;
      if (files > ITEM_LIMITS.maxFiles) {
        throw new ItemLimitError(`the item has more than ${ITEM_LIMITS.maxFiles} files (limit ${ITEM_LIMITS.maxFiles}), at ${relPath}`);
      }
      if (bytes > ITEM_LIMITS.maxFileBytes) {
        throw new ItemLimitError(`${relPath} is ${mib(bytes)}, over the ${mib(ITEM_LIMITS.maxFileBytes)} per-file limit`);
      }
      total += bytes;
      if (total > ITEM_LIMITS.maxTotalBytes) {
        throw new ItemLimitError(`the item is over the ${mib(ITEM_LIMITS.maxTotalBytes)} total size limit, at ${relPath}`);
      }
    },
  };
}

function byteLength(content: ItemFileContent): number {
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

/** Throws ItemLimitError when `files` crosses any of ITEM_LIMITS. */
export function assertWithinItemLimits(files: ItemFiles): void {
  const budget = itemSizeBudget();
  for (const [rel, content] of Object.entries(files)) budget.add(rel, byteLength(content));
}

/** Bytes read from disk → content: text when the bytes are valid UTF-8 with no
 *  NUL byte, else the bytes themselves. A NUL-free file that is not valid UTF-8
 *  (Latin-1 text, a binary format without zeros) stays bytes too: decoding it
 *  would silently replace what it cannot read with U+FFFD. */
export function classifyFileBytes(buf: Buffer): ItemFileContent {
  if (buf.includes(0) || !isUtf8(buf)) return new Uint8Array(buf);
  return buf.toString("utf8");
}

/** Content → string, for the files BOS must parse (services/service.json).
 *  Refuses, by name, a file that is not text. */
export function itemFileText(rel: string, content: ItemFileContent): string {
  if (typeof content === "string") return content;
  const buf = Buffer.from(content);
  if (buf.includes(0) || !isUtf8(buf)) throw new Error(`${rel} is not UTF-8 text`);
  return buf.toString("utf8");
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The JSON install route's wire form: a string is text, `{ "base64": "…" }` is
 *  bytes. Anything else — and base64 that is not strict and canonical (Node's
 *  decoder is lenient and would write garbage) — is an ItemFilesFormatError
 *  naming the key. */
export function decodeJsonItemFiles(raw: unknown): ItemFiles {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ItemFilesFormatError("files must be an object of item-relative paths");
  }
  const files: ItemFiles = {};
  for (const [rel, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      files[rel] = value;
      continue;
    }
    const b64 = value && typeof value === "object" && !Array.isArray(value) ? (value as { base64?: unknown }).base64 : undefined;
    if (typeof b64 !== "string") {
      throw new ItemFilesFormatError(`files["${rel}"] must be a string (text) or { "base64": "…" } (bytes)`);
    }
    if (!BASE64.test(b64) || Buffer.from(b64, "base64").toString("base64") !== b64) {
      throw new ItemFilesFormatError(`files["${rel}"].base64 is not valid base64`);
    }
    files[rel] = new Uint8Array(Buffer.from(b64, "base64"));
  }
  return files;
}
