import { promises as fs } from "node:fs";
import path from "node:path";

/** Relative to data/skills; an empty path names the installed item itself.
 * @param {string} itemId @param {string} relInsideItem */
export function skillLinkTarget(itemId, relInsideItem) {
  return path.join("..", "system", itemId, relInsideItem);
}

/** @template T @param {Promise<T>} op @returns {Promise<T | undefined>} */
async function ifPresent(op) {
  try {
    return await op;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** Remove only dangling links BOS created for an item that is still installed.
 *  This also runs before compilation, when the Next.js runtime cannot start.
 *  @param {string} root @param {string} [onlyItem] @returns {Promise<string[]>} */
export async function pruneDanglingItemSkillLinks(root, onlyItem) {
  const skills = path.join(root, "skills");
  const system = path.join(root, "system");
  if (!(await ifPresent(fs.lstat(skills)))?.isDirectory() ||
      !(await ifPresent(fs.lstat(system)))?.isDirectory()) return [];
  const removed = [];
  for (const entry of (await ifPresent(fs.readdir(skills, { withFileTypes: true }))) ?? []) {
    if (!entry.isSymbolicLink()) continue;
    const file = path.join(skills, entry.name);
    const target = await ifPresent(fs.readlink(file));
    const [, , item] = target?.split(path.sep) ?? [];
    if (!item || item === "." || item === ".." || (onlyItem !== undefined && onlyItem !== item)) continue;
    if (![path.join("skills", entry.name), path.join("method", "skills", entry.name)]
      .some((inside) => skillLinkTarget(item, inside) === target)) continue;
    const installed = path.join(system, item);
    if (!(await ifPresent(fs.lstat(installed)))?.isSymbolicLink() ||
        !(await ifPresent(fs.stat(installed)))?.isDirectory()) continue;
    if (await ifPresent(fs.stat(file))) continue;
    if (await ifPresent(fs.readlink(file)) !== target) continue;
    await ifPresent(fs.unlink(file));
    removed.push(entry.name);
  }
  return removed;
}
