import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { gitLock } from "@/lib/gitops/lock";
import { gitLogger } from "@/lib/gitops/logging";
import { type AuthType } from "@/lib/gitops/auth";
import {
  addRemote,
  removeRemote,
  listRemotes,
  listRemoteBranches,
  type GitError,
} from "@/lib/gitops/git-ops";
import {
  addRemoteConfig,
  removeRemoteConfig,
  getUniqueRemoteName,
  readRemoteConfigs,
} from "@/lib/gitops/remote-config";
import { setRemoteSshKey, setRemoteToken, deleteRemoteCredentials } from "@/lib/gitops/git-credential-helper";
import { assertAllowedRemote, remoteRefusal } from "@/lib/gitops/remote-policy";

function err(code: string, message: string, suggestion?: string): string {
  return JSON.stringify({ error: { code, message, suggestion } });
}

function detectProvider(url: string): "github" | "gitlab" | "generic" {
  if (/github\.com/i.test(url)) return "github";
  if (/gitlab\.com/i.test(url)) return "gitlab";
  return "generic";
}

export function gitRemotesTools(): Record<string, AssistantTool> {
  return {
    git_add_remote: serverTool(
      "git_add_remote",
      "Register a new git remote: adds it to the local git config, stores credentials in the encrypted secrets store, and persists metadata in the remote-config file. Accepts https://, ssh:// and git@host:path URLs (http:// only if the user allowed it in Settings → Repositories); refuses local paths, file://, git:// and ext::. If the requested name is already taken, auto-renames it (returns uniqueName).",
      schema(
        {
          repoPath: p.str("Absolute path to the local git repository"),
          name: p.str("Short name for the remote (e.g. 'origin', 'upstream')"),
          url: p.str("Remote URL (https://, ssh://, or git@host:path)"),
          provider: p.str("Provider hint: 'github', 'gitlab', or 'generic' (auto-detected if omitted)"),
          authType: p.str("Auth type: 'token', 'oauth', or 'ssh'"),
          token: p.str("Optional credential to store (PAT, OAuth token, or SSH key data)"),
        },
        ["repoPath", "name", "url", "authType"],
      ),
      async (input) => {
        const repoPath = String(input.repoPath ?? "").trim();
        const name = String(input.name ?? "").trim();
        const url = String(input.url ?? "").trim();
        const providerHint = String(input.provider ?? "").trim();
        const authType = String(input.authType ?? "").trim() as AuthType;
        const token = input.token != null ? String(input.token) : undefined;

        if (!repoPath || !name || !url || !authType) {
          return err("MISSING_PARAMS", "repoPath, name, url, and authType are required.");
        }

        // THE allow-list (integrations/001 FR-011, remote-url.ts).
        const refused = await remoteRefusal({ name, url });
        if (refused) return err(refused.code, refused.message, refused.suggestion);

        if (!["token", "oauth", "ssh"].includes(authType)) {
          return err("INVALID_AUTH_TYPE", `Invalid authType '${authType}'. Must be 'token', 'oauth', or 'ssh'.`);
        }

        const lock = gitLock();
        const provider = providerHint || detectProvider(url);

        return await lock.withLock(repoPath, "git_add_remote", async (release) => {
          try {
            const uniqueName = getUniqueRemoteName(name);

            await addRemote(repoPath, uniqueName, url);

            // Through the credential helper, the one writer its readers agree
            // with (repositories/002 FR-011). OAuth is provider-wide and stored
            // by the connect flow, never per remote — as in the Settings route.
            if (token) {
              if (authType === "ssh") await setRemoteSshKey(uniqueName, token);
              else if (authType === "token") await setRemoteToken(uniqueName, token);
            }

            addRemoteConfig({
              name: uniqueName,
              url,
              provider: provider as "github" | "gitlab" | "generic",
              authType,
              autoPush: false,
            });

            gitLogger().info({ op: "tool.git_add_remote", repoPath, remote: uniqueName, success: true });

            const result: Record<string, unknown> = {
              name: uniqueName,
              url,
              status: "ok",
              message: uniqueName !== name
                ? `Remote name '${name}' was already taken. Registered as '${uniqueName}' instead.`
                : `Remote '${uniqueName}' registered successfully.`,
            };
            if (uniqueName !== name) {
              result.uniqueName = uniqueName;
            }
            return JSON.stringify(result);
          } catch (e) {
            const gitErr = e as GitError;
            const code = gitErr.code ?? "GIT_ADD_REMOTE_FAILED";
            const message = gitErr.message ?? (e as Error).message;
            gitLogger().error({ op: "tool.git_add_remote", repoPath, remote: name, error: { code, message } });
            return err(code, message, gitErr.suggestion);
          } finally {
            await release();
          }
        });
      },
    ),

    git_remove_remote: serverTool(
      "git_remove_remote",
      "Remove a git remote from the local git config and the remote-config metadata store. Also deletes any stored credentials for that remote.",
      schema(
        {
          repoPath: p.str("Absolute path to the local git repository"),
          name: p.str("Name of the remote to remove"),
        },
        ["repoPath", "name"],
      ),
      async (input) => {
        const repoPath = String(input.repoPath ?? "").trim();
        const name = String(input.name ?? "").trim();

        if (!repoPath || !name) {
          return err("MISSING_PARAMS", "repoPath and name are required.");
        }

        const lock = gitLock();

        return await lock.withLock(repoPath, "git_remove_remote", async (release) => {
          try {
            await removeRemote(repoPath, name);
            removeRemoteConfig(name);

            // A credential left behind is reported, not swallowed (FR-005).
            await deleteRemoteCredentials(name);

            gitLogger().info({ op: "tool.git_remove_remote", repoPath, remote: name, success: true });
            return JSON.stringify({ status: "ok", message: `Remote '${name}' removed successfully.` });
          } catch (e) {
            const gitErr = e as GitError;
            const code = gitErr.code ?? "GIT_REMOVE_REMOTE_FAILED";
            const message = gitErr.message ?? (e as Error).message;
            gitLogger().error({ op: "tool.git_remove_remote", repoPath, remote: name, error: { code, message } });
            return err(code, message, gitErr.suggestion);
          } finally {
            await release();
          }
        });
      },
    ),

    git_list_remotes: serverTool(
      "git_list_remotes",
      "List all git remotes configured for a repository, augmented with metadata from the remote-config store (provider, autoPush, etc).",
      schema(
        {
          repoPath: p.str("Absolute path to the local git repository"),
        },
        ["repoPath"],
      ),
      async (input) => {
        const repoPath = String(input.repoPath ?? "").trim();

        if (!repoPath) {
          return err("MISSING_PARAMS", "repoPath is required.");
        }

        const lock = gitLock();

        return await lock.withLock(repoPath, "git_list_remotes", async (release) => {
          try {
            const gitRemotes = await listRemotes(repoPath);

            // Augment with remote-config metadata. No file is no metadata; a
            // damaged one is an error, not "no remotes configured".
            const configs = readRemoteConfigs();
            const configMap = new Map(configs.map((c) => [c.name, c]));

            const remotes = gitRemotes.map((r) => {
              const meta = configMap.get(r.name);
              return {
                name: r.name,
                url: r.url,
                provider: meta?.provider,
                autoPush: meta?.autoPush,
              };
            });

            gitLogger().info({ op: "tool.git_list_remotes", repoPath, success: true });
            return JSON.stringify({ remotes });
          } catch (e) {
            const gitErr = e as GitError;
            const code = gitErr.code ?? "GIT_LIST_REMOTES_FAILED";
            const message = gitErr.message ?? (e as Error).message;
            gitLogger().error({ op: "tool.git_list_remotes", repoPath, error: { code, message } });
            return err(code, message, gitErr.suggestion);
          } finally {
            await release();
          }
        });
      },
    ),

    git_list_branches: serverTool(
      "git_list_branches",
      "List all branches on a remote repository (via ls-remote). Requires the remote URL (https://, ssh:// or git@host:path — the same allow-list as git_add_remote) and authentication details. Does not need a local repo path.",
      schema(
        {
          url: p.str("Remote repository URL"),
          authType: p.str("Auth type: 'token', 'oauth', or 'ssh'"),
          token: p.str("Optional credential (PAT, OAuth token, or SSH key data)"),
        },
        ["url", "authType"],
      ),
      async (input) => {
        const url = String(input.url ?? "").trim();
        const authType = String(input.authType ?? "").trim() as AuthType;
        const token = input.token != null ? String(input.token) : undefined;

        if (!url || !authType) {
          return err("MISSING_PARAMS", "url and authType are required.");
        }

        if (!["token", "oauth", "ssh"].includes(authType)) {
          return err("INVALID_AUTH_TYPE", `Invalid authType '${authType}'. Must be 'token', 'oauth', or 'ssh'.`);
        }

        try {
          const auth: import("@/lib/gitops/auth").GitAuth | null = token
            ? authType === "ssh"
              ? { type: authType, sshKeyData: token }
              : authType === "oauth"
                ? { type: authType, accessToken: token }
                : { type: authType, pat: token }
            : null;

          // THE allow-list, before `ls-remote` runs anything; git then gets
          // only the transports this URL's policy admits.
          const allowProtocols = await assertAllowedRemote({ url });
          const branches = await listRemoteBranches(url, auth ?? undefined, { allowProtocols });

          gitLogger().info({ op: "tool.git_list_branches", remote: url, success: true });
          return JSON.stringify({ branches });
        } catch (e) {
          const gitErr = e as GitError;
          const code = gitErr.code ?? "GIT_LIST_BRANCHES_FAILED";
          const message = gitErr.message ?? (e as Error).message;
          gitLogger().error({ op: "tool.git_list_branches", remote: url, error: { code, message } });
          return err(code, message, gitErr.suggestion);
        }
      },
    ),
  };
}
