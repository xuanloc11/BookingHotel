import { fetchBackendJson } from "@/lib/api/backend";
import { siteUrl } from "@/lib/seo";

export const SITEMAP_SHARD_SIZE = 5_000;

const FEED_PAGE_SIZE = 500;
const MAX_SITEMAP_ENTRIES = 50_000;
const MAX_SITEMAP_BYTES = 50 * 1024 * 1024;
const MAX_HOTEL_FEED_PAGES = SITEMAP_SHARD_SIZE / FEED_PAGE_SIZE;
const MAX_INDEX_FEED_PAGES = Math.ceil((MAX_SITEMAP_ENTRIES - 1) / FEED_PAGE_SIZE);
const XML_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9";

type FeedPage = { results: unknown[]; nextAfterId: number | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSafeShard(value: unknown): value is number {
  return isPositiveId(value) && Number.isSafeInteger(value * SITEMAP_SHARD_SIZE);
}

async function fetchFeedPage(path: string): Promise<FeedPage> {
  const response = await fetchBackendJson<unknown>(path, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!isRecord(response) || !Array.isArray(response.results) ||
    response.results.length > FEED_PAGE_SIZE ||
    (response.next_after_id !== null && !isPositiveId(response.next_after_id))) {
    throw new Error("Invalid sitemap feed page.");
  }
  return { results: response.results, nextAfterId: response.next_after_id };
}

function validateCursor(page: FeedPage, afterId: number): void {
  if (page.nextAfterId !== null &&
    (page.results.length === 0 || page.nextAfterId !== afterId)) {
    throw new Error("Sitemap feed cursor did not advance.");
  }
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&apos;";
    }
  });
}

function xmlLocation(path: string): string {
  const location = siteUrl(path);
  if (location.length >= 2_048) {
    throw new Error("Sitemap location exceeds the protocol limit.");
  }
  return escapeXml(location);
}

function createXmlDocument(root: "urlset" | "sitemapindex") {
  const parts: string[] = [];
  let byteLength = 0;
  const encoder = new TextEncoder();
  const append = (part: string) => {
    byteLength += encoder.encode(part).byteLength;
    if (byteLength > MAX_SITEMAP_BYTES) {
      throw new Error("Sitemap exceeds the protocol size limit.");
    }
    parts.push(part);
  };
  append(`<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="${XML_NAMESPACE}">\n`);
  return {
    append,
    finish(): string {
      append(`</${root}>\n`);
      return parts.join("");
    },
  };
}

// Backend DateTimeField values must retain their actual timestamp and timezone.
// Checking the calendar explicitly avoids Date.parse accepting rollover dates.
function isW3cTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || match[0] !== value) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, timezone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] ||
    Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59) {
    return false;
  }
  if (timezone !== "Z" &&
    (Number(timezone.slice(1, 3)) > 23 || Number(timezone.slice(4, 6)) > 59)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function parseSitemapShard(request: Request): number | null {
  // A single spelling prevents duplicate sitemap URLs for encoded query aliases.
  const match = /^\?shard=([1-9][0-9]*)$/.exec(new URL(request.url).search);
  if (!match) return null;
  const shard = Number(match[1]);
  return isSafeShard(shard) ? shard : null;
}

export function buildPagesSitemap(): string {
  const xml = createXmlDocument("urlset");
  xml.append(`<url><loc>${xmlLocation("/")}</loc><changefreq>weekly</changefreq><priority>1</priority></url>\n`);
  xml.append(`<url><loc>${xmlLocation("/room/")}</loc><changefreq>daily</changefreq><priority>0.8</priority></url>\n`);
  return xml.finish();
}

export async function buildSitemapIndex(): Promise<string> {
  const xml = createXmlDocument("sitemapindex");
  xml.append(`<sitemap><loc>${xmlLocation("/sitemap-pages.xml")}</loc></sitemap>\n`);
  let entryCount = 1;
  let afterId = 0;
  for (let pageNumber = 0; pageNumber < MAX_INDEX_FEED_PAGES; pageNumber += 1) {
    const page = await fetchFeedPage(`/seo/hotel-sitemaps/?after_id=${afterId}&limit=${FEED_PAGE_SIZE}`);
    for (const descriptor of page.results) {
      if (!isRecord(descriptor) || !isSafeShard(descriptor.id) || descriptor.id <= afterId) {
        throw new Error("Invalid sitemap shard descriptor.");
      }
      afterId = descriptor.id;
      entryCount += 1;
      if (entryCount > MAX_SITEMAP_ENTRIES) {
        throw new Error("Sitemap index exceeds the protocol entry limit.");
      }
      // Each child stays at the root so it covers /hotel/ under sitemap scope rules.
      xml.append(`<sitemap><loc>${xmlLocation(`/sitemap-hotels.xml?shard=${afterId}`)}</loc></sitemap>\n`);
    }
    validateCursor(page, afterId);
    if (page.nextAfterId === null) return xml.finish();
  }
  throw new Error("Sitemap index feed exceeded its page limit.");
}

export async function buildHotelSitemap(shard: number): Promise<string | null> {
  if (!isSafeShard(shard)) throw new Error("Invalid sitemap shard.");
  const lowerBound = (shard - 1) * SITEMAP_SHARD_SIZE;
  const upperBound = shard * SITEMAP_SHARD_SIZE;
  const xml = createXmlDocument("urlset");
  const seenUrls = new Set<string>();
  let afterId = lowerBound;
  let entryCount = 0;
  for (let pageNumber = 0; pageNumber < MAX_HOTEL_FEED_PAGES; pageNumber += 1) {
    const page = await fetchFeedPage(`/seo/hotels/?after_id=${afterId}&limit=${FEED_PAGE_SIZE}&shard=${shard}`);
    for (const hotel of page.results) {
      if (!isRecord(hotel) || !isPositiveId(hotel.id) || hotel.id <= afterId || hotel.id > upperBound ||
        typeof hotel.slug !== "string" || !hotel.slug.trim() || hotel.slug.length > 255 ||
        hotel.slug === "." || hotel.slug === ".." || !isW3cTimestamp(hotel.updated_at)) {
        throw new Error("Invalid hotel sitemap entry.");
      }
      afterId = hotel.id;
      entryCount += 1;
      if (entryCount > SITEMAP_SHARD_SIZE) throw new Error("Hotel sitemap shard exceeds its entry limit.");
      const location = xmlLocation(`/hotel/${encodeURIComponent(hotel.slug)}/`);
      if (seenUrls.has(location)) throw new Error("Duplicate hotel canonical URL in sitemap.");
      seenUrls.add(location);
      xml.append(`<url><loc>${location}</loc><lastmod>${escapeXml(hotel.updated_at)}</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>\n`);
    }
    validateCursor(page, afterId);
    if (page.nextAfterId === null) return entryCount === 0 ? null : xml.finish();
    if (afterId === upperBound) throw new Error("Hotel sitemap cursor passed the shard boundary.");
  }
  throw new Error("Hotel sitemap feed exceeded its page limit.");
}

export function sitemapXmlResponse(xml: string): Response {
  return new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function sitemapErrorResponse(status: 404 | 503): Response {
  return new Response(status === 404 ? "Sitemap not found." : "Sitemap temporarily unavailable.", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
