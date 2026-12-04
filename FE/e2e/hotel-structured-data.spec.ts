import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { Hotel } from "../src/types/hotel";

const siteOrigin = new URL(process.env.SITE_URL?.trim() || "https://booking.xloc.id.vn").origin;
const crawlerHeaders = { "User-Agent": "Twitterbot/1.0", Accept: "text/html" };
type GraphNode = Record<string, unknown>;
type HotelGraph = { "@context": string; "@graph": GraphNode[] };

function plainText(value: string) {
  return value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

async function readPageData(request: APIRequestContext, page: Page, path: string, status = 200) {
  const response = await request.get(path, { headers: crawlerHeaders });
  expect(response.status(), path).toBe(status);
  expect(response.headers()["content-type"], path).toContain("text/html");
  return page.evaluate(html => {
    const document = new DOMParser().parseFromString(html, "text/html");
    return {
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
      jsonLd: Array.from(document.querySelectorAll('script[type="application/ld+json"]'), script => ({
        id: script.id,
        content: script.textContent ?? "",
      })),
    };
  }, await response.text());
}

let hotel: Hotel;

test.beforeAll(async ({ request }) => {
  const response = await request.get("/api/backend/hotels/demo-ha-noi/");
  expect(response.status(), "Seeded public hotel fixture").toBe(200);
  hotel = await response.json();
});

test("public hotel HTML contains one JSON-LD graph describing actual hotel data and its canonical breadcrumb", async ({ request, page }) => {
  const path = `/hotel/${hotel.slug}/`;
  const canonical = new URL(path, siteOrigin).href;
  const snapshot = await readPageData(request, page, path);
  expect(snapshot.jsonLd).toHaveLength(1);
  expect(snapshot.jsonLd[0].id).toBe("hotel-structured-data");
  const graph: HotelGraph = JSON.parse(snapshot.jsonLd[0].content);
  expect(graph["@context"]).toBe("https://schema.org");
  expect(graph["@graph"]).toHaveLength(2);
  const entity = graph["@graph"].find(node => node["@type"] === "Hotel");
  const breadcrumb = graph["@graph"].find(node => node["@type"] === "BreadcrumbList");
  expect(entity).toBeTruthy();
  expect(entity).toMatchObject({ "@id": `${canonical}#hotel`, url: canonical, name: plainText(hotel.name) });
  expect(snapshot.canonical).toBe(canonical);
  if (plainText(hotel.description)) expect(entity?.description).toBe(plainText(hotel.description));
  if (plainText(hotel.address)) expect(entity?.address).toMatchObject({ "@type": "PostalAddress", streetAddress: plainText(hotel.address) });
  if (plainText(hotel.province)) expect(entity?.address).toMatchObject({ addressLocality: plainText(hotel.province) });
  expect(entity?.amenityFeature).toEqual([...new Set(hotel.amenities.map(plainText).filter(Boolean))].map(name => ({
    "@type": "LocationFeatureSpecification", name, value: true,
  })));

  let image: URL | undefined;
  try { image = new URL(hotel.thumbnail); } catch { /* Relative/empty images are not structured image URLs. */ }
  if (image && ["http:", "https:"].includes(image.protocol) && !image.username && !image.password) {
    expect(entity?.image).toBe(image.href);
  } else {
    expect(entity).not.toHaveProperty("image");
  }
  if (Number.isSafeInteger(hotel.reviews_count) && hotel.reviews_count > 0 && Number.isFinite(hotel.rating) && hotel.rating >= 1 && hotel.rating <= 5) {
    expect(entity?.aggregateRating).toEqual({
      "@type": "AggregateRating", ratingValue: hotel.rating, reviewCount: hotel.reviews_count, bestRating: 5, worstRating: 1,
    });
  } else {
    expect(entity).not.toHaveProperty("aggregateRating");
  }
  for (const unsupported of ["starRating", "offers", "priceRange", "geo", "telephone", "numberOfRooms"]) {
    expect(entity, unsupported).not.toHaveProperty(unsupported);
  }
  expect(breadcrumb).toEqual({
    "@type": "BreadcrumbList", "@id": `${canonical}#breadcrumb`,
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Trang chủ", item: new URL("/", siteOrigin).href },
      { "@type": "ListItem", position: 2, name: plainText(hotel.name), item: canonical },
    ],
  });
});

test("booking queries and numeric hotel aliases retain the same structured identity and content", async ({ request, page }) => {
  const canonical = new URL(`/hotel/${hotel.slug}/`, siteOrigin).href;
  const paths = [
    `/hotel/${hotel.slug}/`,
    `/hotel/${hotel.slug}/?checkIn=2099-01-01&checkOut=2099-01-03&rooms=2&adults=4&utm_source=jsonld-test`,
    `/hotel/${hotel.id}/?utm_source=jsonld-test`,
  ];
  let original: HotelGraph | undefined;
  for (const path of paths) {
    const snapshot = await readPageData(request, page, path);
    expect(snapshot.jsonLd, path).toHaveLength(1);
    const graph: HotelGraph = JSON.parse(snapshot.jsonLd[0].content);
    expect(snapshot.canonical, path).toBe(canonical);
    expect(graph["@graph"].find(node => node["@type"] === "Hotel")?.["@id"], path).toBe(`${canonical}#hotel`);
    if (original) expect(graph, path).toEqual(original);
    original = graph;
  }

  await page.addInitScript(() => {
    localStorage.setItem("app_currency", "VND");
    localStorage.setItem("app_language", "vi");
  });
  await page.goto(paths[0], { waitUntil: "domcontentloaded" });
  const hotelHeading = page.getByRole("heading", { level: 1 });
  await expect(hotelHeading).toBeVisible();
  await expect(hotelHeading).toContainText(hotel.name);
  // A working client state change proves hydration has happened before inspecting the live DOM.
  const currencyToggle = page.getByTitle("Chọn tiền tệ", { exact: true });
  await expect(currencyToggle).toContainText("VND");
  await currencyToggle.click();
  await expect(currencyToggle).toContainText("USD");
  const liveScripts = page.locator('script[type="application/ld+json"]');
  await expect(liveScripts).toHaveCount(1);
  await expect(liveScripts).toHaveAttribute("id", "hotel-structured-data");
  expect(JSON.parse((await liveScripts.textContent()) ?? "null")).toEqual(original);
});

test("missing hotels and private booking or management routes never inherit hotel JSON-LD", async ({ request, page }) => {
  const scenarios = [
    { path: "/hotel/jsonld-test-hotel-that-does-not-exist/", status: 404 },
    { path: "/jsonld-test-unregistered-app-route/", status: 404 },
    { path: "/checkout/", status: 200 },
    { path: "/booking-success/", status: 200 },
    { path: "/profile/", status: 200 },
    { path: "/login/", status: 200 },
    { path: "/admin/dashboard/", status: 200 },
    { path: "/extranet/dashboard/", status: 200 },
  ];
  for (const { path, status } of scenarios) {
    await test.step(path, async () => {
      const snapshot = await readPageData(request, page, path, status);
      expect(snapshot.jsonLd, path).toEqual([]);
    });
  }
});
