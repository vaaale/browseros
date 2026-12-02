"use client";

// While BOS records from the microphone for an app, the desktop says so —
// naming the app, with a Stop (067 FR-007a; mockup screen 1). Nothing records
// unseen: the app never holds the microphone, BOS does, and this pill is on
// every desktop window while it does.
//
// Renders nothing while idle — which is also the server render — so the first
// client render matches the server's markup (the hydration rule).

import { useEffect, useState, useSyncExternalStore } from "react";
import { appRecording, recordingLabel } from "@/lib/voice/client/app-recording";

const subscribe = (cb: () => void) => appRecording().subscribe(cb);
const snapshot = () => appRecording().state();
const idle = () => null;

export function AppRecordingIndicator() {
  const state = useSyncExternalStore(subscribe, snapshot, idle);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!state) return;
    // Until the first tick `now` may predate the start: the label clamps to 0:00.
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [state]);
  if (!state) return null;
  return (
    <>
      <span
        role="status"
        data-testid="app-recording"
        title={`BOS is recording from your microphone for ${state.appName}`}
        className="inline-flex items-center gap-1.5 rounded-full bg-red-500/80 px-2 py-0.5 text-[11px] font-semibold text-white"
      >
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
        {recordingLabel(state, now)}
      </span>
      <button
        type="button"
        data-testid="app-recording-stop"
        onClick={() => appRecording().stop()}
        className="rounded px-1.5 py-0.5 transition-colors bg-white/10 hover:bg-white/20"
      >
        Stop
      </button>
    </>
  );
}
