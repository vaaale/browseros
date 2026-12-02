// Real Bastion sessions for tests that drive a router or the proxy directly.
//
// A session cookie is only valid when the server holds its session and the
// user store knows its user (bastion/src/sessions.ts), so a test can no longer
// hand-sign one. This initialises the real session module over a temp store
// and a stub user directory, and mints cookies through the real
// startSession(). Call it in every test that presents a session: the module is
// process-global, and a worker reuses it across files.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import type { Config } from "../../bastion/src/config";
import { initSessions, startSession } from "../../bastion/src/sessions";

export interface TestSessions {
  /** The `bos_session` cookie VALUE of a fresh session for `username`. */
  tokenFor: (username: string) => string;
  /** Remove `username` from the stub user store, as an admin deleting them would. */
  forget: (username: string) => void;
  cleanup: () => Promise<void>;
}

/** `users` maps each known username to whether they are an admin. */
export async function useSessions(cfg: Config, users: Record<string, boolean>, now?: () => number): Promise<TestSessions> {
  const dataDir = path.join(os.tmpdir(), `bos-test-sessions-${randomBytes(6).toString("hex")}`);
  await fs.mkdir(dataDir, { recursive: true });
  const known = { ...users };
  initSessions({ ...cfg, dataDir }, {
    getUser: async (username) => (Object.hasOwn(known, username) ? { username, isAdmin: known[username] } : null),
  }, { now });
  return {
    tokenFor: (username) => {
      let value = "";
      const res = { cookie: (_name: string, v: string) => { value = v; return res; } } as unknown as Response;
      startSession({ headers: {}, socket: {} } as unknown as Request, res, username);
      return value;
    },
    forget: (username) => { delete known[username]; },
    cleanup: () => fs.rm(dataDir, { recursive: true, force: true }),
  };
}
