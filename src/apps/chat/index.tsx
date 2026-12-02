"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useOSStore } from "@/store/os-provider";
import { PROVIDERS, type ProviderType } from "@/lib/agent/provider-meta";
import { AssistantChatV2 } from "@/components/agent/v2/AssistantChatV2";
import type { AppProps } from "@/components/apps/types";
import { newConversation } from "@/lib/agent/conversations";
import { sendMessage } from "@/lib/assistant/client/run-client";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { responseError } from "@/lib/http/response-error";
import { eventPrompt, type EventForPrompt } from "./event-prompt";

// The Assistant app is a consumer of the embeddable <AssistantChatV2> (server-
// owned runs) in "all groups" mode: it shows every conversation group nested and
// switches the active agent/conversation as you pick one.
export default function ChatApp({ params }: AppProps) {
  const launch = useOSStore((s) => s.launch);
  const [needsKey, setNeedsKey] = useState<{ provider: ProviderType } | null>(null);
  // "Ask the assistant about this event" (086): launched with `params.event`, this
  // window starts a conversation about it. Once per event — a singleton's params
  // are merged on every launch, and re-rendering must not ask twice.
  const [eventError, setEventError] = useState<string | null>(null);
  const askedEvent = useRef<string | null>(null);
  const eventId = typeof (params?.event as { id?: unknown } | undefined)?.id === "string" ? ((params?.event as { id: string }).id) : null;
  useEffect(() => {
    if (!eventId || askedEvent.current === eventId) return;
    askedEvent.current = eventId;
    void (async () => {
      try {
        const res = await fetch(`/api/events/${encodeURIComponent(eventId)}`);
        if (!res.ok) throw new Error(await responseError(res));
        const event = (await res.json()) as EventForPrompt;
        const conversationId = await newConversation(DEFAULT_AGENT_ID);
        const sent = await sendMessage(conversationId, DEFAULT_AGENT_ID, eventPrompt(event));
        if (!sent.ok) throw new Error(sent.error);
        setEventError(null);
      } catch (err) {
        setEventError(`Could not ask about that event: ${(err as Error).message}`);
      }
    })();
  }, [eventId]);

  useEffect(() => {
    fetch("/api/agent/provider")
      .then((r) => r.json())
      .then((d) => {
        const cfg = d.config;
        setNeedsKey(cfg && PROVIDERS[cfg.provider as ProviderType]?.keyRequired && !cfg.hasApiKey ? { provider: cfg.provider } : null);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="flex h-full flex-col" data-theme="dark">
      {needsKey && (
        <div className="flex shrink-0 items-center gap-2 border-b border-amber-400/20 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="flex-1">
            No API key set for <b>{PROVIDERS[needsKey.provider].label}</b>. The assistant can&apos;t respond until you add one.
          </span>
          <button onClick={() => launch("settings")} className="shrink-0 rounded bg-amber-400/20 px-2 py-1 font-medium hover:bg-amber-400/30">
            Open Settings
          </button>
        </div>
      )}
      {eventError && (
        <div role="alert" data-testid="chat-event-error" className="flex shrink-0 items-center gap-2 border-b border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          <span className="flex-1">{eventError}</span>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <AssistantChatV2 allGroups showConversations showInfo />
      </div>
    </div>
  );
}
