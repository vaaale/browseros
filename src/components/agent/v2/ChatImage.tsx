"use client";

import { parseUrlOrNull } from "@/lib/safe-parse";

export function ChatImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const source = src?.trim();
  if (!source || source.includes("\\") || /[\t\n\r]/.test(source)) return <span>{alt}</span>;
  const url = parseUrlOrNull(source.startsWith("//") ? `https:${source}` : source);
  const proxied = url && (url.protocol === "http:" || url.protocol === "https:")
    ? `/api/media-proxy?scope=chat&src=${encodeURIComponent(url.href)}`
    : !url && source.startsWith("/api/fs/raw?") ? source : undefined;
  if (!proxied) return <span>{alt}</span>;
  // eslint-disable-next-line @next/next/no-img-element -- chat media is already served by BOS
  return <img src={proxied} alt={alt ?? ""} title={title} referrerPolicy="no-referrer" />;
}
