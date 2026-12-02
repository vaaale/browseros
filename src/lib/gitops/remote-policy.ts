import "server-only";
import { readNamespace } from "@/lib/config/store";
import { remoteNameRefusal, remoteUrlRefusal, type RemoteUrlPolicy } from "./remote-url";
import type { GitError } from "./git-ops";

// The server's side of the remote-URL allow-list (remote-url.ts): where the
// policy's two switches come from, and what git itself is told.
//
// - http:// is the user's opt-in, `allowHttpRemotes` in the "self-modification"
//   settings namespace (Settings → Repositories).
// - A local path is admitted ONLY when BOS_TEST_LOCAL_GIT_REMOTES=1, which the
//   unit suite sets (playwright.unit.config.ts) because its fixtures use local
//   bare repositories as remotes. Nothing in a deployment sets it.
//
// Defence in depth: every git BOS runs through git-ops carries
// GIT_ALLOW_PROTOCOL, which overrides any `protocol.*.allow` config — so even
// a remote that reached git config some other way can never run `ext::` or a
// remote helper. A remote already in git config (BOS's own `bos-default` is a
// local path) is used by name with CONFIGURED_REMOTE_PROTOCOLS; a URL a user or
// agent just named is run with only what its policy admits (`protocolsFor`).

export const LOCAL_REMOTES_TEST_ENV = "BOS_TEST_LOCAL_GIT_REMOTES";

/** Transports a remote already in git config may use. Never `ext`, `fd`,
 *  `git` or a remote helper. */
export const CONFIGURED_REMOTE_PROTOCOLS = "https:http:ssh:file";

export async function remoteUrlPolicy(): Promise<RemoteUrlPolicy> {
  const settings = await readNamespace("self-modification");
  return {
    allowHttp: settings.allowHttpRemotes === true,
    allowLocal: process.env[LOCAL_REMOTES_TEST_ENV] === "1",
  };
}

/** GIT_ALLOW_PROTOCOL for a git run against a URL `policy` admitted. */
export function protocolsFor(policy: RemoteUrlPolicy): string {
  return ["https", "ssh", ...(policy.allowHttp ? ["http"] : []), ...(policy.allowLocal ? ["file"] : [])].join(":");
}

/** Why this remote name and/or URL may not be used, or null. */
export async function remoteRefusal(remote: { name?: string; url?: string }): Promise<GitError | null> {
  if (remote.name !== undefined) {
    const why = remoteNameRefusal(remote.name);
    if (why) return { code: "INVALID_NAME", message: why };
  }
  if (remote.url !== undefined) {
    const why = remoteUrlRefusal(remote.url, await remoteUrlPolicy());
    if (why) return { code: "INVALID_URL", message: why, suggestion: "Use an https://, ssh:// or git@host:path URL." };
  }
  return null;
}

/** Throw the refusal (a GitError) for a URL entering BOS; answer the
 *  GIT_ALLOW_PROTOCOL its git run may use. */
export async function assertAllowedRemote(remote: { name?: string; url: string }): Promise<string> {
  const refusal = await remoteRefusal(remote);
  if (refusal) throw refusal;
  return protocolsFor(await remoteUrlPolicy());
}
