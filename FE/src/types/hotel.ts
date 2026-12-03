export interface Hotel {
  id: number;
  slug: string;
  name: string;
  province: string;
  address: string;
  price_per_night: number;
  stars: number;
  rating: number;
  reviews_count: number;
  amenities: string[];
  thumbnail: string;
  description: string;
  available_rooms?: number;
  is_refundable?: boolean;
  cancellation_policy?: string;
}

export interface RoomType {
  id: number;
  name: string;
  price: number;
  capacity: number;
  available_rooms: number;
  features: string[];
}

export interface HotelDetails extends Hotel {
  images: string[];
  room_types?: RoomType[];
}

export interface HotelListResponse {
  results: Hotel[];
  amenities?: string[];
  pagination?: HotelPagination | null;
}

export interface HotelPagination {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
}

export interface HotelAvailabilityDay {
  date: string;
  available_rooms: number;
  nightly_rate: number;
  is_available: boolean;
}

export interface HotelAvailabilityResponse {
  results: HotelAvailabilityDay[];
}

export interface HotelSearchFilters {
  location?: string;
  priceMin?: number;
  priceMax?: number;
  starRating?: number;
  stars?: number;
  amenities?: string[];
  limit?: number;
  page?: number;
  pageSize?: number;
  sortBy?: string;
  checkIn?: string;
  checkOut?: string;
  rooms?: number;
  adults?: number;
  children?: number;
}
