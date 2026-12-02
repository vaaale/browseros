import type { Config } from "../config";

export interface UserRecord {
  username: string;
  isAdmin: boolean;
}

/** Who exists, and whether they are an admin — the one question sessions and
 *  lifecycle ask of the user store, on every request and every start. */
export interface UserDirectory {
  getUser(username: string): Promise<UserRecord | null>;
}

/** Thrown by `bootstrapAdmin` when the user store exists by the time it would
 *  be created — setup is closed, and nothing was written. */
export class SetupClosedError extends Error {}

export interface AuthProvider extends UserDirectory {
  authenticate(username: string, password: string): Promise<UserRecord | null>;
  getUser(username: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  createUser(username: string, password: string, isAdmin: boolean): Promise<void>;
  deleteUser(username: string): Promise<void>;
  updatePassword(username: string, newPassword: string): Promise<void>;
  setAdmin(username: string, isAdmin: boolean): Promise<void>;
  /** True only while the user store genuinely does not exist — the one state
   *  in which first-run setup is open. Never because it has no admin left, and
   *  never because it could not be read (that throws). */
  needsBootstrap(): Promise<boolean>;
  /** Create the user store holding one admin. Refuses (throws) if the store
   *  exists by then — it never overwrites one. */
  bootstrapAdmin(username: string, password: string): Promise<void>;
}

export async function loadProvider(cfg: Config): Promise<AuthProvider> {
  if (cfg.authProvider === "simple") {
    const { SimpleProvider } = await import("./simple");
    return new SimpleProvider(cfg);
  }
  if (cfg.authProvider === "keycloak") {
    const { KeycloakProvider } = await import("./keycloak");
    return new KeycloakProvider(cfg);
  }
  throw new Error(`Unknown auth provider: ${cfg.authProvider}`);
}
