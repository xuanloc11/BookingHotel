import { siteUrl } from "@/lib/seo";
import type { Hotel } from "@/types/hotel";

export function hotelPlainText(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
    : "";
}

export function getHotelCanonicalUrl(hotel: Pick<Hotel, "id" | "slug">): string {
  // Keep nonblank legacy slugs intact: trimming changes the URL the API resolves.
  const slug = typeof hotel.slug === "string" && hotel.slug.trim()
    ? hotel.slug
    : String(hotel.id);
  return siteUrl(`/hotel/${encodeURIComponent(slug)}/`);
}

export function hotelImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
