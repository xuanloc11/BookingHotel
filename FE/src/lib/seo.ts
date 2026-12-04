import type { Metadata } from "next";

const DEFAULT_SITE_ORIGIN = "https://booking.xloc.id.vn";

// A configured origin keeps canonical URLs independent of untrusted Host headers.
export function getSiteOrigin(): string {
  const configured = process.env.SITE_URL?.trim() || DEFAULT_SITE_ORIGIN;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error("SITE_URL must be an absolute HTTP(S) origin.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash) {
    throw new Error("SITE_URL must be an HTTP(S) origin without credentials, path, query or fragment.");
  }
  return url.origin;
}

export function siteUrl(path: string): string {
  const origin = getSiteOrigin();
  const url = new URL(path, origin);
  if (!path.startsWith("/") || url.origin !== origin) {
    throw new Error("SEO paths must stay within the configured site origin.");
  }
  return url.href;
}

export const NO_INDEX_METADATA: Metadata = {
  robots: { index: false, follow: false },
};
