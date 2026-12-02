"use client";

import { useEffect, useState } from "react";
import type { ConfigSchemaView } from "@/lib/config/types";
import { readConfigSchema } from "@/lib/config/client";
import { ConfigForm } from "./ConfigForm";

// A plugin voice engine's settings, drawn in Settings → Voice beside the engine
// they configure: its item's settings panel (`settingsNamespace` from
// GET /api/voice), through the one generic form — the same namespace and form
// as the item's own Settings page, not a second store.
export function EngineSettings({ namespace }: { namespace: string }) {
  const [state, setState] = useState<{ schema?: ConfigSchemaView; error?: string }>({});

  useEffect(() => {
    let live = true;
    readConfigSchema(namespace).then(
      (schema) => live && setState({ schema }),
      (err: Error) => live && setState({ error: err.message }),
    );
    return () => {
      live = false;
    };
  }, [namespace]);

  return (
    <div data-testid="voice-engine-settings" className="space-y-3 rounded-lg border border-white/10 p-3">
      {state.error ? (
        <p className="text-xs text-rose-400">These settings could not be read: {state.error}</p>
      ) : state.schema ? (
        <ConfigForm schema={state.schema} />
      ) : (
        <p className="text-xs text-white/40">Loading settings…</p>
      )}
    </div>
  );
}
