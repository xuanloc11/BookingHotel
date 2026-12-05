import { fetchBackendJson, type BackendFetchOptions } from "./backend";

function getAuthOptions(options: BackendFetchOptions = {}) {
  return options;
}

export type PromotionDiscountType = "percentage" | "fixed";
export type PromotionGuestScope = "all" | "new_guests" | "returning_guests";

export interface VendorPromotion {
  id: number;
  code: string;
  name: string;
  discount_type: PromotionDiscountType;
  discount_value: number;
  min_nights?: number;
  min_subtotal?: number;
  stay_start_date?: string | null;
  stay_end_date?: string | null;
  usage_limit?: number | null;
  per_user_limit?: number | null;
  guest_scope?: PromotionGuestScope;
  reserved_count?: number;
  remaining_uses?: number | null;
  start_date: string | null;
  end_date: string | null;
  usage_count: number;
  is_active: boolean;
}

export interface VendorPromotionInput {
  code: string;
  name: string;
  discount_type: PromotionDiscountType;
  discount_value: number;
  min_nights?: number;
  min_subtotal?: number;
  stay_start_date?: string | null;
  stay_end_date?: string | null;
  usage_limit?: number | null;
  per_user_limit?: number | null;
  guest_scope?: PromotionGuestScope;
  start_date: string;
  end_date: string;
  is_active: boolean;
}

export async function getVendorPromotions() {
  return fetchBackendJson<{ promotions: VendorPromotion[] }>(
    "/vendor/promotions/",
    getAuthOptions(),
  );
}

export async function createVendorPromotion(data: VendorPromotionInput) {
  return fetchBackendJson<{ message: string; id: number }>(
    "/vendor/promotions/",
    getAuthOptions({ method: "POST", body: data }),
  );
}

export async function deleteVendorPromotion(promotionId: number) {
  return fetchBackendJson<{ message: string }>(
    `/vendor/promotions/${promotionId}/`,
    getAuthOptions({ method: "DELETE" }),
  );
}

export function updateVendorPromotion(promotionId: number, data: Partial<VendorPromotionInput>) {
  return fetchBackendJson<{ message: string; id: number; promotion: VendorPromotion }>(
    `/vendor/promotions/${promotionId}/`,
    getAuthOptions({ method: "PATCH", body: data }),
  );
}

export async function getExtranetDashboard(period: string = 'all', startDate?: string, endDate?: string) {
  const params = new URLSearchParams({ period });
  if (startDate) params.append('start_date', startDate);
  if (endDate) params.append('end_date', endDate);

  return fetchBackendJson<any>(`/vendor/dashboard/?${params.toString()}`, getAuthOptions());
}

export async function getVendorFinance() {
  return fetchBackendJson<any>('/vendor/finance/', getAuthOptions());
}

export async function getVendorHotel() {
  return fetchBackendJson<any>('/vendor/hotels/', getAuthOptions());
}

export async function createVendorHotel(data: any) {
  return fetchBackendJson<any>('/vendor/hotels/', getAuthOptions({
    method: 'POST',
    body: data
  }));
}

export async function updateVendorHotel(data: any) {
  return fetchBackendJson<any>('/vendor/hotels/', getAuthOptions({
    method: 'PUT',
    body: data
  }));
}

export async function getVendorRooms() {
  return fetchBackendJson<any>('/vendor/hotels/rooms/', getAuthOptions());
}

export async function createVendorRoom(data: any) {
  return fetchBackendJson<any>('/vendor/hotels/rooms/', getAuthOptions({
    method: 'POST',
    body: data
  }));
}

export async function updateVendorRoom(roomId: number, data: any) {
  return fetchBackendJson<any>(`/vendor/hotels/rooms/${roomId}/`, getAuthOptions({
    method: 'PUT',
    body: data
  }));
}

export async function deleteVendorRoom(roomId: number) {
  return fetchBackendJson<any>(`/vendor/hotels/rooms/${roomId}/`, getAuthOptions({
    method: 'DELETE'
  }));
}

export async function getVendorBookings() {
  return fetchBackendJson<any>('/vendor/bookings/', getAuthOptions());
}

export async function updateVendorBookingStatus(bookingId: string, status: string) {
  return fetchBackendJson<any>(`/vendor/bookings/${bookingId}/`, getAuthOptions({
    method: 'PUT',
    body: { status }
  }));
}

export async function getVendorWithdrawals() {
  return fetchBackendJson<any>('/vendor/withdrawals/', getAuthOptions());
}

export async function createVendorWithdrawal(amount: number) {
  return fetchBackendJson<any>('/vendor/withdrawals/', getAuthOptions({
    method: 'POST',
    body: { amount }
  }));
}

export async function getVendorSettings() {
  return fetchBackendJson<any>('/vendor/settings/', getAuthOptions());
}

export async function updateVendorSettings(data: any) {
  return fetchBackendJson<any>('/vendor/settings/', getAuthOptions({
    method: 'PUT',
    body: data
  }));
}
