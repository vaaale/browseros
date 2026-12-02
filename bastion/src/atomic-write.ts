import fs from "fs";
import path from "path";

// The Bastion's /data has no BOS `writeFileAtomic` to reach for (it is a
// separate sub-project), and `writeFileSync` truncates BEFORE it writes — a
// failed write leaves zero bytes, which is how instances.json was once found
// empty on a full disk. Both helpers stage the content in a temp file in the
// same directory and only then put it in place.

let seq = 0;

function stage(file: string, data: string, mode: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++seq}`;
  fs.writeFileSync(tmp, data, { mode });
  return tmp;
}

/** Replace `file` with `data` atomically (temp + rename). Throws on failure,
 *  leaving the previous content in place. */
export function writeFileAtomicSync(file: string, data: string, mode = 0o600): void {
  const tmp = stage(file, data, mode);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Create `file` with `data` only if it does not exist yet — atomically, so a
 *  reader never sees it half-written and an existing file is never replaced
 *  (`link(2)` refuses an existing target with EEXIST, which is rethrown). */
export function createFileExclusiveSync(file: string, data: string, mode = 0o600): void {
  const tmp = stage(file, data, mode);
  try {
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
