import type { Metadata } from "next";
import { cache } from "react";
import AOSWrap from "@/helper/AOSWrap";
import Preloader from "@/helper/Preloader";
import Header from "@/components/layout/Header";
import Breadcrumb from "@/components/layout/Breadcrumb";
import Footer from "@/components/layout/Footer";
import HotelResults from "@/components/hotel/HotelResults";
import SearchFilters from "@/components/search/SearchFilters";
import { fetchHotelSearchResults } from "@/lib/api/hotelApi";
import {
  parseHotelSearchParams,
  type PageSearchParams,
} from "@/lib/hotelSearchParams";
import { siteUrl } from "@/lib/seo";
import type { HotelSearchFilters } from "@/types/hotel";

// The string key shares one result between metadata and the rendered listing.
const getSearchResults = cache((filtersKey: string) =>
  fetchHotelSearchResults(JSON.parse(filtersKey) as HotelSearchFilters));

export const generateMetadata = async ({ searchParams }: RoomPageProps): Promise<Metadata> => {
  const raw = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    if (/^utm_/i.test(key) || ["gclid", "fbclid"].includes(key.toLowerCase())) continue;
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      query.append(key, item);
    }
  }
  const pages = query.getAll("page");
  const validPage = pages.length === 0 || (pages.length === 1 && /^[1-9]\d*$/.test(pages[0]) && Number(pages[0]) <= 10_000);
  let indexable = validPage && [...query.keys()].every((key) => key === "page");
  try {
    const results = await getSearchResults(JSON.stringify(parseHotelSearchParams(raw)));
    const actualPage = results.pagination?.page ?? 1;
    if (Number(pages[0] ?? 1) !== actualPage) indexable = false;
    // Backend clamps beyond the last page; those aliases must not be indexed.
    if (actualPage === 1) query.delete("page");
    else query.set("page", String(actualPage));
  } catch {
    indexable = false;
  }
  query.sort();
  const url = siteUrl(query.size ? `/room/?${query}` : "/room/");
  return {
    title: "Tìm phòng khách sạn | VPL Booking",
    description: "Tìm và so sánh khách sạn theo điểm đến, tiện nghi và ngân sách cho chuyến đi của bạn.",
    alternates: { canonical: url },
    robots: { index: indexable, follow: true },
    openGraph: {
      title: "Tìm phòng khách sạn | VPL Booking",
      description: "Tìm và so sánh khách sạn theo điểm đến, tiện nghi và ngân sách cho chuyến đi của bạn.",
      url,
      type: "website",
    },
  };
};

export const dynamic = "force-dynamic";

interface RoomPageProps {
  searchParams: Promise<PageSearchParams>;
}

export default async function Page({ searchParams }: RoomPageProps) {
  const rawSearchParams = await searchParams;
  const filters = parseHotelSearchParams(rawSearchParams);
  let hotels: Awaited<ReturnType<typeof fetchHotelSearchResults>>["hotels"] = [];
  let amenities: Awaited<ReturnType<typeof fetchHotelSearchResults>>["amenities"] = [];
  let pagination: Awaited<ReturnType<typeof fetchHotelSearchResults>>["pagination"];
  let error: string | null = null;

  try {
    const results = await getSearchResults(JSON.stringify(filters));
    hotels = results.hotels;
    amenities = results.amenities;
    pagination = results.pagination;
  } catch (requestError) {
    error =
      requestError instanceof Error
        ? requestError.message
        : "Unable to load hotels.";
  }

  return (
    <AOSWrap>
      {/* Preloader */}
      <Preloader />

      {/* HeaderTwo */}
      <Header />

      {/* Breadcrumb */}
      <Breadcrumb 
        title='Phòng nghỉ' 
        sub_title='Danh sách phòng' 
        titleKey='menu.rooms'
        subTitleKey='menu.roomList'
        imageUrl={hotels[0]?.thumbnail} 
      />

      <SearchFilters amenities={amenities} filters={filters} />

      {error ? (
        <section className='bg_2 tw-pb-12'>
          <div className='container'>
            <div className='alert alert-danger' role='alert'>
              {error}
            </div>
          </div>
        </section>
      ) : null}

      <HotelResults hotels={hotels} pagination={pagination} searchParams={rawSearchParams} />

      {/* FooterOne */}
      <Footer />
    </AOSWrap>
  );
}
