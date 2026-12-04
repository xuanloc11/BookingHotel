import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";

import Breadcrumb from "@/components/layout/Breadcrumb";
import Footer from "@/components/layout/Footer";
import Header from "@/components/layout/Header";
import HotelDetails from "@/components/hotel/HotelDetails";
import AOSWrap from "@/helper/AOSWrap";
import Preloader from "@/helper/Preloader";
import { fetchHotelAvailability, fetchHotelBySlug } from "@/lib/api/hotelApi";
import { NO_INDEX_METADATA, siteUrl } from "@/lib/seo";
import type { HotelAvailabilityDay } from "@/types/hotel";

interface HotelDetailsPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export const dynamic = "force-dynamic";

const getHotel = cache(fetchHotelBySlug);

function plainText(value: string): string {
  return value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function descriptionSnippet(value: string): string {
  if (value.length <= 160) return value;
  return `${value.slice(0, 157).trimEnd()}...`;
}

function thumbnailUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export async function generateMetadata({
  params,
}: HotelDetailsPageProps): Promise<Metadata> {
  const { slug } = await params;

  try {
    const hotel = await getHotel(slug);
    const title = plainText(hotel.name);
    const location = [hotel.address, hotel.province]
      .map(plainText)
      .filter(Boolean)
      .join(", ");
    const description = descriptionSnippet(
      [
        location ? `${title} tại ${location}.` : `${title}.`,
        plainText(hotel.description) || "Xem thông tin, tiện nghi và phòng tại khách sạn.",
      ].join(" "),
    );
    const canonicalSlug = hotel.slug?.trim() ? hotel.slug : String(hotel.id);
    const url = siteUrl(`/hotel/${encodeURIComponent(canonicalSlug)}/`);
    const thumbnail = thumbnailUrl(hotel.thumbnail);

    return {
      title,
      description,
      alternates: { canonical: url },
      robots: { index: true, follow: true },
      openGraph: {
        type: "website",
        locale: "vi_VN",
        title,
        description,
        url,
        ...(thumbnail ? { images: [{ url: thumbnail, alt: title }] } : {}),
      },
      twitter: {
        card: thumbnail ? "summary_large_image" : "summary",
        title,
        description,
        ...(thumbnail ? { images: [thumbnail] } : {}),
      },
    };
  } catch {
    return {
      ...NO_INDEX_METADATA,
      title: "Không tìm thấy khách sạn",
      description: "Không tìm thấy thông tin khách sạn được yêu cầu.",
    };
  }
}

export default async function HotelDetailsPage({
  params,
  searchParams,
}: HotelDetailsPageProps) {
  const { slug } = await params;
  const resolvedSearchParams = await searchParams;

  try {
    const hotel = await getHotel(slug);
    
    const roomAvailabilities: Record<number, HotelAvailabilityDay[]> = {};
    if (hotel.room_types && hotel.room_types.length > 0) {
      await Promise.all(
        hotel.room_types.map(async (room) => {
          roomAvailabilities[room.id] = await fetchHotelAvailability(slug, room.id);
        })
      );
    } else {
      roomAvailabilities[0] = await fetchHotelAvailability(slug);
    }

    return (
      <AOSWrap>
        <Preloader />
        <Header />
        <Breadcrumb title={hotel.name} sub_title='Chi tiết khách sạn' subTitleKey='breadcrumb.hotelDetails' imageUrl={hotel.thumbnail} />
        <HotelDetails 
          roomAvailabilities={roomAvailabilities} 
          hotel={hotel} 
          searchParams={resolvedSearchParams} 
        />
        <Footer />
      </AOSWrap>
    );
  } catch {
    notFound();
  }
}
