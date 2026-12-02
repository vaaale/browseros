import "server-only";
import { sameRemoteUrl } from "@/lib/gitops/remote-url";
import { remoteUrlsOf } from "@/lib/gitops/clone-repository";

// Which of the user's repositories a git URL names (071) — THE answer behind
// both "is this remote already here" checks (adding a marketplace, registering
// a repository) and GitLab triage's "which repository is this issue about".
// Three copies of this loop is how one of them stops checking a kind of
// repository the others check.
//
// A repository is matched by ANY of its remotes (a marketplace can have an
// `origin` and a mirror), normalised by `sameRemoteUrl`, so `git@host:a/b.git`
// and `https://host/a/b` are one repository. A repository git cannot read
// fails the lookup rather than answering "not here".

export type RemoteOwner =
  /** One of the user's own, writable marketplaces. */
  | { kind: "marketplace"; id: string }
  /** A marketplace subscribed to read-only. */
  | { kind: "registered-marketplace"; id: string }
  /** A spec store — `project` when it is a registered repository (053), not
   *  one of the stores BrowserOS owns. */
  | { kind: "store"; id: string; project: boolean };

export async function ownerOfRemote(url: string): Promise<RemoteOwner | undefined> {
  const { listWritableMarketplaces } = await import("@/lib/marketplace/writable");
  for (const m of await listWritableMarketplaces()) {
    if (m.isRepo && (await remoteUrlsOf(m.root)).some((u) => sameRemoteUrl(u, url))) return { kind: "marketplace", id: m.id };
  }
  const { listRegistered } = await import("@/lib/marketplace/client");
  for (const r of await listRegistered()) {
    if (sameRemoteUrl(r.url, url)) return { kind: "registered-marketplace", id: r.id };
  }
  const { listStores, isProjectStore } = await import("@/lib/specs/stores");
  for (const s of await listStores()) {
    // An item's store is its marketplace's repository, matched above.
    if (s.owner === "item") continue;
    if ((await remoteUrlsOf(s.repoRoot)).some((u) => sameRemoteUrl(u, url))) return { kind: "store", id: s.id, project: isProjectStore(s) };
  }
  return undefined;
}
