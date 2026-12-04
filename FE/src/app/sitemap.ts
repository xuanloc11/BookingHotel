import type { MetadataRoute } from "next";
import { fetchBackendJson } from "@/lib/api/backend";
import { siteUrl } from "@/lib/seo";

export const dynamic = "force-dynamic";

type HotelSitemapPage = {
  results: Array<{ id: number; slug: string; updated_at: string }>;
  next_after_id: number | null;
};

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const entries: MetadataRoute.Sitemap = [
    { url: siteUrl("/"), changeFrequency: "weekly", priority: 1 },
    { url: siteUrl("/room/"), changeFrequency: "daily", priority: 0.8 },
  ];
  let afterId = 0;
  const seenUrls = new Set(entries.map((entry) => entry.url));
  while (true) {
    const page = await fetchBackendJson<HotelSitemapPage>(
      `/seo/hotels/?after_id=${afterId}&limit=500`,
      { signal: AbortSignal.timeout(10_000) },
    );
    for (const hotel of page.results) {
      if (!Number.isSafeInteger(hotel.id) || hotel.id <= afterId || !hotel.slug ||
        Number.isNaN(Date.parse(hotel.updated_at))) {
        throw new Error("Invalid hotel sitemap response.");
      }
      afterId = hotel.id;
      const url = siteUrl(`/hotel/${encodeURIComponent(hotel.slug)}/`);
      if (seenUrls.has(url)) throw new Error("Duplicate hotel canonical URL in sitemap.");
      seenUrls.add(url);
      entries.push({ url, lastModified: hotel.updated_at, changeFrequency: "weekly", priority: 0.7 });
      // Fail instead of silently omitting hotels if this pilot outgrows one sitemap.
      if (entries.length > 50_000) throw new Error("Split the hotel sitemap before exceeding 50,000 URLs.");
    }
    if (page.next_after_id === null) return entries;
    if (page.results.length === 0 || page.next_after_id !== afterId) {
      throw new Error("Hotel sitemap cursor did not advance.");
    }
  }
}
