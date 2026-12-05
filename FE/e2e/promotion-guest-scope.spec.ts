import { expect, test, type Page, type Route } from "@playwright/test";
import type { PromotionGuestScope, VendorPromotion, VendorPromotionInput } from "../src/lib/api/vendorApi";

type PromotionPatch = Partial<VendorPromotionInput>;
type Harness = {
  promotions: VendorPromotion[];
  creates: VendorPromotionInput[];
  patches: PromotionPatch[];
  unexpected: string[];
  onPatch?: (route: Route, patch: PromotionPatch) => Promise<void>;
};

const scopeLabel = "Nhóm khách áp dụng";
const labels: Record<PromotionGuestScope, string> = {
  all: "Tất cả khách", new_guests: "Khách mới", returning_guests: "Khách quay lại",
};
const promotion: VendorPromotion = {
  id: 94, code: "RETURNING20", name: "Ưu đãi khách quay lại",
  discount_type: "percentage", discount_value: 20,
  start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
  min_nights: 2, min_subtotal: 1_500_000,
  stay_start_date: "2020-01-01", stay_end_date: "2099-12-31",
  usage_limit: 10, per_user_limit: 2, usage_count: 7, reserved_count: 2, remaining_uses: 1,
  guest_scope: "returning_guests",
};
const legacy: VendorPromotion = {
  id: 95, code: "LEGACYSCOPE", name: "Ưu đãi cũ cho mọi khách",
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

function conditionCell(page: Page, code = promotion.code) {
  return row(page, code).getByRole("cell").nth(2);
}

async function open(page: Page) {
  const state: Harness = {
    promotions: [{ ...promotion }, { ...legacy }], creates: [], patches: [], unexpected: [],
  };
  harnesses.set(page, state);
  await page.addInitScript(() => {
    localStorage.setItem("app_language", "vi");
    localStorage.setItem("app_currency", "VND");
  });
  // Catch every backend request so mocked vendor tests cannot touch a real database.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: { id: 7, role: "vendor", full_name: "Đối tác kiểm thử", email: "vendor@example.test" } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-guest-scope-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH"].includes(method)) expect(request.headers()["x-csrftoken"]).toBe("promotion-guest-scope-csrf");
    if (method === "POST" && path === "/vendor/promotions/") {
      const body = request.postDataJSON() as VendorPromotionInput;
      state.creates.push(body);
      const created: VendorPromotion = {
        ...body, id: 500 + state.creates.length, usage_count: 0, reserved_count: 0,
        remaining_uses: body.usage_limit ?? null,
      };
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

async function createDraft(page: Page, code = "SCOPEALL") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Ưu đãi theo nhóm khách");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("new and legacy promotions default to all guests and explicitly save all", async ({ page }) => {
  const state = await open(page);
  await expect(conditionCell(page, legacy.code)).toContainText("Nhóm khách: Tất cả khách");
  const form = await edit(page, legacy.code);
  await expect(form.getByLabel(scopeLabel, { exact: true })).toHaveValue("all");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toHaveProperty("guest_scope", "all");
  await createDraft(page);
  const select = form.getByLabel(scopeLabel, { exact: true });
  await expect(select).toHaveAttribute("id", "promotion-guest-scope");
  await expect(select).toHaveValue("all");
  await expect(select.getByRole("option")).toHaveText(Object.values(labels));
  await expect(select).toHaveAccessibleDescription(/Khách mới là tài khoản chưa có đơn hoàn tất tại khách sạn này/);
  await expect(select).toHaveAccessibleDescription(/Khách quay lại là tài khoản đã có đơn hoàn tất tại khách sạn này; các đơn đang chờ hoặc đã hủy không tính/);
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(conditionCell(page, "SCOPEALL")).toContainText("Nhóm khách: Tất cả khách");
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toHaveProperty("guest_scope", "all");
});

for (const scope of ["new_guests", "returning_guests"] as const) {
  test(`${scope} survives create and edit prefill, and can be reset without changing other conditions`, async ({ page }) => {
    const state = await open(page);
    const code = scope === "new_guests" ? "NEWGUEST20" : "RETURNGUEST20";
    const form = await createDraft(page, code);
    await form.getByLabel(scopeLabel, { exact: true }).selectOption(scope);
    await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    await expect(form).toBeHidden();
    expect(state.creates[0]).toHaveProperty("guest_scope", scope);
    await expect(conditionCell(page, code)).toContainText(`Nhóm khách: ${labels[scope]}`);
    await edit(page, code);
    await expect(form.getByLabel(scopeLabel, { exact: true })).toHaveValue(scope);
    await form.getByRole("button", { name: "Hủy", exact: true }).click();

    await edit(page);
    await expect(form.getByLabel(scopeLabel, { exact: true })).toHaveValue("returning_guests");
    await form.getByLabel(scopeLabel, { exact: true }).selectOption(scope);
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await expect(form).toBeHidden();
    await expect(conditionCell(page)).toContainText(`Nhóm khách: ${labels[scope]}`);
    await edit(page);
    await expect(form.getByLabel(scopeLabel, { exact: true })).toHaveValue(scope);
    await form.getByLabel(scopeLabel, { exact: true }).selectOption("all");
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await expect(form).toBeHidden();
    expect(state.patches).toHaveLength(2);
    expect(state.patches[1]).toMatchObject({
      guest_scope: "all", min_nights: 2, min_subtotal: 1_500_000,
      stay_start_date: "2020-01-01", stay_end_date: "2099-12-31", usage_limit: 10, per_user_limit: 2,
    });
    for (const field of ["usage_count", "reserved_count", "remaining_uses"]) expect(state.patches[1]).not.toHaveProperty(field);
    await expect(conditionCell(page)).toContainText("Nhóm khách: Tất cả khách");
    await expect(row(page).getByRole("cell").nth(4).getByText("7 lượt", { exact: true })).toBeVisible();
    await expect((await edit(page)).getByLabel(scopeLabel, { exact: true })).toHaveValue("all");
  });
}

test("an invalid injected guest scope stays a client field error until corrected", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  const select = form.getByLabel(scopeLabel, { exact: true });
  await select.evaluate(element => {
    const option = document.createElement("option");
    option.value = "unsupported_guests";
    option.textContent = "Unsupported guests";
    element.appendChild(option);
  });
  await select.selectOption("unsupported_guests");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(select).toHaveAttribute("aria-invalid", "true");
  await expect(select).toHaveAccessibleDescription(/Chọn nhóm khách áp dụng hợp lệ/);
  await expect(form.getByRole("alert")).toBeVisible();
  expect(state.creates).toHaveLength(0);
  await select.selectOption("new_guests");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(conditionCell(page, "SCOPEALL")).toContainText("Nhóm khách: Khách mới");
  expect(state.creates[0]).toHaveProperty("guest_scope", "new_guests");
});

test("a server guest scope error retains the draft and an accessible field message", async ({ page }) => {
  const state = await open(page);
  const message = "Nhóm khách áp dụng không hợp lệ. Vui lòng chọn lại.";
  state.onPatch = route => route.fulfill({ status: 400, json: {
    detail: "Không thể lưu nhóm khách áp dụng.", fields: { guest_scope: message },
  } });
  const form = await edit(page);
  const select = form.getByLabel(scopeLabel, { exact: true });
  await select.selectOption("new_guests");
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp dành cho khách mới");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Không thể lưu nhóm khách áp dụng.");
  await expect(select).toHaveAttribute("aria-invalid", "true");
  await expect(select).toHaveAccessibleDescription(new RegExp(message.slice(0, -1)));
  await expect(select).toHaveValue("new_guests");
  await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp dành cho khách mới");
  await expect(conditionCell(page)).toContainText("Nhóm khách: Khách quay lại");
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toHaveProperty("guest_scope", "new_guests");
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect((await edit(page)).getByLabel(scopeLabel, { exact: true })).toHaveValue("returning_guests");
});

test("a pending guest scope save locks the select and ignores duplicate submission", async ({ page }) => {
  const state = await open(page);
  const requested = deferred();
  const release = deferred();
  state.onPatch = async (route, patch) => {
    requested.resolve();
    await release.promise;
    const updated = { ...promotion, ...patch, usage_count: 8, reserved_count: 1, remaining_uses: 1 };
    state.promotions = state.promotions.map(item => item.id === promotion.id ? updated : item);
    await route.fulfill({ json: { id: updated.id, promotion: updated } });
  };
  const form = await edit(page);
  const select = form.getByLabel(scopeLabel, { exact: true });
  await select.selectOption("new_guests");
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await requested.promise;
    await expect(select).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toHaveLength(1);
    await expect(conditionCell(page)).toContainText("Nhóm khách: Khách quay lại");
    release.resolve();
    await expect(form).toBeHidden();
    await expect(conditionCell(page)).toContainText("Nhóm khách: Khách mới");
    await expect(row(page).getByRole("cell").nth(4).getByText("8 lượt", { exact: true })).toBeVisible();
    await expect((await edit(page)).getByLabel(scopeLabel, { exact: true })).toHaveValue("new_guests");
    expect(state.patches).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("the guest selector, history definition and table summary fit every supported viewport", async ({ page }) => {
  await open(page);
  const form = await edit(page);
  const select = form.getByLabel(scopeLabel, { exact: true });
  const help = form.locator("#promotion-guest-scope-help");
  const region = page.getByRole("region", { name: "Danh sách khuyến mãi, có thể cuộn ngang", exact: true });
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await form.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: `page overflow at ${width}px` }).toBeLessThanOrEqual(width);
    for (const element of [select, help]) {
      await expect(element).toBeVisible();
      const box = await element.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
    expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const summary = conditionCell(page).getByText("Nhóm khách: Khách quay lại", { exact: true });
    await summary.scrollIntoViewIfNeeded();
    await expect(summary).toBeVisible();
    const regionBox = await region.boundingBox();
    const summaryBox = await summary.boundingBox();
    expect(summaryBox!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(summaryBox!.x + summaryBox!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    if (width === 375 || width === 1440) {
      await region.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await page.screenshot({ path: test.info().outputPath(`promotion-guest-scope-${width}.png`), fullPage: true });
    }
  }
});
