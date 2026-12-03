import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import type { BookingSummary, CheckoutSelection, CreateBookingRequest, RoomHoldResponse } from "../src/types/booking";

const customer = "demo.customer@example.test";
const password = process.env.DEMO_PASSWORD || "Local-demo-only-Booking-286!";
const bookingId = "BK-CHECKOUT-PROMOTION-TEST";
const money = (value: number) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" }).format(value);
let authenticatedCookies: Awaited<ReturnType<BrowserContext["cookies"]>> = [];

test.beforeAll(async ({ request, baseURL }) => {
  // Reuse one authenticated session across these mocked checkout tests rather
  // than turning every scenario into another login/rate-limit test.
  const origin = new URL(baseURL!).origin;
  const csrf = await request.get("/api/backend/csrf/");
  expect(csrf.ok(), await csrf.text()).toBeTruthy();
  const { csrf_token } = await csrf.json();
  const login = await request.post("/api/backend/auth/login/", {
    data: { email: customer, password },
    headers: { "X-CSRFToken": csrf_token, Origin: origin },
  });
  expect(login.ok(), await login.text()).toBeTruthy();
  authenticatedCookies = (await request.storageState()).cookies;
});

test.beforeEach(async ({ context }) => {
  await context.addCookies(authenticatedCookies);
});

type Promotion = {
  id: number;
  code: string;
  name: string;
  discount_type: "percentage" | "fixed";
  discount_value: number;
};
type HeldQuote = RoomHoldResponse & {
  price: RoomHoldResponse["price"] & {
    discount_amount: number;
    discounted_subtotal: number;
    promotion: Promotion | null;
  };
};
type PromotionRequest = { quote_id: string; promotion_code: string };
type CheckoutHarness = {
  current: HeldQuote;
  promotionRequests: PromotionRequest[];
  bookingRequests: CreateBookingRequest[];
  quoteRequests: number;
  holdRequests: number;
  syncRequests: number;
  onPromotion?: (route: Route, request: PromotionRequest) => Promise<void>;
  onSync?: (route: Route) => Promise<void>;
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function dayAfter(offset: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function reprice(hold: HeldQuote, applied: boolean): HeldQuote {
  return {
    ...hold,
    quote_id: (Number(hold.quote_id) + 1).toString().padStart(32, "0"),
    price: {
      ...hold.price,
      discount_amount: applied ? 200_000 : 0,
      discounted_subtotal: applied ? 800_000 : 1_000_000,
      taxes_and_fees: applied ? 80_000 : 100_000,
      total: applied ? 880_000 : 1_100_000,
      promotion: applied ? {
        id: 27, code: "SUMMER20", name: "Ưu đãi mùa hè", discount_type: "percentage", discount_value: 20,
      } : null,
    },
  };
}

async function setupCheckout(page: Page) {
  // The page authenticates on the server. Use the existing demo account/hotel for
  // those reads, then intercept every checkout mutation so these tests create no bookings or holds.
  const hotelResponse = await page.request.get("/api/backend/hotels/demo-ha-noi/");
  expect(hotelResponse.ok(), await hotelResponse.text()).toBeTruthy();
  const hotel: { id: number; name: string; room_types: { id: number; name: string }[] } = await hotelResponse.json();
  const room = hotel.room_types.find((item) => item.name === "Standard Demo");
  expect(room).toBeDefined();
  const selection: CheckoutSelection = {
    hotel_id: hotel.id,
    room_selections: [{ room_type_id: room!.id, quantity: 1 }],
    check_in: dayAfter(3), check_out: dayAfter(5),
    guests: { adults: 2, children: 0, rooms: 1 },
  };
  const state: CheckoutHarness = {
    current: {
      hold_id: "mock-checkout-promotion-hold",
      quote_id: "1".padStart(32, "0"),
      expires_at: new Date(Date.now() + 8 * 60_000).toISOString(),
      selection,
      payment_methods: ["pay_at_hotel"],
      room_lines: [{ room_type_id: room!.id, room_type_name: room!.name, quantity: 1, price: 500_000, subtotal: 1_000_000 }],
      price: {
        currency: "VND", nightly_rate: 500_000, nights: 2, rooms: 1,
        subtotal: 1_000_000, discount_amount: 0, discounted_subtotal: 1_000_000,
        taxes_and_fees: 100_000, tax_rate: "0.10", total: 1_100_000,
        nightly_totals: [{ date: selection.check_in, total: 500_000 }, { date: dayAfter(4), total: 500_000 }],
        promotion: null, cancellation_policy: "Hủy miễn phí theo chính sách khách sạn.", deposit_percentage: 0,
      },
    },
    promotionRequests: [], bookingRequests: [], quoteRequests: 0, holdRequests: 0, syncRequests: 0,
  };
  await page.addInitScript(() => {
    localStorage.setItem("app_currency", "VND");
    localStorage.setItem("app_language", "vi");
  });
  await page.route("**/api/backend/quotes/", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual(selection);
    state.quoteRequests += 1;
    await route.fulfill({ status: 201, json: state.current });
  });
  await page.route("**/api/backend/holds/", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ quote_id: state.current.quote_id });
    state.holdRequests += 1;
    await route.fulfill({ status: 201, json: state.current });
  });
  await page.route(`**/api/backend/holds/${state.current.hold_id}/`, async (route) => {
    expect(route.request().method()).toBe("GET");
    state.syncRequests += 1;
    if (state.onSync) return state.onSync(route);
    await route.fulfill({ json: state.current });
  });
  await page.route(`**/api/backend/holds/${state.current.hold_id}/promotion/`, async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-csrftoken"]).toBeTruthy();
    const body: PromotionRequest = route.request().postDataJSON();
    state.promotionRequests.push(body);
    if (state.onPromotion) return state.onPromotion(route, body);
    expect(body.quote_id).toBe(state.current.quote_id);
    if (body.promotion_code.toUpperCase() === "SUMMER20" || body.promotion_code === "") {
      state.current = reprice(state.current, body.promotion_code !== "");
      await route.fulfill({ json: state.current });
    } else {
      await route.fulfill({ status: 400, json: {
        detail: "Mã khuyến mãi không hợp lệ.", code: "promotion_invalid",
        fields: { promotion_code: "Mã không tồn tại hoặc đã hết hạn." },
      } });
    }
  });
  await page.route("**/api/backend/bookings/", async (route) => {
    expect(route.request().method()).toBe("POST");
    const request: CreateBookingRequest = route.request().postDataJSON();
    state.bookingRequests.push(request);
    expect(request.quote_id).toBe(state.current.quote_id);
    expect(request.hold_id).toBe(state.current.hold_id);
    await route.fulfill({ status: 201, json: { booking_id: bookingId, status: "pending" } });
  });
  await page.route(`**/api/backend/bookings/${bookingId}/`, async (route) => {
    const summary: BookingSummary = {
      id: 901, booking_id: bookingId, hotel_id: hotel.id, hotel_name: hotel.name,
      rooms: state.current.room_lines, check_in: selection.check_in, check_out: selection.check_out,
      guests: selection.guests, customer: state.bookingRequests.at(-1)!.customer,
      status: "pending", total: state.current.price.total, currency: "VND", is_group_booking: false,
      created_at: new Date().toISOString(), price: state.current.price,
    };
    await route.fulfill({ json: summary });
  });
  const params = new URLSearchParams({
    hotelId: String(hotel.id), roomSelections: JSON.stringify(selection.room_selections),
    checkIn: selection.check_in, checkOut: selection.check_out, adults: "2", children: "0", rooms: "1",
  });
  await page.goto(`/checkout/?${params}`);
  await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(1_100_000));
  return state;
}

async function fillCustomer(page: Page) {
  await page.locator('input[name="first_name"]').fill("An");
  await page.locator('input[name="last_name"]').fill("Nguyễn");
  await page.locator('input[name="phone"]').fill("0901234567");
  await page.getByRole("checkbox").check();
}

test("applying and removing a code updates the server quote and booking uses the latest quote", async ({ page }) => {
  const state = await setupCheckout(page);
  const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
  const field = region.getByLabel("Mã khuyến mãi", { exact: true });
  const originalQuote = state.current.quote_id;
  const originalExpiry = state.current.expires_at;
  const requested = deferred();
  const release = deferred();
  state.onPromotion = async (route, body) => {
    expect(body).toEqual({ quote_id: originalQuote, promotion_code: "summer20" });
    requested.resolve();
    await release.promise;
    state.current = reprice(state.current, true);
    await route.fulfill({ json: state.current });
  };
  try {
    await fillCustomer(page);
    await field.fill("summer20");
    await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
    await requested.promise;
    await expect(field).toBeDisabled();
    await expect(region.getByRole("button")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true })).toBeDisabled();
    expect(state.bookingRequests).toHaveLength(0);
    release.resolve();
    await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
    await expect(page.getByRole("checkbox")).not.toBeChecked();
    await expect(region).toContainText("SUMMER20");
    expect(state.current.expires_at).toBe(originalExpiry);

    state.onPromotion = undefined;
    const discountedQuote = state.current.quote_id;
    await region.getByRole("button", { name: "Bỏ mã", exact: true }).click();
    await expect(page.locator("aside dd.fw-bold")).toHaveText(money(1_100_000));
    expect(state.promotionRequests.at(-1)).toEqual({ quote_id: discountedQuote, promotion_code: "" });
    await expect(region.getByRole("button", { name: "Bỏ mã", exact: true })).toHaveCount(0);

    await field.fill("SUMMER20");
    await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
    await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
    await expect(page).toHaveURL(/booking-success/);
    await expect(page.locator("dd.fw-bold")).toHaveText(money(880_000));
    expect(state.bookingRequests).toHaveLength(1);
    expect(state.bookingRequests[0].quote_id).not.toBe(originalQuote);
  } finally { release.resolve(); }
});

test("an invalid code preserves the held quote and reports the server field error", async ({ page }) => {
  const state = await setupCheckout(page);
  const originalQuote = state.current.quote_id;
  const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
  const field = region.getByLabel("Mã khuyến mãi", { exact: true });
  await fillCustomer(page);
  await field.fill("UNKNOWN");
  await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await expect(page.locator("#checkout-promotion-error")).toContainText("Mã không tồn tại hoặc đã hết hạn.");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAttribute("aria-describedby", /checkout-promotion-error/);
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(1_100_000));
  await expect(page.getByRole("checkbox")).toBeChecked();
  expect(state.current.quote_id).toBe(originalQuote);
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page).toHaveURL(/booking-success/);
  expect(state.bookingRequests[0].quote_id).toBe(originalQuote);
});

test("a lost apply response synchronizes the current held quote before checkout can continue", async ({ page }) => {
  const state = await setupCheckout(page);
  const syncRequested = deferred();
  const releaseSync = deferred();
  state.onPromotion = async (route) => {
    state.current = reprice(state.current, true);
    await route.abort("failed");
  };
  state.onSync = async (route) => {
    syncRequested.resolve();
    await releaseSync.promise;
    await route.fulfill({ json: state.current });
  };
  try {
    await fillCustomer(page);
    const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
    await region.getByLabel("Mã khuyến mãi", { exact: true }).fill("SUMMER20");
    await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
    await syncRequested.promise;
    await expect(page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true })).toBeDisabled();
    expect(state.bookingRequests).toHaveLength(0);
    releaseSync.resolve();
    await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
    await expect(page.getByRole("checkbox")).not.toBeChecked();
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
    await expect(page).toHaveURL(/booking-success/);
    expect(state.bookingRequests[0].quote_id).toBe(state.current.quote_id);
    expect(state.syncRequests).toBe(1);
  } finally { releaseSync.resolve(); }
});

test("a failed synchronization blocks stale booking until the held quote can be synchronized", async ({ page }) => {
  const state = await setupCheckout(page);
  state.onPromotion = async (route) => {
    state.current = reprice(state.current, true);
    await route.abort("failed");
  };
  state.onSync = (route) => route.abort("failed");
  const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
  await fillCustomer(page);
  await region.getByLabel("Mã khuyến mãi", { exact: true }).fill("SUMMER20");
  await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
  const synchronize = page.getByRole("button", { name: "Đồng bộ báo giá", exact: true });
  await expect(synchronize).toBeVisible();
  await expect(page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true })).toBeDisabled();
  expect(state.bookingRequests).toHaveLength(0);
  state.onSync = undefined;
  await synchronize.click();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
  await expect(synchronize).toBeHidden();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page).toHaveURL(/booking-success/);
  expect(state.bookingRequests[0].quote_id).toBe(state.current.quote_id);
});

test("reload restores the current held quote without creating another quote", async ({ page }) => {
  const state = await setupCheckout(page);
  const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
  await region.getByLabel("Mã khuyến mãi", { exact: true }).fill("SUMMER20");
  await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
  const quoteRequests = state.quoteRequests;
  const currentQuote = state.current.quote_id;
  // Another tab may have changed the quote after this tab saved its quote id.
  state.current = reprice(state.current, false);
  await page.reload();
  await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(1_100_000));
  await expect(region.getByRole("button", { name: "Bỏ mã", exact: true })).toHaveCount(0);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.syncRequests).toBe(1);
  const savedQuotes = await page.evaluate(() => Object.keys(sessionStorage)
    .filter((key) => key.startsWith("booking.checkout."))
    .map((key) => JSON.parse(sessionStorage.getItem(key) || "{}") as { quote_id?: string; hold_id?: string }));
  expect(savedQuotes).toContainEqual({ quote_id: state.current.quote_id, hold_id: state.current.hold_id });
  expect(state.current.quote_id).not.toBe(currentQuote);
});

test("a stale booking quote synchronizes the same hold before a newly confirmed request", async ({ page }) => {
  const state = await setupCheckout(page);
  const staleQuote = state.current.quote_id;
  const heldId = state.current.hold_id;
  const quoteRequests = state.quoteRequests;
  await fillCustomer(page);
  // The hold still exists, but another tab has applied a promotion and replaced its quote.
  state.current = reprice(state.current, true);
  await page.route("**/api/backend/bookings/", async (route) => {
    expect(route.request().method()).toBe("POST");
    const request: CreateBookingRequest = route.request().postDataJSON();
    state.bookingRequests.push(request);
    expect(request.hold_id).toBe(heldId);
    if (state.bookingRequests.length === 1) {
      expect(request.quote_id).toBe(staleQuote);
      await route.fulfill({ status: 409, json: {
        detail: "Lượt giữ phòng đã hết hạn hoặc không còn hiệu lực.", code: "hold_expired",
      } });
      return;
    }
    expect(request.quote_id).toBe(state.current.quote_id);
    await route.fulfill({ status: 201, json: { booking_id: bookingId, status: "pending" } });
  });
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
  await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
  await expect(page.getByRole("region", { name: "Khuyến mãi đặt phòng" }).getByLabel("Mã khuyến mãi", { exact: true })).toHaveValue("SUMMER20");
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  expect(state.syncRequests).toBe(1);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.bookingRequests).toHaveLength(1);

  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page).toHaveURL(/booking-success/);
  await expect(page.locator("dd.fw-bold")).toHaveText(money(880_000));
  expect(state.bookingRequests).toHaveLength(2);
  expect(state.bookingRequests[1].idempotency_key).not.toBe(state.bookingRequests[0].idempotency_key);
  expect(state.quoteRequests).toBe(quoteRequests);
});

test("an uncertain booking keeps its original request after hold expiry when storage writes fail", async ({ page }) => {
  await page.clock.install({ time: new Date() });
  const state = await setupCheckout(page);
  const quoteRequests = state.quoteRequests;
  const heldId = state.current.hold_id;
  await fillCustomer(page);
  await page.evaluate(() => {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith("booking.checkout.")) sessionStorage.removeItem(key);
    }
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (this === sessionStorage && key.startsWith("booking.checkout.")) {
        const denied = Number(document.documentElement.dataset.checkoutDeniedWrites || 0);
        document.documentElement.dataset.checkoutDeniedWrites = String(denied + 1);
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      }
      return setItem.call(this, key, value);
    };
  });
  await page.route("**/api/backend/bookings/", async (route) => {
    const request: CreateBookingRequest = route.request().postDataJSON();
    state.bookingRequests.push(request);
    expect(request.hold_id).toBe(heldId);
    if (state.bookingRequests.length === 1) {
      // The server accepted the request, but the response was lost. After the
      // hold expires only retrying this same idempotency key can recover it.
      await route.abort("failed");
      return;
    }
    expect(request).toEqual(state.bookingRequests[0]);
    await route.fulfill({ status: 200, json: { booking_id: bookingId, status: "pending" } });
  });
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  const retryRequest = page.getByRole("button", { name: "Thử lại yêu cầu đã gửi", exact: true });
  await expect(retryRequest).toBeEnabled();
  expect(await page.evaluate(() => Number(document.documentElement.dataset.checkoutDeniedWrites || 0))).toBeGreaterThan(0);
  await page.clock.fastForward(9 * 60_000);
  await expect(page.getByRole("alert").filter({ hasText: "Lượt giữ phòng đã hết hạn." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Kiểm tra và giữ phòng lại", exact: true })).toHaveCount(0);
  await expect(page.locator('input[name="first_name"]')).toBeDisabled();
  await expect(page.getByRole("region", { name: "Khuyến mãi đặt phòng" }).getByLabel("Mã khuyến mãi", { exact: true })).toBeDisabled();
  await expect(retryRequest).toBeEnabled();
  expect(state.bookingRequests).toHaveLength(1);
  expect(state.quoteRequests).toBe(quoteRequests);

  await retryRequest.click();
  await expect(page).toHaveURL(/booking-success/);
  expect(state.bookingRequests).toHaveLength(2);
  expect(state.bookingRequests[1]).toEqual(state.bookingRequests[0]);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.syncRequests).toBe(0);
});

test("an uncertain booking can retry its saved request after the reload replay also loses its response", async ({ page }) => {
  const state = await setupCheckout(page);
  const quoteRequests = state.quoteRequests;
  const holdRequests = state.holdRequests;
  await fillCustomer(page);
  await page.route("**/api/backend/bookings/", async (route) => {
    const request: CreateBookingRequest = route.request().postDataJSON();
    state.bookingRequests.push(request);
    if (state.bookingRequests.length <= 2) {
      // First submit and the automatic replay after reload both lose their
      // responses. Recover by replaying the persisted request, not a new checkout.
      await route.abort("failed");
      return;
    }
    expect(request).toEqual(state.bookingRequests[0]);
    await route.fulfill({ status: 200, json: { booking_id: bookingId, status: "pending" } });
  });
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  const retryRequest = page.getByRole("button", { name: "Thử lại yêu cầu đã gửi", exact: true });
  await expect(retryRequest).toBeEnabled();
  expect(state.bookingRequests).toHaveLength(1);

  await page.reload();
  await expect.poll(() => state.bookingRequests.length).toBe(2);
  await expect(retryRequest).toBeEnabled();
  await expect(page.locator('input[name="first_name"]')).toHaveValue("");
  await expect(page.locator('input[name="first_name"]')).toBeDisabled();
  await expect(page.getByRole("button", { name: "Kiểm tra và giữ phòng lại", exact: true })).toHaveCount(0);
  expect(state.bookingRequests[1]).toEqual(state.bookingRequests[0]);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.holdRequests).toBe(holdRequests);
  expect(state.syncRequests).toBe(0);

  await retryRequest.click();
  await expect(page).toHaveURL(/booking-success/);
  await expect(page.locator("dd.fw-bold")).toHaveText(money(1_100_000));
  expect(state.bookingRequests).toHaveLength(3);
  expect(state.bookingRequests[2]).toEqual(state.bookingRequests[0]);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.holdRequests).toBe(holdRequests);
});

test("reload recovers a stale saved booking request by synchronizing its still-active hold", async ({ page }) => {
  const state = await setupCheckout(page);
  const quoteRequests = state.quoteRequests;
  const holdRequests = state.holdRequests;
  const originalQuote = state.current.quote_id;
  const heldId = state.current.hold_id;
  await fillCustomer(page);
  await page.route("**/api/backend/bookings/", async (route) => {
    const request: CreateBookingRequest = route.request().postDataJSON();
    state.bookingRequests.push(request);
    expect(request.hold_id).toBe(heldId);
    if (state.bookingRequests.length === 1) {
      // This request never reached the server. Another tab can still change
      // the held quote while this tab only knows that the outcome is uncertain.
      await route.abort("failed");
      return;
    }
    if (state.bookingRequests.length === 2) {
      expect(request).toEqual(state.bookingRequests[0]);
      await route.fulfill({ status: 409, json: {
        detail: "Lượt giữ phòng đã hết hạn hoặc không còn hiệu lực.", code: "hold_expired",
      } });
      return;
    }
    expect(request.quote_id).toBe(state.current.quote_id);
    expect(request.quote_id).not.toBe(originalQuote);
    expect(request.idempotency_key).not.toBe(state.bookingRequests[0].idempotency_key);
    await route.fulfill({ status: 201, json: { booking_id: bookingId, status: "pending" } });
  });
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page.getByRole("button", { name: "Thử lại yêu cầu đã gửi", exact: true })).toBeEnabled();
  state.current = reprice(state.current, true);

  await page.reload();
  await expect(page.locator("aside dd.fw-bold")).toHaveText(money(880_000));
  await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
  await expect(page.getByRole("region", { name: "Khuyến mãi đặt phòng" }).getByLabel("Mã khuyến mãi", { exact: true })).toHaveValue("SUMMER20");
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Thử lại yêu cầu đã gửi", exact: true })).toHaveCount(0);
  expect(state.syncRequests).toBe(1);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.holdRequests).toBe(holdRequests);
  expect(state.bookingRequests).toHaveLength(2);

  await fillCustomer(page);
  await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng", exact: true }).click();
  await expect(page).toHaveURL(/booking-success/);
  await expect(page.locator("dd.fw-bold")).toHaveText(money(880_000));
  expect(state.bookingRequests).toHaveLength(3);
  expect(state.quoteRequests).toBe(quoteRequests);
  expect(state.holdRequests).toBe(holdRequests);
});

test("promotion controls fit phone, tablet and desktop viewports", async ({ page }) => {
  await setupCheckout(page);
  const region = page.getByRole("region", { name: "Khuyến mãi đặt phòng" });
  const field = region.getByLabel("Mã khuyến mãi", { exact: true });
  await field.fill("SUMMER20");
  await region.getByRole("button", { name: "Áp dụng", exact: true }).click();
  await expect(region.getByRole("button", { name: "Bỏ mã", exact: true })).toBeVisible();
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await region.scrollIntoViewIfNeeded();
    const dimensions = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: window.innerWidth }));
    expect(dimensions.content, `page overflow at ${width}px`).toBeLessThanOrEqual(dimensions.viewport);
    await expect(field).toBeVisible();
    for (const control of [region, field, region.getByRole("button", { name: "Bỏ mã", exact: true })]) {
      const bounds = await control.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x, `control clips left at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width, `control clips right at ${width}px`).toBeLessThanOrEqual(width);
    }
    if (width === 375 || width === 1440) {
      await page.screenshot({ path: test.info().outputPath(`checkout-promotion-${width}.png`) });
    }
  }
});
