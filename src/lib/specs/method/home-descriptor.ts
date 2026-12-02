import "server-only";
import path from "path";
import { MethodSchemaError, methodReleasePack } from "./registry";
import { methodSource } from "./sources";
import { validateDescriptor } from "./validate";
import type { MethodDescriptor } from "./types";
import type { RuntimeHomeRef } from "./project-runtime";

// A method's workflow for ONE home (084 FR-001). OpenSpec's artifacts, their
// order and their dependencies come from the schema a repository resolves, not
// from the pack — so a pack's source may derive the descriptor for a home from
// that home's own files. `methodFor` (pipeline.ts) applies this to everything
// it resolves; there is no second resolution path.

/** `base` as the method's source derives it for the home at `ref` (and, given
 *  one, for a unit in it), or `base`
 *  where the source derives nothing or the scope has no home of its own. A
 *  result that is another method, or is not sound, throws — naming the source —
 *  and fails that store alone (methodFor's per-store containment). */
export async function descriptorForHome(
  base: MethodDescriptor,
  ref: RuntimeHomeRef,
  branch?: string,
  /** One unit's files (085): a unit may keep its own workflow. */
  unit?: { read(rel: string): Promise<string | undefined> },
): Promise<MethodDescriptor> {
  const pack = methodReleasePack(base.id);
  const source = methodSource(pack);
  if (!source?.descriptorFor) return base;
  const { runtimeHome, NoRuntimeHomeError } = await import("./project-runtime");
  let projectRoot: string;
  try {
    projectRoot = (await runtimeHome(ref, branch)).path;
  } catch (err) {
    // A store-level scope that keeps one home per Project has none of its own.
    if (err instanceof NoRuntimeHomeError) return base;
    throw err;
  }
  const { methodContentRoots } = await import("./releases");
  const where = `"${pack}"'s workflow for ${ref.project ? `${ref.store}/${ref.project}` : ref.store}`;
  let derived: MethodDescriptor;
  try {
    derived = await source.descriptorFor({
      roots: await methodContentRoots(pack),
      base,
      projectRoot,
      ...(base.projectRuntime ? { runtimeDir: path.join(projectRoot, base.projectRuntime.dir) } : {}),
      ...(unit ? { unit } : {}),
    });
  } catch (err) {
    // Item code: whatever it threw is reported as this workflow's failure,
    // with its own message — a schema that does not resolve, a file that does
    // not parse — so the caller can contain it to the store or unit it is for.
    throw new MethodSchemaError(`${where}: ${(err as Error).message}`);
  }
  if (derived.id !== base.id) {
    throw new MethodSchemaError(`${where} came back as method "${derived.id}", not "${base.id}".`);
  }
  const problems = validateDescriptor(derived);
  if (problems.length) {
    throw new MethodSchemaError(`${where} does not validate: ${problems.map((p) => p.message).join(" ")}`);
  }
  return derived;
}
