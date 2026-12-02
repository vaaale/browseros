import "server-only";
import { logger } from "@/lib/logging";
import * as vfs from "@/os/vfs";
import { resolveFileMime } from "@/lib/mime/resolve";
import { capableApps, chooseOpen, type FileAnswer } from "@/os/associations";
import { readAssociations } from "./config";
import { allApps } from "./registry";

// 086: THE two paths for a file, answered together. Open (what a double-click, the
// assistant, an event's file all ask) and Open with (the right-click list) are
// different questions about the same facts; this is the only code that applies the
// lookup order. No caller decides on its own which app a file opens in.

export async function answerForFile(path: string): Promise<FileAnswer> {
  // A name alone can type a file that is not there; the answer is about a file.
  if ((await vfs.stat(path)).type === "dir") throw new Error(`Not a file: ${path} is a folder — associations apply to files only`);
  const [apps, resolved] = await Promise.all([allApps(), resolveFileMime(path)]);
  const file = { name: path.slice(path.lastIndexOf("/") + 1), mime: resolved.mime, ancestors: resolved.ancestors };

  let files: Record<string, string> = {};
  let configError: string | null = null;
  try {
    files = (await readAssociations()).files;
  } catch (err) {
    // A deliberate containment, said out loud: Open falls back to the Files app,
    // and the answer carries the reason — the user is told, not left with an
    // association that silently does nothing. Logged with its cause.
    configError = (err as Error).message;
    logger().error("associations", "could not read the associations; Open falls back to the Files app", undefined, { error: configError, path });
  }

  const { open, skipped } = chooseOpen(file, apps, files);
  return { path, mime: resolved.mime, ancestors: resolved.ancestors, source: resolved.source, open, skipped, capable: capableApps(file, apps), configError };
}
