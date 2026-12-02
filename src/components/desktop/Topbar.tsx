"use client";

import { useEffect, useState } from "react";
import { LogOut } from "lucide-react";
import { useOSStore } from "@/store/os-provider";
import { VersionControls } from "./VersionControls";
import { EventBell } from "./EventBell";
import { ConflictLaunch } from "./ConflictLaunch";
import { responseError } from "@/lib/http/response-error";
import { AppRecordingIndicator } from "./AppRecordingIndicator";

interface SessionData { multiUser: boolean; username: string | null; }

function MultiUserControls() {
  const [session, setSession] = useState<SessionData | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  // A failed read leaves the controls hidden, as in standalone mode — but
  // logged with its cause (console.error reaches the central log), so it is
  // not mistaken for one.
  useEffect(() => {
    fetch("/api/system/session")
      .then(async (r) => {
        if (!r.ok) throw new Error(await responseError(r));
        setSession((await r.json()) as SessionData);
      })
      .catch((err: unknown) => console.error("topbar: session read failed:", err instanceof Error ? err.message : err));
  }, []);

  if (!session?.multiUser) return null;

  const { username } = session;
  const avatarUrl = username ? `/avatar/${encodeURIComponent(username)}` : null;

  // Only a logout the bastion confirmed leaves the page: one whose POST failed
  // never cleared the session cookie, and the login page would then claim a
  // logout that did not happen.
  const logout = async () => {
    setLogoutError(null);
    try {
      const r = await fetch("/logout", { method: "POST" });
      if (!r.ok) throw new Error(await responseError(r));
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      console.error("topbar: log out failed:", cause);
      setLogoutError(cause);
      return;
    }
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- /app/login is the bastion's page, not a Next route: a full navigation is the point
    window.location.href = "/app/login";
  };

  return (
    <>
      {username && (
        <a
          href="/app/account"
          title="My profile"
          className="inline-flex h-6 w-6 items-center justify-center rounded text-white/70 transition-colors hover:bg-white/10 hover:text-white overflow-hidden"
        >
          {avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- avatar URL is dynamic/external; next/image doesn't apply here
            <img
              src={avatarUrl}
              alt={username}
              className="h-5 w-5 rounded-full object-cover"
              onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
            />
          ) : (
            <span className="text-xs font-semibold">{username[0]?.toUpperCase()}</span>
          )}
        </a>
      )}
      {logoutError && (
        <span role="alert" title={logoutError} className="text-red-300">
          Log out failed
        </span>
      )}
      <button
        type="button"
        onClick={logout}
        title="Log out"
        className="inline-flex h-6 w-6 items-center justify-center rounded text-white/70 transition-colors hover:bg-white/10 hover:text-white"
      >
        <LogOut size={14} strokeWidth={1.75} />
      </button>
    </>
  );
}

function Clock() {
  const [now, setNow] = useState<string>("");
  useEffect(() => {
    const tick = () =>
      setNow(
        new Date().toLocaleString(undefined, {
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
      );
    tick();
    const id = setInterval(tick, 15_000);
    return () => clearInterval(id);
  }, []);
  // Empty on first paint avoids a server/client hydration mismatch.
  return <span suppressHydrationWarning>{now}</span>;
}

export function Topbar() {
  const windows = useOSStore((s) => s.windows);
  const focusedId = useOSStore((s) => s.focusedId);
  const focused = windows.find((w) => w.id === focusedId);

  return (
    <div className="absolute inset-x-0 top-0 z-[100000] grid h-8 grid-cols-[1fr_auto_1fr] items-center border-b border-white/10 bg-black/30 px-4 text-xs text-white/80 backdrop-blur-xl select-none">
      <div className="flex min-w-0 items-center gap-3">
        <span className="font-semibold tracking-tight text-white">BrowserOS</span>
        <span className="truncate text-white/60">{focused?.title ?? "Desktop"}</span>
      </div>
      <div className="justify-self-center">
        <VersionControls />
      </div>
      <div className="flex items-center gap-2 justify-self-end">
        <AppRecordingIndicator />
        <ConflictLaunch />
        <EventBell />
        <Clock />
        <MultiUserControls />
      </div>
    </div>
  );
}
