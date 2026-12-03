import { fetchBackendJson } from "./backend";
import type {
  Hotel,
  HotelAvailabilityDay,
  HotelAvailabilityResponse,
  HotelDetails,
  HotelListResponse,
  HotelPagination,
  HotelSearchFilters,
} from "@/types/hotel";

export interface ProvinceData {
  name: string;
  hotel_count: number;
}

export interface ProvinceResponse {
  results: ProvinceData[];
}

export async function fetchProvinces(): Promise<ProvinceData[]> {
  const response = await fetchBackendJson<ProvinceResponse>(`/provinces/`);
  return response.results;
}

export async function fetchFeaturedHotels(limit = 3): Promise<Hotel[]> {
  const response = await fetchBackendJson<HotelListResponse>(`/hotels/?limit=${limit}`);
  return response.results;
}

export async function fetchHotels(
  filters: HotelSearchFilters = {},
): Promise<Hotel[]> {
  const query = buildHotelQuery(filters);
  const response = await fetchBackendJson<HotelListResponse>(
    `/hotels/${query ? `?${query}` : ""}`,
  );
  return response.results;
}

export async function fetchHotelSearchResults(
  filters: HotelSearchFilters = {},
): Promise<{ hotels: Hotel[]; amenities: string[]; pagination?: HotelPagination }> {
  const queryString = buildHotelQuery(filters);
  const response = await fetchBackendJson<HotelListResponse>(
    queryString ? `/hotels/?${queryString}` : "/hotels/"
  );

  return {
    hotels: response.results,
    amenities: response.amenities ?? collectAmenities(response.results),
    pagination: response.pagination ?? undefined,
  };
}

export async function fetchHotelBySlug(slug: string): Promise<HotelDetails> {
  try {
    const hotel = await fetchBackendJson<Hotel>(`/hotels/${slug}/`);
    return toHotelDetails(hotel);
  } catch {
    throw new Error("Hotel not found.");
  }
}

export async function fetchHotelAvailability(
  slug: string,
  roomId?: number,
): Promise<HotelAvailabilityDay[]> {
  try {
    const url = roomId 
      ? `/hotels/${slug}/availability/?room_type_id=${roomId}`
      : `/hotels/${slug}/availability/`;
    const response = await fetchBackendJson<HotelAvailabilityResponse>(url);

    return response.results;
  } catch {
    const hotel = await fetchHotelBySlug(slug);
    return generateAvailability(hotel);
  }
}

function buildHotelQuery(filters: HotelSearchFilters): string {
  const params = new URLSearchParams();

  if (filters.location) {
    params.set("location", filters.location);
  }

  if (filters.priceMin !== undefined) {
    params.set("priceMin", String(filters.priceMin));
  }

  if (filters.priceMax !== undefined) {
    params.set("priceMax", String(filters.priceMax));
  }

  if (filters.starRating !== undefined) {
    params.set("starRating", String(filters.starRating));
  }

  if (filters.stars !== undefined) {
    params.set("stars", String(filters.stars));
  }

  if (filters.sortBy) {
    params.set("sortBy", filters.sortBy);
  }

  filters.amenities?.forEach((amenity) => params.append("amenities", amenity));
  if (filters.checkIn) params.set("checkIn", filters.checkIn);
  if (filters.checkOut) params.set("checkOut", filters.checkOut);
  if (filters.rooms !== undefined) params.set("rooms", String(filters.rooms));
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));
  if (filters.page !== undefined) params.set("page", String(filters.page));
  if (filters.pageSize !== undefined) params.set("pageSize", String(filters.pageSize));

  return params.toString();
}

function collectAmenities(hotels: Hotel[]): string[] {
  const amenities = new Set<string>();

  hotels.forEach((hotel) => {
    hotel.amenities.forEach((amenity) => amenities.add(amenity));
  });

  return [...amenities].sort((first, second) => first.localeCompare(second));
}

function toHotelDetails(hotel: Hotel): HotelDetails {
  return {
    ...hotel,
    images: [
      hotel.thumbnail,
      "https://images.unsplash.com/photo-1590490360182-c33d57733427?q=80&w=1000&auto=format&fit=crop",
      "https://images.unsplash.com/photo-1582719478250-c89cae4dc85b?q=80&w=1000&auto=format&fit=crop",
      "https://images.unsplash.com/photo-1520250497591-112f2f40a3f4?q=80&w=1000&auto=format&fit=crop",
    ],
  };
}

function generateAvailability(hotel: Hotel): HotelAvailabilityDay[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  return Array.from({ length: 21 }, (_, index) => {
    const date = new Date(today);
    date.setDate(today.getDate() + index);
    const isAvailable = index % 6 !== 5;

    return {
      date: date.toISOString().slice(0, 10),
      available_rooms: isAvailable ? 4 - (index % 3) : 0,
      nightly_rate: hotel.price_per_night,
      is_available: isAvailable,
    };
  });
}
