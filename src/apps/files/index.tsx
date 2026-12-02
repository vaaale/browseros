"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, RefreshCw, FolderPlus, FilePlus, UploadCloud, X, Save, ImagePlus } from "lucide-react";
import type { VfsEntry } from "@/os/types";
import { fsClient, associationsClient } from "@/lib/os-client";
import type { CapableApp, FileAnswer } from "@/os/associations";
import { launchFileIn, makeOpener } from "@/lib/open-client";
import { useOSStore, useOSStoreApi } from "@/store/os-provider";
import type { AppProps } from "@/components/apps/types";
import {
  emptySelection,
  plainClick,
  shiftRange,
  toggle,
  selectAll,
  marqueeSelect,
  prune,
  parentOf,
  baseName,
  type Selection,
  type Rect,
} from "./selection";
import {
  VFS_DND_MIME,
  encodeDragPayload,
  decodeDragPayload,
  isVfsDrag,
  resolveDest,
  buildDragImage,
} from "./dnd";
import { emitVfsChanged, useVfsChanged } from "./vfs-sync";
import { FileList, type FreshReason } from "./FileList";
import { ContextMenu } from "./ContextMenu";
import { FolderPicker } from "./FolderPicker";

/** An image, by the type its name gives it (086) — the list route sends it. */
const isImage = (e: VfsEntry): boolean => e.mime?.startsWith("image/") === true;

export default function FileBrowser({ windowId, params }: AppProps) {
  const startPath = typeof params?.path === "string" ? (params.path as string) : "/";
  const [cwd, setCwd] = useState(startPath);
  const [entries, setEntries] = useState<VfsEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<VfsEntry | null>(null);
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [upload, setUpload] = useState<{ loaded: number; total: number } | null>(null);

  // Multi-selection state (008). `selection` is the anchor + Set model; `fresh`
  // marks rows just created by a copy/move with a reason (NEW vs MOVED, N-3).
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [fresh, setFresh] = useState<Record<string, FreshReason>>({});

  // Context menu now anchors to the selection, not a single entry.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // What Open uses and what Open with lists for the single file the menu is
  // open on (086). Fetched when the menu opens; null renders the menu without the
  // "Open with" group.
  const [answer, setAnswer] = useState<FileAnswer | null>(null);
  // The "Move…" destination chooser. Holds the paths captured when it opened,
  // so a background refresh (another instance moving something) cannot change
  // what "Move here" acts on between opening and confirming.
  const [movePicker, setMovePicker] = useState<{ x: number; y: number; paths: string[] } | null>(null);

  // Drag-over state split by origin (D4): external OS-file drags (upload) vs
  // in-app VFS drags (move/copy) are mutually exclusive by MIME.
  const [uploadOver, setUploadOver] = useState(false);
  const [vfsOver, setVfsOver] = useState(false);
  const [dropRow, setDropRow] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: "ok" | "noop" } | null>(null);

  const uploadDepth = useRef(0);
  const vfsDepth = useRef(0);
  const cwdAtDragEnterRef = useRef<string | null>(null);
  const handlerReq = useRef(0);
  const freshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setTitle = useOSStore((s) => s.setTitle);
  const applySettings = useOSStore((s) => s.applySettings);
  const launch = useOSStore((s) => s.launch);
  // What opens a file or event in an app: the app's running window when it takes opens
  // there (`opensInRunningWindow`, 086), else a launch.
  const storeApi = useOSStoreApi();
  const opener = useMemo(() => makeOpener(() => storeApi.getState()), [storeApi]);

  const refresh = useCallback(async (path: string) => {
    setLoading(true);
    setError(null);
    try {
      const list = await fsClient.list(path);
      setEntries(list);
      // Prune on every refresh so a vanished path (moved/removed by any
      // instance) can never linger as a dead selection (FR-011).
      setSelection((sel) => prune(sel, new Set(list.map((e) => e.path))));
    } catch (e) {
      setError((e as Error).message);
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => {
      void refresh(cwd);
      setTitle(windowId, `Files — ${cwd}`);
    }, 0);
    return () => clearTimeout(id);
  }, [cwd, refresh, setTitle, windowId]);

  // Selection is scoped to the current folder: navigating clears it (FR-011).
  // Reset during render — React's "adjust state when a value changes" pattern —
  // rather than in an effect, which would set state synchronously in an effect
  // and trip the cascading-render lint rule.
  const [prevCwd, setPrevCwd] = useState(cwd);
  if (prevCwd !== cwd) {
    setPrevCwd(cwd);
    setSelection(emptySelection());
    setFresh({});
  }

  // The single same-document refresh trigger for every Files instance (PD-4 /
  // N-4): a VFS change made by ANY instance re-fetches THIS instance's folder.
  // The operating instance relies on this too (it does not self-refresh
  // separately, avoiding a double fetch).
  useVfsChanged(() => {
    void refresh(cwd);
  });

  // Close the right-click menu on any outside click, a fresh right-click, scroll, or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("click", close);
    document.addEventListener("contextmenu", close);
    document.addEventListener("scroll", close, true);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("contextmenu", close);
      document.removeEventListener("scroll", close, true);
      document.removeEventListener("keydown", onEsc);
    };
  }, [menu]);

  useEffect(() => {
    return () => {
      if (freshTimer.current) clearTimeout(freshTimer.current);
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  const singleEntry =
    selection.paths.size === 1 ? (entries.find((e) => selection.paths.has(e.path)) ?? null) : null;

  const markFresh = (tos: string[], reason: FreshReason) => {
    setFresh((f) => {
      const m = { ...f };
      for (const t of tos) m[t] = reason;
      return m;
    });
    if (freshTimer.current) clearTimeout(freshTimer.current);
    freshTimer.current = setTimeout(() => setFresh({}), 4000);
  };

  const showToast = (text: string, kind: "ok" | "noop") => {
    setToast({ text, kind });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  };

  const openMenuAt = (x: number, y: number, targetFile: VfsEntry | null) => {
    setMenu({ x, y });
    // Cleared first so a slow lookup can never show the previous file's apps.
    // Directories have none by definition.
    setAnswer(null);
    if (targetFile && targetFile.type === "file") {
      const req = ++handlerReq.current;
      void associationsClient
        .file(targetFile.path)
        .then((a) => {
          if (handlerReq.current === req) setAnswer(a);
        })
        .catch((err: unknown) => {
          // The menu still opens, without the "Open with" group — and says why it is missing.
          if (handlerReq.current === req) setError(`Could not look up the apps that can open this file: ${(err as Error).message}`);
        });
    }
  };

  const onRowClick = (e: React.MouseEvent, entry: VfsEntry) => {
    const order = entries.map((x) => x.path);
    setSelection((sel) => {
      if (e.shiftKey) return shiftRange(sel, order, entry.path);
      if (e.ctrlKey || e.metaKey) return toggle(sel, entry.path);
      return plainClick(sel, entry.path);
    });
  };

  const onRowContextMenu = (e: React.MouseEvent, entry: VfsEntry) => {
    e.preventDefault();
    e.stopPropagation();
    const wasSelected = selection.paths.has(entry.path);
    if (!wasSelected) setSelection(plainClick(emptySelection(), entry.path)); // promote
    const targetFile = wasSelected ? (selection.paths.size === 1 ? entry : null) : entry;
    openMenuAt(e.clientX, e.clientY, targetFile);
  };

  const onListContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (selection.paths.size === 0) {
      setMenu(null);
      return;
    }
    const targetFile =
      selection.paths.size === 1 ? (entries.find((en) => selection.paths.has(en.path)) ?? null) : null;
    openMenuAt(e.clientX, e.clientY, targetFile);
  };

  // ---- batch actions (US2): every op applies to the whole selection ---------

  const doOpen = (entry: VfsEntry) => {
    setMenu(null);
    void openEntry(entry);
  };

  const doRename = (entry: VfsEntry) => {
    setMenu(null);
    void renameEntry(entry);
  };

  const doCopy = async () => {
    const paths = Array.from(selection.paths);
    if (paths.length === 0) return;
    setMenu(null);
    try {
      const results = await Promise.all(paths.map((p) => fsClient.copy(p, cwd)));
      markFresh(results.map((r) => r.to), "created");
      emitVfsChanged({ affected: new Set(results.map((r) => r.to)), destCwd: cwd });
      showToast(`Copied ${paths.length} ${paths.length === 1 ? "item" : "items"}`, "ok");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** Would a move of `paths` into `dest` be accepted? The SAME predicate the
   *  drop path uses, so the chooser greys exactly the destinations a drag would
   *  refuse (the item itself, or a descendant of a dragged folder). */
  const canMoveTo = (paths: string[], dest: string): boolean =>
    resolveDest(
      {
        row: { name: baseName(dest), path: dest, type: "dir", size: 0, modified: 0 } as VfsEntry,
        cwd,
        cwdAtDragEnter: null,
      },
      { paths, sourceCwd: cwd },
    ) !== null;

  // "Move…" opens the breadcrumb folder chooser (design §2.5 — a destination
  // picker "reusing the existing breadcrumb/folder model", explicitly
  // window.prompt-free). It starts at this instance's own folder, which is
  // where the items being moved actually live.
  const doMove = () => {
    const paths = Array.from(selection.paths);
    if (paths.length === 0) return;
    const at = menu ?? { x: 80, y: 80 };
    setMenu(null);
    setMovePicker({ x: at.x, y: at.y, paths });
  };

  const closeMovePicker = useCallback(() => setMovePicker(null), []);

  const runMove = async (paths: string[], dest: string) => {
    setMovePicker(null);
    const resolved = resolveDest(
      {
        row: { name: baseName(dest), path: dest, type: "dir", size: 0, modified: 0 } as VfsEntry,
        cwd,
        cwdAtDragEnter: null,
      },
      { paths, sourceCwd: cwd },
    );
    if (!resolved) {
      showToast("No valid move target", "noop");
      return;
    }
    try {
      const results = await Promise.all(resolved.paths.map((p) => fsClient.move(p, resolved.dest)));
      markFresh(results.map((r) => r.to), "moved");
      emitVfsChanged({ affected: new Set(results.map((r) => r.to)), destCwd: resolved.dest });
      showToast(`Moved ${resolved.paths.length} ${resolved.paths.length === 1 ? "item" : "items"}`, "ok");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const doDownload = () => {
    const paths = Array.from(selection.paths);
    if (paths.length === 0) return;
    setMenu(null);
    for (const p of paths) fsClient.downloadEntry(p);
    showToast(`Downloading ${paths.length} ${paths.length === 1 ? "item" : "items"}`, "ok");
  };

  const doDelete = async () => {
    const paths = Array.from(selection.paths);
    if (paths.length === 0) return;
    const label = paths.length === 1 ? baseName(paths[0]) : `${paths.length} items`;
    if (!window.confirm(`Delete ${label}?`)) return;
    setMenu(null);
    try {
      await Promise.all(paths.map((p) => fsClient.remove(p)));
      setSelection(emptySelection());
      emitVfsChanged({ affected: new Set(paths), destCwd: cwd });
      showToast(`Deleted ${paths.length} ${paths.length === 1 ? "item" : "items"}`, "ok");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // ---- drag-and-drop (US3) --------------------------------------------------

  const onRowDragStart = (e: React.DragEvent, entry: VfsEntry) => {
    const inSelection = selection.paths.size > 0 && selection.paths.has(entry.path);
    const paths = inSelection ? Array.from(selection.paths) : [entry.path];
    e.dataTransfer.setData(VFS_DND_MIME, encodeDragPayload({ paths, sourceCwd: cwd }));
    e.dataTransfer.setData("text/plain", paths.join("\n"));
    e.dataTransfer.effectAllowed = "copyMove";
    // The whole selection (a count badge, FR-009) is the drag ghost, not just
    // the first row. The element stays in the real DOM until the next tick
    // (N-2) so the browser paints it.
    const ghost = buildDragImage({ count: paths.length, op: "move", name: entry.name });
    e.dataTransfer.setDragImage(ghost, 24, 24);
    window.setTimeout(() => ghost.remove(), 0);
  };

  const onDragEnd = () => {
    vfsDepth.current = 0;
    setVfsOver(false);
    setDropRow(null);
    cwdAtDragEnterRef.current = null;
  };

  const vfsDropRowUnder = (e: React.DragEvent): string | null => {
    const rowEl = (e.target as HTMLElement).closest?.("[data-rowsel]");
    if (!rowEl) return null;
    const p = rowEl.getAttribute("data-rowsel");
    const entry = p ? entries.find((en) => en.path === p) : null;
    return entry && entry.type === "dir" ? entry.path : null;
  };

  const handleVfsDrop = async (e: React.DragEvent, cwdAtDragEnter: string | null) => {
    const payload = decodeDragPayload(e.dataTransfer.getData(VFS_DND_MIME));
    if (!payload) return;
    const rowEl = (e.target as HTMLElement).closest?.("[data-rowsel]");
    const rowPath = rowEl?.getAttribute("data-rowsel") ?? null;
    const row = rowPath ? (entries.find((en) => en.path === rowPath) ?? null) : null;
    const resolved = resolveDest({ row, cwd, cwdAtDragEnter }, payload);
    if (!resolved) {
      // FR-012: an invalid target is a clean no-op — items stay put, still
      // selected, no error state. The selection is left intact to retry.
      showToast("No valid drop target", "noop");
      return;
    }
    try {
      const results = await Promise.all(
        resolved.paths.map((p) =>
          resolved.op === "copy" ? fsClient.copy(p, resolved.dest) : fsClient.move(p, resolved.dest),
        ),
      );
      markFresh(results.map((r) => r.to), resolved.op === "copy" ? "created" : "moved");
      emitVfsChanged({ affected: new Set(results.map((r) => r.to)), destCwd: resolved.dest });
      showToast(
        `${resolved.op === "copy" ? "Copied" : "Moved"} ${resolved.paths.length} ${
          resolved.paths.length === 1 ? "item" : "items"
        }`,
        "ok",
      );
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const onDragOver = (e: React.DragEvent) => {
    if (isVfsDrag(e.dataTransfer)) {
      // PD-1 (SF-1): MUST preventDefault for the VFS drag, or the browser
      // rejects the target and `drop` never fires.
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (cwdAtDragEnterRef.current === null) cwdAtDragEnterRef.current = cwd;
      if (!vfsOver) setVfsOver(true);
      setDropRow(vfsDropRowUnder(e));
      return;
    }
    // EXISTING upload path — preserved byte-for-byte (FR-013 / R3).
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragEnter = (e: React.DragEvent) => {
    if (isVfsDrag(e.dataTransfer)) {
      e.preventDefault();
      if (cwdAtDragEnterRef.current === null) cwdAtDragEnterRef.current = cwd;
      vfsDepth.current += 1;
      setVfsOver(true);
      return;
    }
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    uploadDepth.current += 1;
    setUploadOver(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (isVfsDrag(e.dataTransfer)) {
      e.preventDefault();
      vfsDepth.current = Math.max(0, vfsDepth.current - 1);
      if (vfsDepth.current === 0) {
        setVfsOver(false);
        setDropRow(null);
        cwdAtDragEnterRef.current = null;
      }
      return;
    }
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    uploadDepth.current = Math.max(0, uploadDepth.current - 1);
    if (uploadDepth.current === 0) setUploadOver(false);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (isVfsDrag(e.dataTransfer)) {
      const atEnter = cwdAtDragEnterRef.current;
      vfsDepth.current = 0;
      setVfsOver(false);
      setDropRow(null);
      cwdAtDragEnterRef.current = null;
      void handleVfsDrop(e, atEnter);
      return;
    }
    uploadDepth.current = 0;
    setUploadOver(false);
    void uploadFiles(e.dataTransfer.files);
  };

  // ---- pre-existing single-item surface (FR-013) ----------------------------

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const total = list.reduce((sum, f) => sum + f.size, 0);
    setUpload({ loaded: 0, total });
    setError(null);
    try {
      await fsClient.upload(cwd, list, (loaded, t) => setUpload({ loaded, total: t }));
      await refresh(cwd);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUpload(null);
    }
  };

  const openInApp = async (entry: VfsEntry) => {
    setOpen(entry);
    if (isImage(entry)) return;
    try {
      setText(await fsClient.read(entry.path));
      setDirty(false);
    } catch (e) {
      setText(`Could not read file: ${(e as Error).message}`);
    }
  };

  // Launched with `params.openFile` (086): another app — the Event Viewer's "Open the
  // file" — asked for this file in the Files app's own preview/editor, which is what
  // Open does when no default app is set. `params.path` is its folder.
  const openFileParam = typeof params?.openFile === "string" ? (params.openFile as string) : null;
  useEffect(() => {
    if (!openFileParam) return;
    const id = setTimeout(() => {
      const parent = openFileParam.slice(0, openFileParam.lastIndexOf("/")) || "/";
      fsClient.list(parent).then(
        (listed) => {
          const entry = listed.find((e) => e.path === openFileParam);
          if (entry) void openInApp(entry);
          else setError(`Could not open ${openFileParam}: it is not in ${parent}`);
        },
        (err: Error) => setError(`Could not open ${openFileParam}: ${err.message}`),
      );
    }, 0);
    return () => clearTimeout(id);
  }, [openFileParam]);

  /** An "Open with <App>" pick: open the file in that app, once. It changes no
   *  default — the default is set in Settings → Associations (086). An app that
   *  turned out not to be launchable falls back to the Files app's own viewer
   *  rather than leave the user staring at nothing. */
  const pickHandler = (app: CapableApp, entry: VfsEntry) => {
    setMenu(null);
    if (!answer || launchFileIn(opener, app, answer) === null) void openInApp(entry);
  };

  /** Open: the file's default app from Settings → Associations, or — when none is
   *  set — the Files app's own preview/editor, as before. */
  const openEntry = async (entry: VfsEntry) => {
    if (entry.type === "dir") {
      setCwd(entry.path);
      return;
    }
    try {
      const a = await associationsClient.file(entry.path);
      if (a.configError) setError(`Your file associations could not be read, so this opened here: ${a.configError}`);
      if (a.open && launchFileIn(opener, a.open, a) !== null) return;
    } catch (err) {
      // The lookup failed. The file still opens, in the Files app itself — and the
      // reason it did not open in its own app is shown.
      setError(`Could not look up the app for this file, so it opened here: ${(err as Error).message}`);
    }
    await openInApp(entry);
  };

  const newFolder = async () => {
    const name = window.prompt("New folder name");
    if (!name) return;
    try {
      await fsClient.mkdir(`${cwd === "/" ? "" : cwd}/${name}`);
      refresh(cwd);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const newFile = async () => {
    const name = window.prompt("New file name", "untitled.txt");
    if (!name) return;
    try {
      await fsClient.write(`${cwd === "/" ? "" : cwd}/${name}`, "");
      refresh(cwd);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const renameEntry = async (entry: VfsEntry) => {
    const name = window.prompt("Rename to", entry.name);
    if (!name || name === entry.name) return;
    try {
      await fsClient.rename(entry.path, `${parentOf(entry.path) === "/" ? "" : parentOf(entry.path)}/${name}`);
      refresh(cwd);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const saveText = async () => {
    if (!open) return;
    try {
      await fsClient.write(open.path, text);
      setDirty(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const setAsWallpaper = async (entry: VfsEntry) => {
    applySettings({ wallpaper: entry.path });
    const { settingsClient } = await import("@/lib/os-client");
    await settingsClient.patch({ wallpaper: entry.path });
  };

  const crumbs = ["/", ...cwd.split("/").filter(Boolean)];
  const selCount = selection.paths.size;

  return (
    <div className="flex h-full flex-col text-sm">
      <div className="flex items-center gap-1 border-b border-white/10 bg-white/5 px-2 py-1.5">
        <button
          onClick={() => setCwd(parentOf(cwd))}
          disabled={cwd === "/"}
          title="Up"
          className="rounded p-1.5 hover:bg-white/10 disabled:opacity-30"
        >
          <ArrowUp size={16} />
        </button>
        <button onClick={() => refresh(cwd)} title="Refresh" className="rounded p-1.5 hover:bg-white/10">
          <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
        </button>
        <div className="mx-1 flex flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap text-xs text-white/60">
          {crumbs.map((c, i) => {
            const path = i === 0 ? "/" : "/" + crumbs.slice(1, i + 1).join("/");
            return (
              <span key={path} className="flex items-center gap-1">
                {i > 0 && <span className="text-white/30">/</span>}
                <button onClick={() => setCwd(path)} className="rounded px-1 hover:bg-white/10 hover:text-white">
                  {i === 0 ? "root" : c}
                </button>
              </span>
            );
          })}
        </div>
        {selCount > 0 && (
          <span
            className="flex shrink-0 items-center gap-1 rounded-full border border-sky-300/30 bg-sky-400/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300"
            data-testid="files-selection-chip"
          >
            {selCount === 1 ? "1 selected" : `${selCount} selected`}
          </span>
        )}
        <button onClick={newFolder} title="New folder" className="rounded p-1.5 hover:bg-white/10">
          <FolderPlus size={16} />
        </button>
        <button onClick={newFile} title="New file" className="rounded p-1.5 hover:bg-white/10">
          <FilePlus size={16} />
        </button>
      </div>

      {error && <div className="bg-red-500/20 px-3 py-1 text-xs text-red-200">{error}</div>}

      {upload && (
        <div className="flex items-center gap-2 bg-sky-500/20 px-3 py-1 text-xs text-sky-100" data-testid="files-upload-progress">
          <UploadCloud size={14} className="animate-pulse" />
          Uploading… {upload.total > 0 ? Math.round((upload.loaded / upload.total) * 100) : 0}%
        </div>
      )}

      {toast && (
        <div
          className={`flex items-center gap-2 border-b px-3 py-1 text-xs ${
            toast.kind === "ok"
              ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-100"
              : "border-sky-400/20 bg-sky-400/10 text-sky-100"
          }`}
          data-testid="files-toast"
        >
          <span className="font-semibold">{toast.text}</span>
        </div>
      )}

      <div
        className="relative min-h-0 flex-1"
        data-testid="files-drop-zone"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <FileList
          entries={entries}
          loading={loading}
          selection={selection}
          fresh={fresh}
          dropRow={dropRow}
          onRowClick={onRowClick}
          onRowDoubleClick={(entry) => void openEntry(entry)}
          onRowContextMenu={onRowContextMenu}
          onListContextMenu={onListContextMenu}
          onEmptyClick={() => setSelection(emptySelection())}
          onMarqueeSelect={(order: string[], rowRects: (Rect | null)[], rect: Rect, additive: boolean) =>
            setSelection((sel) => marqueeSelect({ order, rowRects, rect, prev: sel, additive }))
          }
          onSelectAll={() => setSelection(selectAll(entries.map((x) => x.path)))}
          onClearSelection={() => setSelection(emptySelection())}
          onRowDragStart={onRowDragStart}
          onDragEnd={onDragEnd}
        />

        {uploadOver && (
          <div
            className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 border-2 border-dashed border-sky-400 bg-sky-500/10 text-sky-100"
            data-testid="files-drop-overlay"
          >
            <UploadCloud size={32} />
            <span className="text-xs">Drop files to upload to {cwd}</span>
          </div>
        )}

        {vfsOver && (
          <div className="pointer-events-none absolute inset-x-0 bottom-2 z-10 flex justify-center" data-testid="files-vfs-drop-overlay">
            <span className="rounded-full border border-sky-300/40 bg-[#15171e]/90 px-3 py-1 text-xs text-sky-200">
              Drop to move or copy into {cwd}
            </span>
          </div>
        )}
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          selection={selection}
          singleEntry={singleEntry}
          answer={answer}
          contentKey={answer?.capable.length ?? 0}
          onOpen={doOpen}
          onRename={doRename}
          onCopy={() => void doCopy()}
          onMove={doMove}
          onDownload={doDownload}
          onDelete={() => void doDelete()}
          onPickHandler={pickHandler}
          onChangeDefault={(entry) => {
            setMenu(null);
            // Settings → Associations, opened with this file already in "Check a file".
            launch("settings", { link: { tab: "app-associations", item: entry.path, seq: Date.now() } });
          }}
          onOpenHere={(entry) => {
            setMenu(null);
            void openInApp(entry);
          }}
        />
      )}

      {movePicker && (
        <FolderPicker
          x={movePicker.x}
          y={movePicker.y}
          initialPath={cwd}
          count={movePicker.paths.length}
          isValidDest={(dest) => canMoveTo(movePicker.paths, dest)}
          onConfirm={(dest) => void runMove(movePicker.paths, dest)}
          onCancel={closeMovePicker}
        />
      )}

      {open && (
        <div className="absolute inset-0 z-10 flex flex-col bg-[#0f1117]">
          <div className="flex items-center gap-2 border-b border-white/10 bg-white/5 px-3 py-1.5">
            <button onClick={() => setOpen(null)} className="rounded p-1.5 hover:bg-white/10">
              <X size={16} />
            </button>
            <span className="flex-1 truncate text-xs text-white/70">{open.path}</span>
            {isImage(open) ? (
              <button onClick={() => setAsWallpaper(open)} className="flex items-center gap-1 rounded bg-white/10 px-2 py-1 text-xs hover:bg-white/20">
                <ImagePlus size={14} /> Set as wallpaper
              </button>
            ) : (
              <button onClick={saveText} disabled={!dirty} className="flex items-center gap-1 rounded bg-white/10 px-2 py-1 text-xs hover:bg-white/20 disabled:opacity-40">
                <Save size={14} /> Save
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {isImage(open) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={fsClient.rawUrl(open.path)} alt={open.name} className="mx-auto max-h-full max-w-full object-contain p-3" />
            ) : (
              <textarea
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setDirty(true);
                }}
                spellCheck={false}
                className="h-full w-full resize-none bg-transparent p-3 font-mono text-xs text-white/90 outline-none"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
