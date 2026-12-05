import { expect, test } from "@playwright/test";
import { GET as getSitemapIndex } from "../src/app/sitemap.xml/route";
import { GET as getPagesSitemap } from "../src/app/sitemap-pages.xml/route";
import { GET as getHotelSitemap } from "../src/app/sitemap-hotels.xml/route";
import { getSiteOrigin, siteUrl } from "../src/lib/seo";
import { buildHotelSitemap, buildPagesSitemap, buildSitemapIndex, parseSitemapShard, SITEMAP_SHARD_SIZE } from "../src/lib/sitemap";

const timestamp = "2026-01-02T03:04:05.123456+00:00";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function hotel(id: number, slug = `hotel-${id}`, updatedAt = timestamp) {
  return { id, slug, updated_at: updatedAt };
}

function hotelRequest(query: string) {
  return new Request(`https://untrusted-request.example/sitemap-hotels.xml${query}`);
}

async function withFeed<T>(respond: (url: URL, call: number) => Response | Promise<Response>, run: (requests: URL[]) => Promise<T>) {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url);
    return respond(url, requests.length);
  };
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function values(xml: string, tag: "loc" | "lastmod") {
  return Array.from(xml.matchAll(new RegExp(`<${tag}>(.*?)</${tag}>`, "g")), match => match[1]
    .replaceAll("&apos;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
}

function expectXml(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/xml");
  expect(response.headers.get("cache-control")).toBe("no-store");
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toMatch(/<\?xml|<sitemapindex|<urlset|<loc>|first-hotel|upstream-secret/);
}

test("sitemap index follows sparse shard cursors without loading hotel rows or fabricating dates", async () => {
  await withFeed((_url, call) => call === 1
    ? json({ results: [{ id: 1 }, { id: 3 }], next_after_id: 3 })
    : json({ results: [{ id: 11 }], next_after_id: null }), async requests => {
    const xml = await buildSitemapIndex();
    expect(requests.map(url => `${url.pathname}${url.search}`)).toEqual([
      "/api/seo/hotel-sitemaps/?after_id=0&limit=500",
      "/api/seo/hotel-sitemaps/?after_id=3&limit=500",
    ]);
    expect(xml).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(values(xml, "loc")).toEqual([
      siteUrl("/sitemap-pages.xml"), siteUrl("/sitemap-hotels.xml?shard=1"),
      siteUrl("/sitemap-hotels.xml?shard=3"), siteUrl("/sitemap-hotels.xml?shard=11"),
    ]);
    expect(values(xml, "lastmod")).toEqual([]);
  });
});

test("a catalog of more than 50000 hotels uses eleven bounded child sitemaps", async () => {
  const descriptors = Array.from({ length: 11 }, (_, index) => ({ id: index + 1 }));
  await withFeed(url => {
    if (url.pathname.endsWith("/hotel-sitemaps/")) return json({ results: descriptors, next_after_id: null });
    expect(url.searchParams.get("shard")).toBe("11");
    expect(url.searchParams.get("limit")).toBe("500");
    const afterId = Number(url.searchParams.get("after_id"));
    const rows = Array.from({ length: 500 }, (_, index) => hotel(afterId + index + 1));
    return json({ results: rows, next_after_id: afterId + 500 < 55000 ? afterId + 500 : null });
  }, async requests => {
    expect(SITEMAP_SHARD_SIZE).toBe(5000);
    expect(values(await buildSitemapIndex(), "loc")).toHaveLength(12);
    expect(requests).toHaveLength(1);
    const child = await buildHotelSitemap(11);
    expect(child).not.toBeNull();
    const locations = values(child!, "loc");
    expect(locations).toHaveLength(5000);
    expect(new Set(locations).size).toBe(5000);
    expect(locations[0]).toBe(siteUrl("/hotel/hotel-50001/"));
    expect(locations.at(-1)).toBe(siteUrl("/hotel/hotel-55000/"));
    expect(values(child!, "lastmod")).toEqual(Array(5000).fill(timestamp));
    expect(requests.slice(1).map(url => Number(url.searchParams.get("after_id")))).toEqual([
      50000, 50500, 51000, 51500, 52000, 52500, 53000, 53500, 54000, 54500,
    ]);
  });
});

test("hotel IDs 5000 and 5001 retain their respective fixed shard boundaries", async () => {
  await withFeed(url => json({ results: [hotel(url.searchParams.get("shard") === "1" ? 5000 : 5001)], next_after_id: null }), async requests => {
    expect(values((await buildHotelSitemap(1))!, "loc")).toEqual([siteUrl("/hotel/hotel-5000/")]);
    expect(values((await buildHotelSitemap(2))!, "loc")).toEqual([siteUrl("/hotel/hotel-5001/")]);
    expect(requests.map(url => `${url.pathname}${url.search}`)).toEqual([
      "/api/seo/hotels/?after_id=0&limit=500&shard=1", "/api/seo/hotels/?after_id=5000&limit=500&shard=2",
    ]);
  });
});

test("empty catalogs retain the public pages sitemap and empty hotel shards return null", async () => {
  await withFeed(() => json({ results: [], next_after_id: null }), async () => {
    expect(values(await buildSitemapIndex(), "loc")).toEqual([siteUrl("/sitemap-pages.xml")]);
    expect(await buildHotelSitemap(17)).toBeNull();
  });
  expect(values(buildPagesSitemap(), "loc")).toEqual([siteUrl("/"), siteUrl("/room/")]);
  expect(values(buildPagesSitemap(), "lastmod")).toEqual([]);
});

test("hotel sitemap follows sparse in-range pages and allows a final empty page", async () => {
  await withFeed((_url, call) => call === 1
    ? json({ results: [hotel(5007)], next_after_id: 5007 })
    : call === 2
      ? json({ results: [hotel(9999, "last-hotel", "2024-02-29T23:59:59-07:00")], next_after_id: 9999 })
      : json({ results: [], next_after_id: null }), async requests => {
    const xml = await buildHotelSitemap(2);
    expect(values(xml!, "loc")).toEqual([siteUrl("/hotel/hotel-5007/"), siteUrl("/hotel/last-hotel/")]);
    expect(values(xml!, "lastmod")).toEqual([timestamp, "2024-02-29T23:59:59-07:00"]);
    expect(requests.map(url => url.searchParams.get("after_id"))).toEqual(["5000", "5007", "9999"]);
  });
});

test("hotel slugs are encoded within the configured host and escaped as XML text", async () => {
  const slug = "//other.example/khách-&<>\"'/?#";
  await withFeed(() => json({ results: [hotel(7, slug)], next_after_id: null }), async () => {
    const xml = (await buildHotelSitemap(1))!;
    expect(values(xml, "loc")).toEqual([siteUrl(`/hotel/${encodeURIComponent(slug)}/`)]);
    expect(xml).toContain("&apos;");
    expect(xml).not.toContain("<>");
    expect(new URL(values(xml, "loc")[0]).origin).toBe(getSiteOrigin());
    expect(new URL(values(xml, "loc")[0]).pathname).toContain("%2F%2Fother.example%2F");
  });
});

test("a later hotel feed failure rejects the whole sitemap and returns an uncached 503", async () => {
  await withFeed((_url, call) => call % 2 === 1
    ? json({ results: [hotel(7, "first-hotel")], next_after_id: 7 })
    : json({ detail: "upstream-secret" }, 503), async requests => {
    await expect(buildHotelSitemap(1)).rejects.toThrow();
    await expectUnavailable(await getHotelSitemap(hotelRequest("?shard=1")));
    expect(requests).toHaveLength(4);
  });
});

test("a later index feed failure cannot publish an incomplete sitemap index", async () => {
  await withFeed((_url, call) => call % 2 === 1
    ? json({ results: [{ id: 1 }], next_after_id: 1 })
    : json({ detail: "upstream-secret" }, 502), async requests => {
    await expect(buildSitemapIndex()).rejects.toThrow();
    await expectUnavailable(await getSitemapIndex());
    expect(requests).toHaveLength(4);
  });
});

test("sitemap index rejects malformed descriptors, cursor changes and oversized API pages", async () => {
  const invalidFeeds: [string, unknown][] = [
    ["null response", null],
    ["non-array results", { results: {}, next_after_id: null }],
    ["missing cursor", { results: [{ id: 1 }] }],
    ["non-numeric cursor", { results: [{ id: 1 }], next_after_id: "1" }],
    ["empty advancing page", { results: [], next_after_id: 1 }],
    ["stalled cursor", { results: [{ id: 1 }], next_after_id: 0 }],
    ["cursor skips a descriptor", { results: [{ id: 1 }], next_after_id: 2 }],
    ["zero shard", { results: [{ id: 0 }], next_after_id: null }],
    ["fractional shard", { results: [{ id: 1.5 }], next_after_id: null }],
    ["unsafe upper boundary", { results: [{ id: Math.floor(Number.MAX_SAFE_INTEGER / 5000) + 1 }], next_after_id: null }],
    ["descending shards", { results: [{ id: 3 }, { id: 1 }], next_after_id: null }],
    ["duplicate shards", { results: [{ id: 1 }, { id: 1 }], next_after_id: null }],
    ["more than 500 descriptors", { results: Array.from({ length: 501 }, (_, index) => ({ id: index + 1 })), next_after_id: null }],
  ];
  for (const [label, body] of invalidFeeds) {
    await test.step(label, async () => {
      await withFeed(() => json(body), async () => { await expect(buildSitemapIndex()).rejects.toThrow(); });
    });
  }
  await withFeed((_url, call) => json({ results: [{ id: 1 }], next_after_id: call === 1 ? 1 : null }), async () => {
    await expect(buildSitemapIndex()).rejects.toThrow();
  });
});

test("sitemap index counts the pages child toward its 50000-entry protocol limit", async () => {
  await withFeed(url => {
    const afterId = Number(url.searchParams.get("after_id"));
    const results = Array.from({ length: 500 }, (_, index) => ({ id: afterId + index + 1 }));
    return json({ results, next_after_id: afterId + 500 < 50000 ? afterId + 500 : null });
  }, async requests => {
    await expect(buildSitemapIndex()).rejects.toThrow();
    expect(requests.length).toBeLessThanOrEqual(100);
  });
});

test("sitemap index stops after 100 advancing pages even below the entry limit", async () => {
  await withFeed((_url, call) => json({ results: [{ id: call }], next_after_id: call }), async requests => {
    await expect(buildSitemapIndex()).rejects.toThrow();
    expect(requests).toHaveLength(100);
    expect(requests.at(-1)?.searchParams.get("after_id")).toBe("99");
  });
});

test("hotel sitemap rejects malformed feeds, non-progressing IDs and cross-shard rows", async () => {
  const invalidFeeds: [string, unknown][] = [
    ["null response", null],
    ["non-array results", { results: {}, next_after_id: null }],
    ["missing cursor", { results: [hotel(7)] }],
    ["string cursor", { results: [hotel(7)], next_after_id: "7" }],
    ["empty advancing page", { results: [], next_after_id: 7 }],
    ["stalled cursor", { results: [hotel(7)], next_after_id: 0 }],
    ["cursor skips unseen IDs", { results: [hotel(7)], next_after_id: 8 }],
    ["zero ID", { results: [hotel(0)], next_after_id: null }],
    ["fractional ID", { results: [hotel(1.5)], next_after_id: null }],
    ["unsafe ID", { results: [hotel(Number.MAX_SAFE_INTEGER + 1)], next_after_id: null }],
    ["outside shard 1", { results: [hotel(5001)], next_after_id: null }],
    ["descending IDs", { results: [hotel(8), hotel(7)], next_after_id: null }],
    ["duplicate IDs", { results: [hotel(7), hotel(7)], next_after_id: null }],
    ["duplicate canonical URLs", { results: [hotel(7, "same-hotel"), hotel(8, "same-hotel")], next_after_id: null }],
    ["more than 500 hotels", { results: Array.from({ length: 501 }, (_, index) => hotel(index + 1)), next_after_id: null }],
  ];
  for (const [label, body] of invalidFeeds) {
    await test.step(label, async () => {
      await withFeed(() => json(body), async () => { await expect(buildHotelSitemap(1)).rejects.toThrow(); });
    });
  }
  await withFeed(() => json({ results: [hotel(5000)], next_after_id: null }), async () => {
    await expect(buildHotelSitemap(2)).rejects.toThrow();
  });
  await withFeed((_url, call) => json({ results: [hotel(7)], next_after_id: call === 1 ? 7 : null }), async () => {
    await expect(buildHotelSitemap(1)).rejects.toThrow();
  });
});

test("hotel sitemap rejects invalid persisted dates and noncanonical or overlong slugs", async () => {
  for (const invalid of ["bad-date", "2026-01-02", "2026-02-30T03:04:05Z", "2025-02-29T03:04:05Z", "2026-01-02T24:00:00Z", "2026-01-02T03:04:05", "2026-01-02T03:04:05+25:00"]) {
    await test.step(`timestamp ${invalid}`, async () => {
      await withFeed(() => json({ results: [hotel(7, "first-hotel", invalid)], next_after_id: null }), async () => {
        await expect(buildHotelSitemap(1)).rejects.toThrow();
      });
    });
  }
  for (const invalid of ["", " ", ".", "..", "x".repeat(256), "\ud800", "漢".repeat(255)]) {
    await test.step(`invalid slug ${invalid.slice(0, 12)}`, async () => {
      await withFeed(() => json({ results: [hotel(7, invalid)], next_after_id: null }), async () => {
        await expect(buildHotelSitemap(1)).rejects.toThrow();
      });
    });
  }
});

test("hotel sitemap rejects a feed that needs an eleventh nonempty page", async () => {
  await withFeed((_url, call) => json({ results: [hotel(call)], next_after_id: call }), async requests => {
    await expect(buildHotelSitemap(1)).rejects.toThrow();
    expect(requests).toHaveLength(10);
  });
});

test("hotel sitemap route rejects invalid shard queries before fetching upstream", async () => {
  const unsafeShard = Math.floor(Number.MAX_SAFE_INTEGER / SITEMAP_SHARD_SIZE) + 1;
  const invalidQueries = ["", "?", "?shard=", "?shard=0", "?shard=-1", "?shard=01", "?shard=1.0", "?shard=1e1", "?shard=+1", "?shard=%201", "?shard=1%20", "?shard=١", "?shard=１", "?shard=%31", "?%73hard=1", "?shard=1&shard=2", "?shard=1&other=2", "?other=2&shard=1", "?shard=1&", `?shard=${unsafeShard}`, "?shard=9007199254740992"];
  await withFeed(() => { throw new Error("Invalid queries must not contact the API"); }, async requests => {
    for (const query of invalidQueries) {
      const request = hotelRequest(query);
      expect(parseSitemapShard(request), query).toBeNull();
      const response = await getHotelSitemap(request);
      expect(response.status, query).toBe(404);
      expect(response.headers.get("cache-control"), query).toBe("no-store");
    }
    expect(requests).toEqual([]);
  });
  expect(parseSitemapShard(hotelRequest("?shard=1"))).toBe(1);
  const lastSafeShard = Math.floor(Number.MAX_SAFE_INTEGER / SITEMAP_SHARD_SIZE);
  expect(parseSitemapShard(hotelRequest(`?shard=${lastSafeShard}`))).toBe(lastSafeShard);
});

test("sitemap routes serve uncached XML and distinguish empty shards from malformed upstream data", async () => {
  await withFeed(url => url.pathname.endsWith("/hotel-sitemaps/")
    ? json({ results: [{ id: 1 }], next_after_id: null })
    : json({ results: [hotel(7)], next_after_id: null }), async requests => {
    const index = await getSitemapIndex();
    const pages = await getPagesSitemap();
    const hotels = await getHotelSitemap(hotelRequest("?shard=1"));
    for (const response of [index, pages, hotels]) expectXml(response);
    expect(values(await index.text(), "lastmod")).toEqual([]);
    expect(values(await pages.text(), "lastmod")).toEqual([]);
    expect(values(await hotels.text(), "loc")).toEqual([siteUrl("/hotel/hotel-7/")]);
    expect(requests).toHaveLength(2);
  });
  await withFeed(() => json({ results: [], next_after_id: null }), async () => {
    const response = await getHotelSitemap(hotelRequest("?shard=4"));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  for (const respond of [
    () => json({ results: [hotel(5001)], next_after_id: null }),
    () => new Response("upstream-secret is not JSON", { status: 200 }),
    () => { throw new Error("upstream-secret network failure"); },
  ]) {
    await withFeed(respond, async () => {
      await expectUnavailable(await getHotelSitemap(hotelRequest("?shard=1")));
    });
  }
  await withFeed(() => json({ results: [{ id: -1 }], next_after_id: null }), async () => {
    await expectUnavailable(await getSitemapIndex());
  });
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
