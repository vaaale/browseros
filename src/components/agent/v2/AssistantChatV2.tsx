"use client";

import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { CheckCircle2 } from "lucide-react";
import { CardScopeProvider } from "@/lib/agent/card-collapse";
import { useConversations, useActiveConversation, newConversation, selectConversation, conversationForSend } from "@/lib/agent/conversations";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { useOSStore } from "@/store/os-provider";
import { chatFontCss } from "@/os/chat-fonts";
import { ConversationPanel } from "@/components/apps/assistant/ConversationPanel";
import { AgentSelector, ConversationSelector, FeatureBranchSelector } from "@/components/apps/assistant/AgentSelector";
import { SelfImproveIndicator } from "@/components/agent/SelfImproveIndicator";
import { openConversation } from "@/lib/assistant/client/run-client";
import { useChatSelector, clearChatError } from "@/lib/assistant/client/chat-store";
import { markViewing } from "@/lib/assistant/client/active-runs";
import { MessageListV2 } from "./MessageListV2";
import { ChatInputV2 } from "./ChatInputV2";
import { FrontendToolsV2 } from "./FrontendToolsV2";
import { InfoPanelV2 } from "./InfoPanelV2";

// The embeddable Assistant, v2 — server-owned runs. Same surface API as the
// CopilotKit-era AssistantChat (agentId / showConversations / allGroups /
// conversationsInToolbar / initialLabel).
// Surface-scoped (Tier 2) tools are no longer a prop here — a mounted app
// window registers them directly via
// `registerAppSurfaceTools` (src/lib/assistant/client/surface-tools.ts), which
// every AssistantChatV2 embed's sends pick up automatically regardless of
// which window's chat is active (013-build-studio-agentic V2).
// The info panel returns when session state moves server-side (Milestone D).

export interface AssistantChatV2Props {
  agentId?: string;
  showConversations?: boolean;
  /** Show the right-hand info panel (tools / skills / MCP). */
  showInfo?: boolean;
  initialLabel?: string;
  /** Assistant mode: all conversation groups + agent selector. */
  allGroups?: boolean;
  /** Compact conversation dropdown in the toolbar instead of the left panel. */
  conversationsInToolbar?: boolean;
  children?: ReactNode;
}

// Memoized: an embed like Build Studio mounts this as one sibling inside a
// much larger app tree with its own frequently-mutating state (file tree
// selection, artifact reload, viewer scroll/highlight) — without memo, every
// one of those unrelated re-renders also reconciles this entire chat subtree
// (including the input, mid-keystroke), on top of whatever the chat store
// itself is already doing. Safe because every real caller passes only
// primitive props.
/** Something this page failed to do for the conversation — load it, follow or
 *  stop its reply, deliver a tool result, save a rating (ChatState.clientError).
 *  Above the composer, so it shows whatever state the message list is in. */
function ChatClientError({ conversationId }: { conversationId: string }) {
  const error = useChatSelector(conversationId, (s) => s.clientError);
  if (!error) return null;
  return (
    <div data-testid="chat-client-error" className="mx-3 mb-2 flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      <button onClick={() => clearChatError(conversationId)} title="Dismiss" className="shrink-0 rounded px-1 text-rose-200/70 hover:bg-white/10 hover:text-rose-100">
        ×
      </button>
    </div>
  );
}

export const AssistantChatV2 = memo(function AssistantChatV2(props: AssistantChatV2Props) {
  const [currentAgentId, setCurrentAgentId] = useState(props.agentId ?? DEFAULT_AGENT_ID);
  const activeConv = useActiveConversation(currentAgentId);
  const resolvedAgentId = activeConv?.agentId ?? props.agentId ?? DEFAULT_AGENT_ID;
  const conv = useConversations(resolvedAgentId);
  const conversationId = conv.activeId ?? "";
  // Selector-based — this component only needs `running` for the toolbar
  // status indicator; a whole-object subscription would re-render this (and
  // its subtree, absent memoization) on every streamed token.
  const running = useChatSelector(conversationId, (s) => s.running);

  // Opening a conversation loads its (server-sanitized) history and re-attaches
  // to a still-running run — a reloaded tab is just a viewer catching up.
  useEffect(() => {
    if (conversationId) void openConversation(conversationId);
  }, [conversationId]);

  // 049-chat-steering FR-013: while this conversation is on screen, a run
  // finishing in it is not a BACKGROUND finish and must not raise a toast. Any
  // embedder of this component gets the suppression for free, and the moment it
  // unmounts (window closed/minimized, conversation switched) the conversation
  // becomes background again.
  useEffect(() => markViewing(conversationId), [conversationId]);

  // Ensure this agent has an active conversation: select the most recent one, or
  // create the first if the agent has none. (activeByAgent does not auto-fall
  // back to an existing conversation, so without this the chat would hang with
  // no conversation selected.)
  useEffect(() => {
    if (!conv.loaded || conv.activeId) return;
    const t = setTimeout(() => {
      if (conv.conversations.length > 0) {
        const newest = [...conv.conversations].sort((a, b) => b.createdAt - a.createdAt)[0];
        void selectConversation(newest.id);
      } else {
        void newConversation(resolvedAgentId);
      }
    }, 0);
    return () => clearTimeout(t);
  }, [conv.loaded, conv.activeId, conv.conversations, resolvedAgentId]);

  // The composer's target before this view has one: the agent's active
  // conversation once loaded — never a new one just because the list is late.
  const ensureConversation = useCallback(() => conversationForSend(resolvedAgentId), [resolvedAgentId]);

  const settings = useOSStore((s) => s.settings);
  const chatFontSize = settings.chatFontSize ?? 15;
  const chatStyle: React.CSSProperties = {
    ["--bos-chat-font" as string]: chatFontCss(settings.chatFont ?? "system"),
    ["--bos-chat-font-size" as string]: `${chatFontSize}px`,
    ["--bos-chat-code-font-size" as string]: `${Math.max(11, chatFontSize - 1)}px`,
  };

  const showConversations = props.showConversations ?? true;
  const useToolbar = Boolean(props.conversationsInToolbar) && !props.allGroups;
  const showLeftPanel = showConversations && !useToolbar;
  const showToolbar = props.allGroups || useToolbar;

  return (
    <CardScopeProvider scope={`${resolvedAgentId}:${conversationId}`}>
      <div className="flex h-full bg-[#0f1117] text-white/90" data-bos-chat data-testid="assistant-v2" style={chatStyle}>
        <FrontendToolsV2 conversationId={conversationId} />
        {props.children}
        {showLeftPanel &&
          (props.allGroups ? (
            <ConversationPanel currentAgentId={currentAgentId} onPickAgent={setCurrentAgentId} />
          ) : (
            <ConversationPanel agentId={resolvedAgentId} />
          ))}
        <div className="flex min-w-0 flex-1 flex-col">
          {showToolbar && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-white/[0.03] px-2 py-1 text-[11px]">
              {props.allGroups ? <AgentSelector agentId={currentAgentId} /> : <ConversationSelector agentId={resolvedAgentId} />}
              <FeatureBranchSelector agentId={props.allGroups ? currentAgentId : resolvedAgentId} />
              <span className="ml-auto flex items-center gap-1.5">
                {running ? (
                  // 049-chat-steering: the mockup's "running" pill. Carries a
                  // testid because its presence/absence is the assertion for
                  // "is this conversation executing right now?".
                  <span
                    data-testid="chat-running-pill"
                    className="inline-flex items-center gap-1.5 rounded-full bg-emerald-400/15 px-2 py-0.5 text-emerald-300"
                  >
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                    running
                  </span>
                ) : (
                  <>
                    <CheckCircle2 size={12} className="text-emerald-400" />
                    <span className="text-white/45">Ready</span>
                  </>
                )}
              </span>
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <div className="pointer-events-none absolute right-3 top-2 z-10 flex flex-col items-end gap-1">
              <SelfImproveIndicator key={conversationId} conversationId={conversationId} />
            </div>
            <MessageListV2 conversationId={conversationId} agentId={resolvedAgentId} initialLabel={props.initialLabel} />
          </div>
          <ChatClientError conversationId={conversationId} />
          <ChatInputV2
            conversationId={conversationId}
            agentId={resolvedAgentId}
            ensureConversation={ensureConversation}
          />
        </div>
        {props.showInfo && <InfoPanelV2 agentId={resolvedAgentId} conversationId={conversationId} />}
      </div>
    </CardScopeProvider>
  );
});
