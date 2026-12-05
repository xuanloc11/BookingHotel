import { expect, test, type Page, type Route } from "@playwright/test";
import type { VendorPromotion, VendorPromotionInput } from "../src/lib/api/vendorApi";

type PromotionPatch = Partial<VendorPromotionInput>;
type Harness = {
  promotions: VendorPromotion[];
  creates: VendorPromotionInput[];
  patches: PromotionPatch[];
  unexpected: string[];
  onPatch?: (route: Route, patch: PromotionPatch) => Promise<void>;
};

const limitLabel = "Giới hạn mỗi tài khoản";
const globalLimitLabel = "Giới hạn lượt dùng";
const promotion: VendorPromotion = {
  id: 84, code: "ACCOUNT10", name: "Ưu đãi dành cho từng tài khoản",
  discount_type: "percentage", discount_value: 20,
  start_date: "2020-01-01", end_date: "2099-12-31", is_active: true,
  min_nights: 2, min_subtotal: 1_500_000,
  stay_start_date: null, stay_end_date: null,
  usage_limit: 10, per_user_limit: 2, usage_count: 7, reserved_count: 2, remaining_uses: 1,
};
const legacy: VendorPromotion = {
  id: 85, code: "LEGACYACCOUNT", name: "Ưu đãi cũ chưa giới hạn mỗi tài khoản",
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
  // Intercept every backend request: these tests must never write to a real database.
  await page.route("**/api/backend/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/backend", "");
    const method = request.method();
    if (method === "GET" && path === "/users/me/") {
      await route.fulfill({ json: { id: 7, role: "vendor", full_name: "Đối tác kiểm thử", email: "vendor@example.test" } });
      return;
    }
    if (method === "GET" && path === "/csrf/") {
      await route.fulfill({ json: { csrf_token: "promotion-per-user-limit-csrf" } });
      return;
    }
    if (method === "GET" && path === "/vendor/promotions/") {
      await route.fulfill({ json: { promotions: state.promotions } });
      return;
    }
    if (["POST", "PATCH"].includes(method)) expect(request.headers()["x-csrftoken"]).toBe("promotion-per-user-limit-csrf");
    if (method === "POST" && path === "/vendor/promotions/") {
      const body = request.postDataJSON() as VendorPromotionInput;
      state.creates.push(body);
      const created: VendorPromotion = { ...body, id: 400 + state.creates.length, usage_count: 0, reserved_count: 0 };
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

async function createDraft(page: Page, code = "ACCOUNTNEW") {
  await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  const form = page.locator("#promotion-form");
  await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(code);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Ưu đãi mỗi tài khoản");
  await form.getByLabel("Ngày bắt đầu", { exact: true }).fill("2020-01-01");
  await form.getByLabel("Ngày kết thúc", { exact: true }).fill("2099-12-31");
  return form;
}

function expectNoCounterWrites(payload: PromotionPatch) {
  for (const field of ["usage_count", "reserved_count", "remaining_uses"]) expect(payload).not.toHaveProperty(field);
}

test.afterEach(async ({ page }) => {
  expect(harnesses.get(page)?.unexpected ?? []).toEqual([]);
});

test("legacy promotions and new drafts have no account limit and submit null", async ({ page }) => {
  const state = await open(page);
  await expect(usageCell(page, legacy.code)).toContainText("Không giới hạn mỗi tài khoản");
  const oldForm = await edit(page, legacy.code);
  await expect(oldForm.getByLabel(limitLabel, { exact: true })).toHaveValue("");
  await oldForm.getByRole("button", { name: "Hủy", exact: true }).click();
  const form = await createDraft(page);
  const input = form.getByLabel(limitLabel, { exact: true });
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("id", "promotion-per-user-limit");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "ACCOUNTNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toMatchObject({ per_user_limit: null, usage_limit: null });
  expectNoCounterWrites(state.creates[0]);
  await expect(usageCell(page, "ACCOUNTNEW")).toContainText("Không giới hạn mỗi tài khoản");
  await expect((await edit(page, "ACCOUNTNEW")).getByLabel(limitLabel, { exact: true })).toHaveValue("");
});

test("account limit boundaries can be saved and cleared independently of the global limit and counters", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  await form.getByLabel(limitLabel, { exact: true }).fill("1");
  await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
  await expect(row(page, "ACCOUNTNEW")).toBeVisible();
  expect(state.creates[0]).toMatchObject({ per_user_limit: 1, usage_limit: null });
  await expect(usageCell(page, "ACCOUNTNEW")).toContainText("Mỗi tài khoản: 1 lượt");

  await edit(page);
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("2");
  await form.getByLabel(limitLabel, { exact: true }).fill("1000000");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  // An account limit may exceed the independent limit of the whole program.
  expect(state.patches[0]).toMatchObject({ per_user_limit: 1_000_000, usage_limit: 10, min_nights: 2, min_subtotal: 1_500_000 });
  expectNoCounterWrites(state.patches[0]);
  await expect(usageCell(page)).toContainText("Mỗi tài khoản: 1.000.000 lượt");

  await edit(page);
  await expect(form.getByLabel(limitLabel, { exact: true })).toHaveValue("1000000");
  await form.getByLabel(limitLabel, { exact: true }).fill("");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form).toBeHidden();
  expect(state.patches[1]).toMatchObject({ per_user_limit: null, usage_limit: 10 });
  expectNoCounterWrites(state.patches[1]);
  const cell = usageCell(page);
  for (const text of ["7 lượt", "Giới hạn 10 lượt", "Đang giữ 2 lượt", "Còn 1 lượt", "Không giới hạn mỗi tài khoản"]) {
    await expect(cell.getByText(text, { exact: true })).toBeVisible();
  }
  await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("");
  expect(state.patches).toHaveLength(2);
});

test("invalid account limits remain client errors even if native numeric validation is bypassed", async ({ page }) => {
  const state = await open(page);
  const form = await createDraft(page);
  const input = form.getByLabel(limitLabel, { exact: true });
  for (const value of ["0", "-1", "1000001", "1.5", "1e2", " ", "not-a-number"]) {
    await test.step(value === " " ? "whitespace" : value, async () => {
      // React can restore type=number after a render, so override it for each fill.
      await input.evaluate(element => { (element as HTMLInputElement).type = "text"; });
      await input.fill(value);
      await form.locator("form").evaluate(element => {
        const form = element as HTMLFormElement;
        form.noValidate = true;
        form.requestSubmit();
      });
      await expect(form.getByRole("alert")).toBeVisible();
      await expect(input).toHaveAttribute("aria-invalid", "true");
      expect(state.creates).toHaveLength(0);
      expect(state.patches).toHaveLength(0);
    });
  }
  await input.evaluate(element => { (element as HTMLInputElement).type = "text"; });
  await input.fill("1000000");
  await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
  await expect(row(page, "ACCOUNTNEW")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.creates[0]).toHaveProperty("per_user_limit", 1_000_000);
});

test("an account field rejection keeps the draft, accessible error and confirmed usage", async ({ page }) => {
  const state = await open(page);
  const message = "Giới hạn mỗi tài khoản phải là số nguyên từ 1 đến 1.000.000.";
  state.onPatch = route => route.fulfill({ status: 400, json: {
    detail: "Không thể lưu giới hạn mỗi tài khoản.", fields: { per_user_limit: message },
  } });
  const form = await edit(page);
  await form.getByLabel("Tên chương trình", { exact: true }).fill("Bản nháp giới hạn theo tài khoản");
  const input = form.getByLabel(limitLabel, { exact: true });
  await input.fill("1");
  await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Không thể lưu giới hạn mỗi tài khoản.");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(input).toHaveAccessibleDescription(new RegExp(message.slice(0, -1)));
  await expect(input).toHaveValue("1");
  await expect(form.getByLabel("Tên chương trình", { exact: true })).toHaveValue("Bản nháp giới hạn theo tài khoản");
  await expect(form.getByLabel(globalLimitLabel, { exact: true })).toHaveValue("10");
  await expect(usageCell(page)).toContainText("Mỗi tài khoản: 2 lượt");
  await expect(usageCell(page).getByText("7 lượt", { exact: true })).toBeVisible();
  expect(state.patches).toHaveLength(1);
  expect(state.patches[0]).toHaveProperty("per_user_limit", 1);
  await expect(form.getByRole("button", { name: "Lưu thay đổi", exact: true })).toBeEnabled();
  await form.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("2");
});

test("a pending account limit edit locks both limits, ignores duplicate submission and adopts server counters", async ({ page }) => {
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
  await form.getByLabel(limitLabel, { exact: true }).fill("3");
  try {
    await form.getByRole("button", { name: "Lưu thay đổi", exact: true }).click();
    await requested.promise;
    for (const label of [limitLabel, globalLimitLabel]) await expect(form.getByLabel(label, { exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await form.locator("form").evaluate(element => (element as HTMLFormElement).requestSubmit());
    expect(state.patches).toHaveLength(1);
    expectNoCounterWrites(state.patches[0]);
    await expect(usageCell(page)).toContainText("Mỗi tài khoản: 2 lượt");
    await expect(usageCell(page).getByText("7 lượt", { exact: true })).toBeVisible();
    release.resolve();
    await expect(form).toBeHidden();
    await expect(usageCell(page)).toContainText("Mỗi tài khoản: 3 lượt");
    await expect(usageCell(page).getByText("8 lượt", { exact: true })).toBeVisible();
    await expect(usageCell(page)).toContainText("Đang giữ 1 lượt");
    await expect((await edit(page)).getByLabel(limitLabel, { exact: true })).toHaveValue("3");
    expect(state.patches).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("per-account caps do not exhaust a program and global date and pause status precedence remains intact", async ({ page }) => {
  const accountOnly: VendorPromotion = {
    ...promotion, id: 86, code: "ACCOUNTONLY", usage_limit: null, per_user_limit: 1,
    usage_count: 100, reserved_count: 20, remaining_uses: null,
  };
  const exhausted: VendorPromotion = {
    ...promotion, id: 87, code: "GLOBALFULL", usage_count: 8, reserved_count: 2, remaining_uses: 0,
  };
  await open(page, [
    accountOnly, exhausted,
    { ...exhausted, id: 88, code: "ACCOUNTSTOP", is_active: false },
    { ...exhausted, id: 89, code: "ACCOUNTFUTURE", start_date: "2099-12-01" },
    { ...exhausted, id: 90, code: "ACCOUNTENDED", end_date: "2020-01-02" },
  ]);
  await expect(usageCell(page, accountOnly.code)).toContainText("Mỗi tài khoản: 1 lượt");
  await expect(usageCell(page, accountOnly.code)).toContainText("Không giới hạn lượt dùng");
  await expect(row(page, accountOnly.code).getByRole("cell").nth(5)).toHaveText("Đang diễn ra");
  await expect(row(page, exhausted.code).getByRole("cell").nth(5)).toHaveText("Hết lượt");
  await expect(row(page, "ACCOUNTSTOP").getByRole("cell").nth(5)).toHaveText("Đang tạm dừng");
  await expect(row(page, "ACCOUNTFUTURE").getByRole("cell").nth(5)).toHaveText("Sắp diễn ra");
  await expect(row(page, "ACCOUNTENDED").getByRole("cell").nth(5)).toHaveText("Đã kết thúc");
  await page.getByRole("button", { name: "Đang diễn ra (3)", exact: true }).click();
  await expect(row(page, accountOnly.code)).toBeVisible();
  await expect(row(page, exhausted.code)).toHaveCount(0);
  await page.getByRole("button", { name: "Hết lượt (1)", exact: true }).click();
  await expect(row(page, exhausted.code)).toBeVisible();
  await expect(row(page, accountOnly.code)).toHaveCount(0);
});

test("the account limit and its summary fit phones, tablets and desktop without page overflow", async ({ page }) => {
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
    await expect(cell.getByText("Mỗi tài khoản: 2 lượt", { exact: true })).toBeVisible();
    const regionBox = await region.boundingBox();
    const cellBox = await cell.boundingBox();
    expect(regionBox).not.toBeNull();
    expect(cellBox).not.toBeNull();
    expect(cellBox!.x).toBeGreaterThanOrEqual(regionBox!.x - 1);
    expect(cellBox!.x + cellBox!.width).toBeLessThanOrEqual(regionBox!.x + regionBox!.width + 1);
    if (width === 375 || width === 1440) {
      await region.evaluate(element => element.scrollTo({ left: 0, behavior: "instant" }));
      await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await page.screenshot({ path: test.info().outputPath(`promotion-per-user-limits-${width}.png`), fullPage: true });
    }
  }
});
