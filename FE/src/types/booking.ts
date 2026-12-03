export type BookingStatus =
  | "pending"
  | "confirmed"
  | "cancelled"
  | "completed"
  | "no_show"
  | "relocated";

export type PaymentMethod = "pay_at_hotel" | "bank_transfer" | "card";

export type PaymentProvider = "manual" | "stripe" | "vnpay" | "momo";

export interface BookingGuestCounts {
  adults: number;
  children: number;
  rooms: number;
}

export interface BookingCustomerInfo {
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  country?: string;
  special_requests?: string;
}

export interface BookingPaymentIntent {
  method: PaymentMethod;
  provider?: PaymentProvider;
  payment_token?: string;
  return_url?: string;
}

export interface CreateBookingRequest {
  quote_id: string;
  hold_id: string;
  idempotency_key: string;
  customer: BookingCustomerInfo;
  payment: BookingPaymentIntent;
}

export interface BookingPriceBreakdown {
  currency: string;
  nightly_rate: number;
  nights: number;
  rooms: number;
  subtotal: number;
  discount_amount?: number;
  discounted_subtotal?: number;
  promotion?: BookingPromotion | null;
  taxes_and_fees: number;
  total: number;
  tax_rate?: string;
  nightly_totals?: { date: string; total: number }[];
  cancellation_policy?: string;
  cancellation_deadline?: string;
  is_refundable?: boolean;
  deposit_percentage?: number;
}

export interface BookingPromotion {
  id: number;
  code: string;
  name: string;
  discount_type: "percentage" | "fixed";
  discount_value: number;
}

export interface BookingQuote {
  quote_id: string;
  expires_at: string;
  selection: CheckoutSelection;
  price: BookingPriceBreakdown;
  room_lines: { room_type_id: number; room_type_name: string; quantity: number; price: number; subtotal: number }[];
  payment_methods: PaymentMethod[];
}

export interface RoomHoldResponse extends BookingQuote { hold_id: string }

export interface CreateBookingResponse {
  booking_id: string;
  status: BookingStatus;
  hotel_id: number;
  check_in: string;
  check_out: string;
  guests: BookingGuestCounts;
  customer_email: string;
  price?: BookingPriceBreakdown;
  confirmation_message?: string;
  created_at?: string;
}

export interface BookingSummary {
  id: number | string;
  booking_id: string;
  hotel_id: number;
  hotel_name: string;
  hotel_thumbnail?: string;
  rooms: { room_type_id: number; room_type_name: string; quantity: number; price: number }[];
  check_in: string;
  check_out: string;
  guests: BookingGuestCounts;
  customer: BookingCustomerInfo;
  status: BookingStatus;
  total: number;
  currency: string;
  is_group_booking: boolean;
  created_at: string;
  price?: BookingPriceBreakdown;
  deposit_amount?: number;
  is_deposit_paid?: boolean;
  is_refundable?: boolean;
  review?: BookingReview | null;
}

export interface BookingReview {
  id: number;
  rating: number;
  content: string;
  reply: string;
  status: "pending" | "replied";
  created_at: string;
}

export interface BookingListResponse {
  results: BookingSummary[];
}

export interface CheckoutSelection {
  hotel_id: number;
  room_selections?: { room_type_id: number; quantity: number }[];
  check_in: string;
  check_out: string;
  guests: BookingGuestCounts;
}
