import { expect, test } from "@playwright/test";
import type { VendorPromotion } from "../src/lib/api/vendorApi";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("creating a promotion keeps the refreshed list when the initial load finishes late", async ({ page }) => {
  const initialRequested = deferred();
  const releaseInitial = deferred();
  const createRequested = deferred();
  const releaseCreate = deferred();
  let created = false;
  let submitted: unknown;
  const promotion: VendorPromotion = {
    id: 17,
    code: "SUMMER20",
    name: "Ưu đãi mùa hè",
    discount_type: "percentage",
    discount_value: 20,
    start_date: "2030-06-01",
    end_date: "2030-06-30",
    usage_count: 0,
    is_active: true,
  };

  await page.route("**/api/backend/users/me/", (route) => route.fulfill({ json: {
    id: 7,
    email: "vendor@example.test",
    full_name: "Đối tác kiểm thử",
    role: "vendor",
  } }));
  await page.route("**/api/backend/csrf/", (route) => route.fulfill({ json: { csrf_token: "test-csrf-token" } }));
  await page.route("**/api/backend/vendor/promotions/", async (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      expect(route.request().headers()["x-csrftoken"]).toBe("test-csrf-token");
      createRequested.resolve();
      await releaseCreate.promise;
      created = true;
      await route.fulfill({ json: { message: "Promotion created.", id: promotion.id } });
      return;
    }

    if (!created) {
      // Hold the old snapshot until the post-create refresh is already visible.
      initialRequested.resolve();
      await releaseInitial.promise;
      await route.fulfill({ json: { promotions: [] } });
      return;
    }
    await route.fulfill({ json: { promotions: [promotion] } });
  });

  try {
    await page.goto("/extranet/promotions/");
    await initialRequested.promise;
    await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    const form = page.locator("#promotion-form");
    await form.getByLabel("Mã khuyến mãi", { exact: true }).fill("summer20");
    await form.getByLabel("Tên chương trình", { exact: true }).fill(promotion.name);
    await form.getByLabel("Ngày bắt đầu", { exact: true }).fill(promotion.start_date!);
    await form.getByLabel("Ngày kết thúc", { exact: true }).fill(promotion.end_date!);
    await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    await createRequested.promise;

    for (const label of ["Mã khuyến mãi", "Tên chương trình", "Loại giảm giá", "Mức giảm (%)",
      "Ngày bắt đầu", "Ngày kết thúc", "Kích hoạt chương trình"]) {
      await expect(form.getByLabel(label, { exact: true })).toBeDisabled();
    }
    await expect(form.getByRole("button", { name: "Hủy", exact: true })).toBeDisabled();
    await expect(form.getByRole("button", { name: "Đang lưu…", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Đóng biểu mẫu", exact: true })).toBeDisabled();
    expect(submitted).toEqual({
      code: promotion.code,
      name: promotion.name,
      discount_type: promotion.discount_type,
      discount_value: promotion.discount_value,
      start_date: promotion.start_date,
      end_date: promotion.end_date,
      is_active: promotion.is_active,
      min_nights: 1,
      min_subtotal: 0,
      stay_start_date: null,
      stay_end_date: null,
      usage_limit: null,
      per_user_limit: null,
      guest_scope: "all",
    });

    releaseCreate.resolve();
    const savedRow = page.getByRole("row").filter({ hasText: promotion.code });
    await expect(savedRow).toContainText(promotion.name);
    await expect(form).toBeHidden();

    const oldResponse = page.waitForResponse((response) =>
      response.url().endsWith("/api/backend/vendor/promotions/") && response.request().method() === "GET");
    releaseInitial.resolve();
    await (await oldResponse).finished();
    await page.waitForLoadState("networkidle");

    await expect(savedRow).toContainText(promotion.name);
    await expect(page.getByRole("button", { name: "Tất cả (1)", exact: true })).toBeVisible();
  } finally {
    releaseCreate.resolve();
    releaseInitial.resolve();
  }
});

test("a pending delete refreshes after an overlapping create and ignores its obsolete snapshot", async ({ page }) => {
  const deleteRequested = deferred();
  const releaseDelete = deferred();
  const createRefreshRequested = deferred();
  const releaseCreateRefresh = deferred();
  let created = false;
  let deleted = false;
  const existing: VendorPromotion = {
    id: 11,
    code: "OLD10",
    name: "Ưu đãi cũ",
    discount_type: "percentage",
    discount_value: 10,
    start_date: "2030-06-01",
    end_date: "2030-06-30",
    usage_count: 0,
    is_active: true,
  };
  const promotion: VendorPromotion = {
    ...existing,
    id: 12,
    code: "NEW20",
    name: "Ưu đãi mới",
    discount_value: 20,
  };

  await page.route("**/api/backend/users/me/", (route) => route.fulfill({ json: {
    id: 7,
    email: "vendor@example.test",
    full_name: "Đối tác kiểm thử",
    role: "vendor",
  } }));
  await page.route("**/api/backend/csrf/", (route) => route.fulfill({ json: { csrf_token: "test-csrf-token" } }));
  await page.route("**/api/backend/vendor/promotions/", async (route) => {
    if (route.request().method() === "POST") {
      created = true;
      await route.fulfill({ json: { message: "Promotion created.", id: promotion.id } });
      return;
    }
    if (!created) {
      await route.fulfill({ json: { promotions: [existing] } });
      return;
    }
    if (!deleted) {
      // This snapshot was requested by create before the overlapping delete finished.
      createRefreshRequested.resolve();
      await releaseCreateRefresh.promise;
      await route.fulfill({ json: { promotions: [existing, promotion] } });
      return;
    }
    await route.fulfill({ json: { promotions: [promotion] } });
  });
  await page.route(`**/api/backend/vendor/promotions/${existing.id}/`, async (route) => {
    expect(route.request().method()).toBe("DELETE");
    deleteRequested.resolve();
    await releaseDelete.promise;
    deleted = true;
    await route.fulfill({ json: { message: "Promotion deleted." } });
  });

  try {
    await page.goto("/extranet/promotions/");
    const oldRow = page.getByRole("row").filter({ hasText: existing.code });
    await expect(oldRow).toContainText(existing.name);
    page.once("dialog", (dialog) => dialog.accept());
    await oldRow.getByRole("button", { name: `Xóa khuyến mãi ${existing.code}`, exact: true }).click();
    await deleteRequested.promise;

    await page.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    const form = page.locator("#promotion-form");
    await form.getByLabel("Mã khuyến mãi", { exact: true }).fill(promotion.code);
    await form.getByLabel("Tên chương trình", { exact: true }).fill(promotion.name);
    await form.getByLabel("Ngày bắt đầu", { exact: true }).fill(promotion.start_date!);
    await form.getByLabel("Ngày kết thúc", { exact: true }).fill(promotion.end_date!);
    await form.getByRole("button", { name: "Tạo khuyến mãi", exact: true }).click();
    await createRefreshRequested.promise;

    releaseDelete.resolve();
    const newRow = page.getByRole("row").filter({ hasText: promotion.code });
    await expect(newRow).toContainText(promotion.name);
    await expect(oldRow).toHaveCount(0);

    const obsoleteResponse = page.waitForResponse((response) =>
      response.url().endsWith("/api/backend/vendor/promotions/") && response.request().method() === "GET");
    releaseCreateRefresh.resolve();
    await (await obsoleteResponse).finished();
    await page.waitForLoadState("networkidle");

    await expect(newRow).toContainText(promotion.name);
    await expect(oldRow).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Tất cả (1)", exact: true })).toBeVisible();
  } finally {
    releaseDelete.resolve();
    releaseCreateRefresh.resolve();
  }
});
