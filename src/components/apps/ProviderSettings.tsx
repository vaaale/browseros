"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, CheckCircle2, XCircle, RefreshCw, KeyRound, Link as LinkIcon, AlertTriangle, HelpCircle, CircleOff } from "lucide-react";
import { PROVIDERS, PROVIDER_LIST, defaultMaxContinuations, familyOf, type ProviderType, type EmbedAvailability, type TokenCountingMode } from "@/lib/agent/provider-meta";
import { newestRequest } from "@/lib/newest-request";
import { SAMPLING_CAPABILITY, type Sampling } from "@/lib/agent/sampling";
import { REASONING_CAPABILITY, REASONING_EFFORTS, REASONING_EFFORT_LABELS, type ReasoningEffort } from "@/lib/agent/reasoning";

interface ConfigView {
  provider: ProviderType;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maxTokens?: number;
  maxInputTokens?: number;
  /** Absent = the endpoint's default (spec 056). */
  maxContinuations?: number;
  /** Sampling defaults for this provider (060). The lowest precedence: a run
   *  and a `runOptions` hook both beat these. */
  sampling?: Sampling;
  /** The default reasoning effort (065). Absent = none is asked for. */
  reasoningEffort?: ReasoningEffort;
  /** 022 Amendment A — absent = auto. */
  tokenCounting?: TokenCountingMode;
  /** What the server knows about this provider's token counting. */
  countingStatus?: "supported" | "unsupported" | "unknown";
  embedBaseUrl: string;
  hasEmbeddingKey: boolean;
  embedModel: string;
  embeddingsEnabled: boolean;
}

const EMBED_STATUS: Record<EmbedAvailability, { label: string; className: string }> = {
  available: { label: "embeddings: available", className: "text-emerald-300" },
  unsupported: { label: "embeddings: not supported from this endpoint", className: "text-amber-300" },
  unknown: { label: "embeddings: status unknown — test the connection", className: "text-white/50" },
};

/** States the default for the endpoint being edited — the same rule the server
 *  applies (provider-meta.ts), so the two cannot disagree. */
function continuationsPlaceholder(provider: ProviderType, baseUrl: string): string {
  const n = defaultMaxContinuations(provider, baseUrl);
  return n === 0 ? "never (default for this endpoint)" : `up to ${n} times (default) — 0 = never`;
}

// Token counting (022 Amendment A, mockup.html): the status in the subsection's
// header — what the server knows, or what Test connection just learned.
type CountingState = "supported" | "unsupported" | "unknown" | "failed" | "off";

const COUNTING_STATUS: Record<CountingState, { label: string; className: string }> = {
  supported: { label: "counting: supported", className: "text-emerald-300" },
  unsupported: { label: "counting: not supported by this endpoint — estimating", className: "text-amber-300" },
  unknown: { label: "counting: status unknown — test the connection", className: "text-white/50" },
  failed: { label: "counting: failed — see below", className: "text-amber-300" },
  off: { label: "counting: off — estimating", className: "text-white/50" },
};

const COUNTING_MODE_LABELS: Record<TokenCountingMode, string> = {
  auto: "Auto — use it if the endpoint has it",
  on: "On — always",
  off: "Off — estimate",
};

function CountingStatusIcon({ state }: { state: CountingState }) {
  if (state === "supported") return <CheckCircle2 size={13} />;
  if (state === "unsupported" || state === "failed") return <AlertTriangle size={13} />;
  if (state === "off") return <CircleOff size={13} />;
  return <HelpCircle size={13} />;
}

/** The standard counting endpoint for the provider's API (FR-021). */
function countingEndpointPath(provider: ProviderType): string {
  return familyOf(provider) === "anthropic" ? "POST /v1/messages/count_tokens" : "POST /v1/responses/input_tokens";
}

type CountingVerdict =
  | { status: "supported"; tokens: number; endpoint: string }
  | { status: "unsupported"; endpoint: string }
  | { status: "failed"; error: string; endpoint: string }
  | { status: "off" };

function EmbedStatusIcon({ status }: { status: EmbedAvailability }) {
  if (status === "available") return <CheckCircle2 size={13} />;
  if (status === "unsupported") return <AlertTriangle size={13} />;
  return <HelpCircle size={13} />;
}

export function ProviderSettings() {
  const [cfg, setCfg] = useState<ConfigView | null>(null);
  // Why the settings could not be loaded — shown instead of "Loading…".
  const [loadError, setLoadError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const modelRequests = useRef(newestRequest());

  // Embeddings subsection — the base URL / key inputs follow the same
  // "blank = unchanged, type-to-set" contract as the LLM API key above: the
  // resolved (fallback-applied) value comes back from the server, never the
  // raw override, so we track "touched" locally rather than prefilling.
  const [embedUrlDraft, setEmbedUrlDraft] = useState("");
  const [embedUrlTouched, setEmbedUrlTouched] = useState(false);
  const [embedKeyDraft, setEmbedKeyDraft] = useState("");
  const [embedAvailability, setEmbedAvailability] = useState<EmbedAvailability>("unknown");
  const [embedTestError, setEmbedTestError] = useState<string | null>(null);
  // What the last Test connection learned about token counting (022-A); until
  // one runs, the header shows what the server knows (`cfg.countingStatus`).
  const [countingTest, setCountingTest] = useState<CountingVerdict | null>(null);

  // 060 — the declared extended sampling parameters, as ROWS. A row's wire
  // name is the stored key, so a row being typed has no key yet and cannot be
  // derived back out of the saved config.
  const [extendedDraft, setExtendedDraft] = useState<{ name: string; value: string }[]>([]);

  useEffect(() => {
    fetch("/api/agent/provider")
      .then(async (r) => {
        const d = (await r.json()) as { config?: ConfigView; error?: string };
        if (!r.ok || !d.config) throw new Error(d.error ?? `HTTP ${r.status}`);
        setCfg(d.config);
        // Seeded ONCE, from what was saved: after this the rows are the
        // source of truth, because a row being typed has no wire name yet.
        setExtendedDraft(Object.entries(d.config.sampling?.extended ?? {}).map(([name, value]) => ({ name, value: String(value) })));
        setEmbedAvailability(PROVIDERS[d.config.provider]?.embedAvailability ?? "unknown");
      })
      .catch((err: Error) => setLoadError(err.message));
  }, []);

  const fetchModels = useCallback(
    async (provider: ProviderType, baseUrl: string, keyOverride: string) => {
      const isNewest = modelRequests.current.begin();
      setModelsLoading(true);
      setModelsError(null);
      try {
        const params = new URLSearchParams();
        if (baseUrl) params.set("baseUrl", baseUrl);
        if (keyOverride) params.set("apiKey", keyOverride);
        const qs = params.toString();
        const res = await fetch(`/api/agent/provider/models${qs ? `?${qs}` : ""}`);
        const data = (await res.json()) as { models?: string[]; error?: string };
        if (!isNewest()) return;
        setAvailableModels(data.models ?? []);
        setModelsError(data.error ?? null);
      } catch (err) {
        if (!isNewest()) return;
        setAvailableModels([]);
        setModelsError((err as Error).message);
      } finally {
        if (isNewest()) setModelsLoading(false);
      }
    },
    [],
  );

  // Debounced refetch when provider, baseUrl, or unsaved apiKey changes.
  useEffect(() => {
    if (!cfg) return;
    const handle = setTimeout(() => {
      fetchModels(cfg.provider, cfg.baseUrl, apiKey);
    }, 500);
    return () => clearTimeout(handle);
  }, [cfg?.provider, cfg?.baseUrl, apiKey, fetchModels, cfg]);

  if (!cfg) {
    return loadError ? (
      <p className="text-xs text-red-400">Could not load the provider settings: {loadError}</p>
    ) : (
      <p className="text-xs text-white/40">Loading provider settings…</p>
    );
  }

  const meta = PROVIDERS[cfg.provider];

  // Sampling (060). Only the openai-compatible type takes declared extended
  // parameters: it is the one where BOS cannot know what is behind the base
  // URL, so the user is the one who knows. The flag comes from the same table
  // the server filters with, never from a second list here.
  const acceptsExtended = SAMPLING_CAPABILITY[cfg.provider].allowExtended === true;

  // Reasoning (065). Read from the same table the converters filter with, so
  // "does this provider take it?" has one answer, not a second list here.
  const reasoningSupported = REASONING_CAPABILITY[cfg.provider].wire !== null;
  // The sampling parameters this provider refuses while reasoning is on —
  // named here under the labels the Sampling subsection below uses, because
  // the alternative is the user watching their temperature do nothing.
  const reasoningExcludes = (REASONING_CAPABILITY[cfg.provider].excludesSampling ?? [])
    .filter((p) => SAMPLING_CAPABILITY[cfg.provider][p])
    .map((p) => ({ temperature: "Temperature", topP: "Top P", topK: "Top K" } as Record<string, string>)[p] ?? p);
  const extendedRows = extendedDraft;

  const setSampling = (patch: Partial<Sampling>) => setCfg({ ...cfg, sampling: { ...cfg.sampling, ...patch } });

  /** The rows are their OWN state, not derived from `cfg.sampling.extended`.
   *  The wire name is the stored key, so a half-typed row has no key yet —
   *  deriving would make a newly added row vanish on the next render, and
   *  clearing a name to retype it would delete the entry under the cursor. */
  const setExtendedRow = (index: number, patch: { name?: string; value?: string } | null) => {
    const rows = patch === null ? extendedRows.filter((_, i) => i !== index) : extendedRows.map((r, i) => (i === index ? { ...r, ...patch } : r));
    setExtendedRows(rows);
  };

  const setExtendedRows = (rows: { name: string; value: string }[]) => {
    setExtendedDraft(rows);
    const extended: Record<string, string> = {};
    for (const row of rows) if (row.name.trim()) extended[row.name.trim()] = row.value;
    setSampling({ extended });
  };

  const onProviderChange = (provider: ProviderType) => {
    const m = PROVIDERS[provider];
    setCfg({
      ...cfg,
      provider,
      model: m.defaultModel,
      baseUrl: m.defaultBaseUrl ?? "",
      embedModel: m.defaultEmbedModel ?? "",
    });
    setStatus(null);
    setAvailableModels([]);
    setModelsError(null);
    setEmbedUrlDraft("");
    setEmbedUrlTouched(false);
    setEmbedKeyDraft("");
    setEmbedTestError(null);
    setEmbedAvailability(m.embedAvailability);
    setCountingTest(null);
  };

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch("/api/agent/provider", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: cfg.provider,
          model: cfg.model,
          baseUrl: cfg.baseUrl,
          // `null` clears the field (provider default), otherwise send the number.
          maxTokens: cfg.maxTokens ?? null,
          maxInputTokens: cfg.maxInputTokens ?? null,
          // `null` = the endpoint's default; 0 is a real value (never continue).
          maxContinuations: cfg.maxContinuations ?? null,
          // Sent whole (060): the declared parameters ARE the set, so removing
          // the last row must clear it rather than leave the old one stored.
          sampling: cfg.sampling ?? {},
          // `null` clears it (065); the server refuses anything that is not a
          // level rather than reading it as "none".
          reasoningEffort: cfg.reasoningEffort ?? null,
          // `null` = auto (022-A); the server refuses anything that is not a mode.
          tokenCounting: cfg.tokenCounting ?? null,
          ...(apiKey ? { apiKey } : {}),
          embeddings: {
            // Model is always known raw (bound directly, like the main model
            // field) — always send it. Base URL / key are only sent when the
            // user actually touched them this session (per-field fallback).
            model: cfg.embedModel,
            ...(embedUrlTouched ? { baseUrl: embedUrlDraft } : {}),
            ...(embedKeyDraft ? { apiKey: embedKeyDraft } : {}),
          },
        }),
      }).then((r) => r.json());
      if (res.error) setStatus({ ok: false, msg: res.error });
      else {
        setCfg(res.config);
        setApiKey("");
        setEmbedUrlDraft("");
        setEmbedUrlTouched(false);
        setEmbedKeyDraft("");
        setStatus({ ok: true, msg: "Saved." });
      }
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setStatus(null);
    try {
      const res = await fetch("/api/agent/provider/test", { method: "POST" }).then((r) => r.json());
      setStatus(
        res.ok
          ? { ok: true, msg: `Connected to ${res.provider} (${res.model}). Reply: ${res.sample || "—"}` }
          : { ok: false, msg: res.error || "Test failed" },
      );
      if (res.embeddings) {
        setEmbedAvailability(res.embeddings.available ? "available" : "unsupported");
        setEmbedTestError(res.embeddings.available ? null : res.embeddings.error ?? null);
      }
      setCountingTest(res.counting ?? null);
    } finally {
      setTesting(false);
    }
  };

  const refreshModels = () => fetchModels(cfg.provider, cfg.baseUrl, apiKey);

  const countingMode: TokenCountingMode = cfg.tokenCounting ?? "auto";
  const countingState: CountingState =
    countingMode === "off" ? "off" : countingTest ? (countingTest.status === "off" ? "off" : countingTest.status) : cfg.countingStatus ?? "unknown";
  const countingStatusMeta = COUNTING_STATUS[countingState];
  const countingPath = countingEndpointPath(cfg.provider);

  const embedKeySet = cfg.hasEmbeddingKey || !!embedKeyDraft;
  const embedStatusMeta = EMBED_STATUS[embedAvailability];

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[120px_1fr] items-center gap-2">
        <label className="text-xs text-white/60">Provider</label>
        <select
          value={cfg.provider}
          onChange={(e) => onProviderChange(e.target.value as ProviderType)}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        >
          {PROVIDER_LIST.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>

        <label className="text-xs text-white/60">Model</label>
        <div className="flex items-center gap-1.5">
          <input
            list="provider-models"
            value={cfg.model}
            onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
            placeholder={meta.defaultModel}
            className="flex-1 rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
          />
          <datalist id="provider-models">
            {availableModels.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button
            type="button"
            onClick={refreshModels}
            disabled={modelsLoading}
            title="Refresh model list"
            className="flex items-center gap-1 rounded border border-white/10 bg-black/20 px-2 py-1.5 text-xs hover:bg-white/10 disabled:opacity-40"
          >
            {modelsLoading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          </button>
        </div>

        <span />
        <p className="text-[11px] text-white/40">
          {modelsLoading
            ? "Loading models…"
            : modelsError
              ? <span className="text-amber-300/80">Couldn’t fetch models: {modelsError}</span>
              : availableModels.length > 0
                ? `${availableModels.length} model${availableModels.length === 1 ? "" : "s"} available — start typing to filter, or enter a custom name.`
                : "No models discovered — you can still type a custom model name."}
        </p>

        <label className="text-xs text-white/60">Base URL</label>
        <input
          value={cfg.baseUrl}
          onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })}
          placeholder={meta.baseUrlPlaceholder}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        />

        <label className="text-xs text-white/60">API key</label>
        <input
          type="password"
          autoComplete="new-password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={cfg.hasApiKey ? "•••••••• (saved — type to replace)" : meta.keyRequired ? "Required" : "Optional for local"}
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        />

        <label className="text-xs text-white/60">Max output tokens</label>
        <input
          type="number"
          min={0}
          value={cfg.maxTokens ?? ""}
          onChange={(e) => setCfg({ ...cfg, maxTokens: e.target.value ? Number(e.target.value) : undefined })}
          placeholder="provider default (leave blank)"
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        />

        <label className="text-xs text-white/60">Context window</label>
        <input
          type="number"
          min={0}
          value={cfg.maxInputTokens ?? ""}
          onChange={(e) => setCfg({ ...cfg, maxInputTokens: e.target.value ? Number(e.target.value) : undefined })}
          placeholder="model default (e.g. 256000)"
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        />

        <label className="text-xs text-white/60">Continue a cut-off reply</label>
        <input
          type="number"
          min={0}
          step={1}
          value={cfg.maxContinuations ?? ""}
          onChange={(e) => setCfg({ ...cfg, maxContinuations: e.target.value === "" ? undefined : Number(e.target.value) })}
          placeholder={continuationsPlaceholder(cfg.provider, cfg.baseUrl)}
          title="A reply cut at the output budget is continued from where it stopped, up to this many times."
          className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
        />
      </div>

      {/* ============ Reasoning subsection (065-reasoning-effort-control) ============ */}
      <div className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Reasoning</h3>
          <span className="rounded bg-white/10 px-1 text-[10px] font-normal text-white/50">default</span>
          <span className="ml-auto text-[11px] text-white/40">applies to all new conversations</span>
        </div>

        {reasoningSupported ? (
          <>
            <div className="grid grid-cols-[120px_1fr] items-center gap-2">
              <label className="text-xs text-white/60">Effort</label>
              <select
                value={cfg.reasoningEffort ?? "none"}
                data-testid="provider-reasoning-effort"
                onChange={(e) => setCfg({ ...cfg, reasoningEffort: e.target.value as ReasoningEffort })}
                className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
              >
                {REASONING_EFFORTS.map((e) => (
                  <option key={e} value={e}>{REASONING_EFFORT_LABELS[e]}</option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-[120px_1fr] items-start gap-2">
              <span />
              <p className="text-[11px] leading-relaxed text-white/40">
                How hard the model thinks before producing its final answer. Higher effort reasons more thoroughly but takes
                longer and may cost more. Any conversation can override this from the control above its composer.
                {reasoningExcludes.length > 0 && cfg.reasoningEffort && cfg.reasoningEffort !== "none" ? (
                  <>
                    {" "}
                    <span className="text-amber-200/80">
                      {meta.label} does not accept {reasoningExcludes.join(", ")} while reasoning is on, so those are
                      dropped from each request and listed on the run.
                    </span>
                  </>
                ) : null}
              </p>
            </div>
          </>
        ) : (
          <p className="text-[11px] leading-relaxed text-white/40">
            Not applicable — {meta.label} has no reasoning-effort control. The setting is kept, and applies again if you
            switch back to a provider that has one.
          </p>
        )}
      </div>

      {/* ============ Sampling subsection (060-scoped-model-turn) ============ */}
      <div className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Sampling</h3>
          <span className="ml-auto text-[11px] text-white/40">only what this provider accepts is sent</span>
        </div>

        <div className="space-y-2">
          <div className="grid grid-cols-[120px_1fr] items-center gap-2">
            <label className="text-xs text-white/60">Temperature</label>
            <input
              type="number"
              min={0}
              step={0.1}
              value={cfg.sampling?.temperature ?? ""}
              onChange={(e) => setSampling({ temperature: e.target.value === "" ? undefined : Number(e.target.value) })}
              placeholder="the provider's own default"
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
            />

            <label className="text-xs text-white/60">Top P</label>
            <input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={cfg.sampling?.topP ?? ""}
              onChange={(e) => setSampling({ topP: e.target.value === "" ? undefined : Number(e.target.value) })}
              placeholder="the provider's own default"
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
            />
          </div>

          {acceptsExtended ? (
            <div className="space-y-2 border-t border-white/10 pt-2">
              <p className="text-[11px] leading-relaxed text-white/40">
                An OpenAI-compatible endpoint may be llama.cpp, vLLM or a stricter gateway, and they genuinely differ —
                repetition penalty is <code className="text-white/60">repeat_penalty</code> on one and{" "}
                <code className="text-white/60">repetition_penalty</code> on another. BOS sends a parameter only if you
                declare it here. Declaring a name does not validate its value: a value this server refuses is reported
                by the server.
              </p>
              {extendedRows.map((row, i) => (
                <div key={i} className="grid grid-cols-[120px_1fr] items-center gap-2">
                  <input
                    value={row.name}
                    onChange={(e) => setExtendedRow(i, { name: e.target.value })}
                    placeholder="wire name"
                    className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
                  />
                  <div className="flex items-center gap-2">
                    <input
                      value={row.value}
                      onChange={(e) => setExtendedRow(i, { value: e.target.value })}
                      placeholder="value"
                      className="flex-1 rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
                    />
                    <button
                      onClick={() => setExtendedRow(i, null)}
                      className="rounded border border-white/10 px-2 py-1.5 text-xs text-white/60 hover:bg-white/5"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
              <button
                onClick={() => setExtendedRows([...extendedRows, { name: "", value: "" }])}
                className="rounded border border-white/10 px-2 py-1.5 text-xs text-white/60 hover:bg-white/5"
              >
                Add parameter
              </button>
            </div>
          ) : (
            <p className="border-t border-white/10 pt-2 text-[11px] leading-relaxed text-white/40">
              {PROVIDERS[cfg.provider].label} accepts a fixed set of parameters, so there is nothing to declare. Anything
              it does not accept is dropped and listed on the run rather than sent.
            </p>
          )}
        </div>
      </div>

      {/* ============ Token counting subsection (022 Amendment A — mockup.html) ============ */}
      <div className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Token counting</h3>
          <span className="rounded border border-dashed border-sky-400/40 bg-sky-400/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-sky-300">
            new
          </span>
          <span data-testid="provider-counting-status" className={`ml-auto flex items-center gap-1 text-[11px] ${countingStatusMeta.className}`}>
            <CountingStatusIcon state={countingState} />
            {countingStatusMeta.label}
          </span>
        </div>

        <div className="space-y-2">
          <div className="grid grid-cols-[120px_1fr] items-center gap-2">
            <label className="text-xs text-white/60">Counting</label>
            <select
              value={countingMode}
              data-testid="provider-token-counting"
              onChange={(e) => {
                setCfg({ ...cfg, tokenCounting: e.target.value as TokenCountingMode });
                setCountingTest(null);
              }}
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
            >
              {(Object.keys(COUNTING_MODE_LABELS) as TokenCountingMode[]).map((m) => (
                <option key={m} value={m}>{COUNTING_MODE_LABELS[m]}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-[120px_1fr] items-start gap-2">
            <span />
            <p className="text-[11px] leading-relaxed text-white/40">
              {countingState === "off" ? (
                <>Compaction estimates requests at about 4 characters per token and never asks the endpoint to count.</>
              ) : countingState === "unsupported" ? (
                <>
                  <code className="text-white/60">{countingPath}</code> answered 404, so compaction estimates requests at about 4
                  characters per token. JSON-heavy tool results cost more than that — up to ~45% more on the models measured — and
                  compaction keeps a wide margin for them.
                </>
              ) : countingState === "unknown" ? (
                <>
                  Compaction will measure requests with <code className="text-white/60">{countingPath}</code> if this endpoint serves it,
                  and estimate (about 4 characters per token) if it answers 404.{" "}
                  <span className="text-white/60">Test connection</span> checks now.
                </>
              ) : countingMode === "on" ? (
                <>
                  Compaction measures every request with <code className="text-white/60">{countingPath}</code>. With counting{" "}
                  <span className="text-white/60">On</span>, a request that cannot be counted fails its turn rather than being estimated.
                </>
              ) : (
                <>
                  Compaction measures each request with the provider&apos;s own count —{" "}
                  <code className="text-white/60">{countingPath}</code>
                  {familyOf(cfg.provider) === "anthropic" ? "" : " on the base URL above"} — so a request it judges to fit does fit.
                  Images, tools and the {familyOf(cfg.provider) === "anthropic" ? "system prompt" : "chat template"} are counted exactly.
                  {countingTest?.status === "supported" ? (
                    <>
                      {" "}Last test: a probe request counted <span className="text-white/60">{countingTest.tokens.toLocaleString("en-US")} tokens</span>.
                    </>
                  ) : null}
                </>
              )}
            </p>
          </div>
          {countingTest?.status === "failed" && (
            <p data-testid="provider-counting-error" className="text-[11px] text-amber-300/80">
              Could not count at {countingTest.endpoint}: {countingTest.error}
              {countingMode === "on"
                ? " With counting On, every turn will fail until this works — choose Auto to estimate when the endpoint does not count."
                : ""}
            </p>
          )}
        </div>
      </div>

      {/* ============ Embeddings subsection (028-memory-curation-retrieval) ============ */}
      <div className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-white/50">Embeddings</h3>
          <span className="rounded border border-dashed border-sky-400/40 bg-sky-400/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-sky-300">
            new
          </span>
          <span className={`ml-auto flex items-center gap-1 text-[11px] ${embedStatusMeta.className}`}>
            <EmbedStatusIcon status={embedAvailability} />
            {embedStatusMeta.label}
          </span>
        </div>

        <div className="space-y-2">
          <div className="grid grid-cols-[120px_1fr] items-center gap-2">
            <label className="text-xs text-white/60">Base URL</label>
            <input
              value={embedUrlDraft}
              onChange={(e) => {
                setEmbedUrlDraft(e.target.value);
                setEmbedUrlTouched(true);
              }}
              placeholder={`Uses: ${cfg.embedBaseUrl || "(none set above)"}`}
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
            />
          </div>
          <div className="grid grid-cols-[120px_1fr] items-start gap-2">
            <span />
            <p className="text-[11px] text-white/40">
              {embedUrlTouched && embedUrlDraft
                ? "Custom endpoint — requests go to the URL above, not the LLM base URL."
                : "Leave blank to use the LLM provider's base URL above."}
            </p>
          </div>

          <div className="grid grid-cols-[120px_1fr] items-center gap-2">
            <label className="text-xs text-white/60">API key</label>
            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="new-password"
                value={embedKeyDraft}
                onChange={(e) => setEmbedKeyDraft(e.target.value)}
                placeholder={embedKeySet ? "•••••••• (set — type to replace)" : "Blank — uses the LLM provider's API key"}
                className="flex-1 rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
              />
              <span className="shrink-0 text-[11px]">
                {embedKeySet ? (
                  <span className="flex items-center gap-1 text-emerald-300">
                    <KeyRound size={12} /> set
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-white/40">
                    <LinkIcon size={12} /> fallback
                  </span>
                )}
              </span>
            </div>
          </div>
          <div className="grid grid-cols-[120px_1fr] items-start gap-2">
            <span />
            <p className="text-[11px] text-white/40">
              {embedKeySet
                ? "A separate embedding key is in use. Stored as a secret; the value is never displayed."
                : "Leave blank to use the LLM provider's API key above."}
            </p>
          </div>

          <div className="grid grid-cols-[120px_1fr] items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-white/60">
              Model
              <span className="rounded bg-white/10 px-1 text-[10px] font-normal text-white/50">required</span>
            </label>
            <input
              value={cfg.embedModel}
              onChange={(e) => setCfg({ ...cfg, embedModel: e.target.value })}
              placeholder={meta.embedModelPlaceholder || meta.defaultEmbedModel || "embedding model"}
              className="rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
            />
          </div>
          <div className="grid grid-cols-[120px_1fr] items-start gap-2">
            <span />
            <p className="text-[11px] text-white/40">
              {cfg.embedModel && cfg.embedModel !== meta.defaultEmbedModel ? (
                <>Custom model — <code className="text-white/60">{cfg.embedModel}</code> in use.</>
              ) : meta.defaultEmbedModel ? (
                <>Required — defaults to <code className="text-white/60">{meta.defaultEmbedModel}</code> for {meta.label}.</>
              ) : (
                <span className="text-amber-200/80">{meta.embedModelNote || "Required — set a model served by your endpoint."}</span>
              )}
            </p>
          </div>
          {embedTestError && (
            <p className="text-[11px] text-amber-300/80">{embedTestError}</p>
          )}
        </div>
      </div>
      {/* ============ /Embeddings ============ */}

      <div className="flex items-center gap-2">
        <button
          onClick={save}
          disabled={saving}
          className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          onClick={test}
          disabled={testing}
          className="flex items-center gap-1 rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40"
        >
          {testing && <Loader2 size={13} className="animate-spin" />} Test connection
        </button>
        {status && (
          <span className={`flex items-center gap-1 text-xs ${status.ok ? "text-emerald-300" : "text-red-300"}`}>
            {status.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
            {status.msg}
          </span>
        )}
      </div>
      <p className="text-[11px] text-white/40">
        Used by the Assistant chat, sub-agents, memory reflection, and the dev harness fallback. The{" "}
        <span className="text-white/60">embeddings</span>{" "}endpoint powers dense (semantic) memory retrieval; if the
        provider can&apos;t serve embeddings, retrieval degrades to keyword + recency + importance.
      </p>
    </div>
  );
}
