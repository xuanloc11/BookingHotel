import { expect, test, type APIRequestContext } from "@playwright/test";
import type { CreateBookingRequest, RoomHoldResponse } from "../src/types/booking";

const password = process.env.DEMO_PASSWORD || "Local-demo-only-Booking-286!";

async function change(request: APIRequestContext, origin: string, path: string, method: string, data?: unknown) {
  const csrf = await request.get("/api/backend/csrf/");
  expect(csrf.ok(), await csrf.text()).toBeTruthy();
  const { csrf_token } = await csrf.json();
  return request.fetch(`/api/backend/${path}`, {
    method, data, headers: { "X-CSRFToken": csrf_token, Origin: origin },
  });
}

async function login(request: APIRequestContext, origin: string, email: string) {
  const response = await change(request, origin, "auth/login/", "POST", { email, password });
  expect(response.status(), await response.text()).toBe(200);
}

function futureDate(offset: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

test("real per-account limit survives booking replay and cancellation while another account can still apply", async ({ page, playwright, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const vendor = await playwright.request.newContext({ baseURL });
  const otherCustomer = await playwright.request.newContext({ baseURL });
  const holds: { request: APIRequestContext; hold: RoomHoldResponse }[] = [];
  let promotionId: number | undefined;
  let held: RoomHoldResponse;
  let bookingId: string | undefined;
  try {
    await login(vendor, origin, "demo.vendor@example.test");
    await login(otherCustomer, origin, "demo.admin@example.test");
    await login(page.request, origin, "demo.customer@example.test");
    await page.addInitScript(() => {
      localStorage.setItem("app_currency", "VND");
      localStorage.setItem("app_language", "vi");
    });
    const hotelResponse = await page.request.get("/api/backend/hotels/demo-ha-noi/");
    expect(hotelResponse.ok(), await hotelResponse.text()).toBeTruthy();
    const hotel: { id: number; room_types: { id: number; name: string }[] } = await hotelResponse.json();
    const room = hotel.room_types.find(item => item.name === "Standard Demo");
    expect(room).toBeDefined();
    const selections = [{ room_type_id: room!.id, quantity: 1 }];
    const code = `ACCOUNT${Date.now().toString(36).toUpperCase()}`;
    const created = await change(vendor, origin, "vendor/promotions/", "POST", {
      code, name: "Một lượt cho mỗi tài khoản", discount_type: "percentage", discount_value: 20,
      start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
      usage_limit: null, per_user_limit: 1,
    });
    expect(created.status(), await created.text()).toBe(200);
    promotionId = (await created.json()).id;

    async function openCheckout(offset: number) {
      const query = new URLSearchParams({
        hotelId: String(hotel.id), roomSelections: JSON.stringify(selections),
        checkIn: futureDate(offset), checkOut: futureDate(offset + 2),
        adults: "2", children: "0", rooms: "1",
      });
      const holdResponse = page.waitForResponse(response => response.url().endsWith("/api/backend/holds/") && response.request().method() === "POST");
      await page.goto(`/checkout/?${query}`);
      const result = await holdResponse;
      expect(result.status(), await result.text()).toBe(201);
      held = await result.json();
      holds.push({ request: page.request, hold: held });
      await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
    }

    async function applyOnPage(status: number) {
      const applied = page.waitForResponse(result => result.url().endsWith(`/holds/${held.hold_id}/promotion/`) && result.request().method() === "POST");
      await page.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
      await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
      const result = await applied;
      expect(result.status(), await result.text()).toBe(status);
      return result;
    }

    async function expectCounts(used: number, reserved: number) {
      const list = await vendor.get("/api/backend/vendor/promotions/");
      expect(list.ok(), await list.text()).toBeTruthy();
      const result: { promotions: { id: number; usage_count: number; reserved_count: number; remaining_uses: number | null }[] } = await list.json();
      expect(result.promotions.find(item => item.id === promotionId)).toMatchObject({
        per_user_limit: 1, usage_limit: null, usage_count: used, reserved_count: reserved, remaining_uses: null,
      });
    }

    await openCheckout(27);
    const accepted: RoomHoldResponse = await (await applyOnPage(200)).json();
    held = accepted;
    await expect(page.getByRole("status").filter({ hasText: `Đã áp dụng mã ${code}` })).toBeVisible();
    const acceptedTotal = await page.locator("aside dd.fw-bold").innerText();
    await expectCounts(0, 1);
    await page.locator('input[name="first_name"]').fill("An");
    await page.locator('input[name="last_name"]').fill("Nguyễn");
    await page.locator('input[name="email"]').fill("travel-booker@example.test");
    await page.locator('input[name="phone"]').fill("0901234567");
    await page.getByRole("checkbox").check();
    const bookingResponse = page.waitForResponse(result => result.url().endsWith("/api/backend/bookings/") && result.request().method() === "POST");
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
    const booking = await bookingResponse;
    const submitted: CreateBookingRequest = booking.request().postDataJSON();
    expect(booking.status(), await booking.text()).toBe(201);
    bookingId = (await booking.json()).booking_id;
    await expect(page).toHaveURL(/booking-success/);
    await expect(page.locator("dd.fw-bold")).toHaveText(acceptedTotal);
    const replay = await change(page.request, origin, "bookings/", "POST", submitted);
    expect(replay.status(), await replay.text()).toBe(200);
    expect((await replay.json()).booking_id).toBe(bookingId);
    await expectCounts(1, 0);
    const cancelled = await change(page.request, origin, `bookings/${bookingId}/cancel/`, "POST");
    expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
    bookingId = undefined;
    await expectCounts(1, 0);

    await openCheckout(30);
    const originalTotal = await page.locator("aside dd.fw-bold").innerText();
    const originalHold = held!;
    const rejected = await applyOnPage(400);
    expect(await rejected.json()).toMatchObject({ code: "promotion_user_limit_reached", fields: { promotion_code: expect.any(String) } });
    await expect(page.locator("#checkout-promotion-error")).toContainText("Tài khoản");
    await expect(page.locator("aside dd.fw-bold")).toHaveText(originalTotal);
    const unchanged = await page.request.get(`/api/backend/holds/${held!.hold_id}/`);
    expect(unchanged.ok(), await unchanged.text()).toBeTruthy();
    expect(await unchanged.json()).toMatchObject({ quote_id: originalHold.quote_id, expires_at: originalHold.expires_at, price: originalHold.price });

    const otherQuote = await change(otherCustomer, origin, "quotes/", "POST", {
      hotel_id: hotel.id, room_selections: selections, check_in: futureDate(30), check_out: futureDate(32),
      guests: { adults: 2, children: 0, rooms: 1 },
    });
    expect(otherQuote.status(), await otherQuote.text()).toBe(201);
    const otherHold = await change(otherCustomer, origin, "holds/", "POST", { quote_id: (await otherQuote.json()).quote_id });
    expect(otherHold.status(), await otherHold.text()).toBe(201);
    const otherHeld: RoomHoldResponse = await otherHold.json();
    holds.push({ request: otherCustomer, hold: otherHeld });
    const otherAccepted = await change(otherCustomer, origin, `holds/${otherHeld.hold_id}/promotion/`, "POST", {
      quote_id: otherHeld.quote_id, promotion_code: code,
    });
    expect(otherAccepted.status(), await otherAccepted.text()).toBe(200);
    expect((await otherAccepted.json()).price.promotion.id).toBe(promotionId);
    await expectCounts(1, 1);
  } finally {
    if (bookingId) {
      const cancelled = await change(page.request, origin, `bookings/${bookingId}/cancel/`, "POST");
      expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
    }
    for (const { request, hold } of holds) {
      const released = await change(request, origin, `holds/${hold.hold_id}/`, "DELETE");
      expect(released.ok(), await released.text()).toBeTruthy();
    }
    if (promotionId) {
      const removed = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "DELETE");
      expect(removed.ok(), await removed.text()).toBeTruthy();
    }
    await vendor.dispose();
    await otherCustomer.dispose();
  }
});
