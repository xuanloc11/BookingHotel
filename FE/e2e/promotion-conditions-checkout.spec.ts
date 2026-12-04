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

test("real promotion conditions and stay windows preserve rejected quotes and honor accepted prices after vendor edits", async ({ page, playwright, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const vendor = await playwright.request.newContext({ baseURL });
  let promotionId: number | undefined;
  let held: RoomHoldResponse | undefined;
  let bookingId: string | undefined;
  try {
    await login(vendor, origin, "demo.vendor@example.test");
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
    const code = `COND${Date.now().toString(36).toUpperCase()}`;
    const created = await change(vendor, origin, "vendor/promotions/", "POST", {
      code, name: "Điều kiện kiểm thử checkout", discount_type: "percentage", discount_value: 20,
      start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
      min_nights: 3, min_subtotal: 0,
    });
    expect(created.status(), await created.text()).toBe(200);
    promotionId = (await created.json()).id;

    const checkIn = futureDate(7);
    const checkOut = futureDate(9);
    const query = new URLSearchParams({
      hotelId: String(hotel.id), roomSelections: JSON.stringify([{ room_type_id: room!.id, quantity: 1 }]),
      checkIn, checkOut, adults: "2", children: "0", rooms: "1",
    });
    const holdResponse = page.waitForResponse(response => response.url().endsWith("/api/backend/holds/") && response.request().method() === "POST");
    await page.goto(`/checkout/?${query}`);
    const response = await holdResponse;
    expect(response.status(), await response.text()).toBe(201);
    held = await response.json();
    expect(held!.price.nights).toBe(2);
    await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
    const originalTotal = await page.locator("aside dd.fw-bold").innerText();

    async function apply(status: number) {
      const applied = page.waitForResponse(result => result.url().endsWith(`/holds/${held!.hold_id}/promotion/`) && result.request().method() === "POST");
      await page.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
      await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
      const result = await applied;
      expect(result.status(), await result.text()).toBe(status);
      return result;
    }

    const insufficientStay = await apply(400);
    expect((await insufficientStay.json()).code).toBe("promotion_not_eligible");
    await expect(page.locator("#checkout-promotion-error")).toContainText("3");
    await expect(page.locator("aside dd.fw-bold")).toHaveText(originalTotal);
    const unchanged = await page.request.get(`/api/backend/holds/${held!.hold_id}/`);
    expect(unchanged.status()).toBe(200);
    expect(await unchanged.json()).toMatchObject({ quote_id: held!.quote_id, expires_at: held!.expires_at, price: held!.price });

    const tooHigh = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "PATCH", {
      min_nights: 2, min_subtotal: held!.price.subtotal + 1,
    });
    expect(tooHigh.status(), await tooHigh.text()).toBe(200);
    const insufficientSubtotal = await apply(400);
    expect((await insufficientSubtotal.json()).fields).toHaveProperty("promotion_code");
    await expect(page.locator("#checkout-promotion-error")).toBeVisible();
    await expect(page.locator("aside dd.fw-bold")).toHaveText(originalTotal);

    async function expectUnchangedHold() {
      const result = await page.request.get(`/api/backend/holds/${held!.hold_id}/`);
      expect(result.status()).toBe(200);
      expect(await result.json()).toMatchObject({ quote_id: held!.quote_id, expires_at: held!.expires_at, price: held!.price });
      await expect(page.locator("aside dd.fw-bold")).toHaveText(originalTotal);
    }
    const lateStart = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "PATCH", {
      min_subtotal: held!.price.subtotal, stay_start_date: futureDate(8), stay_end_date: futureDate(10),
    });
    expect(lateStart.status(), await lateStart.text()).toBe(200);
    expect((await (await apply(400)).json()).code).toBe("promotion_not_eligible");
    await expect(page.locator("#checkout-promotion-error")).toContainText("nhận phòng từ");
    await expectUnchangedHold();

    const earlyEnd = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "PATCH", {
      stay_start_date: checkIn, stay_end_date: futureDate(8),
    });
    expect(earlyEnd.status(), await earlyEnd.text()).toBe(200);
    expect((await (await apply(400)).json()).code).toBe("promotion_not_eligible");
    await expect(page.locator("#checkout-promotion-error")).toContainText("trả phòng chậm nhất");
    await expectUnchangedHold();

    const exact = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "PATCH", {
      stay_start_date: checkIn, stay_end_date: checkOut,
    });
    expect(exact.status(), await exact.text()).toBe(200);
    const accepted: RoomHoldResponse = await (await apply(200)).json();
    expect(accepted.hold_id).toBe(held!.hold_id);
    expect(accepted.expires_at).toBe(held!.expires_at);
    expect(accepted.price.promotion?.code).toBe(code);
    expect(accepted.price.total).toBeLessThan(held!.price.total);
    await expect(page.getByRole("status").filter({ hasText: `Đã áp dụng mã ${code}` })).toBeVisible();
    const acceptedTotal = await page.locator("aside dd.fw-bold").innerText();

    const stricter = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "PATCH", {
      min_nights: 30, min_subtotal: 1_000_000_000, stay_start_date: futureDate(10), stay_end_date: futureDate(11),
    });
    expect(stricter.status(), await stricter.text()).toBe(200);
    await page.locator('input[name="first_name"]').fill("An");
    await page.locator('input[name="last_name"]').fill("Nguyễn");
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
    const list = await vendor.get("/api/backend/vendor/promotions/");
    const promotions: { promotions: { id: number; usage_count: number }[] } = await list.json();
    expect(promotions.promotions.find(item => item.id === promotionId)?.usage_count).toBe(1);
  } finally {
    if (bookingId) {
      const cancelled = await change(page.request, origin, `bookings/${bookingId}/cancel/`, "POST");
      expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
    }
    if (held) {
      const released = await change(page.request, origin, `holds/${held.hold_id}/`, "DELETE");
      expect(released.ok(), await released.text()).toBeTruthy();
    }
    if (promotionId) {
      const removed = await change(vendor, origin, `vendor/promotions/${promotionId}/`, "DELETE");
      expect(removed.ok(), await removed.text()).toBeTruthy();
    }
    await vendor.dispose();
  }
});
