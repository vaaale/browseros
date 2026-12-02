import fs from "fs";
import path from "path";
import { writeFileAtomicSync } from "./atomic-write";

export interface Config {
  port: number;
  jwtSecret: string;
  authProvider: "simple" | "keycloak";
  bosImage: string;
  volumeBase: string;
  maxConcurrentInstances: number;
  bosBaseRef: string;
  bosRepoPath: string;
  /** HOST-absolute equivalent of `volumeBase`, used to construct bind-mount
   *  sources for spawned user containers (Docker always resolves bind mounts
   *  against the host filesystem, never the bastion's own). `loadConfig()`
   *  sets a placeholder; `resolveVolumeBaseHost()` in docker.ts
   *  overwrites it at startup with the value self-discovered from the
   *  bastion's own container mounts (024 FR-020) — no env var for this. */
  bosVolumeBaseHost: string;
  /** Why the host path of /user-data could not be resolved — set instead of
   *  trusting the placeholder; every container creation fails naming it. */
  bosVolumeBaseHostError?: string;
  dataDir: string;
  bosNet: string;
  /** UID/GID the BOS process runs as inside user containers. Passed as
   *  BOS_UID / BOS_GID env vars; the entrypoint remaps the 'node' account and
   *  drops privileges before starting the app. Unset = image default uid/gid 5000. */
  containerUid?: number;
  containerGid?: number;
  // Keycloak OIDC
  keycloakIssuer: string;
  keycloakClientId: string;
  keycloakClientSecret: string;
  keycloakUsernameClaim: string;
  keycloakAdminRole: string;
  publicUrl: string;
}

/** The host path of /user-data, for a bind mount's source — or an error
 *  naming why it is unknown (resolveVolumeBaseHost in docker.ts). */
export function volumeBaseHost(cfg: Pick<Config, "bosVolumeBaseHost" | "bosVolumeBaseHostError">): string {
  if (cfg.bosVolumeBaseHostError) {
    throw new Error(`The host path of /user-data is unknown, so no user container can be created: ${cfg.bosVolumeBaseHostError}`);
  }
  return cfg.bosVolumeBaseHost;
}

/** The portal settings persisted in `<dataDir>/config.json`, read strictly.
 *  `{}` means only one thing: the file does not exist. Anything else that
 *  stops it being read — permissions, a disk error, JSON that does not parse,
 *  a value that is not an object — throws an error naming the file. Read as
 *  "no settings", a damaged file started the Bastion on env defaults and the
 *  next Save in the portal wrote one field over every other setting. */
export function readPersistedConfig(dataDir: string): Partial<Config> {
  const file = path.join(dataDir, "config.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read the Bastion settings ${file}: ${(err as Error).message}`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`The Bastion settings ${file} are not valid JSON: ${(err as Error).message}`, { cause: err });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`The Bastion settings ${file} are not a JSON object`);
  }
  return parsed as Partial<Config>;
}

export function loadConfig(): Config {
  const dataDir = process.env.BASTION_DATA_DIR ?? "/data";
  const persisted = readPersistedConfig(dataDir);

  const jwtSecret = process.env.JWT_SECRET ?? persisted.jwtSecret ?? "";
  if (!jwtSecret) {
    throw new Error("[bastion] JWT_SECRET env var is required but not set");
  }

  const rawProvider = process.env.AUTH_PROVIDER ?? persisted.authProvider ?? "simple";
  if (rawProvider !== "simple" && rawProvider !== "keycloak") {
    throw new Error(`[bastion] AUTH_PROVIDER must be 'simple' or 'keycloak', got '${rawProvider}'`);
  }

  return {
    port: parseInt(process.env.PORT ?? "3000", 10),
    jwtSecret,
    authProvider: rawProvider,
    bosImage: process.env.BOS_IMAGE ?? persisted.bosImage ?? "browseros:latest",
    // Fixed convention, not an env var: this is always the bastion's own
    // internal mount point for its per-user volumes (docker-compose.yml's
    // `volumes:` line always mounts them at /user-data). The operator-facing
    // knob for WHERE this lives on the host is the compose file's own
    // `${VOLUME_BASE:-./user-data}:/user-data` bind-mount source, resolved
    // relative to the compose file's directory — never this constant.
    volumeBase: "/user-data",
    maxConcurrentInstances: parseInt(process.env.MAX_CONCURRENT_INSTANCES ?? String(persisted.maxConcurrentInstances ?? 50), 10),
    bosBaseRef: process.env.BOS_BASE_REF ?? persisted.bosBaseRef ?? "main",
    bosRepoPath: process.env.BOS_REPO_PATH ?? persisted.bosRepoPath ?? "/bos-src",
    // Placeholder — overwritten at startup by self-discovery (docker.ts's
    // resolveVolumeBaseHost, called from index.ts). Used as-is only when not
    // running in a container at all (e.g. local dev), where "the host path"
    // and "this process's own filesystem" are the same thing, so a
    // cwd-relative resolution is correct. In a container, a discovery that
    // fails never falls back to it (bosVolumeBaseHostError).
    bosVolumeBaseHost: path.resolve("user-data"),
    dataDir,
    bosNet: process.env.BOS_NET ?? "bos-net",
    containerUid: process.env.CONTAINER_UID ? parseInt(process.env.CONTAINER_UID, 10) : undefined,
    containerGid: process.env.CONTAINER_GID ? parseInt(process.env.CONTAINER_GID, 10) : undefined,
    keycloakIssuer: process.env.KEYCLOAK_ISSUER ?? "",
    keycloakClientId: process.env.KEYCLOAK_CLIENT_ID ?? "",
    keycloakClientSecret: process.env.KEYCLOAK_CLIENT_SECRET ?? "",
    keycloakUsernameClaim: process.env.KEYCLOAK_USERNAME_CLAIM ?? "preferred_username",
    keycloakAdminRole: process.env.KEYCLOAK_ADMIN_ROLE ?? "bos-admin",
    publicUrl: process.env.PUBLIC_URL ?? "http://localhost:3000",
  };
}

/** Merge the allowed fields of `patch` into config.json: a read-merge-write
 *  of the file as it is now, temp-then-rename. A file that cannot be read is
 *  an error naming it, and is left as it is — never replaced. */
export function saveConfig(dataDir: string, patch: Partial<Config>): void {
  const file = path.join(dataDir, "config.json");
  const existing = readPersistedConfig(dataDir);
  const allowed: (keyof Config)[] = [
    "bosImage", "maxConcurrentInstances",
    "bosBaseRef", "bosRepoPath", "bosNet", "keycloakIssuer", "keycloakClientId",
    "keycloakUsernameClaim", "keycloakAdminRole", "publicUrl",
  ];
  for (const key of allowed) {
    if (key in patch) (existing as Record<string, unknown>)[key] = patch[key];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, JSON.stringify(existing, null, 2));
}
