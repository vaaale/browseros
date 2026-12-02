import fs from "fs";
import { randomBytes } from "crypto";
import type { Config } from "./config";

// The Bastion runs as root, and a user's data/ is the user's: BOS — and every
// agent and command it runs — can rewrite anything in it between two Bastion
// reads, including replacing a file or directory with a symlink to anywhere
// on the Bastion (another user's data/ sits right beside it under /user-data).
// So every file the Bastion reads or writes inside a user's data/ goes through
// here, where no path component below that data/ is ever followed if it is a
// link (tests/bastion/user-data-no-follow.test.ts):
//
// - each directory is opened O_NOFOLLOW|O_DIRECTORY and the next name is
//   resolved *in that open directory* through /proc/self/fd/<fd>/<name> — the
//   openat(2) Node does not expose — so swapping a directory for a link after
//   it was checked changes nothing;
// - a file is opened O_NOFOLLOW|O_NONBLOCK and must be a regular file (a FIFO
//   would otherwise block the Bastion's event loop on a synchronous open);
// - a write creates a fresh, randomly named temp file O_CREAT|O_EXCL|O_NOFOLLOW,
//   hands it to the container's account (fchown) before the first byte, and
//   renames it into place: never root-owned, never through a link.
//
// `root` itself is the user's data directory, which the Bastion created in a
// root-owned parent: the user cannot replace it, only what is inside it.

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

export interface FileOwner {
  uid: number;
  gid: number;
}

/** The account BOS runs as inside the user's container (`BOS_UID`/`BOS_GID`;
 *  the entrypoint's default, 1000, when the Bastion configures none). */
export function containerOwner(cfg: Pick<Config, "containerUid" | "containerGid">): FileOwner {
  return { uid: cfg.containerUid ?? 1000, gid: cfg.containerGid ?? 1000 };
}

/** A path inside `dirFd`, resolved by the kernel relative to that open directory. */
function at(dirFd: number, name: string): string {
  return `/proc/self/fd/${dirFd}/${name}`;
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

function splitRel(rel: string): string[] {
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`user-files: '${rel}' is not a plain relative path`);
  }
  return parts;
}

/** The error for a name that could not be opened as asked: a link says so. */
function refusal(dirFd: number, name: string, shown: string, err: unknown): Error {
  let isLink = false;
  try {
    isLink = fs.lstatSync(at(dirFd, name)).isSymbolicLink();
  } catch (lstatErr) {
    // The name vanished between the open and this look: report the open's own error.
    if (errno(lstatErr) !== "ENOENT") throw lstatErr;
  }
  if (isLink) {
    return new Error(`${shown} is a symbolic link — the Bastion runs as root and will not follow it`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

const DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;

/** Open the directory `name` inside `dirFd` — `undefined` when absent, made
 *  (owned by `create`) when absent and asked to. A link is an error. */
function openChildDir(dirFd: number, name: string, shown: string, create?: FileOwner): number | undefined {
  try {
    return fs.openSync(at(dirFd, name), DIR_FLAGS);
  } catch (err) {
    if (errno(err) !== "ENOENT") throw refusal(dirFd, name, shown, err);
    if (!create) return undefined;
  }
  fs.mkdirSync(at(dirFd, name), { mode: 0o755 });
  let child: number;
  try {
    child = fs.openSync(at(dirFd, name), DIR_FLAGS);
  } catch (err) {
    throw refusal(dirFd, name, shown, err);
  }
  try {
    fs.fchownSync(child, create.uid, create.gid);
  } catch (err) {
    fs.closeSync(child);
    throw err;
  }
  return child;
}

/**
 * Open the directory `parts` below `root`, one component at a time, refusing a
 * link at any of them. Missing directories are `undefined` — or, with
 * `create`, made (owned by `create`). The caller closes the returned fd.
 */
function openDir(root: string, parts: string[], create?: FileOwner): number | undefined {
  let fd = fs.openSync(root, DIR_FLAGS);
  let shown = root;
  for (const part of parts) {
    shown = `${shown}/${part}`;
    let next: number | undefined;
    try {
      next = openChildDir(fd, part, shown, create);
    } finally {
      fs.closeSync(fd);
    }
    if (next === undefined) return undefined;
    fd = next;
  }
  return fd;
}

/** The bytes of `rel` inside the user's data dir `root`, or `undefined` when it
 *  (or a directory above it) does not exist. A link anywhere is an error. */
export function readUserFile(root: string, rel: string): Buffer | undefined {
  const parts = splitRel(rel);
  const name = parts.pop() as string;
  const dirFd = openDir(root, parts);
  if (dirFd === undefined) return undefined;
  try {
    let fd: number;
    try {
      fd = fs.openSync(at(dirFd, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (err) {
      if (errno(err) === "ENOENT") return undefined;
      throw refusal(dirFd, name, `${root}/${rel}`, err);
    }
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`${root}/${rel} is not a regular file`);
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.closeSync(dirFd);
  }
}

/**
 * Write `rel` inside the user's data dir `root` atomically (temp + rename),
 * owned by `owner` with `mode` from its first byte. Missing directories are
 * created, owned by `owner`. A link anywhere is an error, and nothing is
 * written through one.
 */
export function writeUserFileAtomic(
  root: string,
  rel: string,
  data: string | Buffer,
  opts: { owner: FileOwner; mode: number },
): void {
  const parts = splitRel(rel);
  const name = parts.pop() as string;
  const dirFd = openDir(root, parts, opts.owner) as number;
  try {
    const tmp = `.${name}.${randomBytes(8).toString("hex")}.tmp`;
    const fd = fs.openSync(at(dirFd, tmp), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, opts.mode);
    try {
      try {
        fs.fchownSync(fd, opts.owner.uid, opts.owner.gid);
        fs.fchmodSync(fd, opts.mode); // the umask may have narrowed the create mode
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(at(dirFd, tmp), at(dirFd, name));
    } catch (err) {
      // Leave no temp file behind; the write's own error is what the caller needs.
      try {
        fs.unlinkSync(at(dirFd, tmp));
      } catch (unlinkErr) {
        if (errno(unlinkErr) !== "ENOENT") {
          console.error(`[bastion] could not remove the temp file ${[root, ...parts, tmp].join("/")}:`, unlinkErr);
        }
      }
      throw err;
    }
  } finally {
    fs.closeSync(dirFd);
  }
}

/**
 * `dir` as a real directory owned by `owner`: made when absent, handed over
 * with lchown — which acts on the name, never a link's target — when present.
 * A link or anything but a directory at `dir` is refused, naming it, and so is
 * a hand-over that fails: a directory the container's account cannot write
 * only fails later, inside the container, with nothing saying why.
 *
 * For a directory directly inside one the user cannot write (their root-owned
 * `<volumeBase>/<user>`): only the last name is the user's to worry about.
 */
export function ensureContainerDir(dir: string, owner: FileOwner): void {
  try {
    fs.mkdirSync(dir, { mode: 0o755 });
  } catch (err) {
    if (errno(err) !== "EEXIST") throw err;
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symbolic link — the Bastion runs as root and will not follow it`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  try {
    fs.lchownSync(dir, owner.uid, owner.gid);
  } catch (err) {
    throw new Error(`Cannot hand ${dir} to the container's account ${owner.uid}:${owner.gid}: ${(err as Error).message}`, { cause: err });
  }
}
