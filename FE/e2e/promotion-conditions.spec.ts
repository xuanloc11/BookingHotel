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

const nightsLabel = "Số đêm tối thiểu";
const subtotalLabel = "Tiền phòng tối thiểu (VND)";
const promotion: VendorPromotion = {
  id: 54, code: "STAYLONG", name: "Ưu đãi lưu trú dài ngày",
  discount_type: "percentage", discount_value: 20,
  start_date: "2020-01-01", end_date: "2099-12-31", usage_count: 7, is_active: true,
  min_nights: 2, min_subtotal: 1_500_000,
};
const legacy: VendorPromotion = {
  id: 55, code: "LEGACY", name: "Ưu đãi cũ không có điều kiện mới",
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
  // Intercept every backend request so these vendor UI tests never mutate a database.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: { id: 7, role: "vendor", full_name: "Đối tác kiểm thử", email: "vendor@example.test" } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-condition-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH"].includes(method)) expect(request.headers()["x-csrftoken"]).toBe("promotion-condition-csrf");
    if (method === "POST" && path === "/vendor/promotions/") {
      const body = request.postDataJSON() as VendorPromotionInput;
      state.creates.push(body);
      const created = { ...body, id: 100 + state.creates.length, usage_count: 0 };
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

async function createDraft(page: Page, code = "STAYNEW") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Ưu đãi mới có điều kiện");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

async function expectConditions(form: Locator, nights: number, subtotal: number) {
  await expect(form.getByLabel(nightsLabel, { exact: true })).toHaveValue(String(nights));
  await expect(form.getByLabel(subtotalLabel, { exact: true })).toHaveValue(String(subtotal));
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("legacy promotions edit with unrestricted defaults and new codes submit numeric default conditions", async ({ page }) => {
  const state = await open(page);
  const oldForm = await edit(page, legacy.code);
  await expectConditions(oldForm, 1, 0);
  await oldForm.getByRole("button", { name: "Hủy", exact: true }).click();
  const form = await createDraft(page);
  await expectConditions(form, 1, 0);
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "STAYNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toMatchObject({ min_nights: 1, min_subtotal: 0 });
  await expect(form).toBeHidden();
  await expectConditions(await edit(page, "STAYNEW"), 1, 0);
  expect(state.patches).toEqual([]);
});

test("vendor conditions survive create and edit including inclusive upper bounds without resetting usage", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.getByLabel(nightsLabel, { exact: true }).fill("3");
  await form.getByLabel(subtotalLabel, { exact: true }).fill("2500000");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const createdRow = row(page, "STAYNEW");
  await expect(createdRow).toContainText("Từ 3 đêm");
  await expect(createdRow).toContainText("2.500.000 ₫");
  expect(state.creates[0]).toMatchObject({ min_nights: 3, min_subtotal: 2_500_000 });

  await edit(page);
  await expectConditions(form, 2, 1_500_000);
  await form.getByLabel(nightsLabel, { exact: true }).fill("30");
  await form.getByLabel(subtotalLabel, { exact: true }).fill("1000000000");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toMatchObject({ min_nights: 30, min_subtotal: 1_000_000_000 });
  expect(state.patches[0]).not.toHaveProperty("usage_count");
  await expect(row(page)).toContainText("Từ 30 đêm");
  await expect(row(page)).toContainText("1.000.000.000 ₫");
  await expect(row(page)).toContainText("7 lượt");
  await expectConditions(await edit(page), 30, 1_000_000_000);
});

test("condition field errors retain the whole edit draft and leave the confirmed row unchanged", async ({ page }) => {
  const state = await open(page);
  const nightsError = "Cần số đêm tối thiểu từ 1 đến 30.";
  const subtotalError = "Cần tiền phòng tối thiểu là số nguyên hợp lệ.";
  state.onPatch = route => route.fulfill({ status: 400, json: {
    detail: "Vui lòng kiểm tra điều kiện áp dụng.",
    fields: { min_nights: nightsError, min_subtotal: subtotalError },
  } });
  const form = await edit(page);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp điều kiện chưa lưu");
  await form.getByLabel(nightsLabel, { exact: true }).fill("4");
  await form.getByLabel(subtotalLabel, { exact: true }).fill("3500000");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Vui lòng kiểm tra điều kiện áp dụng.");
  for (const [label, message] of [[nightsLabel, nightsError], [subtotalLabel, subtotalError]]) {
    await expect(form.getByLabel(label, { exact: true })).toHaveAttribute("aria-invalid", "true");
    await expect(form.getByLabel(label, { exact: true })).toHaveAccessibleDescription(new RegExp(message.slice(0, -1)));
  }
  await expectConditions(form, 4, 3_500_000);
  await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp điều kiện chưa lưu");
  await expect(row(page)).toContainText("Từ 2 đêm");
  await expect(row(page)).toContainText("1.500.000 ₫");
  await expect(row(page)).toContainText("7 lượt");
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  expect(state.patches).toHaveLength(1);
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expectConditions(await edit(page), 2, 1_500_000);
});

test("empty, fractional, exponential and out-of-range conditions cannot be sent even if native validation is bypassed", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.locator("form").evaluate(element => { (element as HTMLFormElement).noValidate = true; });
  for (const [label, value] of [
    [nightsLabel, ""], [nightsLabel, "0"], [nightsLabel, "31"], [nightsLabel, "1.5"], [nightsLabel, "1e1"],
    [subtotalLabel, ""], [subtotalLabel, "-1"], [subtotalLabel, "1000000001"], [subtotalLabel, "1.5"], [subtotalLabel, "1e6"],
  ]) {
    await test.step(`${label}: ${value || "empty"}`, async () => {
      await form.getByLabel(nightsLabel, { exact: true }).fill("2");
      await form.getByLabel(subtotalLabel, { exact: true }).fill("1500000");
      await form.getByLabel(label, { exact: true }).fill(value);
      await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
      await expect(form.getByRole("alert")).toBeVisible();
      await expect(form.getByLabel(label, { exact: true })).toHaveAttribute("aria-invalid", "true");
      expect(state.creates).toHaveLength(0);
      expect(state.patches).toHaveLength(0);
    });
  }
  await form.getByLabel(nightsLabel, { exact: true }).fill("1");
  await form.getByLabel(subtotalLabel, { exact: true }).fill("0");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "STAYNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toMatchObject({ min_nights: 1, min_subtotal: 0 });
});

test("a pending condition edit locks both inputs and ignores a second queued submission", async ({ page }) => {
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
  await form.getByLabel(nightsLabel, { exact: true }).fill("5");
  await form.getByLabel(subtotalLabel, { exact: true }).fill("5000000");
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await requested.promise;
    await expect(form.getByLabel(nightsLabel, { exact: true })).toBeDisabled();
    await expect(form.getByLabel(subtotalLabel, { exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toHaveLength(1);
    await expect(row(page)).toContainText("Từ 2 đêm");
    release.resolve();
    await expect(form).toBeHidden();
    await expect(row(page)).toContainText("Từ 5 đêm");
    await expectConditions(await edit(page), 5, 5_000_000);
    expect(state.patches).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("promotion condition fields and summaries fit phones, tablets and desktops", async ({ page }) => {
  await open(page);
  const form = await edit(page);
  const region = page.getByRole("region", { name: "Danh sách khuyến mãi, có thể cuộn ngang", exact: true });
  const controls = [form.getByLabel(nightsLabel, { exact: true }), form.getByLabel(subtotalLabel, { exact: true })];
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
    await expect(conditionCell).toContainText("Từ 2 đêm");
    await expect(conditionCell).toContainText("trước giảm giá và thuế");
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
      await page.screenshot({ path: test.info().outputPath(`promotion-conditions-${width}.png`), fullPage: true });
    }
  }
});
