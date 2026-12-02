"use client";

import type { OSSettings, VfsEntry } from "@/os/types";
import type { EventAnswer, EventsListing, FileAnswer, KeyCandidates } from "@/os/associations";
import { sessionHeader } from "@/lib/logging/client/session";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// Must match FEATURE_CONVERSATION_HEADER in @/lib/specs/feature-context (a
// server-only module, so the client can't import the constant directly).
const CONVERSATION_HEADER = "x-bos-conversation";

async function jsonOrThrow<T>(res: Response): Promise<T> {
  const data = await res.json();
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}

function fsOps(extraHeaders: Record<string, string>) {
  const headers = { "Content-Type": "application/json", ...sessionHeader(), ...extraHeaders };
  return {
    list: (path: string) =>
      fetch(`/api/fs?op=list&path=${encodeURIComponent(path)}`, { headers: extraHeaders }).then((r) =>
        jsonOrThrow<{ entries: VfsEntry[] }>(r).then((d) => d.entries),
      ),
    read: (path: string) =>
      fetch(`/api/fs?op=read&path=${encodeURIComponent(path)}`, { headers: extraHeaders }).then((r) =>
        jsonOrThrow<{ content: string }>(r).then((d) => d.content),
      ),
    write: (path: string, content: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "write", path, content }) }).then((r) =>
        jsonOrThrow<{ ok: true }>(r),
      ),
    mkdir: (path: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "mkdir", path }) }).then((r) =>
        jsonOrThrow<{ ok: true }>(r),
      ),
    remove: (path: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "delete", path }) }).then((r) =>
        jsonOrThrow<{ ok: true }>(r),
      ),
    rename: (path: string, to: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "rename", path, to }) }).then((r) =>
        jsonOrThrow<{ ok: true }>(r),
      ),
    // `to` is the destination FOLDER; the server picks a collision-safe sibling
    // name and returns the resolved destination path (008).
    copy: (from: string, to: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "copy", from, to }) }).then((r) =>
        jsonOrThrow<{ ok: true; to: string }>(r),
      ),
    move: (from: string, to: string) =>
      fetch("/api/fs", { method: "POST", headers, body: JSON.stringify({ op: "move", from, to }) }).then((r) =>
        jsonOrThrow<{ ok: true; to: string }>(r),
      ),
  };
}

export const fsClient = {
  ...fsOps({}),
  /** A conversation-scoped client: carries the active conversation id so a
   *  write under a branch-coupled mount (/Specs, /Docs) resolves the
   *  conversation's active feature branch server-side. Use this from agent
   *  tool handlers (FrontendToolsV2) instead of the bare fsClient. */
  scoped: (conversationId: string) => ({
    ...fsClient,
    ...fsOps({ [CONVERSATION_HEADER]: conversationId }),
  }),
  // `conversationId` is optional and travels as a query param, not a header —
  // both routes are loaded via plain browser navigation (iframe src / anchor
  // download), which cannot set custom headers the way scoped() above does
  // for its fetch()-based ops. Without it, a path under a branch-coupled
  // mount (/Specs, /Docs) that only exists on an active feature branch
  // silently 404s even though it's genuinely reachable through file_read.
  rawUrl: (path: string, conversationId?: string) =>
    `/api/fs/raw?path=${encodeURIComponent(path)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`,
  downloadUrl: (path: string, conversationId?: string) =>
    `/api/fs/download?path=${encodeURIComponent(path)}${conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ""}`,
  /** Trigger a browser download of a file or a zipped folder without navigating away. */
  downloadEntry: (path: string) => {
    const a = document.createElement("a");
    a.href = fsClient.downloadUrl(path);
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  },
  /** Upload one or more OS files into a VFS directory, reporting byte progress via XHR (fetch has no upload progress event). */
  upload: (dirPath: string, files: File[] | FileList, onProgress?: (loaded: number, total: number) => void) =>
    new Promise<{ ok: true; uploaded: string[] }>((resolve, reject) => {
      const body = new FormData();
      body.append("path", dirPath);
      Array.from(files).forEach((f) => body.append("files", f));
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/fs/upload");
      for (const [k, v] of Object.entries(sessionHeader())) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => {
        if (onProgress && e.lengthComputable) onProgress(e.loaded, e.total);
      };
      xhr.onload = () => {
        const data = parseJsonOrUndefined(xhr.responseText) as { ok?: true; uploaded?: string[]; error?: string } | undefined;
        if (data === undefined) {
          // Not JSON — a proxy or crash page. Say so, with what came back.
          reject(new Error(`Upload failed (HTTP ${xhr.status}): ${xhr.responseText.slice(0, 200) || "empty response"}`));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
          resolve({ ok: true, uploaded: data.uploaded ?? [] });
        } else {
          reject(new Error(data.error ?? `Upload failed (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error("Upload failed"));
      xhr.send(body);
    }),
};

/** 036-file-type-handlers: the client's view of the handler registry. `list` is
 *  what the Files app calls on double-click and on opening a context menu;
 *  `setSelected` records an "always open with" pick. */
/** What Open uses and what Open with lists for a file (086, GET
 *  /api/associations/file) — one answer, both paths. */
export const associationsClient = {
  file: (path: string) => fetch(`/api/associations/file?path=${encodeURIComponent(path)}`, { headers: { ...sessionHeader() } }).then((r) => jsonOrThrow<FileAnswer>(r)),
  /** What Open uses and Open with lists for an event (086) — one answer, both paths. */
  event: (id: string) => fetch(`/api/associations/event?id=${encodeURIComponent(id)}`, { headers: { ...sessionHeader() } }).then((r) => jsonOrThrow<EventAnswer>(r)),
  /** Every event type BOS knows, with the apps that can handle it and its associations. */
  events: () => fetch("/api/associations/events", { headers: { ...sessionHeader() } }).then((r) => jsonOrThrow<EventsListing>(r)),
  /** What a key is, and the apps that may be chosen for it (Settings → Associations). */
  candidates: (key: string) => fetch(`/api/associations/candidates?key=${encodeURIComponent(key)}`, { headers: { ...sessionHeader() } }).then((r) => jsonOrThrow<KeyCandidates>(r)),
};

/** What the server's MIME resolver says file names are (GET /api/mime) — `web_view`
 *  classifies a target by it instead of keeping an extension list. */
export const mimeClient = {
  forNames: (names: string[]): Promise<(string | null)[]> =>
    fetch(`/api/mime?${names.map((n) => `name=${encodeURIComponent(n)}`).join("&")}`)
      .then((r) => jsonOrThrow<{ mimes: (string | null)[] }>(r))
      .then((body) => body.mimes),
};

export const settingsClient = {
  patch: (patch: Partial<OSSettings>) =>
    fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...sessionHeader() },
      body: JSON.stringify(patch),
    }).then((r) => jsonOrThrow<{ settings: OSSettings }>(r).then((d) => d.settings)),
};
