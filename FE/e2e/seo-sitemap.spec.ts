import { expect, test } from "@playwright/test";
import sitemap from "../src/app/sitemap";
import { getSiteOrigin, siteUrl } from "../src/lib/seo";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("sitemap traverses sparse cursor pages and uses persisted modification dates", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    return url.searchParams.get("after_id") === "0"
      ? json({ results: [{ id: 7, slug: "first-hotel", updated_at: "2026-01-02T03:04:05+00:00" }], next_after_id: 7 })
      : json({ results: [{ id: 34, slug: "last-hotel", updated_at: "2026-02-03T04:05:06+00:00" }], next_after_id: null });
  };
  try {
    const entries = await sitemap();
    expect(requests).toEqual(["/api/seo/hotels/?after_id=0&limit=500", "/api/seo/hotels/?after_id=7&limit=500"]);
    expect(entries.map(({ url }) => url)).toEqual([siteUrl("/"), siteUrl("/room/"), siteUrl("/hotel/first-hotel/"), siteUrl("/hotel/last-hotel/")]);
    expect(entries.slice(0, 2).every((entry) => entry.lastModified === undefined)).toBe(true);
    expect(entries.slice(2).map(({ lastModified }) => lastModified)).toEqual(["2026-01-02T03:04:05+00:00", "2026-02-03T04:05:06+00:00"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a later feed failure rejects the sitemap instead of publishing only its first page", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? json({ results: [{ id: 7, slug: "first-hotel", updated_at: "2026-01-02T03:04:05+00:00" }], next_after_id: 7 })
    : json({ detail: "Temporarily unavailable" }, 503);
  try {
    await expect(sitemap()).rejects.toThrow();
    expect(calls).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sitemap rejects stalled cursors, duplicate canonicals and invalid persisted dates", async () => {
  const originalFetch = globalThis.fetch;
  for (const response of [
    { results: [], next_after_id: 7 },
    { results: [{ id: 7, slug: "first-hotel", updated_at: "bad-date" }], next_after_id: null },
    { results: [{ id: 7, slug: "same-hotel", updated_at: "2026-01-02" }, { id: 8, slug: "same-hotel", updated_at: "2026-01-03" }], next_after_id: null },
  ]) {
    globalThis.fetch = async () => json(response);
    try {
      await expect(sitemap()).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("SEO URLs use a validated configured origin and cannot switch to an external host", () => {
  const originalOrigin = process.env.SITE_URL;
  try {
    process.env.SITE_URL = "https://hotels.example.test/";
    expect(getSiteOrigin()).toBe("https://hotels.example.test");
    expect(siteUrl("/hotel/first-hotel/")).toBe("https://hotels.example.test/hotel/first-hotel/");
    expect(() => siteUrl("//other.example.test/hotel/")).toThrow();
    for (const invalid of ["not-an-origin", "file:///tmp/site", "https://user:password@example.test/", "https://example.test/path", "https://example.test/?key=value", "https://example.test/#fragment"]) {
      process.env.SITE_URL = invalid;
      expect(() => getSiteOrigin()).toThrow(/SITE_URL/);
    }
  } finally {
    if (originalOrigin === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = originalOrigin;
  }
});
