"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Folder, Move } from "lucide-react";
import type { VfsEntry } from "@/os/types";
import { fsClient } from "@/lib/os-client";
import { parentOf } from "./selection";

// The destination chooser behind the context menu's "Move…" (008, design §2.5:
// "a lightweight folder chooser reusing the existing breadcrumb/folder model",
// explicitly window.prompt-free). A prompt asked the user to TYPE an absolute
// VFS path — unverifiable, untypo-proof, and an OS-modal that blocks the page's
// main thread — so it is replaced by a popover that browses the same folders
// the Files app itself lists.
//
// It adds no server surface: navigation is `fsClient.list` (the one the list
// view already uses) filtered to directories. Chrome follows ContextMenu.tsx —
// a document.body portal, `position: fixed` + client coordinates (§2.1: the
// window's translate3d makes it the containing block for anything fixed inside
// it), and the same viewport clamp.

const MENU_MARGIN = 4;

/** Crumb segments for a VFS path, as `[label, path]` pairs starting at root. */
export function crumbsFor(vfsPath: string): { label: string; path: string }[] {
  const parts = vfsPath.split("/").filter(Boolean);
  const crumbs = [{ label: "root", path: "/" }];
  for (let i = 0; i < parts.length; i++) {
    crumbs.push({ label: parts[i], path: "/" + parts.slice(0, i + 1).join("/") });
  }
  return crumbs;
}

interface FolderPickerProps {
  x: number;
  y: number;
  /** The folder the chooser opens on (the operating instance's cwd, or "/"). */
  initialPath: string;
  /** How many items the confirm will move — drives the button's label. */
  count: number;
  /** False for a destination the move would reject (itself / a descendant of a
   *  dragged folder), so the confirm is greyed rather than firing a no-op. */
  isValidDest: (path: string) => boolean;
  onConfirm: (destFolder: string) => void;
  onCancel: () => void;
}

export function FolderPicker({ x, y, initialPath, count, isValidDest, onConfirm, onCancel }: FolderPickerProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x, y });
  const [path, setPath] = useState(initialPath || "/");
  const [folders, setFolders] = useState<VfsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest listing may paint: browsing up and back down fires several.
  const req = useRef(0);

  const load = useCallback(async (target: string) => {
    const mine = ++req.current;
    setLoading(true);
    setError(null);
    try {
      const entries = await fsClient.list(target);
      if (req.current !== mine) return;
      setFolders(entries.filter((e) => e.type === "dir"));
    } catch (e) {
      if (req.current !== mine) return;
      setFolders([]);
      setError((e as Error).message);
    } finally {
      if (req.current === mine) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Kicked off on a macrotask, the same shape as index.tsx's own listing
    // effect: `load` flips `loading` synchronously, and a setState in an effect
    // BODY is a cascading render (react-hooks/set-state-in-effect).
    const id = setTimeout(() => void load(path), 0);
    return () => clearTimeout(id);
  }, [path, load]);

  // Clamp into the viewport once the popover has a measured size (same contract
  // as ContextMenu; the listing lands after first paint so re-measure on it).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - width - MENU_MARGIN)),
      y: Math.max(MENU_MARGIN, Math.min(y, window.innerHeight - height - MENU_MARGIN)),
    });
  }, [x, y, folders.length]);

  // Escape closes; an outside click closes. Registered on `document` in the
  // capture-free bubble phase, and the popover stops its own clicks below.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onCancel);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onCancel);
    };
  }, [onCancel]);

  const crumbs = crumbsFor(path);
  const valid = isValidDest(path);

  return createPortal(
    <div
      ref={ref}
      style={{ position: "fixed", left: pos.x, top: pos.y, zIndex: 100002 }}
      className="flex w-[260px] flex-col rounded border border-white/15 bg-neutral-900 py-1 text-xs shadow-2xl"
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="files-folder-picker"
    >
      <div className="px-3 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/40">
        Move {count === 1 ? "1 item" : `${count} items`} to…
      </div>

      <div className="flex items-center gap-1 px-2 pb-1">
        <button
          type="button"
          title="Up"
          disabled={path === "/"}
          onClick={() => setPath(parentOf(path))}
          className="shrink-0 rounded p-1 text-white/70 hover:bg-white/10 disabled:opacity-30 disabled:hover:bg-transparent"
          data-testid="files-folder-picker-up"
        >
          <ArrowUp size={13} />
        </button>
        <div
          className="flex flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap text-white/60"
          data-testid="files-folder-picker-path"
          data-path={path}
        >
          {crumbs.map((c, i) => (
            <span key={c.path} className="flex items-center gap-1">
              {i > 0 && <span className="text-white/30">/</span>}
              <button
                type="button"
                onClick={() => setPath(c.path)}
                className="rounded px-1 hover:bg-white/10 hover:text-white"
                data-testid="files-folder-picker-crumb"
                data-path={c.path}
              >
                {c.label}
              </button>
            </span>
          ))}
        </div>
      </div>

      <div className="max-h-[200px] min-h-[64px] overflow-auto border-y border-white/10 py-1">
        {error ? (
          <div className="px-3 py-2 text-red-300">{error}</div>
        ) : folders.length === 0 ? (
          <div className="px-3 py-2 text-white/40">{loading ? "Loading…" : "No sub-folders here"}</div>
        ) : (
          folders.map((f) => (
            <button
              key={f.path}
              type="button"
              onClick={() => setPath(f.path)}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-white/80 hover:bg-white/10"
              data-testid="files-folder-picker-entry"
              data-name={f.name}
              title={f.path}
            >
              <Folder size={14} className="shrink-0 text-sky-300" />
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
            </button>
          ))
        )}
      </div>

      <div className="flex items-center gap-2 px-2 pt-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded px-2 py-1 text-white/60 hover:bg-white/10 hover:text-white"
          data-testid="files-folder-picker-cancel"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!valid}
          onClick={() => onConfirm(path)}
          className="ml-auto flex items-center gap-1.5 rounded bg-sky-400/20 px-2 py-1 font-semibold text-sky-200 hover:bg-sky-400/30 disabled:opacity-35 disabled:hover:bg-sky-400/20"
          title={valid ? `Move here: ${path}` : "Not a valid destination for this selection"}
          data-testid="files-folder-picker-confirm"
        >
          <Move size={13} /> Move here
        </button>
      </div>
    </div>,
    document.body,
  );
}
