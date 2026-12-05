import { expect, test, type APIRequestContext } from "@playwright/test";
import type { PromotionGuestScope } from "../src/lib/api/vendorApi";
import type { RoomHoldResponse } from "../src/types/booking";

const password = process.env.DEMO_PASSWORD || "Local-demo-only-Booking-286!";
const newGuestMessage = "Mã khuyến mãi này chỉ dành cho khách mới chưa có đơn hoàn tất tại khách sạn này.";
const returningGuestMessage = "Mã khuyến mãi này chỉ dành cho khách quay lại đã có đơn hoàn tất tại khách sạn này.";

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

test("real guest scopes use completed account history and preserve rejected checkout quotes", async ({ page, playwright, baseURL }) => {
  test.setTimeout(90_000);
  const origin = new URL(baseURL!).origin;
  const vendor = await playwright.request.newContext({ baseURL });
  const returningCustomer = await playwright.request.newContext({ baseURL });
  const holds: { request: APIRequestContext; hold: RoomHoldResponse }[] = [];
  const promotionIds: number[] = [];
  try {
    await login(vendor, origin, "demo.vendor@example.test");
    // The isolated fixture has a completed booking for this account at demo-ha-noi.
    await login(returningCustomer, origin, "demo.admin@example.test");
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
    const suffix = Date.now().toString(36).toUpperCase();

    async function createPromotion(scope: PromotionGuestScope, prefix: string) {
      const code = `${prefix}${suffix}`;
      const created = await change(vendor, origin, "vendor/promotions/", "POST", {
        code, name: `Kiểm thử nhóm khách ${scope}`, discount_type: "percentage", discount_value: 20,
        start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
        guest_scope: scope, usage_limit: null, per_user_limit: null,
      });
      expect(created.status(), await created.text()).toBe(200);
      const id: number = (await created.json()).id;
      promotionIds.push(id);
      return { id, code, guest_scope: scope };
    }

    const returningPromotion = await createPromotion("returning_guests", "RETURN");
    const newPromotion = await createPromotion("new_guests", "NEW");
    const list = await vendor.get("/api/backend/vendor/promotions/");
    expect(list.ok(), await list.text()).toBeTruthy();
    const saved: { promotions: { id: number; guest_scope: PromotionGuestScope }[] } = await list.json();
    for (const promotion of [returningPromotion, newPromotion]) {
      expect(saved.promotions.find(item => item.id === promotion.id)).toMatchObject(promotion);
    }

    const checkIn = futureDate(37);
    const checkOut = futureDate(39);
    const query = new URLSearchParams({
      hotelId: String(hotel.id), roomSelections: JSON.stringify(selections), checkIn, checkOut,
      adults: "2", children: "0", rooms: "1",
    });
    const holdResponse = page.waitForResponse(response => response.url().endsWith("/api/backend/holds/") && response.request().method() === "POST");
    await page.goto(`/checkout/?${query}`);
    const heldResponse = await holdResponse;
    expect(heldResponse.status(), await heldResponse.text()).toBe(201);
    const held: RoomHoldResponse = await heldResponse.json();
    holds.push({ request: page.request, hold: held });
    await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
    const originalTotal = await page.locator("aside dd.fw-bold").innerText();

    async function applyOnPage(code: string, status: number) {
      const applied = page.waitForResponse(response => response.url().endsWith(`/holds/${held.hold_id}/promotion/`) && response.request().method() === "POST");
      await page.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
      await page.getByRole("button", { name: "Áp dụng", exact: true }).click();
      const response = await applied;
      expect(response.status(), await response.text()).toBe(status);
      return response;
    }

    async function expectUnchanged(request: APIRequestContext, hold: RoomHoldResponse) {
      const response = await request.get(`/api/backend/holds/${hold.hold_id}/`);
      expect(response.status(), await response.text()).toBe(200);
      expect(await response.json()).toMatchObject({ quote_id: hold.quote_id, expires_at: hold.expires_at, price: hold.price });
    }

    const rejected = await applyOnPage(returningPromotion.code, 400);
    expect(await rejected.json()).toMatchObject({
      code: "promotion_not_eligible", fields: { promotion_code: returningGuestMessage },
    });
    const input = page.getByLabel("Mã khuyến mãi", { exact: true });
    await expect(page.locator("#checkout-promotion-error")).toHaveText(returningGuestMessage);
    await expect(input).toHaveValue(returningPromotion.code);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(new RegExp(returningGuestMessage.slice(0, -1)));
    await expect(page.locator("aside dd.fw-bold")).toHaveText(originalTotal);
    await expectUnchanged(page.request, held);

    const accepted: RoomHoldResponse = await (await applyOnPage(newPromotion.code, 200)).json();
    expect(accepted.hold_id).toBe(held.hold_id);
    expect(accepted.expires_at).toBe(held.expires_at);
    expect(accepted.price.promotion?.id).toBe(newPromotion.id);
    expect(accepted.price.total).toBeLessThan(held.price.total);
    await expect(page.getByRole("status").filter({ hasText: `Đã áp dụng mã ${newPromotion.code}` })).toBeVisible();
    await expect(page.locator("#checkout-promotion-error")).toHaveCount(0);
    await expect(page.locator("aside dd.fw-bold")).not.toHaveText(originalTotal);

    const quote = await change(returningCustomer, origin, "quotes/", "POST", {
      hotel_id: hotel.id, room_selections: selections, check_in: checkIn, check_out: checkOut,
      guests: { adults: 2, children: 0, rooms: 1 },
    });
    expect(quote.status(), await quote.text()).toBe(201);
    const otherResponse = await change(returningCustomer, origin, "holds/", "POST", { quote_id: (await quote.json()).quote_id });
    expect(otherResponse.status(), await otherResponse.text()).toBe(201);
    const otherHeld: RoomHoldResponse = await otherResponse.json();
    holds.push({ request: returningCustomer, hold: otherHeld });
    const otherAcceptedResponse = await change(returningCustomer, origin, `holds/${otherHeld.hold_id}/promotion/`, "POST", {
      quote_id: otherHeld.quote_id, promotion_code: returningPromotion.code,
    });
    expect(otherAcceptedResponse.status(), await otherAcceptedResponse.text()).toBe(200);
    const otherAccepted: RoomHoldResponse = await otherAcceptedResponse.json();
    expect(otherAccepted.price.promotion?.id).toBe(returningPromotion.id);
    expect(otherAccepted.price.total).toBeLessThan(otherHeld.price.total);
    // A rejected replacement must also retain an already accepted discount and quote.
    const otherRejected = await change(returningCustomer, origin, `holds/${otherHeld.hold_id}/promotion/`, "POST", {
      quote_id: otherAccepted.quote_id, promotion_code: newPromotion.code,
    });
    expect(otherRejected.status(), await otherRejected.text()).toBe(400);
    expect(await otherRejected.json()).toMatchObject({
      code: "promotion_not_eligible", fields: { promotion_code: newGuestMessage },
    });
    await expectUnchanged(returningCustomer, otherAccepted);
  } finally {
    // Finish every cleanup even if a prior release fails, and always dispose contexts.
    const released = await Promise.allSettled(holds.map(async ({ request, hold }) => {
      const response = await change(request, origin, `holds/${hold.hold_id}/`, "DELETE");
      expect(response.ok(), await response.text()).toBeTruthy();
    }));
    const removed = await Promise.allSettled(promotionIds.map(async id => {
      const response = await change(vendor, origin, `vendor/promotions/${id}/`, "DELETE");
      expect(response.ok(), await response.text()).toBeTruthy();
    }));
    await Promise.all([vendor.dispose(), returningCustomer.dispose()]);
    for (const result of [...released, ...removed]) {
      if (result.status === "rejected") throw result.reason;
    }
  }
});
