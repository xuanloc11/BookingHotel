import { expect, test, type APIRequestContext } from "@playwright/test";
import type { BookingQuote } from "../src/types/booking";

const password = process.env.DEMO_PASSWORD || "Local-demo-only-Booking-286!";

async function change(request: APIRequestContext, origin: string, path: string, method: string, data?: unknown) {
  const csrf = await request.get("/api/backend/csrf/");
  expect(csrf.ok(), await csrf.text()).toBeTruthy();
  const { csrf_token } = await csrf.json();
  return request.fetch(`/api/backend/${path}`, { method, data, headers: { "X-CSRFToken": csrf_token, Origin: origin } });
}

async function login(request: APIRequestContext, origin: string, email: string) {
  const response = await change(request, origin, "auth/login/", "POST", { email, password });
  expect(response.status(), await response.text()).toBe(200);
}

function addDays(date: string, offset: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function futureMonday() {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const date = addDays(today, 120);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, (8 - weekday) % 7);
}

test("real bulk price form changes selected nightly quotes while preserving stock and unrelated prices", async ({ page, playwright, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const customer = await playwright.request.newContext({ baseURL });
  let roomId: number | undefined;
  try {
    await login(page.request, origin, "demo.vendor@example.test");
    await login(customer, origin, "demo.customer@example.test");
    await page.addInitScript(() => {
      localStorage.setItem("app_currency", "VND");
      localStorage.setItem("app_language", "vi");
    });
    const hotelResponse = await customer.get("/api/backend/hotels/demo-ha-noi/");
    expect(hotelResponse.ok(), await hotelResponse.text()).toBeTruthy();
    const hotel: { id: number } = await hotelResponse.json();
    const name = `Bulk rate E2E ${Date.now().toString(36)}`;
    const created = await change(page.request, origin, "vendor/hotels/rooms/", "POST", {
      name, price: 400000, capacity: 2, available_rooms: 8, features: ["Bulk price test only"],
    });
    expect(created.status(), await created.text()).toBe(200);
    roomId = (await created.json()).id;
    expect(roomId).toBeDefined();
    const start = futureMonday();
    const end = addDays(start, 6);
    // Set two known daily overrides before exercising the price-only form.
    for (const [offset, rate] of [[0, 410000], [1, 425000]]) {
      const response = await change(page.request, origin, "vendor/inventory/", "PUT", {
        room_type_id: roomId, date: addDays(start, offset), total_rooms: 10, blocked_rooms: 2, nightly_rate: rate,
      });
      expect(response.status(), await response.text()).toBe(200);
    }
    async function quote(checkIn: string, checkOut: string): Promise<BookingQuote> {
      const response = await change(customer, origin, "quotes/", "POST", {
        hotel_id: hotel.id, room_selections: [{ room_type_id: roomId, quantity: 1 }],
        check_in: checkIn, check_out: checkOut, guests: { adults: 2, children: 0, rooms: 1 },
      });
      expect(response.status(), await response.text()).toBe(201);
      return response.json();
    }
    const before = await quote(start, addDays(end, 1));
    const originalNightly = new Map(before.price.nightly_totals!.map(night => [night.date, night.total]));
    expect(originalNightly.get(start)).toBe(410000);
    expect(originalNightly.get(addDays(start, 1))).toBe(425000);

    await page.goto("/extranet/hotels/rooms/");
    await page.getByLabel("Loại phòng", { exact: true }).selectOption(String(roomId));
    await page.getByLabel("Xem 14 ngày từ", { exact: true }).fill(start);
    const section = page.locator('section[aria-labelledby="inventory-title"]');
    const firstRow = section.getByRole("row").filter({ has: page.getByRole("rowheader", { name: start, exact: true }) });
    await expect(firstRow.getByLabel(`Giá ${start}`, { exact: true })).toHaveValue("410000");
    await firstRow.getByLabel(`Lượng phòng ${start}`, { exact: true }).fill("11");
    await firstRow.getByLabel(`Khóa bán ${start}`, { exact: true }).fill("3");
    await page.getByRole("button", { name: "Đặt giá hàng loạt", exact: true }).click();
    const form = page.locator("#inventory-bulk-prices");
    await form.getByLabel("Áp dụng từ ngày", { exact: true }).fill(start);
    await form.getByLabel("Đến hết ngày", { exact: true }).fill(end);
    await form.getByLabel("Giá mỗi đêm (VND)", { exact: true }).fill("765000");
    const labels = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ nhật"];
    for (const [weekday, label] of labels.entries()) await form.getByLabel(label, { exact: true }).setChecked([0, 4, 6].includes(weekday));
    await expect(form.getByRole("status")).toContainText("Sẽ cập nhật 3 ngày");
    const saved = page.waitForResponse(response => response.url().endsWith("/api/backend/vendor/inventory/prices/") && response.request().method() === "PUT");
    await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
    const response = await saved;
    expect(response.status(), await response.text()).toBe(200);
    const updatedDates = [start, addDays(start, 4), end];
    expect(await response.json()).toEqual({ room_type_id: roomId, nightly_rate: 765000, updated_days: 3, updated_dates: updatedDates });
    await expect(section.getByRole("status").filter({ hasText: "Đã cập nhật giá cho 3 ngày." })).toBeVisible();
    await expect(firstRow.getByLabel(`Lượng phòng ${start}`, { exact: true })).toHaveValue("11");
    await expect(firstRow.getByLabel(`Khóa bán ${start}`, { exact: true })).toHaveValue("3");
    await expect(firstRow.getByLabel(`Giá ${start}`, { exact: true })).toHaveValue("765000");

    const inventoryResponse = await page.request.get(`/api/backend/vendor/inventory/?start=${start}&days=7`);
    expect(inventoryResponse.ok(), await inventoryResponse.text()).toBeTruthy();
    const inventory: { rooms: Record<string, { date: string; total_rooms: number; blocked_rooms: number; occupied_rooms: number; available_rooms: number; nightly_rate: number }[]> } = await inventoryResponse.json();
    const days = inventory.rooms[String(roomId)];
    expect(days).toHaveLength(7);
    expect(days[0]).toMatchObject({ total_rooms: 10, blocked_rooms: 2, occupied_rooms: 0, available_rooms: 8, nightly_rate: 765000 });
    expect(days[1]).toMatchObject({ total_rooms: 10, blocked_rooms: 2, nightly_rate: 425000 });
    for (const offset of [2, 3, 4, 5, 6]) expect(days[offset]).toMatchObject({ total_rooms: 8, blocked_rooms: 0, occupied_rooms: 0, available_rooms: 8 });

    const expectedNightly = Array.from({ length: 7 }, (_, offset) => {
      const date = addDays(start, offset);
      return { date, total: updatedDates.includes(date) ? 765000 : originalNightly.get(date)! };
    });
    for (const expected of expectedNightly) {
      const current = await quote(expected.date, addDays(expected.date, 1));
      expect(current.price.nightly_totals, expected.date).toEqual([expected]);
      expect(current.price.subtotal, expected.date).toBe(expected.total);
    }
    const after = await quote(start, addDays(end, 1));
    expect(after.price.nightly_totals).toEqual(expectedNightly);
    expect(after.price.subtotal).toBe(expectedNightly.reduce((sum, night) => sum + night.total, 0));
    expect(after.quote_id).not.toBe(before.quote_id);

    await form.getByLabel("Cách đặt giá").selectOption("increase");
    await form.getByLabel("Mức điều chỉnh (%)").fill("15");
    await expect(form.getByText("Giá mới 460.000 VND/đêm")).toBeVisible();
    await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
    await expect(firstRow.getByLabel(`Giá ${start}`, { exact: true })).toHaveValue("460000");
    const adjusted = await quote(start, addDays(end, 1));
    expect(adjusted.price.nightly_totals).toEqual(expectedNightly.map(night =>
      updatedDates.includes(night.date) ? { ...night, total: 460000 } : night));
  } finally {
    // A hold leaves permanent room history, so this isolated flow creates quotes only.
    // Quote room lines are JSON snapshots; deleting this temporary room is supported.
    if (roomId !== undefined) {
      const deleted = await change(page.request, origin, `vendor/hotels/rooms/${roomId}/`, "DELETE");
      expect(deleted.status(), await deleted.text()).toBe(200);
    }
    await customer.dispose();
  }
});
