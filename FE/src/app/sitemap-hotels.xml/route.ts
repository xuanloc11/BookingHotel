import { buildHotelSitemap, parseSitemapShard, sitemapErrorResponse, sitemapXmlResponse } from "@/lib/sitemap";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const shard = parseSitemapShard(request);
  if (shard === null) return sitemapErrorResponse(404);
  try {
    const xml = await buildHotelSitemap(shard);
    return xml === null ? sitemapErrorResponse(404) : sitemapXmlResponse(xml);
  } catch {
    return sitemapErrorResponse(503);
  }
}
