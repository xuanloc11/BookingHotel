import { getHotelCanonicalUrl, hotelImageUrl, hotelPlainText } from "@/lib/hotelSeo";
import { siteUrl } from "@/lib/seo";
import type { Hotel } from "@/types/hotel";

export function createHotelStructuredData(hotel: Hotel) {
  const url = getHotelCanonicalUrl(hotel);
  const name = hotelPlainText(hotel.name);
  const description = hotelPlainText(hotel.description);
  const streetAddress = hotelPlainText(hotel.address);
  const addressLocality = hotelPlainText(hotel.province);
  const image = hotelImageUrl(hotel.thumbnail);
  const amenities = [...new Set(
    (Array.isArray(hotel.amenities) ? hotel.amenities : [])
      .map(hotelPlainText)
      .filter(Boolean),
  )];
  const hasRating = Number.isSafeInteger(hotel.reviews_count) && hotel.reviews_count > 0 &&
    Number.isFinite(hotel.rating) && hotel.rating >= 1 && hotel.rating <= 5;

  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Hotel",
        "@id": `${url}#hotel`,
        url,
        name,
        ...(description ? { description } : {}),
        ...(image ? { image } : {}),
        ...(streetAddress || addressLocality ? {
          address: {
            "@type": "PostalAddress",
            ...(streetAddress ? { streetAddress } : {}),
            ...(addressLocality ? { addressLocality } : {}),
          },
        } : {}),
        ...(amenities.length ? {
          amenityFeature: amenities.map(amenity => ({
            "@type": "LocationFeatureSpecification",
            name: amenity,
            value: true,
          })),
        } : {}),
        ...(hasRating ? {
          aggregateRating: {
            "@type": "AggregateRating",
            ratingValue: hotel.rating,
            reviewCount: hotel.reviews_count,
            bestRating: 5,
            worstRating: 1,
          },
        } : {}),
      },
      {
        "@type": "BreadcrumbList",
        "@id": `${url}#breadcrumb`,
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Trang chủ", item: siteUrl("/") },
          { "@type": "ListItem", position: 2, name, item: url },
        ],
      },
    ],
  };
}

export function serializeJsonLd(payload: unknown): string {
  const json = JSON.stringify(payload);
  if (json === undefined) throw new TypeError("JSON-LD requires a JSON-serializable value.");
  // Script contents are parsed as raw HTML text even with application/ld+json.
  // Escape delimiters without changing the JSON values that crawlers decode.
  return json.replace(/[<>&\u2028\u2029]/g, character => {
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}
