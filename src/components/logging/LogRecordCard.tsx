"use client";

import { ChevronRight } from "lucide-react";
import { copyToClipboard } from "@/components/logging/useLogContextMenu";
import type { LogRecord } from "@/lib/logging/models/log-models";
import { stringifyOrString } from "@/lib/safe-parse";

// The shared, expanded body of a log row (039-log-viewer-card). ONE component,
// rendered by BOTH log surfaces — the toolbar's RecentLogPopover
// (src/components/desktop/VersionControls.tsx) and Settings → Logs
// (src/components/apps/settings/LogsTab.tsx) — so the detail can never diverge
// between them. Each surface keeps its own one-line <summary>; only this body
// is shared.
//
// Presentational leaf: it renders the canonical LogRecord it is handed. No
// fetch, no store, no state of its own — the row's open/closed state belongs to
// the native <details> element that wraps this.

// Stream badge tints, previously private to the Settings timeline. The card
// owns them now so the badge looks the same on both surfaces.
export const STREAM_COLOR: Record<string, string> = {
  frontend: "bg-violet-500/20 text-violet-100",
  backend: "bg-emerald-500/20 text-emerald-100",
  supervisor: "bg-amber-500/20 text-amber-100",
};

// `data` is frequently already a string (a captured build log, a raw body).
// JSON.stringify would then render it as an escaped, quoted blob, so strings
// pass through untouched; anything unserialisable (a cycle, a BigInt) falls
// back to its String() form rather than losing the value entirely.
export function safeJson(v: unknown): string {
  return typeof v === "string" ? v : stringifyOrString(v, 2);
}

// The chevron that marks a row's open/closed state. Lives in the <summary> of
// each surface (the only summary change this feature makes) and rotates via the
// native [open] state — so it can never disagree with whether the card is shown.
export function LogRowChevron() {
  return (
    <ChevronRight
      size={12}
      data-testid="log-row-chevron"
      className="ml-auto shrink-0 text-white/30 transition-transform duration-150 group-open:rotate-90"
    />
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <div className="pt-px text-[10px] uppercase tracking-wide text-white/40">{children}</div>;
}

export function LogRecordCard({ record }: { record: LogRecord }) {
  const hasOrigin = !!(record.branch || record.versionLabel);
  const hasSession = !!(record.sessionId || record.conversation);

  return (
    <div
      data-testid="log-record-card"
      className="mt-1 rounded border border-white/10 bg-black/35 p-3 font-sans text-[11px] text-white/80"
    >
      <div className="grid grid-cols-[110px_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5">
        <Label>Message</Label>
        <div data-testid="log-card-msg" className="break-words whitespace-pre-wrap text-white/90">
          {record.msg}
        </div>

        {record.err && (
          <>
            <Label>Error</Label>
            <div>
              <div data-testid="log-card-err-message" className="break-words whitespace-pre-wrap text-red-300/90">
                {record.err.message}
              </div>
              {record.err.stack && (
                <pre
                  data-testid="log-card-err-stack"
                  className="mt-1.5 max-h-[200px] overflow-auto rounded border border-white/10 bg-black/40 p-2 font-mono text-[10px] leading-relaxed text-white/70"
                >
                  {record.err.stack}
                </pre>
              )}
            </div>
          </>
        )}

        <Label>Stream</Label>
        <div>
          <span className={`rounded px-1 py-0.5 font-mono ${STREAM_COLOR[record.stream] ?? "bg-white/10 text-white/70"}`}>
            {record.stream}
          </span>
        </div>

        <Label>Component</Label>
        <div className="break-words font-mono text-white/70">{record.component}</div>

        {hasOrigin && (
          <>
            <Label>Branch · Version</Label>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {record.branch && (
                <span data-testid="log-card-branch" className="break-all font-mono text-white/70">
                  {record.branch}
                </span>
              )}
              {record.branch && record.versionLabel && <span className="text-white/25">·</span>}
              {record.versionLabel && (
                <span data-testid="log-card-version" className="text-white/60">
                  {record.versionLabel}
                </span>
              )}
            </div>
          </>
        )}

        {hasSession && (
          <>
            <Label>Session · Conv</Label>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {record.sessionId && (
                <span data-testid="log-card-session" className="break-all font-mono text-white/70">
                  {record.sessionId}
                </span>
              )}
              {record.sessionId && record.conversation && <span className="text-white/25">·</span>}
              {record.conversation && (
                <span data-testid="log-card-conversation" className="break-all font-mono text-white/70">
                  {record.conversation}
                </span>
              )}
            </div>
          </>
        )}

        {record.data !== undefined && (
          <>
            <Label>Data</Label>
            <pre
              data-testid="log-card-data"
              className="max-h-[160px] overflow-auto rounded border border-white/10 bg-black/40 p-2 font-mono text-[10px] leading-relaxed text-white/70"
            >
              {safeJson(record.data)}
            </pre>
          </>
        )}

        {record.buildLog && (
          <>
            <Label>Build log</Label>
            {/* Plain text, deliberately not a link: no route serves the blob yet
                (design D5), so a hyperlink would 404. */}
            <div data-testid="log-card-buildLog" className="break-all font-mono text-amber-200/70">
              {record.buildLog}
            </div>
          </>
        )}
      </div>

      <div className="mt-3 flex items-center border-t border-white/10 pt-2">
        <button
          type="button"
          // The context menu's Copy calls this same helper with this same
          // argument, so "Copy JSON" and right-click → Copy cannot drift apart.
          onClick={() => copyToClipboard(JSON.stringify(record, null, 2))}
          className="rounded border border-white/10 bg-white/5 px-2 py-0.5 text-white/70 transition-colors hover:bg-white/10 hover:text-white"
        >
          Copy JSON
        </button>
      </div>
    </div>
  );
}
