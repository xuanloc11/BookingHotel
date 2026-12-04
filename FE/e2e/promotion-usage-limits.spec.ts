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

const limitLabel = "Giới hạn lượt dùng";
const promotion: VendorPromotion = {
  id: 74, code: "LIMITED10", name: "Ưu đãi giới hạn theo lượt đặt phòng",
  discount_type: "percentage", discount_value: 20,
  start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
  min_nights: 2, min_subtotal: 1_500_000,
  stay_start_date: null, stay_end_date: null,
  usage_limit: 10, usage_count: 7, reserved_count: 2, remaining_uses: 1,
};
const legacy: VendorPromotion = {
  id: 75, code: "LEGACYUSES", name: "Ưu đãi cũ chưa giới hạn lượt dùng",
  discount_type: "fixed", discount_value: 50_000,
  start_date: "2020-01-01", end_date: "2099-12-31", usage_count: 3, is_active: true,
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

function usageCell(page: Page, code = promotion.code) {
  return row(page, code).getByRole("cell").nth(4);
}

function remaining(promotion: VendorPromotion): number | null {
  return promotion.usage_limit == null ? null
    : Math.max(0, promotion.usage_limit - promotion.usage_count - (promotion.reserved_count ?? 0));
}

async function open(page: Page, additions: VendorPromotion[] = []) {
  const state: Harness = {
    promotions: [{ ...promotion }, { ...legacy }, ...additions], creates: [], patches: [], unexpected: [],
  };
  harnesses.set(page, state);
  await page.addInitScript(() => {
    localStorage.setItem("app_language", "vi");
    localStorage.setItem("app_currency", "VND");
  });
  // Intercept every backend request so this suite cannot modify a real database.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: { id: 7, role: "vendor", full_name: "Đối tác kiểm thử", email: "vendor@example.test" } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-usage-limit-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH"].includes(method)) expect(request.headers()["x-csrftoken"]).toBe("promotion-usage-limit-csrf");
    if (method === "POST" && path === "/vendor/promotions/") {
      const body = request.postDataJSON() as VendorPromotionInput;
      state.creates.push(body);
      const created: VendorPromotion = { ...body, id: 300 + state.creates.length, usage_count: 0, reserved_count: 0 };
      created.remaining_uses = remaining(created);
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
      updated.remaining_uses = remaining(updated);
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

async function createDraft(page: Page, code = "USAGENEW") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Ưu đãi có giới hạn lượt dùng");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

function expectNoCounterWrites(payload: PromotionPatch) {
  for (const field of ["usage_count", "reserved_count", "remaining_uses"]) expect(payload).not.toHaveProperty(field);
}

async function expectUsage(cell: Locator, used: string, limit: string, reserved: string, available: string) {
  await expect(cell.getByText(`${used} lượt`, { exact: true })).toBeVisible();
  await expect(cell.getByText(`Giới hạn ${limit} lượt`, { exact: true })).toBeVisible();
  await expect(cell.getByText(`Đang giữ ${reserved} lượt`, { exact: true })).toBeVisible();
  await expect(cell.getByText(`Còn ${available} lượt`, { exact: true })).toBeVisible();
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("legacy promotions and new drafts remain unlimited with an empty limit sent as null", async ({ page }) => {
  const state = await open(page);
  await expect(usageCell(page, legacy.code)).toContainText("Không giới hạn lượt dùng");
  const oldForm = await edit(page, legacy.code);
  await expect(oldForm.getByLabel(limitLabel, { exact: true })).toHaveValue("");
  await oldForm.getByRole("button", { name: "Hủy", exact: true }).click();
  const form = await createDraft(page);
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "USAGENEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toHaveProperty("usage_limit", null);
  expectNoCounterWrites(state.creates[0]);
  await expect(usageCell(page, "USAGENEW")).toContainText("Không giới hạn lượt dùng");
  await expect((await edit(page, "USAGENEW")).getByLabel(limitLabel, { exact: true })).toHaveValue("");
});

test("numeric limit boundaries can be created and edited, then cleared without resetting server counters", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.getByLabel(limitLabel, { exact: true }).fill("1");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "USAGENEW")).toBeVisible();
  expect(state.creates[0]).toHaveProperty("usage_limit", 1);
  expectNoCounterWrites(state.creates[0]);
  await expectUsage(usageCell(page, "USAGENEW"), "0", "1", "0", "1");

  await edit(page);
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("10");
  await form.getByLabel(limitLabel, { exact: true }).fill("1000000");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches[0]).toMatchObject({ usage_limit: 1_000_000, min_nights: 2, min_subtotal: 1_500_000 });
  expectNoCounterWrites(state.patches[0]);
  await expectUsage(usageCell(page), "7", "1.000.000", "2", "999.991");

  await edit(page);
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("1000000");
  await form.getByLabel(limitLabel, { exact: true }).fill("");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches[1]).toHaveProperty("usage_limit", null);
  expectNoCounterWrites(state.patches[1]);
  await expect(usageCell(page).getByText("7 lượt", { exact: true })).toBeVisible();
  await expect(usageCell(page)).toContainText("Không giới hạn lượt dùng");
  await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("");
  expect(state.patches).toHaveLength(2);
});

test("invalid usage limits cannot be sent even when the browser's numeric validation is bypassed", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.locator("form").evaluate(element => { (element as HTMLFormElement).noValidate = true; });
  const input = form.getByLabel(limitLabel, { exact: true });
  for (const value of ["0", "-1", "1000001", "1.5", "1e2", " ", "not-a-number"]) {
    await test.step(value === " " ? "whitespace" : value, async () => {
      // Override per fill because React may restore type=number after a state update.
      await input.evaluate(element => { (element as HTMLInputElement).type = "text"; });
      await input.fill(value);
      await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
      await expect(form.getByRole("alert")).toBeVisible();
      await expect(input).toHaveAttribute("aria-invalid", "true");
      expect(state.creates).toHaveLength(0);
      expect(state.patches).toHaveLength(0);
    });
  }
  await input.evaluate(element => { (element as HTMLInputElement).type = "text"; });
  await input.fill("1000000");
  await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
  await expect(row(page, "USAGENEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toHaveProperty("usage_limit", 1_000_000);
});

test("a server rejection below used and reserved slots retains the draft and confirmed counters", async ({ page }) => {
  const state = await open(page);
  const message = "Giới hạn mới không được thấp hơn số lượt đã dùng và đang giữ.";
  state.onPatch = route => route.fulfill({ status: 400, json: {
    detail: "Không thể giảm giới hạn lượt dùng.", fields: { usage_limit: message },
  } });
  const form = await edit(page);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp giới hạn chưa lưu");
  await form.getByLabel(limitLabel, { exact: true }).fill("5");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Không thể giảm giới hạn lượt dùng.");
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveAccessibleDescription(new RegExp(message.slice(0, -1)));
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("5");
  await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp giới hạn chưa lưu");
  await expectUsage(usageCell(page), "7", "10", "2", "1");
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toHaveProperty("usage_limit", 5);
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("10");
});

test("a pending usage limit edit locks the input, ignores duplicate submission and adopts server counters", async ({ page }) => {
  const state = await open(page);
  const requested = deferred();
  const release = deferred();
  state.onPatch = async (route, patch) => {
    requested.resolve();
    await release.promise;
    // Another customer booked while this edit was in flight; counters belong to the server.
    const updated = { ...promotion, ...patch, usage_count: 8, reserved_count: 2, remaining_uses: 1 };
    state.promotions = state.promotions.map(item => item.id === promotion.id ? updated : item);
    await route.fulfill({ json: { id: updated.id, promotion: updated } });
  };
  const form = await edit(page);
  await form.getByLabel(limitLabel, { exact: true }).fill("11");
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await requested.promise;
    await expect(form.getByLabel(limitLabel, { exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toHaveLength(1);
    expectNoCounterWrites(state.patches[0]);
    await expectUsage(usageCell(page), "7", "10", "2", "1");
    release.resolve();
    await expect(form).toBeHidden();
    await expectUsage(usageCell(page), "8", "11", "2", "1");
    await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("11");
    expect(state.patches).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("exhausted active promotions include reserved slots while paused and date statuses take precedence", async ({ page }) => {
  const exhausted: VendorPromotion = {
    ...promotion, id: 76, code: "EXHAUSTED", name: "Ưu đãi đã hết lượt",
    usage_count: 8, reserved_count: 2, remaining_uses: 0,
  };
  await open(page, [
    exhausted,
    { ...exhausted, id: 77, code: "PAUSEDLIMIT", is_active: false },
    { ...exhausted, id: 78, code: "FUTURELIMIT", start_date: "2099-12-01" },
    { ...exhausted, id: 79, code: "ENDEDLIMIT", end_date: "2020-01-02" },
  ]);
  await expectUsage(usageCell(page, exhausted.code), "8", "10", "2", "0");
  await expect(row(page, exhausted.code).getByRole("cell").nth(5)).toHaveText("Hết lượt");
  await expect(row(page, "PAUSEDLIMIT").getByRole("cell").nth(5)).toHaveText("Đang tạm dừng");
  await expect(row(page, "FUTURELIMIT").getByRole("cell").nth(5)).toHaveText("Sắp diễn ra");
  await expect(row(page, "ENDEDLIMIT").getByRole("cell").nth(5)).toHaveText("Đã kết thúc");
  await page.getByRole("button", { name: "Hết lượt (1)", exact: true }).click();
  await expect(row(page, exhausted.code)).toBeVisible();
  for (const code of [promotion.code, legacy.code, "PAUSEDLIMIT", "FUTURELIMIT", "ENDEDLIMIT"]) await expect(row(page, code)).toHaveCount(0);
  await page.getByRole("button", { name: "Đang diễn ra (2)", exact: true }).click();
  await expect(row(page)).toBeVisible();
  await expect(row(page, legacy.code)).toBeVisible();
  await expect(row(page, exhausted.code)).toHaveCount(0);
  await page.getByRole("button", { name: "Tất cả (6)", exact: true }).click();
  await expect(row(page, exhausted.code)).toBeVisible();
});

test("the usage limit input, counters and status filters fit phones, tablets and desktops", async ({ page }) => {
  await open(page);
  const form = await edit(page);
  const input = form.getByLabel(limitLabel, { exact: true });
  const region = page.getByRole("region", { name: "Danh sách khuyến mãi, có thể cuộn ngang", exact: true });
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await form.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: `page overflow at ${width}px` }).toBeLessThanOrEqual(width);
    await expect(input).toBeVisible();
    const inputBox = await input.boundingBox();
    expect(inputBox).not.toBeNull();
    expect(inputBox!.x).toBeGreaterThanOrEqual(0);
    expect(inputBox!.x + inputBox!.width).toBeLessThanOrEqual(width);
    expect(inputBox!.height).toBeGreaterThanOrEqual(44);
    const cell = usageCell(page);
    await cell.scrollIntoViewIfNeeded();
    await expectUsage(cell, "7", "10", "2", "1");
    const regionBox = await region.boundingBox();
    const cellBox = await cell.boundingBox();
    expect(regionBox).not.toBeNull();
    expect(cellBox).not.toBeNull();
    expect(cellBox!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(cellBox!.x + cellBox!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    const filter = page.getByRole("button", { name: "Hết lượt (0)", exact: true });
    await expect(filter).toBeVisible();
    const filterBox = await filter.boundingBox();
    expect(filterBox).not.toBeNull();
    expect(filterBox!.x).toBeGreaterThanOrEqual(0);
    expect(filterBox!.x + filterBox!.width).toBeLessThanOrEqual(width);
    if (width === 375 || width === 1440) {
      await region.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await page.screenshot({ path: test.info().outputPath(`promotion-usage-limits-${width}.png`), fullPage: true });
    }
  }
});
