"use client";

// The consent dialog for a marketplace item's server code (057 FR-005a, Q-10;
// mockup screen 7). Shown when the server answers 409 `plugin-consent-required`
// — to an install, or to a sync that would change the code of an item the user
// consented to. The server is the only place that decides; this asks, and the
// caller repeats the request with `trust: true` and the commit it showed.

import { useId } from "react";
import { ShieldAlert, TriangleAlert } from "lucide-react";
import { Overlay } from "@/components/ui/Overlay";

export function PluginConsentDialog({
  title,
  children,
  note,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  /** What runs, and where it comes from. */
  children: React.ReactNode;
  /** The amber line: trust the source, and what BOS remembers. */
  note: React.ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  return (
    <Overlay onDismiss={busy ? () => undefined : onCancel} labelledBy={titleId} panelClassName="w-[480px] max-w-[92vw] rounded-2xl border border-white/10 bg-[#15171e] p-6 text-sm shadow-2xl">
      <div className="mb-2 flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-amber-300" aria-hidden />
        <h3 id={titleId} className="text-sm font-semibold">
          {title}
        </h3>
      </div>
      <div className="mb-3 text-xs leading-relaxed text-white/60">{children}</div>
      <div className="mb-4 flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
        <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{note}</span>
      </div>
      <div className="flex justify-end gap-2">
        <button disabled={busy} onClick={onCancel} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
          Cancel
        </button>
        <button
          disabled={busy}
          onClick={onConfirm}
          className="rounded bg-amber-400/20 px-3 py-1.5 text-xs font-medium hover:bg-amber-400/30 disabled:opacity-40"
        >
          {confirmLabel}
        </button>
      </div>
    </Overlay>
  );
}
