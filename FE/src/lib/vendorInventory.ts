export type VendorBulkPriceInput = {
  room_type_id: number;
  start_date: string;
  end_date: string;
  weekdays: number[];
  nightly_rate: number;
} & ({ adjustment_percent: number; expected_base_price: number } |
  { adjustment_percent?: never; expected_base_price?: never });

export type VendorBulkPriceResult = {
  room_type_id: number;
  nightly_rate: number;
  updated_days: number;
  updated_dates: string[];
};

const DAY_MILLISECONDS = 86_400_000;

export function vietnamInventoryToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function inventoryDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

export function addInventoryDays(value: string, count: number): string {
  const parsed = inventoryDate(value);
  if (!parsed) throw new Error("Ngày lịch phòng không hợp lệ.");
  parsed.setUTCDate(parsed.getUTCDate() + count);
  return parsed.toISOString().slice(0, 10);
}

export function inventoryRangeDays(start: string, end: string): number {
  const first = inventoryDate(start);
  const last = inventoryDate(end);
  return first && last ? (last.getTime() - first.getTime()) / DAY_MILLISECONDS + 1 : 0;
}

export function matchingInventoryDates(start: string, end: string, weekdays: number[]): string[] {
  const count = inventoryRangeDays(start, end);
  if (count < 1 || count > 90) return [];
  const dates: string[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const date = addInventoryDays(start, offset);
    const weekday = (inventoryDate(date)!.getUTCDay() + 6) % 7;
    if (weekdays.includes(weekday)) dates.push(date);
  }
  return dates;
}

export function validateBulkPriceResult(value: unknown, input: VendorBulkPriceInput): VendorBulkPriceResult {
  if (!value || typeof value !== "object") throw new Error("Kết quả cập nhật giá không hợp lệ.");
  const result = value as Record<string, unknown>;
  if (result.room_type_id !== input.room_type_id || result.nightly_rate !== input.nightly_rate ||
    !Array.isArray(result.updated_dates) || result.updated_dates.length === 0 ||
    result.updated_days !== result.updated_dates.length) {
    throw new Error("Kết quả cập nhật giá không hợp lệ.");
  }
  const allowedDates = new Set(matchingInventoryDates(input.start_date, input.end_date, input.weekdays));
  if (result.updated_dates.length !== allowedDates.size) throw new Error("Kết quả cập nhật giá không hợp lệ.");
  let previous = "";
  for (const date of result.updated_dates) {
    if (typeof date !== "string" || !allowedDates.has(date) || date <= previous) {
      throw new Error("Kết quả cập nhật giá không hợp lệ.");
    }
    previous = date;
  }
  return result as VendorBulkPriceResult;
}
