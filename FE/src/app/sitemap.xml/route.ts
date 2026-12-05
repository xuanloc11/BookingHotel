import { buildSitemapIndex, sitemapErrorResponse, sitemapXmlResponse } from "@/lib/sitemap";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    return sitemapXmlResponse(await buildSitemapIndex());
  } catch {
    return sitemapErrorResponse(503);
  }
}
