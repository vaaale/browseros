import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import yaml from "js-yaml";
import chokidar from "chokidar";
import type { FSWatcher } from "chokidar";
import type { Config } from "../config";
import { SetupClosedError } from "./index";
import type { AuthProvider, UserRecord } from "./index";
import { writeFileAtomicSync, createFileExclusiveSync } from "../atomic-write";

const USERNAME_RE = /^[a-z0-9_-]+$/;

interface UserEntry {
  passwordHash: string;
  admin: boolean;
}

type Users = Record<string, UserEntry>;

/** Read users.yml strictly. `null` means only one thing: the file does not
 *  exist. Anything else that stops it being read — permissions, a disk
 *  error, YAML that does not parse, a shape that is not a users file — throws
 *  an error naming the file. Reading those as "no users" is what once opened
 *  first-run setup on a live deployment, whose bootstrap then wrote a file
 *  holding only the new admin over every user. */
function readUsersFile(file: string): Users | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot read the users file ${file}: ${(err as Error).message}`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (err) {
    throw new Error(`The users file ${file} is not valid YAML: ${(err as Error).message}`, { cause: err });
  }
  const users = (parsed as { users?: unknown } | null)?.users;
  if (!users || typeof users !== "object" || Array.isArray(users)) {
    throw new Error(`The users file ${file} has no "users:" map`);
  }
  const out: Users = {};
  for (const [name, entry] of Object.entries(users as Record<string, unknown>)) {
    const e = entry as Partial<UserEntry> | null;
    if (!e || typeof e.passwordHash !== "string" || !e.passwordHash || typeof e.admin !== "boolean") {
      throw new Error(`The users file ${file} has an invalid entry for "${name}" (needs passwordHash and admin)`);
    }
    out[name] = { passwordHash: e.passwordHash, admin: e.admin };
  }
  return out;
}

/** Names outside [a-z0-9_-] are kept in the file (it is the operator's) but
 *  are never a user: not listed, not signed in, not counted as an admin. */
function isUserName(name: string): boolean {
  return USERNAME_RE.test(name);
}

function adminNames(users: Users): string[] {
  return Object.entries(users).filter(([n, e]) => isUserName(n) && e.admin).map(([n]) => n);
}

export class SimpleProvider implements AuthProvider {
  private usersFile: string;
  /** The users last read from the file; empty while it does not exist. */
  private users: Users;
  private watcher: FSWatcher;

  /** Throws when users.yml exists but cannot be read — a startup error the
   *  Bastion refuses to start with, rather than serving setup over it. */
  constructor(cfg: Config) {
    this.usersFile = path.join(cfg.dataDir, "users.yml");
    this.users = readUsersFile(this.usersFile) ?? {};
    this.watcher = chokidar.watch(this.usersFile, { ignoreInitial: true })
      .on("add", () => this.reload())
      .on("change", () => this.reload())
      .on("unlink", () => console.error(`[bastion] ${this.usersFile} was removed — the users last read from it stay in force until it is restored or first-run setup recreates it`));
  }

  /** Stop watching users.yml. */
  async close(): Promise<void> {
    await this.watcher.close();
  }

  /** Hot reload of a hand edit. A file that does not load is CONTAINED, not
   *  propagated: a watcher has no caller to throw to, and an editor saving a
   *  half-typed file must not sign everybody out. The users last read stay in
   *  force and the error is reported with its cause; the next change through
   *  the Bastion re-reads strictly and fails naming the file. */
  private reload(): void {
    try {
      const next = readUsersFile(this.usersFile);
      if (next) this.users = next;
    } catch (err) {
      console.error(`[bastion] ${this.usersFile} changed but could not be loaded — keeping the users last read from it:`, err);
    }
  }

  /** Read-modify-write against the file itself, never the in-memory copy, so
   *  a hand edit since the last reload is neither lost nor overwritten by a
   *  stale view, and a damaged file fails the change instead of being
   *  replaced. Synchronous from read to rename: no other change interleaves. */
  private mutate(change: (users: Users) => void): void {
    const users = readUsersFile(this.usersFile);
    if (!users) throw new Error(`The users file ${this.usersFile} does not exist — create the first admin through setup`);
    change(users);
    writeFileAtomicSync(this.usersFile, yaml.dump({ users }));
    this.users = users;
  }

  private entry(username: string): UserEntry | undefined {
    return isUserName(username) && Object.hasOwn(this.users, username) ? this.users[username] : undefined;
  }

  async authenticate(username: string, password: string): Promise<UserRecord | null> {
    const entry = this.entry(username);
    if (!entry) return null;
    const match = await bcrypt.compare(password, entry.passwordHash);
    if (!match) return null;
    return { username, isAdmin: entry.admin };
  }

  async getUser(username: string): Promise<UserRecord | null> {
    const entry = this.entry(username);
    return entry ? { username, isAdmin: entry.admin } : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return Object.entries(this.users)
      .filter(([username]) => isUserName(username))
      .map(([username, e]) => ({ username, isAdmin: e.admin }));
  }

  async createUser(username: string, password: string, isAdmin: boolean): Promise<void> {
    if (!isUserName(username)) throw new Error(`Invalid username: ${username}`);
    const passwordHash = await bcrypt.hash(password, 12);
    this.mutate((users) => {
      if (Object.hasOwn(users, username)) throw new Error(`User already exists: ${username}`);
      users[username] = { passwordHash, admin: isAdmin };
    });
  }

  async deleteUser(username: string): Promise<void> {
    this.mutate((users) => {
      const entry = isUserName(username) && Object.hasOwn(users, username) ? users[username] : undefined;
      if (!entry) throw new Error(`User not found: ${username}`);
      if (entry.admin && adminNames(users).length <= 1) {
        throw new Error(`Cannot delete "${username}": they are the last admin — make another user an admin first`);
      }
      delete users[username];
    });
  }

  async updatePassword(username: string, newPassword: string): Promise<void> {
    const passwordHash = await bcrypt.hash(newPassword, 12);
    this.mutate((users) => {
      if (!isUserName(username) || !Object.hasOwn(users, username)) throw new Error(`User not found: ${username}`);
      users[username].passwordHash = passwordHash;
    });
  }

  async setAdmin(username: string, isAdmin: boolean): Promise<void> {
    this.mutate((users) => {
      if (!isUserName(username) || !Object.hasOwn(users, username)) throw new Error(`User not found: ${username}`);
      const entry = users[username];
      if (!isAdmin && entry.admin && adminNames(users).length <= 1) {
        throw new Error(`Cannot remove admin from "${username}": they are the last admin — make another user an admin first`);
      }
      entry.admin = isAdmin;
    });
  }

  /** Setup is open only while users.yml does not exist. Never because it has
   *  no admin left, and never because it could not be read. */
  async needsBootstrap(): Promise<boolean> {
    try {
      fs.lstatSync(this.usersFile);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw new Error(`Cannot tell whether the users file ${this.usersFile} exists: ${(err as Error).message}`, { cause: err });
    }
  }

  async bootstrapAdmin(username: string, password: string): Promise<void> {
    if (!isUserName(username)) throw new Error(`Invalid username: ${username}`);
    const passwordHash = await bcrypt.hash(password, 12);
    const users: Users = { [username]: { passwordHash, admin: true } };
    try {
      createFileExclusiveSync(this.usersFile, yaml.dump({ users }));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new SetupClosedError(`The users file ${this.usersFile} already exists — setup is closed`, { cause: err });
      }
      throw err;
    }
    this.users = users;
  }
}
