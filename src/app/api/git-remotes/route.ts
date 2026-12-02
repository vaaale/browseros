import { NextRequest, NextResponse } from "next/server";
import { readRemoteConfigs, addRemoteConfig, updateRemoteConfig, removeRemoteConfig, getUniqueRemoteName, belongsToFilesystem } from "@/lib/gitops/remote-config";
import {
  addRemote,
  removeRemote,
  listRemotes,
  testConnection,
  setRemoteUrl,
  renameRemote,
  type GitError,
} from "@/lib/gitops/git-ops";
import { resolveAuth, authTypeFor, type AuthType } from "@/lib/gitops/auth";
import {
  setRemoteToken,
  setRemoteSshKey,
  deleteRemoteCredentials,
  renameRemoteCredentials,
} from "@/lib/gitops/git-credential-helper";
import { gitLock } from "@/lib/gitops/lock";
import { gitLogger } from "@/lib/gitops/logging";
import { getGitFsInstance, getSourceRepoRoot, SOURCE_FS_ID, type GitFsInstance } from "@/lib/gitops/filesystems";
import { pullRemote, pushRemote, adoptRemoteContent, type RemoteSyncOutcome } from "@/lib/gitops/remote-sync";
import { withGitTranscript, type GitInvocation } from "@/lib/gitops/transcript";
import { remoteRefusal } from "@/lib/gitops/remote-policy";

export const dynamic = "force-dynamic";




/** Run one Pull/Push and answer with its outcome AND the git commands it
 *  actually ran (`transcript`), whichever way it ended — the Repositories
 *  dialog shows the user git's own output, not BOS's summary of it. */
async function syncResponse(run: () => Promise<RemoteSyncOutcome>): Promise<NextResponse> {
  const transcript: GitInvocation[] = [];
  let outcome: RemoteSyncOutcome;
  try {
    outcome = await withGitTranscript(transcript, run);
  } catch (e) {
    const message = (e as Error).message || String(e);
    gitLogger().error({ op: "api.git_remotes.sync", error: { code: "GIT_REMOTES_FAILED", message } });
    outcome = { status: 500, body: { error: { code: "GIT_REMOTES_FAILED", message } } };
  }
  return NextResponse.json({ ...outcome.body, transcript }, { status: outcome.status });
}

function err(code: string, message: string, suggestion?: string) {
  return NextResponse.json({ error: { code, message, suggestion } }, { status: 400 });
}

// Resolve the git repository a request targets. `filesystem` names a GitFS
// instance (see filesystems.ts); when absent we operate on the BrowserOS source
// repo, preserving the pre-filesystem behaviour used by the assistant tools.
// Both paths resolve through getSourceRepoRoot() (not a bare process.cwd()) so
// branch/remote operations always target the repo's main working tree, never
// a detached preview/base worktree the currently-serving process happens to
// be running from under the Supervisor.
//
// A `filesystem` that names no instance is NOT the source repo. Falling back to
// it ran a request for a store that no longer exists (renamed, removed, a stale
// UI) against BrowserOS's own checkout — `add` wrote a git remote into /app.
// It answers `null`, and the caller refuses by name.
async function resolveRepoPath(filesystem?: string | null): Promise<{ repoPath: string; instance?: GitFsInstance } | null> {
  if (!filesystem) return { repoPath: await getSourceRepoRoot() };
  const instance = await getGitFsInstance(filesystem);
  return instance ? { repoPath: instance.root, instance } : null;
}

function unknownFilesystem(filesystem: string) {
  return NextResponse.json(
    { error: { code: "FILESYSTEM_NOT_FOUND", message: `No repository '${filesystem}' is known to BrowserOS — it may have been renamed or removed. Reload the page.` } },
    { status: 404 },
  );
}


export async function GET(req: NextRequest) {
  try {
    const filesystem = new URL(req.url).searchParams.get("filesystem");
    const resolved = await resolveRepoPath(filesystem);
    if (!resolved) return unknownFilesystem(filesystem!);
    const { repoPath } = resolved;

    const allConfigs = readRemoteConfigs();
    const configs = filesystem
      ? allConfigs.filter((c) => belongsToFilesystem(c.filesystem, filesystem))
      : allConfigs;

    // A failure here is NOT "git has no remotes": reporting every remote as
    // "not in git config" for a repository git could not read is the plausible
    // wrong answer. It reaches the caller as the error it is.
    const gitRemotes = await listRemotes(repoPath);
    const gitNames = new Set(gitRemotes.map((r) => r.name));

    const remotes = configs.map((config) => {
      const inGit = gitNames.has(config.name);
      return {
        name: config.name,
        url: config.url,
        provider: config.provider,
        autoPush: config.autoPush,
        defaultBranch: config.defaultBranch,
        lastFetched: config.lastFetched,
        lastPushed: config.lastPushed,
        filesystem: config.filesystem ?? SOURCE_FS_ID,
        inGitConfig: inGit,
        status: config.lastStatus ?? (inGit ? "connected" : "disconnected"),
        lastError: config.lastError,
      };
    });

    // Remotes present in the git repo but not tracked in the config store.
    for (const gitRemote of gitRemotes) {
      if (!configs.find((c) => c.name === gitRemote.name)) {
        remotes.push({
          name: gitRemote.name,
          url: gitRemote.url,
          provider: "generic" as const,
          autoPush: false,
          filesystem: filesystem ?? SOURCE_FS_ID,
          inGitConfig: true,
          status: "connected",
          defaultBranch: undefined,
          lastFetched: undefined,
          lastPushed: undefined,
          lastError: undefined,
        });
      }
    }

    return NextResponse.json({ remotes });
  } catch (e) {
    const message = (e as GitError).message || String(e);
    gitLogger().error({ op: "api.git_list_remotes", error: { code: "GIT_LIST_REMOTES_FAILED", message } });
    return NextResponse.json({ error: { code: "GIT_LIST_REMOTES_FAILED", message } }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = String(body.action ?? "");
    const filesystem: string | undefined = body.filesystem ? String(body.filesystem) : undefined;
    const resolved = await resolveRepoPath(filesystem);
    if (!resolved) return unknownFilesystem(filesystem!);
    const { repoPath, instance } = resolved;
    // Normalised filesystem id used to scope config lookups/mutations. Remote
    // names collide across filesystems (each may have an "origin"), so every
    // config match below is scoped to this instance to avoid mutating or reading
    // a same-named remote that belongs to a different GitFS.
    const fsId = filesystem ?? SOURCE_FS_ID;
    const target = { repoPath, fsId, instance };

    switch (action) {
      case "add": {
        const { name, url, provider, authType, token, autoPush } = body;
        if (!name || !url || !authType) {
          return err("MISSING_PARAMS", "name, url, and authType are required.");
        }
        // THE allow-list (integrations/001 FR-011, remote-url.ts) — https, ssh,
        // and http only with the user's opt-in — before the lock or git.
        const refused = await remoteRefusal({ name: String(name), url: String(url) });
        if (refused) return err(refused.code, refused.message, refused.suggestion);
        if (!["token", "oauth", "ssh"].includes(authType)) {
          return err("INVALID_AUTH_TYPE", `Invalid authType '${authType}'. Must be 'token', 'oauth', or 'ssh'.`);
        }

        const lock = gitLock();
        return await lock.withLock(repoPath, "api.git_add_remote", async (release) => {
          try {
            const uniqueName = getUniqueRemoteName(name, filesystem ?? SOURCE_FS_ID);
            await addRemote(repoPath, uniqueName, url);

            // OAuth credentials are provider-wide and stored by the OAuth
            // callback, not here. Only per-remote token/ssh secrets (when the
            // caller supplied one) are persisted at add time.
            if (token) {
              if (authType === "ssh") await setRemoteSshKey(uniqueName, token);
              else if (authType === "token") await setRemoteToken(uniqueName, token);
            }

            const detectedProvider = provider || detectProvider(url);
            addRemoteConfig({
              name: uniqueName,
              url,
              provider: detectedProvider as "github" | "gitlab" | "generic",
              authType: authType as AuthType,
              autoPush: autoPush === true,
              defaultBranch: body.defaultBranch ? String(body.defaultBranch) : undefined,
              filesystem: filesystem ?? SOURCE_FS_ID,
            });

            gitLogger().info({ op: "api.git_add_remote", remote: uniqueName, success: true });
            return NextResponse.json({
              ok: true,
              name: uniqueName,
              url,
              provider: detectedProvider,
              message: uniqueName !== name
                ? `Remote '${name}' was already taken. Registered as '${uniqueName}' instead.`
                : `Remote '${uniqueName}' registered.`,
            });
          } catch (e) {
            gitLogger().error({ op: "api.git_add_remote", remote: name, error: { code: "GIT_ADD_REMOTE_FAILED", message: (e as Error).message } });
            return err("GIT_ADD_REMOTE_FAILED", (e as Error).message);
          } finally {
            await release();
          }
        });
      }

      case "remove": {
        const { name } = body;
        if (!name) return err("MISSING_PARAMS", "name is required.");
        if (name === "bos-default") {
          return err("PROTECTED_REMOTE", "'bos-default' is the factory-reset anchor and cannot be removed.");
        }

        const lock = gitLock();
        return await lock.withLock(repoPath, "api.git_remove_remote", async (release) => {
          try {
            try {
              await removeRemote(repoPath, name);
            } catch (e) {
              // The ONE expected absence: BrowserOS still lists a remote git no
              // longer has (the checkout was re-cloned). Anything else — a
              // locked or unwritable config — means the remote is still there,
              // and dropping it from BrowserOS's list would say otherwise.
              if (!/No such remote/i.test((e as GitError).message ?? "")) throw e;
            }
            removeRemoteConfig(name, fsId);

            // Provider-wide OAuth tokens are shared, so removing one remote must
            // not drop them; only per-remote token/ssh secrets are cleared.
            await deleteRemoteCredentials(name);

            gitLogger().info({ op: "api.git_remove_remote", remote: name, success: true });
            return NextResponse.json({ ok: true, message: `Remote '${name}' removed.` });
          } catch (e) {
            gitLogger().error({ op: "api.git_remove_remote", remote: name, error: { code: "GIT_REMOVE_REMOTE_FAILED", message: (e as Error).message } });
            return err("GIT_REMOVE_REMOTE_FAILED", (e as Error).message);
          } finally {
            await release();
          }
        });
      }

      case "update": {
        const { name, patch } = body;
        if (!name || !patch || typeof patch !== "object") {
          return err("MISSING_PARAMS", "name and patch are required.");
        }
        if (name === "bos-default") {
          return err("PROTECTED_REMOTE", "'bos-default' is the factory-reset anchor and cannot be modified.");
        }

        const configs = readRemoteConfigs();
        const existing = configs.find((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === name);
        if (!existing) return err("REMOTE_NOT_FOUND", `Remote '${name}' not found.`);

        const newName = typeof patch.name === "string" && patch.name.trim() ? patch.name.trim() : name;
        const newUrl = typeof patch.url === "string" && patch.url.trim() ? patch.url.trim() : existing.url;

        const refused = await remoteRefusal({
          name: newName === name ? undefined : newName,
          url: newUrl === existing.url ? undefined : newUrl,
        });
        if (refused) return err(refused.code, refused.message, refused.suggestion);
        if (newName !== name && configs.some((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === newName)) {
          return err("NAME_TAKEN", `A remote named '${newName}' already exists.`);
        }

        const lock = gitLock();
        return await lock.withLock(repoPath, "api.git_update_remote", async (release) => {
          try {
            const inGit = (await listRemotes(repoPath)).some((r) => r.name === name);

            if (!inGit) {
              // Metadata exists but the actual git remote is missing — this
              // happens when src/ was wiped or re-cloned (Reset to default,
              // full re-provision) after the remote was registered, since
              // git-remotes.json lives in data/ and survives such resets while
              // .git/config does not. Self-heal by (re-)creating it under the
              // final name/URL instead of silently updating metadata only.
              await addRemote(repoPath, newName, newUrl);
            } else {
              if (newUrl !== existing.url) {
                await setRemoteUrl(repoPath, name, newUrl);
              }
              if (newName !== name) {
                await renameRemote(repoPath, name, newName);
              }
            }
            if (newName !== name) {
              // Migrate per-remote token/ssh secrets to the new name. OAuth
              // tokens are provider-scoped and need no migration.
              await renameRemoteCredentials(name, newName);
            }

            const finalPatch: Record<string, unknown> = {
              name: newName,
              url: newUrl,
            };
            if (patch.provider) finalPatch.provider = patch.provider;
            if (patch.defaultBranch !== undefined) finalPatch.defaultBranch = patch.defaultBranch || undefined;
            if (patch.autoPush !== undefined) finalPatch.autoPush = patch.autoPush === true;

            const updated = updateRemoteConfig(name, finalPatch, fsId);
            gitLogger().info({ op: "api.git_update_remote", remote: newName, success: true });
            return NextResponse.json({ ok: true, remote: updated, message: `Remote '${newName}' updated.` });
          } catch (e) {
            gitLogger().error({ op: "api.git_update_remote", remote: name, error: { code: "GIT_UPDATE_REMOTE_FAILED", message: (e as Error).message } });
            return err("GIT_UPDATE_REMOTE_FAILED", (e as Error).message);
          } finally {
            await release();
          }
        });
      }

      case "push":
        return syncResponse(() => pushRemote(target, { name: body.name, branch: body.branch, force: body.force === true,
          forceLease: typeof body.forceLease === "string" ? body.forceLease : undefined }));

      // "fetch" is the Pull action (UI label "Pull"): fetches, then reconciles
      // automatically when safe — fast-forwards on a clean ancestor relationship,
      // reports ahead/behind when diverged, and flags `unrelatedHistory` when the
      // remote has no common ancestor with local (e.g. a pre-existing repo with
      // its own specs). The caller (UI) offers "Adopt remote" for that case —
      // see the "adopt" action below. Detection + adopt: 001-external-repo-integration.
      // "fetch" is the Pull action (UI label "Pull").
      case "fetch": {
        const choice = body.decision;
        if (choice !== undefined && (!choice || !["theirs", "agent"].includes(choice.choice) ||
          typeof choice.ours !== "string" || typeof choice.theirs !== "string" || typeof choice.localBranch !== "string")) {
          return err("INVALID_CONFLICT_CHOICE", "Choose a resolution for the commits and local branch shown by Pull.");
        }
        return syncResponse(() => pullRemote(target, body.name, choice));
      }

      // "Adopt remote content", offered when a Pull found `unrelatedHistory`.
      case "adopt":
        return syncResponse(() => adoptRemoteContent(target, { name: body.name, branch: typeof body.branch === "string" ? body.branch : undefined }));

      case "test": {
        const { name } = body;
        if (!name) return err("MISSING_PARAMS", "name is required.");

        const configs = readRemoteConfigs();
        const config = configs.find((c) => belongsToFilesystem(c.filesystem, fsId) && c.name === name);
        if (!config) return err("REMOTE_NOT_FOUND", `Remote '${name}' not found.`);

        const auth = await resolveAuth(name, authTypeFor(config), config.provider);
        const result = await testConnection(config.url, auth ?? undefined);

        updateRemoteConfig(name, {
          lastStatus: result.ok ? "connected" : "error",
          lastError: result.ok ? undefined : result.error,
        }, fsId);

        return NextResponse.json({
          ok: result.ok,
          branches: result.branches,
          error: result.error,
        });
      }

      default:
        return err("UNKNOWN_ACTION", `Unknown action '${action}'.`);
    }
  } catch (e) {
    const message = (e as Error).message || String(e);
    gitLogger().error({ op: "api.git_remotes", error: { code: "GIT_REMOTES_FAILED", message } });
    return NextResponse.json({ error: { code: "GIT_REMOTES_FAILED", message } }, { status: 500 });
  }
}

// The credential a remote uses. Persisted on the config since 018; legacy
// remotes without it fall back to the provider default (github/gitlab connect
// via provider-wide OAuth, everything else via a per-remote token).
function detectProvider(url: string): "github" | "gitlab" | "generic" {
  if (/github\.com/i.test(url)) return "github";
  if (/gitlab\.com/i.test(url)) return "gitlab";
  return "generic";
}
