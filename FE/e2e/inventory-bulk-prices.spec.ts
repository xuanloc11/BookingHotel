import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

type InventoryDay = {
  date: string; total_rooms: number; blocked_rooms: number; occupied_rooms: number;
  available_rooms: number; nightly_rate: number;
};
type BulkPriceInput = { room_type_id: number; start_date: string; end_date: string; weekdays: number[]; nightly_rate: number };
type DailyInput = { room_type_id: number; date: string; total_rooms: number; blocked_rooms: number; nightly_rate: number };
type InventoryState = {
  days: Record<number, Record<string, InventoryDay>>;
  bulk: BulkPriceInput[]; daily: DailyInput[]; gets: number; unexpected: string[];
  onGet?: (route: Route, url: URL) => Promise<void>;
  onBulk?: (route: Route, body: BulkPriceInput) => Promise<void>;
  onDaily?: (route: Route, body: DailyInput) => Promise<void>;
};

const today = "2026-12-05";
const weekdayLabels = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ nhật"];
const rooms = [
  { id: 41, name: "Phòng kiểm thử một", price: 400000, capacity: 2, available_rooms: 8, features: ["Wifi"] },
  { id: 42, name: "Phòng kiểm thử hai", price: 900000, capacity: 3, available_rooms: 20, features: [] },
];
const harnesses = new WeakMap<Page, InventoryState>();

function addDays(date: string, offset: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function matchingDates(body: BulkPriceInput) {
  const dates: string[] = [];
  for (let date = body.start_date; date <= body.end_date; date = addDays(date, 1)) {
    const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
    if (body.weekdays.includes(weekday)) dates.push(date);
  }
  return dates;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function bulkForm(page: Page) { return page.locator("#inventory-bulk-prices"); }
function calendar(page: Page) { return page.locator('section[aria-labelledby="inventory-title"]'); }
function dateRow(page: Page, date: string) { return calendar(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: date, exact: true }) }); }

async function selectWeekdays(form: Locator, weekdays: number[]) {
  for (const [index, label] of weekdayLabels.entries()) await form.getByLabel(label, { exact: true }).setChecked(weekdays.includes(index));
}

async function fillDraft(page: Page, start = "2026-12-07", end = "2026-12-13", rate = "765000", weekdays = [0, 4, 6]) {
  const form = bulkForm(page);
  await form.getByLabel("Áp dụng từ ngày", { exact: true }).fill(start);
  await form.getByLabel("Đến hết ngày", { exact: true }).fill(end);
  await form.getByLabel("Giá mỗi đêm (VND)", { exact: true }).fill(rate);
  await selectWeekdays(form, weekdays);
  return form;
}

function day(state: InventoryState, roomId: number, date: string): InventoryDay {
  const days = state.days[roomId] ??= {};
  return days[date] ??= {
    date, total_rooms: roomId === 41 ? 8 : 20, blocked_rooms: 1, occupied_rooms: 2,
    available_rooms: roomId === 41 ? 5 : 17, nightly_rate: roomId === 41 ? 400000 : 900000,
  };
}

function applyBulk(state: InventoryState, body: BulkPriceInput) {
  const updatedDates = matchingDates(body);
  for (const date of updatedDates) day(state, body.room_type_id, date).nightly_rate = body.nightly_rate;
  return { room_type_id: body.room_type_id, nightly_rate: body.nightly_rate, updated_days: updatedDates.length, updated_dates: updatedDates };
}

function calendarResponse(state: InventoryState, start: string, count: number) {
  return { rooms: Object.fromEntries(rooms.map(room => [room.id,
    Array.from({ length: count }, (_, index) => day(state, room.id, addDays(start, index))),
  ])) };
}

async function openInventory(page: Page) {
  const state: InventoryState = { days: {}, bulk: [], daily: [], gets: 0, unexpected: [] };
  harnesses.set(page, state);
  // Freeze only Date, not timers; this exercises the Vietnam calendar day at UTC's prior date.
  await page.clock.setFixedTime(new Date("2026-12-04T18:00:00Z"));
  await page.addInitScript(() => {
    localStorage.setItem("app_language", "vi");
    localStorage.setItem("app_currency", "VND");
  });
  // Every backend request is intercepted so these UI tests cannot mutate real inventory.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") return route.fulfill({ json: {
      id: 7, email: "vendor@example.test", full_name: "Đối tác kiểm thử", role: "vendor",
    } });
    if (method === "GET" && path === "/csrf/") return route.fulfill({ json: { csrf_token: "inventory-bulk-csrf" } });
    if (method === "GET" && path === "/vendor/hotels/rooms/") return route.fulfill({ json: { rooms } });
    if (method === "GET" && path === "/vendor/inventory/") {
      state.gets += 1;
      if (state.onGet) return state.onGet(route, url);
      const start = url.searchParams.get("start")!;
      const count = Number(url.searchParams.get("days"));
      return route.fulfill({ json: calendarResponse(state, start, count) });
    }
    if (method === "PUT") expect(request.headers()["x-csrftoken"]).toBe("inventory-bulk-csrf");
    if (method === "PUT" && path === "/vendor/inventory/prices/") {
      const body: BulkPriceInput = request.postDataJSON();
      state.bulk.push(body);
      if (state.onBulk) return state.onBulk(route, body);
      return route.fulfill({ json: applyBulk(state, body) });
    }
    if (method === "PUT" && path === "/vendor/inventory/") {
      const body: DailyInput = request.postDataJSON();
      state.daily.push(body);
      if (state.onDaily) return state.onDaily(route, body);
      const updated = { ...day(state, body.room_type_id, body.date), ...body,
        available_rooms: body.total_rooms - body.blocked_rooms - 2 };
      state.days[body.room_type_id][body.date] = updated;
      return route.fulfill({ json: updated });
    }
    state.unexpected.push(`${method} ${path}`);
    return route.fulfill({ status: 500, json: { detail: "Unexpected mocked inventory request." } });
  });
  await page.goto("/extranet/hotels/rooms/");
  await expect(page.getByLabel("Xem 14 ngày từ", { exact: true })).toHaveValue(today);
  await expect(dateRow(page, today)).toBeVisible();
  await page.getByRole("button", { name: "Đặt giá hàng loạt", exact: true }).click();
  await expect(bulkForm(page).getByRole("heading", { name: "Đặt giá theo khoảng ngày", exact: true })).toBeVisible();
  return state;
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("preview adjustments against base, validate limits and keep fixed draft on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const state = await openInventory(page);
  const form = await fillDraft(page);
  const mode = form.getByLabel("Cách đặt giá");
  await mode.selectOption("decrease");
  const percent = form.getByLabel("Mức điều chỉnh (%)");
  const apply = form.getByRole("button", { name: "Áp dụng giá", exact: true });
  for (const invalid of ["", "0", "100", "1.5", "-5"]) {
    await percent.fill(invalid);
    await apply.click();
    await expect(form.locator("#bulk-price-adjustment_percent-error")).toBeVisible();
  }
  expect(state.bulk).toHaveLength(0);
  await percent.fill("25");
  await expect(form.getByText("Giá mới 300.000 VND/đêm")).toBeVisible();
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await apply.click();
  await expect(dateRow(page, "2026-12-07").getByLabel("Giá 2026-12-07")).toHaveValue("300000");
  expect(state.bulk[0]).toMatchObject({ adjustment_percent: -25, expected_base_price: 400000, nightly_rate: 300000 });
  await mode.selectOption("increase");
  await expect(form.getByText("Giá mới 500.000 VND/đêm")).toBeVisible();
  await mode.selectOption("reset");
  await apply.click();
  await expect(dateRow(page, "2026-12-07").getByLabel("Giá 2026-12-07")).toHaveValue("400000");
  expect(state.bulk[1]).toMatchObject({ adjustment_percent: 0, expected_base_price: 400000, nightly_rate: 400000 });
  await mode.selectOption("fixed");
  await expect(form.getByLabel("Giá mỗi đêm (VND)")).toHaveValue("765000");
});

test("bulk prices submit selected weekdays and merge only returned prices while preserving daily drafts", async ({ page }) => {
  const state = await openInventory(page);
  await page.getByLabel("Loại phòng", { exact: true }).selectOption("42");
  await dateRow(page, "2026-12-07").getByLabel("Giá 2026-12-07", { exact: true }).fill("987654");
  await page.getByLabel("Loại phòng", { exact: true }).selectOption("41");
  const selected = dateRow(page, "2026-12-07");
  await selected.getByLabel("Lượng phòng 2026-12-07", { exact: true }).fill("11");
  await selected.getByLabel("Khóa bán 2026-12-07", { exact: true }).fill("3");
  await dateRow(page, "2026-12-08").getByLabel("Giá 2026-12-08", { exact: true }).fill("612345");
  const getCount = state.gets;
  await (await fillDraft(page)).getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho 3 ngày." })).toBeVisible();
  expect(state.bulk).toEqual([{ room_type_id: 41, start_date: "2026-12-07", end_date: "2026-12-13", weekdays: [0, 4, 6], nightly_rate: 765000 }]);
  expect(state.daily).toEqual([]);
  expect(state.gets, "A bulk acknowledgment must not reload and discard daily drafts").toBe(getCount);
  for (const date of ["2026-12-07", "2026-12-11", "2026-12-13"]) await expect(dateRow(page, date).getByLabel(`Giá ${date}`, { exact: true })).toHaveValue("765000");
  await expect(selected.getByLabel("Lượng phòng 2026-12-07", { exact: true })).toHaveValue("11");
  await expect(selected.getByLabel("Khóa bán 2026-12-07", { exact: true })).toHaveValue("3");
  await expect(dateRow(page, "2026-12-08").getByLabel("Giá 2026-12-08", { exact: true })).toHaveValue("612345");
  await page.getByLabel("Loại phòng", { exact: true }).selectOption("42");
  await expect(dateRow(page, "2026-12-07").getByLabel("Giá 2026-12-07", { exact: true })).toHaveValue("987654");
  await expect(dateRow(page, "2026-12-11").getByLabel("Giá 2026-12-11", { exact: true })).toHaveValue("900000");
});

test("bulk pricing accepts an inclusive 90-day range ending at the 365-day horizon", async ({ page }) => {
  const state = await openInventory(page);
  const start = addDays(today, 276);
  const end = addDays(today, 365);
  const form = await fillDraft(page, start, end, "1000000000", [0, 1, 2, 3, 4, 5, 6]);
  await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho 90 ngày." })).toBeVisible();
  expect(state.bulk).toEqual([{ room_type_id: 41, start_date: start, end_date: end, weekdays: [0, 1, 2, 3, 4, 5, 6], nightly_rate: 1000000000 }]);
});

test("bulk validation catches invalid dates, money and weekday selections even without native constraints", async ({ page }) => {
  const state = await openInventory(page);
  const cases = [
    { start: "", end: "2026-12-13", rate: "765000", weekdays: [0], field: "start_date" },
    { start: addDays(today, -1), end: today, rate: "765000", weekdays: [0], field: "start_date" },
    { start: "2026-12-13", end: "2026-12-07", rate: "765000", weekdays: [0], field: "end_date" },
    { start: today, end: addDays(today, 90), rate: "765000", weekdays: [0], field: "end_date" },
    { start: addDays(today, 365), end: addDays(today, 366), rate: "765000", weekdays: [0], field: "end_date" },
    { start: "2026-12-07", end: "2026-12-13", rate: "0", weekdays: [0], field: "nightly_rate" },
    { start: "2026-12-07", end: "2026-12-13", rate: "1.5", weekdays: [0], field: "nightly_rate" },
    { start: "2026-12-07", end: "2026-12-13", rate: "1000000001", weekdays: [0], field: "nightly_rate" },
    { start: "2026-12-07", end: "2026-12-13", rate: "765000", weekdays: [], field: "weekdays" },
    { start: "2026-12-07", end: "2026-12-07", rate: "765000", weekdays: [1], field: "weekdays" },
  ];
  for (const input of cases) {
    await test.step(`${input.field}: ${JSON.stringify(input)}`, async () => {
      const form = await fillDraft(page, input.start, input.end, input.rate, input.weekdays);
      await form.evaluate(element => { const form = element as HTMLFormElement; form.noValidate = true; form.requestSubmit(); });
      await expect(page.locator(`#bulk-price-${input.field}-error`)).toBeVisible();
      expect(state.bulk).toEqual([]);
    });
  }
  await expect(bulkForm(page).getByLabel("Thứ Ba", { exact: true })).toHaveAttribute("aria-invalid", "true");
});

test("server validation retains the full bulk draft and allows a corrected retry", async ({ page }) => {
  const state = await openInventory(page);
  state.onBulk = async route => route.fulfill({ status: 400, json: { detail: "Không thể cập nhật khoảng giá này.", fields: {
    nightly_rate: "Giá vượt hạn mức của khách sạn.", weekdays: "Kiểm tra các thứ được áp dụng.",
  } } });
  const form = await fillDraft(page);
  await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(page.locator("#bulk-price-nightly_rate-error")).toHaveText("Giá vượt hạn mức của khách sạn.");
  await expect(page.locator("#bulk-price-weekdays-error")).toHaveText("Kiểm tra các thứ được áp dụng.");
  await expect(form.getByLabel("Áp dụng từ ngày", { exact: true })).toHaveValue("2026-12-07");
  await expect(form.getByLabel("Đến hết ngày", { exact: true })).toHaveValue("2026-12-13");
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("765000");
  for (const [index, label] of weekdayLabels.entries()) await expect(form.getByLabel(label, { exact: true })).toBeChecked({ checked: [0, 4, 6].includes(index) });
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveAttribute("aria-invalid", "true");
  state.onBulk = undefined;
  await form.getByLabel("Giá mỗi đêm (VND)", { exact: true }).fill("675000");
  await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho 3 ngày." })).toBeVisible();
  expect(state.bulk).toHaveLength(2);
  expect(state.bulk[1]).toEqual({ ...state.bulk[0], nightly_rate: 675000 });
  expect(state.gets).toBe(1);
});

test("an incomplete successful acknowledgment cannot partially overwrite the displayed calendar", async ({ page }) => {
  const state = await openInventory(page);
  state.onBulk = async (route, body) => route.fulfill({ json: {
    room_type_id: body.room_type_id, nightly_rate: body.nightly_rate, updated_days: 1, updated_dates: ["2026-12-07"],
  } });
  await dateRow(page, "2026-12-07").getByLabel("Lượng phòng 2026-12-07", { exact: true }).fill("11");
  const form = await fillDraft(page);
  await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Kết quả cập nhật giá không hợp lệ.");
  for (const date of ["2026-12-07", "2026-12-11", "2026-12-13"]) {
    await expect(dateRow(page, date).getByLabel(`Giá ${date}`, { exact: true })).toHaveValue("400000");
  }
  await expect(dateRow(page, "2026-12-07").getByLabel("Lượng phòng 2026-12-07", { exact: true })).toHaveValue("11");
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("765000");
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho" })).toHaveCount(0);
  expect(state.bulk).toHaveLength(1);
  expect(state.gets).toBe(1);
  state.onBulk = undefined;
  await form.getByRole("button", { name: "Áp dụng giá", exact: true }).click();
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho 3 ngày." })).toBeVisible();
  await expect(dateRow(page, "2026-12-07").getByLabel("Lượng phòng 2026-12-07", { exact: true })).toHaveValue("11");
});

test("out-of-order range loads retain the latest calendar and its bulk price preset", async ({ page }) => {
  const state = await openInventory(page);
  const obsoleteRequested = deferred();
  const releaseObsolete = deferred();
  state.onGet = async (route, url) => {
    const start = url.searchParams.get("start")!;
    const response = calendarResponse(state, start, Number(url.searchParams.get("days")));
    for (const days of Object.values(response.rooms)) {
      for (const day of days) day.nightly_rate = start === "2026-12-20" ? 222111 : 333444;
    }
    if (start === "2026-12-20") {
      obsoleteRequested.resolve();
      await releaseObsolete.promise;
    }
    await route.fulfill({ json: response });
  };
  try {
    await page.getByLabel("Xem 14 ngày từ", { exact: true }).fill("2026-12-20");
    await obsoleteRequested.promise;
    await page.getByLabel("Xem 14 ngày từ", { exact: true }).fill("2027-01-03");
    await expect(dateRow(page, "2027-01-03").getByLabel("Giá 2027-01-03", { exact: true })).toHaveValue("333444");
    await expect(bulkForm(page).getByLabel("Áp dụng từ ngày", { exact: true })).toHaveValue("2027-01-03");
    await expect(bulkForm(page).getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("333444");
    const obsoleteResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get("start") === "2026-12-20");
    releaseObsolete.resolve();
    await (await obsoleteResponse).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByLabel("Xem 14 ngày từ", { exact: true })).toHaveValue("2027-01-03");
    await expect(dateRow(page, "2027-01-03").getByLabel("Giá 2027-01-03", { exact: true })).toHaveValue("333444");
    await expect(dateRow(page, "2026-12-20")).toHaveCount(0);
    await expect(bulkForm(page).getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("333444");
    expect(state.bulk).toEqual([]);
    expect(state.daily).toEqual([]);
  } finally { releaseObsolete.resolve(); }
});

async function expectPendingControls(page: Page) {
  await expect(page.getByLabel("Loại phòng", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("Xem 14 ngày từ", { exact: true })).toBeDisabled();
  for (const control of await calendar(page).locator("input, select, button").all()) await expect(control).toBeDisabled();
}

test("pending bulk pricing blocks duplicate submissions and daily edits until the acknowledgment", async ({ page }) => {
  const state = await openInventory(page);
  const requested = deferred();
  const release = deferred();
  state.onBulk = async (route, body) => {
    requested.resolve();
    await release.promise;
    await route.fulfill({ json: applyBulk(state, body) });
  };
  const form = await fillDraft(page);
  try {
    await form.evaluate(element => { const form = element as HTMLFormElement; form.requestSubmit(); form.requestSubmit(); });
    await requested.promise;
    await expectPendingControls(page);
    await expect(form.getByRole("button", { name: "Đang áp dụng…", exact: true })).toBeDisabled();
    await form.evaluate(element => (element as HTMLFormElement).requestSubmit());
    await dateRow(page, today).getByRole("button", { name: `Lưu ngày ${today}`, exact: true }).evaluate(element => (element as HTMLButtonElement).click());
    expect(state.bulk).toHaveLength(1);
    expect(state.daily).toEqual([]);
  } finally { release.resolve(); }
  await expect(calendar(page).getByRole("status").filter({ hasText: "Đã cập nhật giá cho 3 ngày." })).toBeVisible();
  await expect(page.getByLabel("Loại phòng", { exact: true })).toBeEnabled();
  expect(state.bulk).toHaveLength(1);
});

test("pending daily saves also lock the bulk form and retain its unsent draft", async ({ page }) => {
  const state = await openInventory(page);
  const requested = deferred();
  const release = deferred();
  state.onDaily = async (route, body) => {
    requested.resolve();
    await release.promise;
    await route.fulfill({ json: { ...day(state, body.room_type_id, body.date), ...body } });
  };
  const form = await fillDraft(page);
  try {
    await dateRow(page, today).getByRole("button", { name: `Lưu ngày ${today}`, exact: true }).click();
    await requested.promise;
    await expectPendingControls(page);
    await form.evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.bulk).toEqual([]);
    expect(state.daily).toHaveLength(1);
  } finally { release.resolve(); }
  await expect(calendar(page).getByRole("status").filter({ hasText: `Đã cập nhật ngày ${today}.` })).toBeVisible();
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("765000");
  await expect(form.getByRole("button", { name: "Áp dụng giá", exact: true })).toBeEnabled();
  expect(state.bulk).toEqual([]);
});

test("changing the room or calendar start resets the bulk draft and cancel performs no mutation", async ({ page }) => {
  const state = await openInventory(page);
  const form = await fillDraft(page);
  await page.getByLabel("Loại phòng", { exact: true }).selectOption("42");
  await expect(form.getByLabel("Áp dụng từ ngày", { exact: true })).toHaveValue(today);
  await expect(form.getByLabel("Đến hết ngày", { exact: true })).toHaveValue(addDays(today, 13));
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("900000");
  for (const label of weekdayLabels) await expect(form.getByLabel(label, { exact: true })).toBeChecked();
  await fillDraft(page);
  await page.getByLabel("Xem 14 ngày từ", { exact: true }).fill("2026-12-20");
  await expect(dateRow(page, "2026-12-20")).toBeVisible();
  await expect(form.getByLabel("Áp dụng từ ngày", { exact: true })).toHaveValue("2026-12-20");
  await expect(form.getByLabel("Đến hết ngày", { exact: true })).toHaveValue("2027-01-02");
  await expect(form.getByLabel("Giá mỗi đêm (VND)", { exact: true })).toHaveValue("900000");
  await form.getByRole("button", { name: "Hủy đặt giá hàng loạt", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.bulk).toEqual([]);
  expect(state.daily).toEqual([]);
});

test("bulk pricing form and calendar remain usable from 320px to 1440px", async ({ page }) => {
  await openInventory(page);
  const form = await fillDraft(page);
  const region = page.getByRole("region", { name: "Lịch giá và tồn phòng, có thể cuộn ngang", exact: true });
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await form.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: `page overflow at ${width}px` }).toBeLessThanOrEqual(width);
    const controls = [form, form.getByLabel("Áp dụng từ ngày", { exact: true }), form.getByLabel("Đến hết ngày", { exact: true }),
      form.getByLabel("Giá mỗi đêm (VND)", { exact: true }), form.getByRole("button", { name: "Áp dụng giá", exact: true }),
      form.getByRole("button", { name: "Hủy đặt giá hàng loạt", exact: true })];
    for (const control of controls) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x, `left clipping at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, `right clipping at ${width}px`).toBeLessThanOrEqual(width);
      expect(box!.height, `short control at ${width}px`).toBeGreaterThanOrEqual(44);
    }
    for (const label of weekdayLabels) {
      const box = await form.getByLabel(label, { exact: true }).locator("..").boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height, `weekday target at ${width}px`).toBeGreaterThanOrEqual(44);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
    await dateRow(page, today).getByRole("button", { name: `Lưu ngày ${today}`, exact: true }).scrollIntoViewIfNeeded();
    const button = await dateRow(page, today).getByRole("button", { name: `Lưu ngày ${today}`, exact: true }).boundingBox();
    const regionBox = await region.boundingBox();
    expect(button).not.toBeNull();
    expect(regionBox).not.toBeNull();
    expect(button!.height).toBeGreaterThanOrEqual(44);
    expect(button!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(button!.x + button!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    if (width === 375 || width === 1440) {
      await region.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
      await page.screenshot({ path: test.info().outputPath(`inventory-bulk-prices-${width}.png`), fullPage: true });
    }
  }
});
