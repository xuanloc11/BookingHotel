import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { CreateBookingRequest } from "../src/types/booking";

const customer = "demo.customer@example.test";
const password = process.env.DEMO_PASSWORD || "Local-demo-only-Booking-286!";
const authenticatedSessions = new Map<string, Awaited<ReturnType<BrowserContext["cookies"]>>>();

async function login(page: Page, email = customer) {
  // The first login for each account exercises the real form. Later booking
  // scenarios reuse its session in fresh contexts without exhausting login limits.
  // This worker-local cache disappears between runs and leaves checkout storage isolated.
  const cookies = authenticatedSessions.get(email);
  if (cookies) {
    await page.context().addCookies(cookies);
    const response = await page.request.get("/api/backend/users/me/");
    if (response.ok() && (await response.json()).email === email) {
      await page.goto("/profile/");
      await expect(page).toHaveURL(/profile/);
      return;
    }
    authenticatedSessions.delete(email);
  }
  await page.goto("/login/");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: /đăng nhập|sign in|log in/i }).click();
  await expect(page).toHaveURL(/profile/);
  authenticatedSessions.set(email, await page.context().cookies());
}

function dayAfter(offset: number) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

async function checkout(page: Page) {
  const hotel = await page.request.get("/api/backend/hotels/demo-ha-noi/");
  expect(hotel.ok()).toBeTruthy();
  const data: { id: number; room_types: { id: number; name: string }[] } = await hotel.json();
  const room = data.room_types.find(item => item.name === "Standard Demo");
  expect(room).toBeDefined();
  const query = new URLSearchParams({ hotelId: String(data.id), roomSelections: JSON.stringify([{ room_type_id: room!.id, quantity: 1 }]),
    checkIn: dayAfter(3), checkOut: dayAfter(5), adults: "2", children: "0", rooms: "1" });
  const holdResponse = page.waitForResponse(response => response.url().includes("/api/backend/holds/") && response.request().method() === "POST");
  await page.goto(`/checkout/?${query}`);
  const held = await holdResponse;
  expect(held.status(), await held.text()).toBe(201);
  await expect(page.getByText("Phòng được giữ trong")).toBeVisible();
  const hold: { hold_id: string } = await held.json();
  return hold;
}

async function fillCustomer(page: Page) {
  await page.locator('input[name="first_name"]').fill("An");
  await page.locator('input[name="last_name"]').fill("Nguyễn");
  await page.locator('input[name="phone"]').fill("0901234567");
  await page.getByRole("checkbox").check();
}

async function mutate(page: Page, path: string, method = "POST") {
  const tokenResponse = await page.request.get("/api/backend/csrf/");
  expect(tokenResponse.ok()).toBeTruthy();
  const { csrf_token } = await tokenResponse.json();
  const response = await page.request.fetch(`/api/backend/${path}`, {
    method, headers: { "X-CSRFToken": csrf_token, Origin: new URL(page.url()).origin },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response;
}

async function interruptFirstBooking(page: Page) {
  const result: { bookingId?: string; submissions: CreateBookingRequest[] } = { submissions: [] };
  await page.route("**/api/backend/bookings/", async route => {
    if (route.request().method() !== "POST") return route.continue();
    result.submissions.push(route.request().postDataJSON());
    const response = await route.fetch();
    const booking: { booking_id: string } = await response.json();
    if (result.submissions.length === 1) {
      expect(response.status()).toBe(201);
      result.bookingId = booking.booking_id;
      await route.abort("failed");
    } else {
      expect(response.status()).toBe(200);
      expect(booking.booking_id).toBe(result.bookingId);
      await route.fulfill({ response });
    }
  });
  return result;
}

test("login, server quote, retry after lost response, booking details and cancellation", async ({ page }) => {
  await login(page);
  const hold = await checkout(page);
  const interrupted = await interruptFirstBooking(page);
  try {
    const quotedTotal = await page.locator("aside dd.fw-bold").innerText();
    await fillCustomer(page);
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Chưa xác nhận được kết quả." })).toBeVisible();
    await page.getByRole("button", { name: "Thử lại yêu cầu đã gửi" }).click();
    await expect(page).toHaveURL(/booking-success/);
    await expect(page.getByRole("status").filter({ hasText: "Đã nhận yêu cầu" })).toBeVisible();
    await expect(page.locator("dd.fw-bold")).toHaveText(quotedTotal);
    expect(interrupted.submissions).toHaveLength(2);
    expect(interrupted.submissions[1]).toEqual(interrupted.submissions[0]);
    expect(new URL(page.url()).searchParams.get("bookingId")).toBe(interrupted.bookingId);
    await mutate(page, `bookings/${interrupted.bookingId}/cancel/`);
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Đã hủy" })).toBeVisible();
  } finally {
    if (interrupted.bookingId) await mutate(page, `bookings/${interrupted.bookingId}/cancel/`);
    await mutate(page, `holds/${hold.hold_id}/`, "DELETE");
  }
});

test("reload restores an uncertain checkout using the original request and booking", async ({ page }) => {
  await login(page);
  const hold = await checkout(page);
  const interrupted = await interruptFirstBooking(page);
  try {
    await fillCustomer(page);
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Chưa xác nhận được kết quả." })).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(/booking-success/);
    await expect(page.getByRole("status").filter({ hasText: "Đã nhận yêu cầu" })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("bookingId")).toBe(interrupted.bookingId);
    expect(interrupted.submissions).toHaveLength(2);
    expect(interrupted.submissions[1]).toEqual(interrupted.submissions[0]);
    const saved = await page.evaluate(() => Object.keys(sessionStorage)
      .filter(key => key.startsWith("booking.checkout."))
      .map(key => JSON.parse(sessionStorage.getItem(key) || "{}")));
    expect(saved.every(value => !value.pending)).toBeTruthy();
  } finally {
    if (interrupted.bookingId) await mutate(page, `bookings/${interrupted.bookingId}/cancel/`);
    await mutate(page, `holds/${hold.hold_id}/`, "DELETE");
  }
});

test("vendor confirms a request and the customer sees the actual updated status", async ({ page, browser }) => {
  await login(page);
  const hold = await checkout(page);
  let bookingId: string | undefined;
  const vendorContext = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  try {
    await fillCustomer(page);
    const created = page.waitForResponse(response => response.url().endsWith("/api/backend/bookings/") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Gửi yêu cầu đặt phòng" }).click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(201);
    bookingId = (await response.json()).booking_id;
    await expect(page).toHaveURL(/booking-success/);
    const vendor = await vendorContext.newPage();
    await login(vendor, "demo.vendor@example.test");
    await vendor.goto("/extranet/bookings/");
    await vendor.getByPlaceholder("Tìm theo Mã đơn, Tên khách, Số điện thoại...").fill(bookingId!);
    const row = vendor.getByRole("row").filter({ hasText: bookingId });
    await expect(row).toContainText(/Chờ duyệt/i);
    await row.getByRole("button", { name: "Đổi trạng thái" }).click();
    await vendor.getByRole("button", { name: /Xác nhận đơn$/ }).click();
    await vendor.getByRole("button", { name: "Đồng ý", exact: true }).click();
    await expect(row).toContainText(/Đã xác nhận/i);
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Khách sạn đã xác nhận" })).toBeVisible();
  } finally {
    await vendorContext.close();
    if (bookingId) await mutate(page, `bookings/${bookingId}/cancel/`);
    await mutate(page, `holds/${hold.hold_id}/`, "DELETE");
  }
});

test("checkout stays within the viewport at phone, tablet and desktop sizes", async ({ page }) => {
  await login(page);
  const hold = await checkout(page);
  try {
    for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const dimensions = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: window.innerWidth }));
      expect(dimensions.content, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(dimensions.viewport);
      await expect(page.getByLabel("Email", { exact: false }).first()).toBeVisible();
    }
  } finally {
    await mutate(page, `holds/${hold.hold_id}/`, "DELETE");
  }
});

test("booking result ignores status and hotel details supplied in the URL", async ({ page }) => {
  await login(page);
  await page.goto("/booking-success/?bookingId=BK-DOES-NOT-EXIST&status=confirmed&hotelName=ForgedHotel");
  await expect(page.getByRole("alert").filter({ hasText: "Không tìm thấy" })).toBeVisible();
  await expect(page.getByText("ForgedHotel")).toHaveCount(0);
  await expect(page.getByText("Khách sạn đã xác nhận", { exact: true })).toHaveCount(0);
});
