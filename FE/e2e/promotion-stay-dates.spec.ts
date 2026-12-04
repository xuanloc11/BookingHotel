import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { VendorPromotion, VendorPromotionInput } from "../src/lib/api/vendorApi";

type PromotionPatch = Partial<VendorPromotionInput>;
type Harness = {
  promotions: VendorPromotion[];
  creates: VendorPromotionInput[];
  patches: PromotionPatch[];
  unexpected: string[];
  onPatch?: (route: Route, patch: PromotionPatch) => Promise<void>;
};

const startLabel = "Nhận phòng từ ngày";
const endLabel = "Trả phòng chậm nhất";
const promotion: VendorPromotion = {
  id: 64, code: "WINTERSTAY", name: "Ưu đãi lưu trú qua năm mới",
  discount_type: "percentage", discount_value: 20,
  start_date: "2020-01-01", end_date: "2099-12-31", usage_count: 7, is_active: true,
  min_nights: 2, min_subtotal: 1_500_000,
  stay_start_date: "2032-12-20", stay_end_date: "2033-01-05",
};
const legacy: VendorPromotion = {
  id: 65, code: "LEGACYDATES", name: "Ưu đãi cũ chưa giới hạn ngày lưu trú",
  discount_type: "fixed", discount_value: 50_000,
  start_date: "2020-01-01", end_date: "2099-12-31", usage_count: 3, is_active: false,
};
const harnesses = new WeakMap<Page, Harness>();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function row(page: Page, code = promotion.code) {
  return page.getByRole("row").filter({ has: page.getByText(code, { exact: true }) });
}

async function open(page: Page) {
  const state: Harness = { promotions: [{ ...promotion }, { ...legacy }], creates: [], patches: [], unexpected: [] };
  harnesses.set(page, state);
  await page.addInitScript(() => {
    localStorage.setItem("app_language", "vi");
    localStorage.setItem("app_currency", "VND");
  });
  // Catch every backend request so this suite cannot mutate a real database.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: { id: 7, role: "vendor", full_name: "Đối tác kiểm thử", email: "vendor@example.test" } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-stay-date-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH"].includes(method)) expect(request.headers()["x-csrftoken"]).toBe("promotion-stay-date-csrf");
    if (method === "POST" && path === "/vendor/promotions/") {
      const body = request.postDataJSON() as VendorPromotionInput;
      state.creates.push(body);
      const created = { ...body, id: 200 + state.creates.length, usage_count: 0 };
      state.promotions.push(created);
      await route.fulfill({ status: 201, json: { message: "Promotion created.", id: created.id } });
      return;
    }
    const match = path.match(/^\/vendor\/promotions\/(\d+)\/$/);
    if (method === "PATCH" && match) {
      const patch = request.postDataJSON() as PromotionPatch;
      state.patches.push(patch);
      if (state.onPatch) return state.onPatch(route, patch);
      const id = Number(match[1]);
      const updated = { ...state.promotions.find(item => item.id === id)!, ...patch };
      state.promotions = state.promotions.map(item => item.id === id ? updated : item);
      await route.fulfill({ json: { message: "Promotion updated.", id, promotion: updated } });
      return;
    }
    state.unexpected.push(`${method} ${path}`);
    await route.fulfill({ status: 500, json: { detail: "Unexpected mocked backend request." } });
  });
  await page.goto("/extranet/promotions/");
  await expect(row(page)).toContainText(promotion.name);
  return state;
}

async function edit(page: Page, code = promotion.code) {
  await page.getByRole("button", { name: `Sửa khuyến mãi ${code}`, exact: true }).click();
  return page.locator("#promotion-form");
}

async function createDraft(page: Page, code = "STAYDATESNEW") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Ưu đãi theo ngày lưu trú");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

async function expectDates(form: Locator, start: string, end: string) {
  await expect(form.getByLabel(startLabel, { exact: true })).toHaveValue(start);
  await expect(form.getByLabel(endLabel, { exact: true })).toHaveValue(end);
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("legacy promotions and new codes keep unrestricted stay dates using explicit nulls", async ({ page }) => {
  const state = await open(page);
  const oldForm = await edit(page, legacy.code);
  await expectDates(oldForm, "", "");
  await oldForm.getByRole("button", { name: "Hủy", exact: true }).click();
  const form = await createDraft(page);
  await expectDates(form, "", "");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "STAYDATESNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toMatchObject({ stay_start_date: null, stay_end_date: null });
  await expectDates(await edit(page, "STAYDATESNEW"), "", "");
  expect(state.patches).toEqual([]);
});

test("a stay range is distinct from the booking window and clearing it preserves usage and other conditions", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.getByLabel(startLabel, { exact: true }).fill("2032-12-20");
  await form.getByLabel(endLabel, { exact: true }).fill("2033-01-05");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "STAYDATESNEW")).toContainText("20/12/2032");
  await expect(row(page, "STAYDATESNEW")).toContainText(/0?5\/0?1\/2033/);
  expect(state.creates[0]).toMatchObject({
    start_date: "2020-01-01", end_date: "2099-12-31",
    stay_start_date: "2032-12-20", stay_end_date: "2033-01-05",
  });

  await edit(page);
  await expectDates(form, "2032-12-20", "2033-01-05");
  await form.getByLabel(startLabel, { exact: true }).fill("");
  await form.getByLabel(endLabel, { exact: true }).fill("");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toMatchObject({
    stay_start_date: null, stay_end_date: null, min_nights: 2, min_subtotal: 1_500_000,
    start_date: "2020-01-01", end_date: "2099-12-31",
  });
  expect(state.patches[0]).not.toHaveProperty("usage_count");
  await expect(row(page)).not.toContainText("20/12/2032");
  await expect(row(page)).not.toContainText(/0?5\/0?1\/2033/);
  await expect(row(page)).toContainText("7 lượt");
  await expect(row(page)).toContainText("Từ 2 đêm");
  await expectDates(await edit(page), "", "");
});

test("one-sided stay dates can be created, switched to the other bound and extended over leap day", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.getByLabel(startLabel, { exact: true }).fill("2032-02-29");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "STAYDATESNEW")).toContainText(/29\/0?2\/2032/);
  expect(state.creates[0]).toMatchObject({ stay_start_date: "2032-02-29", stay_end_date: null });

  await edit(page, "STAYDATESNEW");
  await expectDates(form, "2032-02-29", "");
  await form.getByLabel(startLabel, { exact: true }).fill("");
  await form.getByLabel(endLabel, { exact: true }).fill("2032-03-01");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches[0]).toMatchObject({ stay_start_date: null, stay_end_date: "2032-03-01" });
  await expect(row(page, "STAYDATESNEW")).not.toContainText(/29\/0?2\/2032/);
  await expect(row(page, "STAYDATESNEW")).toContainText(/0?1\/0?3\/2032/);

  await edit(page, "STAYDATESNEW");
  await expectDates(form, "", "2032-03-01");
  await form.getByLabel(startLabel, { exact: true }).fill("2032-02-29");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches[1]).toMatchObject({ stay_start_date: "2032-02-29", stay_end_date: "2032-03-01" });
  await expectDates(await edit(page, "STAYDATESNEW"), "2032-02-29", "2032-03-01");
});

test("same-day, reversed and impossible stay dates are rejected before a request even without native validation", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.locator("form").evaluate(element => { (element as HTMLFormElement).noValidate = true; });
  async function fillRawDate(label: string, value: string) {
    // Date controls sanitize impossible dates before React sees them; text mode lets
    // this test exercise the application validator independently of the browser.
    // React can restore the date type after each state update, so set it per fill.
    const input = form.getByLabel(label, { exact: true });
    await input.evaluate(element => { (element as HTMLInputElement).type = "text"; });
    await input.fill(value);
  }
  for (const [start, end, invalidLabel] of [
    ["2032-12-20", "2032-12-20", endLabel],
    ["2032-12-21", "2032-12-20", endLabel],
    ["2032-02-30", "2032-03-02", startLabel],
    ["2032-02-28", "2031-02-29", endLabel],
    ["2032-2-01", "2032-03-02", startLabel],
  ]) {
    await test.step(`${start} through ${end}`, async () => {
      await fillRawDate(startLabel, start);
      await fillRawDate(endLabel, end);
      await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
      await expect(form.getByRole("alert")).toBeVisible();
      await expect(form.getByLabel(invalidLabel, { exact: true })).toHaveAttribute("aria-invalid", "true");
      expect(state.creates).toHaveLength(0);
      expect(state.patches).toHaveLength(0);
    });
  }
  await fillRawDate(startLabel, "2032-02-29");
  await fillRawDate(endLabel, "2032-03-01");
  await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
  await expect(row(page, "STAYDATESNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
});

test("stay date field errors retain the full edit draft and leave the last confirmed row unchanged", async ({ page }) => {
  const state = await open(page);
  const startError = "Ngày nhận phòng chưa hợp lệ.";
  const endError = "Ngày trả phòng phải sau ngày nhận phòng.";
  state.onPatch = route => route.fulfill({ status: 400, json: {
    detail: "Vui lòng kiểm tra khoảng lưu trú.",
    fields: { stay_start_date: startError, stay_end_date: endError },
  } });
  const form = await edit(page);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp ngày lưu trú chưa lưu");
  await form.getByLabel(startLabel, { exact: true }).fill("2033-04-01");
  await form.getByLabel(endLabel, { exact: true }).fill("2033-04-10");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Vui lòng kiểm tra khoảng lưu trú.");
  for (const [label, message] of [[startLabel, startError], [endLabel, endError]]) {
    await expect(form.getByLabel(label, { exact: true })).toHaveAttribute("aria-invalid", "true");
    await expect(form.getByLabel(label, { exact: true })).toHaveAccessibleDescription(new RegExp(message.slice(0, -1)));
  }
  await expectDates(form, "2033-04-01", "2033-04-10");
  await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp ngày lưu trú chưa lưu");
  await expect(row(page)).toContainText("20/12/2032");
  await expect(row(page)).toContainText(/0?5\/0?1\/2033/);
  await expect(row(page)).toContainText("7 lượt");
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  expect(state.patches).toHaveLength(1);
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expectDates(await edit(page), "2032-12-20", "2033-01-05");
});

test("a pending stay date edit locks both inputs and ignores a second queued submission", async ({ page }) => {
  const state = await open(page);
  const requested = deferred();
  const release = deferred();
  state.onPatch = async (route, patch) => {
    requested.resolve();
    await release.promise;
    const updated = { ...promotion, ...patch };
    state.promotions = state.promotions.map(item => item.id === promotion.id ? updated : item);
    await route.fulfill({ json: { id: updated.id, promotion: updated } });
  };
  const form = await edit(page);
  await form.getByLabel(startLabel, { exact: true }).fill("2033-04-01");
  await form.getByLabel(endLabel, { exact: true }).fill("2033-04-10");
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await requested.promise;
    await expect(form.getByLabel(startLabel, { exact: true })).toBeDisabled();
    await expect(form.getByLabel(endLabel, { exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toHaveLength(1);
    await expect(row(page)).toContainText("20/12/2032");
    release.resolve();
    await expect(form).toBeHidden();
    await expect(row(page)).toContainText(/0?1\/0?4\/2033/);
    await expect(row(page)).toContainText(/10\/0?4\/2033/);
    await expectDates(await edit(page), "2033-04-01", "2033-04-10");
    expect(state.patches).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("stay date fields and the full range summary remain usable from small phones through desktop", async ({ page }) => {
  await open(page);
  const form = await edit(page);
  const region = page.getByRole("region", { name: "Danh sách khuyến mãi, có thể cuộn ngang", exact: true });
  const controls = [form.getByLabel(startLabel, { exact: true }), form.getByLabel(endLabel, { exact: true })];
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await form.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: `page overflow at ${width}px` }).toBeLessThanOrEqual(width);
    for (const control of controls) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    const conditionCell = row(page).getByRole("cell").nth(2);
    await conditionCell.scrollIntoViewIfNeeded();
    await expect(conditionCell).toContainText("20/12/2032");
    await expect(conditionCell).toContainText(/0?5\/0?1\/2033/);
    const regionBox = await region.boundingBox();
    const cellBox = await conditionCell.boundingBox();
    expect(regionBox).not.toBeNull();
    expect(cellBox).not.toBeNull();
    expect(cellBox!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(cellBox!.x + cellBox!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    if (width === 375 || width === 1440) {
      await region.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await page.screenshot({ path: test.info().outputPath(`promotion-stay-dates-${width}.png`), fullPage: true });
    }
  }
});
