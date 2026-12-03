import { fetchBackendJson } from "./backend";
import { createBookingRequestSchema } from "@/lib/validation/checkoutSchema";
import type {
  BookingListResponse,
  BookingSummary,
  CreateBookingRequest,
  CreateBookingResponse,
  BookingQuote,
  CheckoutSelection,
  RoomHoldResponse,
  BookingReview,
} from "@/types/booking";

interface BookingApiOptions {
  authToken?: string;
  headers?: HeadersInit;
}

export async function createBooking(
  payload: CreateBookingRequest,
  options: BookingApiOptions = {},
): Promise<CreateBookingResponse> {
  const sanitizedPayload = createBookingRequestSchema.parse(payload);

  return fetchBackendJson<CreateBookingResponse>("/bookings/", {
    method: "POST",
    body: sanitizedPayload,
    authToken: options.authToken,
    headers: options.headers,
  });
}

export async function fetchMyBookings(
  options: BookingApiOptions = {},
): Promise<BookingSummary[]> {
  const response = await fetchBackendJson<BookingListResponse>("/bookings/my/", {
    authToken: options.authToken,
    headers: options.headers,
  });

  return response.results;
}

export async function fetchBookingById(
  bookingId: string,
  options: BookingApiOptions = {},
): Promise<BookingSummary> {
  return fetchBackendJson<BookingSummary>(
    `/bookings/${encodeURIComponent(bookingId)}/`,
    {
      authToken: options.authToken,
      headers: options.headers,
    },
  );
}

export async function fetchGuestBooking(
  bookingId: string,
  contact: string,
): Promise<BookingSummary> {
  const params = new URLSearchParams({
    booking_id: bookingId,
    contact: contact,
  });
  return fetchBackendJson<BookingSummary>(`/bookings/guest-lookup/?${params.toString()}`);
}

export async function cancelBooking(
  bookingId: string,
  options: BookingApiOptions = {},
): Promise<BookingSummary> {
  return fetchBackendJson<BookingSummary>(
    `/bookings/${encodeURIComponent(bookingId)}/cancel/`,
    {
      method: "POST",
      authToken: options.authToken,
      headers: options.headers,
    },
  );
}

export function createQuote(selection: CheckoutSelection): Promise<BookingQuote> {
  return fetchBackendJson<BookingQuote>("/quotes/", { method: "POST", body: selection });
}

export async function holdRoom(
  payload: { quote_id: string }
): Promise<RoomHoldResponse> {
  return fetchBackendJson<RoomHoldResponse>("/holds/", {
    method: "POST",
    body: payload,
  });
}

export function releaseRoomHold(holdId: string): Promise<void> {
  return fetchBackendJson<void>(`/holds/${encodeURIComponent(holdId)}/`, { method: "DELETE" });
}

export function fetchRoomHold(holdId: string): Promise<RoomHoldResponse> {
  return fetchBackendJson<RoomHoldResponse>(`/holds/${encodeURIComponent(holdId)}/`);
}

export function applyHoldPromotion(
  holdId: string,
  payload: { quote_id: string; promotion_code: string },
): Promise<RoomHoldResponse> {
  return fetchBackendJson<RoomHoldResponse>(`/holds/${encodeURIComponent(holdId)}/promotion/`, {
    method: "POST",
    body: payload,
  });
}

export function createBookingReview(
  bookingId: string,
  payload: { rating: number; content: string },
): Promise<BookingReview> {
  return fetchBackendJson<BookingReview>(
    `/bookings/${encodeURIComponent(bookingId)}/review/`,
    { method: "POST", body: payload },
  );
}
