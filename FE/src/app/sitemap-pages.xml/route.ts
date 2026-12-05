import { buildPagesSitemap, sitemapErrorResponse, sitemapXmlResponse } from "@/lib/sitemap";

export const dynamic = "force-dynamic";

export function GET(): Response {
  try {
    return sitemapXmlResponse(buildPagesSitemap());
  } catch {
    return sitemapErrorResponse(503);
  }
}
