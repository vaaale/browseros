// Where a path a method pack DECLARES really leads — the one door from a
// descriptor's text to the filesystem (security, S1).
//
// `descriptorPathProblems` (validate.ts) refuses an absolute or `..` path, and
// a method id that is not one segment, before a descriptor is registered. That
// judges TEXT. A pack's `templates: "templates"` can still be a symbolic link
// to `/home/<user>`, and a repository's `_bmad` a link to anywhere: text cannot
// see either (design-heuristics, "A check on a path's text cannot see a
// symbolic link"). So every use goes through here too — the same text rule,
// then the real-location jail (`jailResolveReal`) against the root the path is
// declared against: the pack's content root, the overlay, the repository.

import "server-only";
import path from "path";
import { jailResolveReal } from "@/os/path-jail";
import { MethodSchemaError } from "./registry";
import { declaredIdProblem, declaredPathProblem } from "./validate";

/**
 * The REAL location of `rel`, declared by field `field`, under `root` — the
 * path to hand to the fs call.
 * @throws MethodSchemaError when its text is not a confined relative path,
 *   PathEscapeError when its real location (through a link) is outside `root`.
 */
export async function declaredPath(root: string, rel: string, field: string, opts: { entry?: boolean } = {}): Promise<string> {
  const why = declaredPathProblem(rel);
  if (why) throw new MethodSchemaError(`${field} ${JSON.stringify(rel)} ${why}.`);
  return jailResolveReal(root, rel, { what: `root of ${field}`, where: rel, entry: opts.entry });
}

/** `id` as the one path segment it must be, for a directory BOS names after a
 *  method (`data/method-packs/<id>`, `data/method-releases/<id>`).
 *  @throws MethodSchemaError naming it otherwise. */
export function methodIdSegment(id: string): string {
  const why = declaredIdProblem(id);
  if (why) throw new MethodSchemaError(`Method id ${JSON.stringify(id)} ${why}.`);
  return id;
}

/** `path.join(parent, methodIdSegment(id))` — a directory named after a method. */
export function methodDir(parent: string, id: string): string {
  return path.join(parent, methodIdSegment(id));
}
