// 008-files-multiselect-dragdrop — the drag-and-drop module (src/apps/files/dnd.ts).
//
// Contract tests for the US3 core: payload encode/decode round-trip, the
// isVfsDrag vs isUploadDrag mutual exclusivity (FR-013 — the two drag kinds must
// never be confused), the resolveDest validity matrix (PD-3/SF-3: self and
// descendant-of-dragged-folder are no-ops evaluated BEFORE the op decision;
// file-row drops are invalid; the mid-drag cwd guard), and the move-vs-copy op
// decision (same folder -> copy, different folder -> move, including the
// cross-instance same-folder case).
//   npm run test:unit -- tests/apps/files-dnd.test.ts
import { test, expect } from "@playwright/test";
import type { VfsEntry } from "../../src/os/types";
import {
  VFS_DND_MIME,
  encodeDragPayload,
  decodeDragPayload,
  isVfsDrag,
  isUploadDrag,
  resolveDest,
  type DragDataTransfer,
} from "../../src/apps/files/dnd";

const dir = (name: string, path: string): VfsEntry => ({ name, path, type: "dir", size: 0, modified: 0 });
const file = (name: string, path: string): VfsEntry => ({ name, path, type: "file", size: 1, modified: 0 });

const dt = (types: string[]): DragDataTransfer => ({ types });

test("encode/decode round-trips a payload", () => {
  const payload = { paths: ["/Documents/a", "/Documents/b"], sourceCwd: "/Documents" };
  const decoded = decodeDragPayload(encodeDragPayload(payload));
  expect(decoded).toEqual(payload);
});

test("decode rejects absent, malformed, or empty payloads", () => {
  expect(decodeDragPayload("")).toBeNull();
  expect(decodeDragPayload("not json")).toBeNull();
  expect(decodeDragPayload(JSON.stringify({ sourceCwd: "/x" }))).toBeNull(); // no paths
  expect(decodeDragPayload(JSON.stringify({ paths: [], sourceCwd: "/x" }))).toBeNull(); // empty
  expect(decodeDragPayload(JSON.stringify({ paths: ["a"], sourceCwd: 5 }))).toBeNull(); // bad cwd
});

test("a VFS drag and an upload drag are mutually exclusive (FR-013)", () => {
  const vfs = dt([VFS_DND_MIME, "text/plain"]);
  const upload = dt(["Files"]);
  expect(isVfsDrag(vfs)).toBe(true);
  expect(isUploadDrag(vfs)).toBe(false);
  expect(isVfsDrag(upload)).toBe(false);
  expect(isUploadDrag(upload)).toBe(true);
});

const src = "/Documents/src";
const payload = { paths: [`${src}/a.txt`, `${src}/b.txt`], sourceCwd: src };

test("drop on the current folder's background is a same-folder copy", () => {
  const res = resolveDest({ row: null, cwd: src, cwdAtDragEnter: null }, payload);
  expect(res).toEqual({ op: "copy", dest: src, paths: payload.paths });
});

test("cross-instance same folder is also a copy (original intact)", () => {
  // Destination instance is on the SAME folder as the source.
  const res = resolveDest({ row: null, cwd: src, cwdAtDragEnter: src }, payload);
  expect(res?.op).toBe("copy");
});

test("drop into a different folder is a move", () => {
  const other = "/Documents/other";
  const res = resolveDest({ row: null, cwd: other, cwdAtDragEnter: null }, payload);
  expect(res).toEqual({ op: "move", dest: other, paths: payload.paths });
});

test("drop onto a sibling folder row is a move into that folder", () => {
  const destFolder = dir("dest", "/Documents/dest");
  const res = resolveDest({ row: destFolder, cwd: src, cwdAtDragEnter: null }, payload);
  expect(res).toEqual({ op: "move", dest: "/Documents/dest", paths: payload.paths });
});

test("drop onto a file row is an invalid no-op (FR-012)", () => {
  const res = resolveDest({ row: file("a.txt", `${src}/a.txt`), cwd: src, cwdAtDragEnter: null }, payload);
  expect(res).toBeNull();
});

test("drop onto the dragged item itself is a no-op (PD-3)", () => {
  // Drag folder A, drop onto A.
  const a = dir("A", "/Documents/A");
  const p = { paths: ["/Documents/A"], sourceCwd: "/Documents" };
  expect(resolveDest({ row: a, cwd: "/Documents", cwdAtDragEnter: null }, p)).toBeNull();
  // ...or onto A's background (dest == A).
  expect(resolveDest({ row: null, cwd: "/Documents/A", cwdAtDragEnter: null }, p)).toBeNull();
});

test("drop into a descendant of a dragged folder is a no-op, NOT a move (PD-3/SF-3)", () => {
  // Drag folder A; drop onto A/sub. The naive `parent===dest ? copy : move`
  // would classify this as a move and attempt fs.rename(A -> A/sub/A). The
  // validity check must reject it first.
  const aSub = dir("sub", "/Documents/A/sub");
  const p = { paths: ["/Documents/A"], sourceCwd: "/Documents" };
  expect(resolveDest({ row: aSub, cwd: "/Documents", cwdAtDragEnter: null }, p)).toBeNull();
});

test("a mid-drag navigation of the destination makes the drop a no-op", () => {
  // The destination was on /Documents/other when the drag entered, but has
  // since navigated to /Documents/elsewhere.
  const res = resolveDest(
    { row: null, cwd: "/Documents/elsewhere", cwdAtDragEnter: "/Documents/other" },
    payload,
  );
  expect(res).toBeNull();
});

test("the op is uniform across a multi-item selection (same source parent)", () => {
  // Two items from /Documents dropped into /Documents/dest -> both move.
  const p = { paths: ["/Documents/a", "/Documents/b"], sourceCwd: "/Documents" };
  const res = resolveDest({ row: dir("dest", "/Documents/dest"), cwd: "/Documents", cwdAtDragEnter: null }, p);
  expect(res).toEqual({ op: "move", dest: "/Documents/dest", paths: p.paths });
});
