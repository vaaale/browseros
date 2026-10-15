"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ImageUp, Loader2 } from "lucide-react";
import { WALLPAPERS, wallpaperToCss } from "@/os/wallpapers";
import { CHAT_FONTS, CHAT_FONT_SIZES, chatFontCss } from "@/os/chat-fonts";
import { chromeBackground, MAX_CHROME_BLUR, WALLPAPER_DIR } from "@/os/chrome";
import type { OSSettings } from "@/os/types";
import { useOSStore } from "@/store/os-provider";
import { fsClient, settingsClient } from "@/lib/os-client";
import { Switch } from "@/components/ui/Switch";

/** Image types the wallpaper upload accepts, and the size it stops at. The
 *  server is the final authority — these exist so an obviously-wrong file is
 *  refused in place instead of after a pointless round trip (FR-004). */
const ALLOWED_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_UPLOAD_MB = 10;

/** Dragging a range fires onChange per pointer move. The store update has to be
 *  immediate — it IS the live preview — but every PATCH is a read plus an atomic
 *  rewrite of settings.json, so the write is coalesced onto the trailing edge of
 *  the drag rather than run ~60 times a second. */
const PERSIST_DEBOUNCE_MS = 250;

export function AppearanceTab() {
  const settings = useOSStore((s) => s.settings);
  const applySettings = useOSStore((s) => s.applySettings);
  const [imageUrl, setImageUrl] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const apply = (patch: Partial<OSSettings>) => {
    applySettings(patch);
    void settingsClient.patch(patch);
  };

  const pendingRef = useRef<Partial<OSSettings>>({});
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const patch = pendingRef.current;
    pendingRef.current = {};
    if (Object.keys(patch).length > 0) void settingsClient.patch(patch);
  }, []);

  // Also the unmount path: closing Settings mid-drag must not drop the last value.
  useEffect(() => flush, [flush]);

  const applyLive = useCallback(
    (patch: Partial<OSSettings>) => {
      applySettings(patch);
      pendingRef.current = { ...pendingRef.current, ...patch };
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(flush, PERSIST_DEBOUNCE_MS);
    },
    [applySettings, flush],
  );

  const handleFile = async (file: File | null | undefined) => {
    if (!file) return;
    setUploadError(null);
    if (!ALLOWED_TYPES.includes(file.type)) {
      setUploadError(`"${file.name}" is not a supported image — use PNG, JPEG or WebP.`);
      return;
    }
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      setUploadError(`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is ${MAX_UPLOAD_MB} MB.`);
      return;
    }
    setUploading(true);
    try {
      const res = await fsClient.upload(WALLPAPER_DIR, [file]);
      // Always the path the server says it wrote, never one composed here: the
      // upload endpoint renames around collisions, so a second file with the
      // same name lands beside the first instead of replacing it.
      const written = res.uploaded[0];
      if (!written) throw new Error("The upload was accepted but the server returned no file path.");
      apply({ wallpaper: written });
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };

  const uiOpacity = settings.uiOpacity ?? 100;
  const frostedGlass = settings.frostedGlass ?? true;
  const frostedGlassBlur = settings.frostedGlassBlur ?? 12;
  const chrome = chromeBackground(settings);
  const uploadedActive = settings.wallpaper.startsWith(`${WALLPAPER_DIR}/`);

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Wallpaper</h3>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3">
          {WALLPAPERS.map((w) => {
            const active = settings.wallpaper === w.id;
            return (
              <button
                key={w.id}
                onClick={() => apply({ wallpaper: w.id })}
                className={`relative h-20 overflow-hidden rounded-lg border transition-all ${active ? "border-white ring-2 ring-white/40" : "border-white/10 hover:border-white/30"}`}
                style={{ background: w.css }}
                title={w.name}
              >
                {active && (
                  <span className="absolute right-1 top-1 rounded-full bg-black/60 p-0.5">
                    <Check size={12} />
                  </span>
                )}
                <span className="absolute bottom-1 left-2 text-[11px] font-medium drop-shadow">{w.name}</span>
              </button>
            );
          })}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <input
            value={imageUrl}
            onChange={(e) => setImageUrl(e.target.value)}
            placeholder="Image URL or VFS path (/Pictures/bg.png)"
            className="min-w-0 flex-1 rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30"
          />
          <button
            onClick={() => imageUrl.trim() && apply({ wallpaper: imageUrl.trim() })}
            className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20"
          >
            Use image
          </button>
        </div>

        {/* Upload: the picker and the drop zone are one control, and both routes
            end in handleFile — a dropped file is a picked file (FR-003). */}
        <div
          data-testid="appearance-dropzone"
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void handleFile(e.dataTransfer.files[0]);
          }}
          className={`mt-3 cursor-pointer rounded-lg border border-dashed p-4 text-center transition-colors ${
            dragging ? "border-white/40 bg-white/[0.06]" : "border-white/20 bg-black/20 hover:border-white/30"
          }`}
        >
          {uploadedActive && (
            <div
              className="mx-auto mb-2 h-12 w-24 rounded border border-white/10"
              style={{ background: wallpaperToCss(settings.wallpaper, "cover") }}
              title={settings.wallpaper}
            />
          )}
          <div className="flex items-center justify-center gap-2 text-xs font-medium text-white/80">
            {uploading ? <Loader2 size={13} className="animate-spin" /> : <ImageUp size={13} />}
            {uploading ? "Uploading…" : "Upload image"}
          </div>
          <div className="mt-1 text-[11px] text-white/40">
            {uploadedActive
              ? `Using ${settings.wallpaper} — click or drop to replace`
              : `Click to browse, or drag & drop an image (PNG / JPEG / WebP, max ${MAX_UPLOAD_MB} MB)`}
          </div>
          <input
            ref={fileInputRef}
            data-testid="appearance-upload-input"
            type="file"
            accept={ALLOWED_TYPES.join(",")}
            hidden
            onChange={(e) => {
              void handleFile(e.target.files?.[0]);
              // Let the same file be picked again after a rejection.
              e.target.value = "";
            }}
          />
        </div>
        {uploadError && (
          <p data-testid="appearance-upload-error" className="mt-2 text-[11px] text-[#ff5f57]">
            {uploadError}
          </p>
        )}

        <div className="mt-3 flex items-center gap-4 text-xs text-white/70">
          <span>Fit:</span>
          {(["cover", "contain"] as const).map((fit) => (
            <label key={fit} className="flex cursor-pointer items-center gap-1">
              <input type="radio" name="fit" checked={settings.wallpaperFit === fit} onChange={() => apply({ wallpaperFit: fit })} />
              {fit}
            </label>
          ))}
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">UI transparency</h3>
        <div className="flex items-center gap-3">
          <input
            data-testid="appearance-ui-opacity"
            aria-label="UI transparency"
            type="range"
            min={0}
            max={100}
            value={uiOpacity}
            onChange={(e) => applyLive({ uiOpacity: Number(e.target.value) })}
            className="min-w-0 flex-1 accent-[#5b8cff]"
          />
          <span className="w-11 text-right text-xs tabular-nums text-white/50">{uiOpacity}%</span>
        </div>
        <p className="mt-1.5 text-[11px] leading-snug text-white/40">
          How see-through the window chrome is over the wallpaper. 100% is fully opaque (the default); lower values stop at a
          readability floor so text on the chrome stays legible.
        </p>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Frosted glass</h3>
        <div className="flex items-center gap-3">
          <Switch
            checked={frostedGlass}
            label="Frosted glass"
            data-testid="appearance-frosted-toggle"
            onChange={(next) => apply({ frostedGlass: next })}
            onClassName=""
            onStyle={{ background: settings.accent }}
          />
          <span className="text-xs text-white/70">Blur the wallpaper behind the chrome</span>
        </div>
        {frostedGlass && (
          <div className="mt-3 flex items-center gap-3 pl-1">
            <input
              data-testid="appearance-frosted-blur"
              aria-label="Frosted glass blur radius"
              type="range"
              min={0}
              max={MAX_CHROME_BLUR}
              value={frostedGlassBlur}
              onChange={(e) => applyLive({ frostedGlassBlur: Number(e.target.value) })}
              className="min-w-0 flex-1 accent-[#5b8cff]"
            />
            <span className="w-11 text-right text-xs tabular-nums text-white/50">{frostedGlassBlur}px</span>
          </div>
        )}
        <p className="mt-1.5 text-[11px] leading-snug text-white/40">
          Composes with transparency: transparency decides how much wallpaper shows through the chrome, the blur decides whether it
          looks sharp or frosted.
        </p>
        {frostedGlass && uiOpacity === 100 && (
          <p data-testid="appearance-frosted-noop" className="mt-1.5 text-[11px] leading-snug text-amber-100/70">
            Nothing to blur at 100% transparency — an opaque surface hides the wallpaper behind it. Lower the transparency slider to
            see the frosted effect.
          </p>
        )}
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Accent</h3>
        <input
          type="color"
          value={settings.accent}
          onChange={(e) => apply({ accent: e.target.value })}
          className="h-8 w-16 cursor-pointer rounded border border-white/10 bg-transparent"
        />
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Chat text</h3>
        <div className="flex flex-wrap items-center gap-4 text-xs text-white/70">
          <label className="flex items-center gap-2">
            <span>Font</span>
            <select
              value={settings.chatFont ?? "system"}
              onChange={(e) => apply({ chatFont: e.target.value })}
              className="rounded border border-white/10 bg-black/30 px-2 py-1 text-xs text-white outline-none focus:border-white/30"
            >
              {CHAT_FONTS.map((f) => (
                <option key={f.id} value={f.id} className="bg-neutral-900">
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <span>Size</span>
            <select
              value={settings.chatFontSize ?? 15}
              onChange={(e) => apply({ chatFontSize: Number(e.target.value) })}
              className="rounded border border-white/10 bg-black/30 px-2 py-1 text-xs text-white outline-none focus:border-white/30"
            >
              {CHAT_FONT_SIZES.map((s) => (
                <option key={s} value={s} className="bg-neutral-900">
                  {s}px
                </option>
              ))}
            </select>
          </label>
        </div>
        <div
          className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3 text-white/85"
          style={{ fontFamily: chatFontCss(settings.chatFont ?? "system"), fontSize: `${settings.chatFontSize ?? 15}px` }}
        >
          The quick brown fox jumps over the lazy dog. Code and other blocks are shown with syntax highlighting in a monospace font.
        </div>
      </div>

      {/* Live preview: the wallpaper as the desktop paints it, with a chrome
          swatch over it drawn by the same helper Window.tsx uses (FR-012). */}
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Live preview</h3>
        <div
          className="flex h-28 items-center justify-center overflow-hidden rounded-xl border border-white/10"
          style={{ background: wallpaperToCss(settings.wallpaper, settings.wallpaperFit) }}
        >
          <div
            data-testid="appearance-preview-chrome"
            className="rounded-lg border border-white/10 px-6 py-4 text-xs text-white/80 shadow-2xl"
            style={{
              background: chrome.background,
              backdropFilter: chrome.backdropFilter,
              WebkitBackdropFilter: chrome.backdropFilter,
            }}
          >
            Window chrome
          </div>
        </div>
      </div>
    </div>
  );
}
