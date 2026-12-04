import { expect, test } from "@playwright/test";
import { getHotelCanonicalUrl } from "../src/lib/hotelSeo";
import { createHotelStructuredData, serializeJsonLd } from "../src/lib/hotelStructuredData";
import type { Hotel } from "../src/types/hotel";

type GraphNode = Record<string, unknown>;

function fixture(overrides: Partial<Hotel> = {}): Hotel {
  return {
    id: 17,
    slug: "khach-san-ha-noi",
    name: "Khách sạn Hà Nội",
    address: "12 Phố Huế",
    province: "Hà Nội",
    description: "Khách sạn ở trung tâm thành phố.",
    amenities: ["Wi-Fi miễn phí", "Điều hòa"],
    thumbnail: "https://images.example.test/hotel.jpg?size=large&quality=90",
    price_per_night: 800_000,
    stars: 5,
    rating: 4.25,
    reviews_count: 12,
    available_rooms: 3,
    ...overrides,
  };
}

function nodes(hotel: Hotel) {
  const graph = createHotelStructuredData(hotel) as { "@context": string; "@graph": GraphNode[] };
  expect(graph["@context"]).toBe("https://schema.org");
  expect(graph["@graph"].map(node => node["@type"]).sort()).toEqual(["BreadcrumbList", "Hotel"]);
  return {
    hotel: graph["@graph"].find(node => node["@type"] === "Hotel")!,
    breadcrumb: graph["@graph"].find(node => node["@type"] === "BreadcrumbList")!,
  };
}

test("hotel graph identities use the configured origin and one encoded canonical path", () => {
  const originalOrigin = process.env.SITE_URL;
  try {
    process.env.SITE_URL = "https://hotels.example.test/";
    const hotel = fixture({ slug: " Hôtel / spa?# " });
    const canonical = "https://hotels.example.test/hotel/%20H%C3%B4tel%20%2F%20spa%3F%23%20/";
    const graph = nodes(hotel);
    expect(getHotelCanonicalUrl(hotel)).toBe(canonical);
    expect(graph.hotel["@id"]).toBe(`${canonical}#hotel`);
    expect(graph.hotel.url).toBe(canonical);
    expect(graph.breadcrumb["@id"]).toBe(`${canonical}#breadcrumb`);
    expect(graph.breadcrumb.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Trang chủ", item: "https://hotels.example.test/" },
      { "@type": "ListItem", position: 2, name: hotel.name, item: canonical },
    ]);
    for (const slug of ["", " \t ", null, undefined]) {
      // Older API rows can still have a null slug despite the current TypeScript contract.
      const legacy = { ...fixture(), slug } as unknown as Hotel;
      expect(getHotelCanonicalUrl(legacy)).toBe("https://hotels.example.test/hotel/17/");
    }
  } finally {
    if (originalOrigin === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = originalOrigin;
  }
});

test("hotel markup describes actual content without inventing offers, official stars or gallery images", () => {
  const source = fixture({
    name: "  <b>Khách sạn</b>  Hà Nội ",
    description: " <p>Phòng thoáng.</p>\n  Trung tâm thành phố. ",
    amenities: [" Wi-Fi miễn phí ", "", "  ", "Điều hòa", "Wi-Fi miễn phí"],
  });
  const graph = nodes(source);
  expect(graph.hotel.name).toBe("Khách sạn Hà Nội");
  expect(graph.hotel.description).toBe("Phòng thoáng. Trung tâm thành phố.");
  expect(graph.hotel.address).toEqual({
    "@type": "PostalAddress", streetAddress: source.address, addressLocality: source.province,
  });
  expect(graph.hotel.amenityFeature).toEqual([
    { "@type": "LocationFeatureSpecification", name: "Wi-Fi miễn phí", value: true },
    { "@type": "LocationFeatureSpecification", name: "Điều hòa", value: true },
  ]);
  expect(graph.hotel.image).toBe(source.thumbnail);
  expect(graph.hotel.aggregateRating).toEqual({
    "@type": "AggregateRating", ratingValue: 4.25, reviewCount: 12, bestRating: 5, worstRating: 1,
  });
  for (const property of ["offers", "priceRange", "starRating", "geo", "telephone", "numberOfRooms", "checkinTime", "checkoutTime"]) {
    expect(graph.hotel, `No unsupported claim: ${property}`).not.toHaveProperty(property);
  }
  expect(JSON.stringify(graph)).not.toContain("unsplash");
});

test("aggregate ratings require actual positive review counts and finite scores within the five-point scale", () => {
  for (const reviews_count of [1, 12, Number.MAX_SAFE_INTEGER]) {
    for (const rating of [1, 4.25, 5]) {
      expect(nodes(fixture({ rating, reviews_count })).hotel.aggregateRating).toMatchObject({ ratingValue: rating, reviewCount: reviews_count });
    }
  }
  const invalidRatings: Array<Record<string, unknown>> = [
    { reviews_count: 0 }, { reviews_count: -1 }, { reviews_count: 1.5 },
    { reviews_count: Number.MAX_SAFE_INTEGER + 1 }, { reviews_count: Number.NaN },
    { reviews_count: Number.POSITIVE_INFINITY }, { reviews_count: Number.NEGATIVE_INFINITY },
    { reviews_count: "12" }, { reviews_count: true }, { reviews_count: false }, { reviews_count: null },
    { rating: 0 }, { rating: 0.99 }, { rating: 5.01 },
    { rating: Number.NaN }, { rating: Number.POSITIVE_INFINITY }, { rating: Number.NEGATIVE_INFINITY },
    { rating: "4.25" }, { rating: true }, { rating: false }, { rating: null },
  ];
  for (const overrides of invalidRatings) {
    const malformed = { ...fixture(), ...overrides } as unknown as Hotel;
    expect(nodes(malformed).hotel, JSON.stringify(overrides)).not.toHaveProperty("aggregateRating");
  }
});

test("empty optional content is omitted and partial addresses do not invent missing locations", () => {
  const hotel = nodes(fixture({
    address: " <p></p> ", province: " \t ", description: " <br> ",
    amenities: ["", " \n ", "<span></span>"], thumbnail: "", reviews_count: 0,
  })).hotel;
  for (const property of ["address", "description", "amenityFeature", "image", "aggregateRating"]) {
    expect(hotel, property).not.toHaveProperty(property);
  }
  expect(nodes(fixture({ address: "", province: " Hà Nội " })).hotel.address).toEqual({
    "@type": "PostalAddress", addressLocality: "Hà Nội",
  });
  expect(nodes(fixture({ address: " 12 Phố Huế ", province: "" })).hotel.address).toEqual({
    "@type": "PostalAddress", streetAddress: "12 Phố Huế",
  });
  const legacy = { ...fixture(), address: null, province: undefined, description: null, amenities: null, thumbnail: null } as unknown as Hotel;
  const legacyEntity = nodes(legacy).hotel;
  for (const property of ["address", "description", "amenityFeature", "image"]) {
    expect(legacyEntity, property).not.toHaveProperty(property);
  }
});

test("structured hotel images accept only actual absolute HTTP images without embedded credentials", () => {
  for (const thumbnail of [
    "", "/assets/hotel.jpg", "//images.example.test/hotel.jpg", "javascript:alert(1)",
    "data:image/png;base64,iVBOR", "ftp://images.example.test/hotel.jpg", "not-a-url",
    "https://user:password@images.example.test/hotel.jpg", "https://user@images.example.test/hotel.jpg",
  ]) {
    expect(nodes(fixture({ thumbnail })).hotel, thumbnail).not.toHaveProperty("image");
  }
  for (const thumbnail of ["https://images.example.test/hotel.jpg", "http://images.example.test/hotel.jpg"]) {
    expect(nodes(fixture({ thumbnail })).hotel.image).toBe(thumbnail);
  }
});

test("JSON-LD serialization preserves hostile strings without escaping its inert HTML script", async ({ page }) => {
  const payload = {
    name: '</ScRiPt><script id="injected-script">document.documentElement.dataset.injected="yes"</script>',
    description: '<!-- <img id="injected-image" src="x" onerror="document.body.dataset.injected=1"> --> & > \u2028\u2029',
    quotes: '"apostrophe\' slash/ backslash\\ Tiếng Việt 🏨',
  };
  const serialized = serializeJsonLd(payload);
  expect(serialized).not.toMatch(/[<>&\u2028\u2029]/);
  expect(JSON.parse(serialized)).toEqual(payload);

  await page.setContent(`<!doctype html><html><head><script id="hotel-structured-data" type="application/ld+json">${serialized}</script></head><body><p id="after-script">Still present</p></body></html>`);
  const result = await page.evaluate(() => ({
    scriptCount: document.querySelectorAll("script").length,
    content: document.querySelector("#hotel-structured-data")?.textContent ?? "",
    injectedElements: document.querySelectorAll("#injected-script, #injected-image").length,
    injected: document.documentElement.dataset.injected ?? document.body.dataset.injected ?? null,
    after: document.querySelector("#after-script")?.textContent,
  }));
  expect(result.scriptCount).toBe(1);
  expect(result.injectedElements).toBe(0);
  expect(result.injected).toBeNull();
  expect(result.after).toBe("Still present");
  expect(JSON.parse(result.content)).toEqual(payload);
});
