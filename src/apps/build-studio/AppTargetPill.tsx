"use client";

import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { AppTargetMismatch } from "@/lib/specs/app-target";

/** A unit's App Target disagreeing with where its work lands (089), at the end
 *  of the header's title row: no extra height. The pill says it in a few words;
 *  its tooltip, and a click, give the whole sentence with what to do. */
export function AppTargetPill({ mismatch }: { mismatch: AppTargetMismatch }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <span ref={ref} className="relative ml-auto shrink-0">
      <button
        type="button"
        data-testid="app-target-mismatch"
        onClick={() => setOpen(!open)}
        title={mismatch.why}
        className="flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200/90 hover:bg-amber-500/25"
      >
        <TriangleAlert size={11} />
        {mismatch.short}
      </button>
      {open && (
        <span className="absolute right-0 top-6 z-30 w-80 rounded border border-white/10 bg-[#15171e] p-2.5 text-[11px] leading-relaxed text-white/70 shadow-xl">
          {mismatch.why}
        </span>
      )}
    </span>
  );
}
