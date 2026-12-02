import "server-only";
import { promises as fs } from "fs";

// THE policy for reading a JSON state file under data/: a file that does not
// exist is ABSENT (`undefined` — the caller decides what absent means, e.g. the
// defaults); a file that exists but cannot be read or parsed is an ERROR that
// names it.
//
// The two must never collapse into one answer. Every caller of this pattern
// follows a read with a write — load, merge a change, save — so "damaged"
// reported as "nothing saved" means the next save writes the defaults over the
// user's data. That exact defect was found in a dozen modules, each with its own
// copy of `try { JSON.parse(await readFile(f)) } catch { return DEFAULTS }`.
// Use this instead of writing the try/catch again.

/** Parse JSON text, naming what it was (`label`) when it is not valid JSON. */
export function parseJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} is damaged (not valid JSON): ${(err as Error).message}`, { cause: err });
  }
}

/** Read and parse a JSON file. `undefined` when the file does not exist; throws,
 *  naming `label` (default: the path), when it exists but cannot be read or is
 *  not valid JSON. */
export async function readJsonFile(file: string, label: string = file): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`could not read ${label}: ${(err as Error).message}`, { cause: err });
  }
  return parseJson(raw, label);
}
