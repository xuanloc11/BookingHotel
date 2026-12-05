import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { VendorPromotion, VendorPromotionInput } from "../src/lib/api/vendorApi";

type PromotionPatch = Partial<VendorPromotionInput>;
type PatchRequest = { id: number; body: PromotionPatch };
type PromotionState = {
  promotions: VendorPromotion[];
  patches: PatchRequest[];
  creates: VendorPromotionInput[];
  deletes: number[];
  listRequests: number;
  unexpectedRequests: string[];
  onList?: (route: Route, requestNumber: number) => Promise<void>;
  onCreate?: (route: Route, request: VendorPromotionInput) => Promise<void>;
  onPatch?: (route: Route, request: PatchRequest) => Promise<void>;
};

const firstPromotion: VendorPromotion = {
  id: 41,
  code: "SUMMER20",
  name: "Ưu đãi cho khách lưu trú dài ngày",
  discount_type: "percentage",
  discount_value: 20,
  start_date: "2020-01-01",
  end_date: "2099-12-31",
  usage_count: 7,
  is_active: true,
};
const secondPromotion: VendorPromotion = {
  ...firstPromotion,
  id: 42,
  code: "RETURN50",
  name: "Ưu đãi cho khách quay lại",
  discount_type: "fixed",
  discount_value: 150_000,
  usage_count: 3,
  is_active: false,
};
const harnesses = new WeakMap<Page, PromotionState>();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function promotionRow(page: Page, code = firstPromotion.code) {
  return page.getByRole("row").filter({ has: page.getByText(code, { exact: true }) });
}

function editButton(page: Page, code = firstPromotion.code) {
  return page.getByRole("button", { name: `Sửa khuyến mãi ${code}`, exact: true });
}

function pauseButton(page: Page, code = firstPromotion.code) {
  return page.getByRole("button", { name: `Tạm dừng khuyến mãi ${code}`, exact: true });
}

function resumeButton(page: Page, code = firstPromotion.code) {
  return page.getByRole("button", { name: `Kích hoạt khuyến mãi ${code}`, exact: true });
}

async function setupPromotions(page: Page) {
  const state: PromotionState = {
    promotions: [{ ...firstPromotion }, { ...secondPromotion }],
    patches: [], creates: [], deletes: [], listRequests: 0, unexpectedRequests: [],
  };
  harnesses.set(page, state);
  await page.addInitScript(() => {
    localStorage.setItem("app_language", "vi");
    localStorage.setItem("app_currency", "VND");
  });
  // Catch every backend request so this spec cannot modify a real database.
  await page.route("**/api/backend/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: {
        id: 7, email: "vendor@example.test", full_name: "Đối tác kiểm thử", role: "vendor",
      } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-management-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      state.listRequests += 1;
      if (state.onList) return state.onList(route, state.listRequests);
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH", "DELETE"].includes(method)) {
      expect(request.headers()["x-csrftoken"]).toBe("promotion-management-csrf");
    }
    if (method === "POST" && path === "/vendor/promotions/") {
      const body: VendorPromotionInput = request.postDataJSON();
      state.creates.push(body);
      if (state.onCreate) return state.onCreate(route, body);
      const promotion = { ...body, id: 100 + state.creates.length, usage_count: 0 };
      state.promotions.push(promotion);
      await route.fulfill({ status: 201, json: { message: "Promotion created.", id: promotion.id } });
      return;
    }
    const detail = path.match(/^\/vendor\/promotions\/(\d+)\/$/);
    if (detail && method === "PATCH") {
      const patch = { id: Number(detail[1]), body: request.postDataJSON() as PromotionPatch };
      state.patches.push(patch);
      if (state.onPatch) return state.onPatch(route, patch);
      const promotion = { ...state.promotions.find((item) => item.id === patch.id)!, ...patch.body };
      state.promotions = state.promotions.map((item) => item.id === patch.id ? promotion : item);
      await route.fulfill({ json: { message: "Promotion updated.", id: promotion.id, promotion } });
      return;
    }
    if (detail && method === "DELETE") {
      const id = Number(detail[1]);
      state.deletes.push(id);
      state.promotions = state.promotions.filter((item) => item.id !== id);
      await route.fulfill({ json: { message: "Promotion deleted." } });
      return;
    }
    state.unexpectedRequests.push(`${method} ${path}`);
    await route.fulfill({ status: 500, json: { detail: "Unexpected mocked backend request." } });
  });
  return state;
}

async function openPromotions(page: Page) {
  const state = await setupPromotions(page);
  await page.goto("/extranet/promotions/");
  await expect(promotionRow(page)).toContainText(firstPromotion.name);
  return state;
}

async function expectPrefilled(form: Locator, promotion: VendorPromotion) {
  for (const [label, value] of [
    ["Mã khuyến mãi", promotion.code], ["Tên chương trình", promotion.name],
    ["Loại giảm giá", promotion.discount_type],
    [`Mức giảm (${promotion.discount_type === "percentage" ? "%" : "₫"})`, String(promotion.discount_value)],
    ["Ngày bắt đầu", promotion.start_date!], ["Ngày kết thúc", promotion.end_date!],
  ]) {
    await expect(form.getByLabel(label, { exact: true })).toHaveValue(value);
  }
  await expect(form.getByLabel("Kích hoạt chương trình", { exact: true })).toBeChecked({ checked: promotion.is_active });
}

async function fillCreateDraft(page: Page, code = "DRAFT35") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp đang nhập");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpectedRequests ?? []).toEqual([]);
});

test("editing prefills the selected promotion and saves only editable fields with the server's usage count", async ({ page }) => {
  const state = await openPromotions(page);
  const patchRequested = deferred();
  const releasePatch = deferred();
  const form = page.locator("#promotion-form");
  await editButton(page, secondPromotion.code).click();
  await expect(form.getByRole("heading", { name: "Chỉnh sửa chương trình", exact: true })).toBeVisible();
  await expectPrefilled(form, secondPromotion);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp sẽ hủy");
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches).toHaveLength(0);

  await editButton(page).click();
  await expectPrefilled(form, firstPromotion);
  const updated: VendorPromotion = {
    ...firstPromotion, code: "WINTER150", name: "Ưu đãi mùa đông",
    discount_type: "fixed", discount_value: 150_000,
    start_date: "2020-02-01", end_date: "2099-11-30", is_active: false,
    // A booking was accepted concurrently; this field belongs to the server.
    usage_count: 8,
  };
  state.onPatch = async (route) => {
    patchRequested.resolve();
    await releasePatch.promise;
    state.promotions = state.promotions.map((item) => item.id === updated.id ? updated : item);
    await route.fulfill({ json: { message: "Promotion updated.", id: updated.id, promotion: updated } });
  };
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill("winter150");
  await form.getByLabel("Tên chương trình", { exact: true }).fill(`  ${updated.name}  `);
  await form.getByLabel("Loại giảm giá", { exact: true }).selectOption("fixed");
  await form.getByLabel("Mức giảm (₫)", { exact: true }).fill("150000");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill(updated.start_date!);
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill(updated.end_date!);
  await form.getByLabel("Kích hoạt chương trình", { exact: true }).uncheck();
  // A draft code must not rename the existing row or its action labels.
  await expect(editButton(page)).toBeVisible();
  await expect(editButton(page, updated.code)).toHaveCount(0);
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await patchRequested.promise;
    for (const label of ["Mã khuyến mãi", "Tên chương trình", "Loại giảm giá", "Mức giảm (₫)",
      "Ngày bắt đầu", "Ngày kết thúc", "Kích hoạt chương trình"]) {
      await expect(form.getByLabel(label, { exact: true })).toBeDisabled();
    }
    await expect(form.getByRole("button", { name: "Hủy", exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Đóng biểu mẫu", exact: true })).toBeDisabled();
    for (const code of [firstPromotion.code, secondPromotion.code]) {
      for (const action of ["Sửa", code === firstPromotion.code ? "Tạm dừng" : "Kích hoạt", "Xóa"]) {
        await expect(page.getByRole("button", { name: `${action} khuyến mãi ${code}`, exact: true })).toBeDisabled();
      }
    }
    // A queued submit can bypass a disabled button; it must still be ignored.
    await form.locator("form").evaluate((element) => (element as HTMLFormElement).requestSubmit());
    await expect(promotionRow(page).getByRole("cell").nth(4).getByText("7 lượt", { exact: true })).toBeVisible();
    expect(state.patches).toEqual([{ id: firstPromotion.id, body: {
      code: updated.code, name: updated.name, discount_type: updated.discount_type,
      discount_value: updated.discount_value, start_date: updated.start_date,
      end_date: updated.end_date, is_active: updated.is_active,
      min_nights: 1, min_subtotal: 0,
      stay_start_date: null, stay_end_date: null,
      usage_limit: null,
      per_user_limit: null,
      guest_scope: "all",
    } }]);
    releasePatch.resolve();
    const row = promotionRow(page, updated.code);
    await expect(row).toContainText(updated.name);
    await expect(row.getByRole("cell").nth(2)).toContainText("150.000 ₫");
    await expect(row.getByRole("cell").nth(4).getByText("8 lượt", { exact: true })).toBeVisible();
    await expect(row).toContainText("Đang tạm dừng");
    await expect(form).toBeHidden();
    await expect(promotionRow(page)).toHaveCount(0);
    await expect(resumeButton(page, updated.code)).toBeEnabled();
    await page.waitForLoadState("networkidle");
    expect(state.patches).toHaveLength(1);
    expect(state.creates).toHaveLength(0);
    expect(state.deletes).toHaveLength(0);
  } finally {
    releasePatch.resolve();
  }
});

test("a rejected edit keeps the complete draft and renders the server error inside the form", async ({ page }) => {
  const state = await openPromotions(page);
  const message = "Mã khuyến mãi đã tồn tại trong khách sạn này.";
  state.onPatch = (route) => route.fulfill({ status: 400, json: {
    detail: message, code: "promotion_code_exists", fields: { code: message },
  } });
  await editButton(page).click();
  const form = page.locator("#promotion-form");
  const draft = { ...firstPromotion, code: "RETURN50", name: "Bản chỉnh sửa chưa lưu", discount_value: 35 };
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(draft.code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill(draft.name);
  await form.getByLabel("Mức giảm (%)", { exact: true }).fill("35");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText(message);
  await expect(form.getByLabel("Mã khuyến mãi", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByLabel("Mã khuyến mãi", { exact: true })).toHaveAccessibleDescription(message);
  await expectPrefilled(form, draft);
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  await expect(promotionRow(page)).toContainText(firstPromotion.name);
  await expect(promotionRow(page).getByRole("cell").nth(4).getByText("7 lượt", { exact: true })).toBeVisible();
  expect(state.patches).toHaveLength(1);
  expect(state.creates).toHaveLength(0);
  expect(state.deletes).toHaveLength(0);
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await editButton(page).click();
  await expectPrefilled(form, firstPromotion);
});

test("a rejected create during the initial load retains its draft and reloads the existing promotions", async ({ page }) => {
  const state = await setupPromotions(page);
  const initialRequested = deferred();
  const releaseInitial = deferred();
  const releaseReplacement = deferred();
  const oldSnapshot = structuredClone(state.promotions);
  const message = "Mã khuyến mãi đã tồn tại trong khách sạn này.";
  state.onList = async (route, requestNumber) => {
    if (requestNumber === 1) {
      initialRequested.resolve();
      await releaseInitial.promise;
      await route.fulfill({ json: { promotions: oldSnapshot } });
      return;
    }
    if (requestNumber === 2) await releaseReplacement.promise;
    await route.fulfill({ json: { promotions: state.promotions } });
  };
  state.onCreate = (route) => route.fulfill({ status: 400, json: {
    detail: message, code: "promotion_code_exists", fields: { code: message },
  } });
  try {
    await page.goto("/extranet/promotions/");
    await initialRequested.promise;
    const form = await fillCreateDraft(page, firstPromotion.code);
    const draft = { ...firstPromotion, name: "Bản nháp đang nhập" };
    await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    await expect(form.getByRole("alert")).toContainText(message);
    await expectPrefilled(form, draft);
    await expect(form.getByLabel("Mã khuyến mãi", { exact: true })).toHaveAccessibleDescription(message);
    await expect.poll(() => state.listRequests, { message: "failed create must replace its invalidated initial GET" }).toBe(2);

    const oldResponse = page.waitForResponse((response) =>
      response.url().endsWith("/api/backend/vendor/promotions/") && response.request().method() === "GET");
    releaseInitial.resolve();
    await (await oldResponse).finished();
    // The obsolete request must not reveal a false empty list or end the
    // replacement load while its current snapshot is still in flight.
    await expect(page.getByRole("status").filter({ hasText: "Đang tải khuyến mãi…" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Chưa có khuyến mãi", exact: true })).toHaveCount(0);
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await expect(form.getByRole("alert")).toContainText(message);

    releaseReplacement.resolve();
    await expect(promotionRow(page)).toContainText(firstPromotion.name);
    await expect(promotionRow(page, secondPromotion.code)).toContainText(secondPromotion.name);
    await expect(page.getByRole("button", { name: "Tất cả (2)", exact: true })).toBeVisible();
    await expect(form.getByRole("button", { name: "Tạo khuyến mãi", exact: true })).toBeEnabled();
    await expectPrefilled(form, draft);
    await expect(form.getByRole("alert")).toContainText(message);
    expect(state.creates).toHaveLength(1);
    expect(state.listRequests).toBe(2);

    await form.getByRole("button", { name: "Hủy", exact: true }).click();
    await editButton(page).click();
    await expectPrefilled(form, firstPromotion);
    await form.getByRole("button", { name: "Hủy", exact: true }).click();
    await pauseButton(page).click();
    await expect(resumeButton(page)).toBeEnabled();
    await expect(promotionRow(page)).toContainText("Đang tạm dừng");
    expect(state.patches).toEqual([{ id: firstPromotion.id, body: { is_active: false } }]);
    expect(state.creates).toHaveLength(1);
    expect(state.deletes).toHaveLength(0);
  } finally {
    releaseInitial.resolve();
    releaseReplacement.resolve();
  }
});

test("pause and resume wait for the server and lock competing row actions without discarding a create draft", async ({ page }) => {
  const state = await openPromotions(page);
  const patchRequested = deferred();
  const releasePatch = deferred();
  const form = await fillCreateDraft(page);
  state.onPatch = async (route, patch) => {
    patchRequested.resolve();
    await releasePatch.promise;
    const promotion = { ...firstPromotion, ...patch.body };
    state.promotions = state.promotions.map((item) => item.id === promotion.id ? promotion : item);
    await route.fulfill({ json: { message: "Promotion updated.", id: promotion.id, promotion } });
  };
  try {
    await pauseButton(page).click();
    await patchRequested.promise;
    const row = promotionRow(page);
    await expect(row).toContainText("Đang diễn ra");
    await expect(resumeButton(page)).toHaveCount(0);
    for (const button of [editButton(page), pauseButton(page), editButton(page, secondPromotion.code), resumeButton(page, secondPromotion.code)]) {
      await expect(button).toBeDisabled();
    }
    await expect(form.getByRole("button", { name: "Tạo khuyến mãi", exact: true })).toBeDisabled();
    await form.locator("form").evaluate((element) => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toEqual([{ id: firstPromotion.id, body: { is_active: false } }]);
    releasePatch.resolve();
    await expect(resumeButton(page)).toBeEnabled();
    await expect(row).toContainText("Đang tạm dừng");
    await expect(page.getByRole("button", { name: "Tạm dừng (2)", exact: true })).toBeVisible();
    await expect(form.getByLabel("Mã khuyến mãi", { exact: true })).toHaveValue("DRAFT35");
    await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp đang nhập");
    state.onPatch = undefined;
    await resumeButton(page).click();
    await expect(pauseButton(page)).toBeEnabled();
    await expect(row).toContainText("Đang diễn ra");
    await expect(row.getByRole("cell").nth(4).getByText("7 lượt", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Đang diễn ra (1)", exact: true })).toBeVisible();
    await expect(form.getByRole("button", { name: "Tạo khuyến mãi", exact: true })).toBeEnabled();
    await page.waitForLoadState("networkidle");
    expect(state.patches).toEqual([
      { id: firstPromotion.id, body: { is_active: false } },
      { id: firstPromotion.id, body: { is_active: true } },
    ]);
    expect(state.creates).toHaveLength(0);
    expect(state.deletes).toHaveLength(0);
  } finally {
    releasePatch.resolve();
  }
});

test("failed pause and resume keep the last confirmed status and allow a retry", async ({ page }) => {
  const state = await openPromotions(page);
  let reject = true;
  const message = "Không thể thay đổi trạng thái chương trình này.";
  state.onPatch = async (route, patch) => {
    if (reject) {
      await route.fulfill({ status: 400, json: { detail: message } });
      return;
    }
    const current = state.promotions.find((item) => item.id === patch.id)!;
    const promotion = { ...current, ...patch.body };
    state.promotions = state.promotions.map((item) => item.id === patch.id ? promotion : item);
    await route.fulfill({ json: { message: "Promotion updated.", id: promotion.id, promotion } });
  };
  for (const promotion of [firstPromotion, secondPromotion]) {
    const action = promotion.is_active ? pauseButton(page, promotion.code) : resumeButton(page, promotion.code);
    const row = promotionRow(page, promotion.code);
    await action.click();
    await expect(page.getByText(message, { exact: true }).first()).toBeVisible();
    await expect(action).toBeEnabled();
    await expect(row).toContainText(promotion.is_active ? "Đang diễn ra" : "Đang tạm dừng");
  }
  expect(state.patches).toEqual([
    { id: firstPromotion.id, body: { is_active: false } },
    { id: secondPromotion.id, body: { is_active: true } },
  ]);
  reject = false;
  await pauseButton(page).click();
  await expect(resumeButton(page)).toBeEnabled();
  await expect(promotionRow(page)).toContainText("Đang tạm dừng");
  expect(state.patches).toHaveLength(3);
});

for (const operation of ["edit", "pause"] as const) {
  test(`a late initial GET cannot undo a confirmed ${operation} or remove a newly created promotion`, async ({ page }) => {
    const state = await setupPromotions(page);
    const initialRequested = deferred();
    const releaseInitial = deferred();
    const oldSnapshot = structuredClone(state.promotions);
    state.onList = async (route, requestNumber) => {
      if (requestNumber === 1) {
        initialRequested.resolve();
        await releaseInitial.promise;
        await route.fulfill({ json: { promotions: oldSnapshot } });
        return;
      }
      await route.fulfill({ json: { promotions: state.promotions } });
    };
    try {
      await page.goto("/extranet/promotions/");
      await initialRequested.promise;
      const form = await fillCreateDraft(page, "BACKGROUND5");
      await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
      await expect(promotionRow(page, "BACKGROUND5")).toBeVisible();
      if (operation === "edit") {
        await editButton(page).click();
        await form.getByLabel("Tên chương trình", { exact: true }).fill("Tên mới đã lưu");
        await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
        await expect(promotionRow(page)).toContainText("Tên mới đã lưu");
      } else {
        await pauseButton(page).click();
        await expect(resumeButton(page)).toBeEnabled();
      }
      const lateResponse = page.waitForResponse((response) =>
        response.url().endsWith("/api/backend/vendor/promotions/") && response.request().method() === "GET");
      releaseInitial.resolve();
      await (await lateResponse).finished();
      await page.waitForLoadState("networkidle");
      await expect(promotionRow(page, "BACKGROUND5")).toBeVisible();
      await expect(page.getByRole("button", { name: "Tất cả (3)", exact: true })).toBeVisible();
      await expect(promotionRow(page)).toContainText(operation === "edit" ? "Tên mới đã lưu" : "Đang tạm dừng");
      if (operation === "pause") await expect(resumeButton(page)).toBeEnabled();
      expect(state.patches).toHaveLength(1);
      expect(state.creates).toHaveLength(1);
      expect(state.deletes).toHaveLength(0);
    } finally {
      releaseInitial.resolve();
    }
  });
}

test("promotion edit fields and row actions remain usable from 320px through desktop", async ({ page }) => {
  await openPromotions(page);
  await editButton(page).click();
  const form = page.locator("#promotion-form");
  const tableRegion = page.getByRole("region", { name: "Danh sách khuyến mãi, có thể cuộn ngang", exact: true });
  const row = promotionRow(page);
  for (const width of [320, 375, 414, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await form.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: `page overflow at ${width}px` }).toBeLessThanOrEqual(width);
    for (const control of [form, form.getByLabel("Mã khuyến mãi", { exact: true }),
      form.getByLabel("Tên chương trình", { exact: true }), form.getByLabel("Loại giảm giá", { exact: true }),
      form.getByLabel("Mức giảm (%)", { exact: true }), form.getByLabel("Ngày bắt đầu", { exact: true }),
      form.getByLabel("Ngày kết thúc", { exact: true }), form.getByRole("button", { name: "Lưu thay đổi", exact: true }),
      form.getByRole("button", { name: "Hủy", exact: true })]) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x, `left clipping at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, `right clipping at ${width}px`).toBeLessThanOrEqual(width);
      expect(box!.height, `short control at ${width}px`).toBeGreaterThanOrEqual(44);
    }
    const actions = row.getByRole("button");
    await expect(actions).toHaveCount(3);
    for (const action of await actions.all()) {
      await action.scrollIntoViewIfNeeded();
      const box = await action.boundingBox();
      const regionBox = await tableRegion.boundingBox();
      expect(box).not.toBeNull();
      expect(regionBox).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    }
    const boxes = await actions.evaluateAll((buttons) => buttons.map((button) => {
      const { x, y, width: buttonWidth, height } = button.getBoundingClientRect();
      return { x, y, width: buttonWidth, height };
    }));
    for (let index = 1; index < boxes.length; index += 1) {
      const previous = boxes[index - 1];
      const current = boxes[index];
      expect(current.x >= previous.x + previous.width - 1 || current.y >= previous.y + previous.height - 1,
        `row actions overlap at ${width}px`).toBe(true);
    }
    if (width === 375 || width === 1440) {
      await tableRegion.evaluate((element) => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(async () => {
        window.scrollTo({ top: 0, left: 0, behavior: "instant" });
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      await expect.poll(() => page.evaluate(() => ({ top: window.scrollY, left: window.scrollX }))).toEqual({ top: 0, left: 0 });
      await expect.poll(() => tableRegion.evaluate((element) => element.scrollLeft)).toBe(0);
      await page.screenshot({ path: test.info().outputPath(`promotion-management-${width}.png`), fullPage: true });
    }
  }
});
