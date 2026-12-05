import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const siteOrigin = new URL(process.env.SITE_URL?.trim() || "https://booking.xloc.id.vn").origin;
// Next treats Twitterbot as HTML-limited and waits for metadata before sending HTML.
// Parsing that response avoids executing authentication redirects or client mutations.
const crawlerHeaders = { "User-Agent": "Twitterbot/1.0", Accept: "text/html" };

type HotelFixture = {
  id: number;
  slug: string;
  name: string;
  province: string;
  address: string;
  description: string;
};

type HotelFeedEntry = { id: number; slug: string; updated_at: string };
type HotelFeedPage = { results: HotelFeedEntry[]; next_after_id: number | null };
type HeadSnapshot = { title: string; canonical: string[]; meta: Record<string, string[]> };

const privatePaths = [
  "/checkout/",
  "/booking-success/",
  "/find-booking/",
  "/profile/",
  "/login/",
  "/register/",
  "/auth/",
  "/forgot-password/",
  "/reset-password/",
  "/verify-email/",
  "/admin/",
  "/admin/dashboard/",
  "/admin/hotels/",
  "/extranet/dashboard/",
  "/extranet/promotions/",
  "/extranet/hotels/rooms/",
];

function absoluteUrl(path: string) {
  return new URL(path, siteOrigin).href;
}

async function readHead(request: APIRequestContext, page: Page, path: string, status = 200) {
  const response = await request.get(path, { headers: crawlerHeaders });
  expect(response.status(), `HTTP status for ${path}`).toBe(status);
  expect(response.headers()["content-type"], path).toContain("text/html");
  const html = await response.text();
  const head: HeadSnapshot = await page.evaluate(source => {
    const document = new DOMParser().parseFromString(source, "text/html");
    const metadata: Record<string, string[]> = {};
    document.head.querySelectorAll("meta[name], meta[property]").forEach(element => {
      const key = element.getAttribute("name") || element.getAttribute("property");
      if (key) (metadata[key] ??= []).push(element.getAttribute("content") || "");
    });
    return {
      title: document.head.querySelector("title")?.textContent || "",
      canonical: Array.from(document.head.querySelectorAll('link[rel="canonical"]'), element => element.getAttribute("href") || ""),
      meta: metadata,
    };
  }, html);
  expect(head.title, `Server-rendered title for ${path}`).not.toBe("");
  return head;
}

function expectIndexing(head: HeadSnapshot, indexable: boolean, path: string) {
  const values = head.meta.robots ?? [];
  expect(values.length, `Server-rendered robots metadata for ${path}`).toBeGreaterThan(0);
  const tokens = values.flatMap(value => value.toLowerCase().split(/[\s,]+/).filter(Boolean));
  expect(tokens, path).toContain(indexable ? "index" : "noindex");
  expect(tokens, `No conflicting robots directives for ${path}`).not.toContain(indexable ? "noindex" : "index");
  if (!indexable && head.meta.googlebot) {
    const googleTokens = head.meta.googlebot.flatMap(value => value.toLowerCase().split(/[\s,]+/));
    expect(googleTokens, `No Googlebot index override for ${path}`).not.toContain("index");
  }
}

async function readPublicHotelFeed(request: APIRequestContext) {
  const entries: HotelFeedEntry[] = [];
  let afterId = 0;
  for (let batch = 0; batch < 20; batch += 1) {
    const response = await request.get(`/api/backend/seo/hotels/?after_id=${afterId}&limit=500`);
    expect(response.status(), "Public hotel sitemap feed").toBe(200);
    const feed: HotelFeedPage = await response.json();
    expect(Array.isArray(feed.results)).toBe(true);
    entries.push(...feed.results);
    if (feed.next_after_id === null) return entries;
    expect(feed.next_after_id, "Feed cursor must make progress").toBeGreaterThan(afterId);
    afterId = feed.next_after_id;
  }
  throw new Error("The isolated SEO fixture exceeded 20 feed pages.");
}

async function readSitemap(request: APIRequestContext, page: Page, path: string, entryName: "sitemap" | "url") {
  const response = await request.get(path);
  expect(response.status(), path).toBe(200);
  expect(response.headers()["content-type"], path).toContain("application/xml");
  expect(response.headers()["cache-control"], path).toBe("no-store");
  const sitemap = await page.evaluate(({ xml, entryName }) => {
    const document = new DOMParser().parseFromString(xml, "application/xml");
    return {
      parseError: document.querySelector("parsererror")?.textContent ?? null,
      root: document.documentElement.localName,
      namespace: document.documentElement.namespaceURI,
      entries: Array.from(document.getElementsByTagNameNS("*", entryName), element => ({
        location: element.getElementsByTagNameNS("*", "loc")[0]?.textContent ?? "",
        lastModified: element.getElementsByTagNameNS("*", "lastmod")[0]?.textContent ?? null,
      })),
    };
  }, { xml: await response.text(), entryName });
  expect(sitemap.parseError, path).toBeNull();
  expect(sitemap.root, path).toBe(entryName === "sitemap" ? "sitemapindex" : "urlset");
  expect(sitemap.namespace, path).toBe("http://www.sitemaps.org/schemas/sitemap/0.9");
  return sitemap;
}

let hotel: HotelFixture;

test.beforeAll(async ({ request }) => {
  const response = await request.get("/api/backend/hotels/demo-ha-noi/");
  expect(response.status(), "Read-only seeded hotel fixture").toBe(200);
  hotel = await response.json();
  expect(hotel.slug).toBe("demo-ha-noi");
  expect(hotel.name).not.toBe("");
});

test("sitemap index and children contain exactly public routes and approved hotels with persisted dates", async ({ request, page }) => {
  const feed = await readPublicHotelFeed(request);
  expect(feed.some(entry => entry.slug === hotel.slug)).toBe(true);
  const shardIds = [...new Set(feed.map(entry => Math.ceil(entry.id / 5000)))].sort((left, right) => left - right);
  const index = await readSitemap(request, page, "/sitemap.xml", "sitemap");
  expect(index.entries.map(entry => entry.location)).toEqual([
    absoluteUrl("/sitemap-pages.xml"), ...shardIds.map(shard => absoluteUrl(`/sitemap-hotels.xml?shard=${shard}`)),
  ]);
  expect(index.entries.every(entry => entry.lastModified === null), "Index cannot infer shard deletion dates from surviving hotels").toBe(true);
  const entries: { location: string; lastModified: string | null }[] = [];
  for (const child of index.entries) {
    const url = new URL(child.location);
    expect(url.origin, child.location).toBe(siteOrigin);
    expect(url.hash, child.location).toBe("");
    const sitemap = await readSitemap(request, page, `${url.pathname}${url.search}`, "url");
    if (url.pathname === "/sitemap-pages.xml") {
      expect(url.search).toBe("");
      expect(sitemap.entries.map(entry => entry.location)).toEqual([absoluteUrl("/"), absoluteUrl("/room/")]);
      expect(sitemap.entries.every(entry => entry.lastModified === null), "Static pages do not invent modification dates").toBe(true);
    } else {
      expect(url.pathname).toBe("/sitemap-hotels.xml");
      expect(url.search).toMatch(/^\?shard=[1-9][0-9]*$/);
      const shard = Number(url.searchParams.get("shard"));
      const expectedHotels = feed.filter(entry => Math.ceil(entry.id / 5000) === shard);
      expect(sitemap.entries.map(entry => entry.location)).toEqual(expectedHotels.map(entry => absoluteUrl(`/hotel/${encodeURIComponent(entry.slug)}/`)));
      expect(sitemap.entries.length).toBeGreaterThan(0);
      expect(sitemap.entries.length).toBeLessThanOrEqual(5000);
    }
    entries.push(...sitemap.entries);
  }
  const locations = entries.map(entry => entry.location);
  const hotelUrls = feed.map(entry => absoluteUrl(`/hotel/${encodeURIComponent(entry.slug)}/`));
  expect(locations.slice().sort()).toEqual([absoluteUrl("/"), absoluteUrl("/room/"), ...hotelUrls].sort());
  expect(new Set(locations).size, "No duplicate canonical sitemap URLs").toBe(locations.length);
  for (const entry of entries) {
    const url = new URL(entry.location);
    expect(url.origin).toBe(siteOrigin);
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
    expect(url.pathname).not.toMatch(/^\/(?:about|animations|appointment|blog(?:-details|-grid)?|admin|extranet|checkout|profile|login|register)(?:\/|$)/);
    const head = await readHead(request, page, url.pathname);
    expect(head.canonical, entry.location).toEqual([entry.location]);
    expectIndexing(head, true, url.pathname);
  }
  for (const entry of feed) {
    const sitemapEntry = entries.find(item => item.location === absoluteUrl(`/hotel/${encodeURIComponent(entry.slug)}/`));
    expect(sitemapEntry?.lastModified, `Real lastmod for ${entry.slug}`).toBeTruthy();
    const actualDate = Date.parse(sitemapEntry!.lastModified!);
    const databaseDate = Date.parse(entry.updated_at);
    expect(Number.isFinite(databaseDate), `Valid feed timestamp for ${entry.slug}`).toBe(true);
    expect(actualDate, `Sitemap lastmod must equal persisted updated_at for ${entry.slug}`).toBe(databaseDate);
  }
});

test("hotel sitemap endpoint returns uncached 404 responses for invalid and empty shards", async ({ request }) => {
  const feed = await readPublicHotelFeed(request);
  const emptyShard = Math.max(0, ...feed.map(entry => Math.ceil(entry.id / 5000))) + 1;
  for (const query of ["", "?shard=0", "?shard=01", "?shard=1&shard=2", "?shard=1&other=2", `?shard=${emptyShard}`]) {
    const response = await request.get(`/sitemap-hotels.xml${query}`);
    expect(response.status(), query).toBe(404);
    expect(response.headers()["cache-control"], query).toBe("no-store");
    expect(await response.text(), query).not.toMatch(/<urlset|<loc>/);
  }
});

test("robots advertises the configured sitemap and permits crawling private HTML for noindex", async ({ request }) => {
  const response = await request.get("/robots.txt");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("text/plain");
  const rules = (await response.text()).split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const values = (directive: string) => rules.filter(line => line.toLowerCase().startsWith(`${directive.toLowerCase()}:`)).map(line => line.slice(line.indexOf(":") + 1).trim());
  expect(values("User-agent")).toContain("*");
  expect(values("Sitemap")).toEqual([absoluteUrl("/sitemap.xml")]);
  expect(values("Allow")).toContain("/");
  expect(values("Disallow")).toEqual(["/api/"]);
  for (const path of privatePaths) {
    expect(values("Disallow").some(prefix => prefix && path.startsWith(prefix)), `Bots must reach ${path} to read noindex`).toBe(false);
  }
});

test("hotel metadata uses real API content and one canonical URL for query strings and ID aliases", async ({ request, page }) => {
  const canonical = absoluteUrl(`/hotel/${hotel.slug}/`);
  const paths = [
    `/hotel/${hotel.slug}/`,
    `/hotel/${hotel.slug}/?checkIn=2099-01-01&adults=2&utm_source=seo-test`,
    `/hotel/${hotel.id}/?utm_source=seo-test`,
  ];
  let original: HeadSnapshot | undefined;
  for (const path of paths) {
    const head = await readHead(request, page, path);
    expect(head.title, path).toContain(hotel.name);
    expect(head.canonical, path).toEqual([canonical]);
    expectIndexing(head, true, path);
    expect(head.meta.description, path).toHaveLength(1);
    const description = head.meta.description[0];
    expect(description).toContain(hotel.name);
    expect(description).toContain(hotel.address);
    expect(description).toContain(hotel.province);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description).not.toMatch(/<[^>]+>/);
    expect(head.meta["og:title"], path).toEqual([hotel.name]);
    expect(head.meta["og:description"], path).toEqual([description]);
    expect(head.meta["og:url"], path).toEqual([canonical]);
    expect(head.meta["twitter:title"], path).toEqual([hotel.name]);
    expect(head.meta["twitter:description"], path).toEqual([description]);
    if (original) {
      expect(head.title).toBe(original.title);
      expect(head.meta.description).toEqual(original.meta.description);
    }
    original = head;
  }
});

test("missing hotels return 404 with noindex and do not inherit a valid hotel canonical", async ({ request, page }) => {
  const path = "/hotel/seo-test-hotel-that-does-not-exist/?utm_source=seo-test";
  const head = await readHead(request, page, path, 404);
  expectIndexing(head, false, path);
  expect(head.canonical).toEqual([]);
  expect(head.meta["og:url"] ?? []).not.toContain(absoluteUrl(`/hotel/${hotel.slug}/`));
});

test("unregistered app routes return 404 without an index directive or an inherited canonical", async ({ request, page }) => {
  const path = "/seo-test-unregistered-app-route/?utm_source=seo-test";
  const head = await readHead(request, page, path, 404);
  expectIndexing(head, false, path);
  expect(head.canonical).toEqual([]);
  expect(head.meta["og:url"] ?? []).toEqual([]);
});

test("room canonical URLs normalize pagination and tracking while filters and invalid pages are noindex", async ({ request, page }) => {
  async function readPagination(requestedPage: number, location?: string) {
    const query = new URLSearchParams({ page: String(requestedPage), pageSize: "9" });
    if (location) query.set("location", location);
    const response = await request.get(`/api/backend/hotels/?${query}`);
    expect(response.status(), `Read-only listing pagination for ${query}`).toBe(200);
    const body: { pagination: { page: number; page_size: number; total: number; total_pages: number } } = await response.json();
    expect(body.pagination, "API must provide authoritative pagination").toBeTruthy();
    const pagination = body.pagination;
    expect(Number.isSafeInteger(pagination.page)).toBe(true);
    expect(Number.isSafeInteger(pagination.total_pages)).toBe(true);
    expect(Number.isSafeInteger(pagination.total)).toBe(true);
    expect(pagination.page_size).toBe(9);
    expect(pagination.total).toBeGreaterThanOrEqual(0);
    expect(pagination.total_pages).toBe(Math.ceil(pagination.total / 9));
    expect(pagination.page, "API page must clamp to the actual result range").toBe(Math.min(requestedPage, Math.max(pagination.total_pages, 1)));
    return pagination;
  }

  function listingCanonical(actualPage: number, location?: string) {
    const query = new URLSearchParams();
    if (location) query.set("location", location);
    if (actualPage > 1) query.set("page", String(actualPage));
    return query.size ? `/room/?${query}` : "/room/";
  }

  const firstPage = await readPagination(1);
  const secondPage = await readPagination(2);
  const filteredPage = await readPagination(2, "Hanoi");
  const outOfRangePage = await readPagination(10_000);
  expect(firstPage.page).toBe(1);
  expect(outOfRangePage.total_pages, "The isolated fixture must make page 10000 out of range").toBeLessThan(10_000);

  const scenarios = [
    { path: "/room/", canonical: "/room/", indexable: true },
    { path: "/room/?page=1&utm_source=seo-test&fbclid=tracking", canonical: "/room/", indexable: true },
    { path: "/room/?utm_medium=test&page=2&gclid=tracking", canonical: listingCanonical(secondPage.page), indexable: secondPage.page === 2 },
    { path: "/room/?page=2&location=Hanoi&utm_source=seo-test", canonical: listingCanonical(filteredPage.page, "Hanoi"), indexable: false },
    { path: "/room/?page=10000&utm_source=seo-test", canonical: listingCanonical(outOfRangePage.page), indexable: false },
    { path: "/room/?unknown=custom&page=1&fbclid=tracking", canonical: "/room/?unknown=custom", indexable: false },
    { path: "/room/?page=invalid&utm_source=seo-test", canonical: listingCanonical(firstPage.page), indexable: false },
  ];
  for (const scenario of scenarios) {
    await test.step(scenario.path, async () => {
      const head = await readHead(request, page, scenario.path);
      expect(head.canonical, scenario.path).toEqual([absoluteUrl(scenario.canonical)]);
      expect(head.meta["og:url"], scenario.path).toEqual([absoluteUrl(scenario.canonical)]);
      expectIndexing(head, scenario.indexable, scenario.path);
    });
  }
});

test("account, checkout, admin and extranet pages send noindex in HTML before client authentication", async ({ request, page }) => {
  for (const path of privatePaths) {
    await test.step(path, async () => {
      const head = await readHead(request, page, path);
      expectIndexing(head, false, path);
    });
  }
});
