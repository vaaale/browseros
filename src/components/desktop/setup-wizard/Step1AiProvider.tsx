"use client";

import { useEffect, useRef, useState } from "react";
import { PROVIDERS, PROVIDER_LIST, type ProviderType } from "@/lib/agent/provider-meta";
import { REASONING_CAPABILITY, REASONING_EFFORTS, REASONING_EFFORT_LABELS, type ReasoningEffort } from "@/lib/agent/reasoning";
import { responseError } from "@/lib/http/response-error";
import { newestRequest } from "@/lib/newest-request";

interface Props {
  provider: ProviderType;
  model: string;
  baseUrl: string;
  apiKey: string;
  availableModels: string[];
  reasoningEffort: ReasoningEffort;
  onProvider: (p: ProviderType) => void;
  onReasoningEffort: (e: ReasoningEffort) => void;
  onModel: (m: string) => void;
  onBaseUrl: (u: string) => void;
  onApiKey: (k: string) => void;
  onAvailableModels: (m: string[]) => void;
}

export function Step1AiProvider({ provider, model, baseUrl, apiKey, availableModels, reasoningEffort, onProvider, onModel, onBaseUrl, onApiKey, onAvailableModels, onReasoningEffort }: Props) {
  const modelRequests = useRef(newestRequest());
  // Why the provider's models could not be listed — without it a refusal (a
  // wrong key, an unreachable URL) is just an empty list.
  const [modelsError, setModelsError] = useState<string | null>(null);
  const meta = PROVIDERS[provider];

  const handleProvider = (p: ProviderType) => {
    onProvider(p);
    onModel(PROVIDERS[p].defaultModel);
    onBaseUrl(PROVIDERS[p].defaultBaseUrl ?? "");
    onAvailableModels([]);
  };

  useEffect(() => {
    const isNewest = modelRequests.current.begin();
    const params = new URLSearchParams();
    if (baseUrl) params.set("baseUrl", baseUrl);
    if (apiKey) params.set("apiKey", apiKey);
    const qs = params.toString();
    void (async () => {
      const r = await fetch(`/api/agent/provider/models${qs ? `?${qs}` : ""}`);
      if (!r.ok) throw new Error(await responseError(r));
      const d = (await r.json()) as { models?: string[]; error?: string };
      if (!isNewest()) return;
      const models = d.models ?? [];
      onAvailableModels(models);
      setModelsError(d.error ?? null);
      if (models.length > 0 && !models.includes(model)) {
        const def = PROVIDERS[provider].defaultModel;
        if (model === def || model === "") onModel(models[0]);
      }
    })().catch((err: Error) => {
      if (!isNewest()) return;
      onAvailableModels([]);
      setModelsError(err.message);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, baseUrl, apiKey]);

  return (
    <div className="space-y-4">
      <p className="text-xs text-white/50">
        Choose your AI provider and enter credentials. This is required — BOS cannot function without an AI model.
      </p>

      <div className="grid grid-cols-[130px_1fr] items-center gap-x-3 gap-y-2.5">
        <label className="text-xs text-white/60">Provider</label>
        <select
          value={provider}
          onChange={(e) => handleProvider(e.target.value as ProviderType)}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none"
        >
          {PROVIDER_LIST.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>

        <label className="text-xs text-white/60">Model</label>
        <div>
          <input
            value={model}
            onChange={(e) => onModel(e.target.value)}
            list="wizard-step1-models"
            className="w-full rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none"
            placeholder="Enter or select a model"
          />
          <datalist id="wizard-step1-models">
            {availableModels.map((m) => <option key={m} value={m} />)}
          </datalist>
          {modelsError && <p className="mt-1 text-[11px] text-amber-300/80">Couldn&apos;t fetch models: {modelsError}</p>}
        </div>

        <label className="text-xs text-white/60">Base URL</label>
        <input
          value={baseUrl}
          onChange={(e) => onBaseUrl(e.target.value)}
          placeholder={meta.baseUrlPlaceholder}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none"
        />

        <label className="text-xs text-white/60">API key</label>
        <input
          type="password"
          autoComplete="new-password"
          value={apiKey}
          onChange={(e) => onApiKey(e.target.value)}
          placeholder={meta.keyRequired ? "Required" : "Optional for local"}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none"
        />

        {/* 065 (Clarify): reasoning effort is chosen here, with the rest of
            the provider, rather than being something to go and discover in
            Settings afterwards. */}
        {REASONING_CAPABILITY[provider].wire !== null && (
          <>
            <label className="text-xs text-white/60">Reasoning effort</label>
            <select
              value={reasoningEffort}
              data-testid="wizard-reasoning-effort"
              onChange={(e) => onReasoningEffort(e.target.value as ReasoningEffort)}
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none"
            >
              {REASONING_EFFORTS.map((e) => (
                <option key={e} value={e}>{REASONING_EFFORT_LABELS[e]}</option>
              ))}
            </select>

            <span />
            <p className="text-[11px] text-white/40">
              How hard the model thinks before answering. The default for every conversation — each one can override it.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
