"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import toast from "react-hot-toast";
import {
  createVendorPromotion,
  deleteVendorPromotion,
  getVendorPromotions,
  type PromotionDiscountType,
  type VendorPromotion,
  type VendorPromotionInput,
} from "@/lib/api/vendorApi";

type PromotionStatus = "active" | "upcoming" | "ended" | "paused";
type StatusFilter = "all" | PromotionStatus;
type PromotionFormState = Omit<VendorPromotionInput, "discount_value"> & {
  discount_value: string;
};

const EMPTY_FORM: PromotionFormState = {
  code: "",
  name: "",
  discount_type: "percentage",
  discount_value: "20",
  start_date: "",
  end_date: "",
  is_active: true,
};

const STATUS_LABELS: Record<PromotionStatus, string> = {
  active: "Đang diễn ra",
  upcoming: "Sắp diễn ra",
  ended: "Đã kết thúc",
  paused: "Đang tạm dừng",
};

const STATUS_STYLES: Record<PromotionStatus, string> = {
  active: "bg-success-subtle text-success",
  upcoming: "bg-primary-subtle text-primary",
  ended: "bg-secondary-subtle text-secondary",
  paused: "bg-warning-subtle text-warning-emphasis",
};

function localDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getPromotionStatus(promotion: VendorPromotion, today: string): PromotionStatus {
  if (!promotion.is_active) return "paused";
  if (promotion.start_date && promotion.start_date > today) return "upcoming";
  if (promotion.end_date && promotion.end_date < today) return "ended";
  return "active";
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("vi-VN");
}

function formatDiscount(type: PromotionDiscountType, value: number): string {
  if (type === "percentage") return `${value}%`;
  return `${new Intl.NumberFormat("vi-VN").format(value)} ₫`;
}

export default function ExtranetPromotions() {
  const [promotions, setPromotions] = useState<VendorPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [form, setForm] = useState<PromotionFormState>(EMPTY_FORM);
  const loadSequence = useRef(0);

  const loadPromotions = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await getVendorPromotions();
      if (sequence !== loadSequence.current) return;
      setPromotions(response.promotions ?? []);
    } catch (error) {
      if (sequence !== loadSequence.current) return;
      const message = error instanceof Error ? error.message : "Không thể tải danh sách khuyến mãi.";
      setLoadError(message);
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPromotions();
    return () => {
      loadSequence.current += 1;
    };
  }, [loadPromotions]);

  const today = localDateKey();
  const statuses = useMemo(
    () => promotions.map((promotion) => getPromotionStatus(promotion, today)),
    [promotions, today],
  );
  const statusCounts = useMemo(() => ({
    active: statuses.filter((status) => status === "active").length,
    upcoming: statuses.filter((status) => status === "upcoming").length,
    ended: statuses.filter((status) => status === "ended").length,
    paused: statuses.filter((status) => status === "paused").length,
  }), [statuses]);
  const filteredPromotions = useMemo(() => {
    const normalizedQuery = query.trim().normalize("NFC").toLocaleLowerCase("vi-VN");
    return promotions.filter((promotion) => {
      const matchesQuery = !normalizedQuery ||
        promotion.code.normalize("NFC").toLocaleLowerCase("vi-VN").includes(normalizedQuery) ||
        promotion.name.normalize("NFC").toLocaleLowerCase("vi-VN").includes(normalizedQuery);
      const matchesStatus = statusFilter === "all" ||
        getPromotionStatus(promotion, today) === statusFilter;
      return matchesQuery && matchesStatus;
    });
  }, [promotions, query, statusFilter, today]);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const discountValue = Number(form.discount_value);
    if (!Number.isInteger(discountValue) || discountValue < 1 ||
      (form.discount_type === "percentage" && discountValue > 100)) {
      toast.error(form.discount_type === "percentage"
        ? "Phần trăm giảm giá phải từ 1 đến 100."
        : "Nhập số tiền giảm hợp lệ.");
      return;
    }

    const payload: VendorPromotionInput = {
      ...form,
      code: form.code.trim().toUpperCase(),
      name: form.name.trim(),
      discount_value: discountValue,
    };

    setSaving(true);
    try {
      await createVendorPromotion(payload);
      toast.success("Đã tạo khuyến mãi.");
      setForm(EMPTY_FORM);
      setShowForm(false);
      await loadPromotions();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Không thể tạo khuyến mãi.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(promotion: VendorPromotion) {
    if (deletingId !== null) return;
    if (!window.confirm(`Xóa chương trình “${promotion.name}” (${promotion.code})?`)) return;
    setDeletingId(promotion.id);
    try {
      await deleteVendorPromotion(promotion.id);
      setPromotions((current) => current.filter((item) => item.id !== promotion.id));
      toast.success("Đã xóa khuyến mãi.");
      await loadPromotions();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Không thể xóa khuyến mãi.");
    } finally {
      setDeletingId(null);
    }
  }

  const statusOptions: Array<{ value: StatusFilter; label: string }> = [
    { value: "all", label: `Tất cả (${promotions.length})` },
    { value: "active", label: `Đang diễn ra (${statusCounts.active})` },
    { value: "upcoming", label: `Sắp diễn ra (${statusCounts.upcoming})` },
    { value: "ended", label: `Đã kết thúc (${statusCounts.ended})` },
    { value: "paused", label: `Tạm dừng (${statusCounts.paused})` },
  ];

  return (
    <>
      <div className="row mt-4">
        <div className="col-12">
          <div className="page-title-box d-flex flex-column flex-sm-row justify-content-between align-items-start align-items-sm-center gap-2">
            <div>
              <h4 className="page-title mb-1">Quản lý khuyến mãi</h4>
              <p className="text-muted mb-0">Tạo và theo dõi mã ưu đãi cho khách sạn của bạn.</p>
            </div>
            <button
              className="btn btn-primary d-inline-flex align-items-center justify-content-center"
              onClick={() => setShowForm((open) => !open)}
              disabled={saving}
              type="button"
              aria-expanded={showForm}
              aria-controls="promotion-form"
            >
              <i className={`ri-${showForm ? "close" : "add"}-line me-1`} aria-hidden="true" />
              {showForm ? "Đóng biểu mẫu" : "Tạo khuyến mãi"}
            </button>
          </div>
        </div>
      </div>

      {showForm ? (
        <div className="row">
          <div className="col-12">
            <section className="card" id="promotion-form" aria-labelledby="promotion-form-title">
              <div className="card-body">
                <h5 className="card-title mb-1" id="promotion-form-title">Chương trình mới</h5>
                <p className="text-muted mb-4">Khách có thể nhập mã tại bước đặt phòng. Mã giảm trên tiền phòng trước thuế và phải còn hiệu lực trong ngày đặt.</p>
                <form onSubmit={handleCreate}>
                  <fieldset className="border-0 p-0 m-0 w-100" disabled={saving}>
                    <div className="row g-3">
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-code">Mã khuyến mãi</label>
                      <input
                        autoCapitalize="characters"
                        className="form-control form-control-lg"
                        id="promotion-code"
                        maxLength={50}
                        onChange={(event) => setForm((current) => ({ ...current, code: event.target.value }))}
                        pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]*"
                        placeholder="VD: SUMMER20"
                        required
                        value={form.code}
                      />
                      <div className="form-text">Dùng chữ cái, số, dấu gạch ngang hoặc gạch dưới.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-name">Tên chương trình</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-name"
                        maxLength={255}
                        onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                        placeholder="VD: Ưu đãi mùa hè"
                        required
                        value={form.name}
                      />
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-discount-type">Loại giảm giá</label>
                      <select
                        className="form-select form-select-lg"
                        id="promotion-discount-type"
                        onChange={(event) => setForm((current) => ({
                          ...current,
                          discount_type: event.target.value as PromotionDiscountType,
                        }))}
                        value={form.discount_type}
                      >
                        <option value="percentage">Theo phần trăm</option>
                        <option value="fixed">Theo số tiền</option>
                      </select>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-discount-value">
                        Mức giảm {form.discount_type === "percentage" ? "(%)" : "(₫)"}
                      </label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-discount-value"
                        max={form.discount_type === "percentage" ? 100 : 1000000000}
                        min={1}
                        onChange={(event) => setForm((current) => ({ ...current, discount_value: event.target.value }))}
                        required
                        step={1}
                        type="number"
                        value={form.discount_value}
                      />
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-start-date">Ngày bắt đầu</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-start-date"
                        onChange={(event) => setForm((current) => ({ ...current, start_date: event.target.value }))}
                        required
                        type="date"
                        value={form.start_date}
                      />
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-end-date">Ngày kết thúc</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-end-date"
                        min={form.start_date || undefined}
                        onChange={(event) => setForm((current) => ({ ...current, end_date: event.target.value }))}
                        required
                        type="date"
                        value={form.end_date}
                      />
                    </div>
                    <div className="col-12">
                      <div className="form-check form-switch">
                        <input
                          checked={form.is_active}
                          className="form-check-input"
                          id="promotion-active"
                          onChange={(event) => setForm((current) => ({ ...current, is_active: event.target.checked }))}
                          type="checkbox"
                        />
                        <label className="form-check-label" htmlFor="promotion-active">Kích hoạt chương trình</label>
                      </div>
                    </div>
                    <div className="col-12 d-flex flex-column flex-sm-row justify-content-end gap-2">
                      <button
                        className="btn btn-light btn-lg"
                        onClick={() => { setShowForm(false); setForm(EMPTY_FORM); }}
                        type="button"
                      >
                        Hủy
                      </button>
                      <button className="btn btn-primary btn-lg" disabled={saving} type="submit">
                        {saving ? "Đang lưu…" : "Tạo khuyến mãi"}
                      </button>
                    </div>
                    </div>
                  </fieldset>
                </form>
              </div>
            </section>
          </div>
        </div>
      ) : null}

      <div className="row g-3 mb-3">
        {([
          ["Đang diễn ra", statusCounts.active, "ri-coupon-3-line", "text-success"],
          ["Sắp diễn ra", statusCounts.upcoming, "ri-calendar-event-line", "text-primary"],
          ["Đã kết thúc", statusCounts.ended, "ri-check-double-line", "text-secondary"],
        ] as const).map(([label, count, icon, color]) => (
          <div className="col-12 col-md-4" key={label}>
            <div className="card mb-0 h-100">
              <div className="card-body d-flex align-items-center gap-3">
                <i className={`${icon} fs-2 ${color}`} aria-hidden="true" />
                <div>
                  <div className="text-muted">{label}</div>
                  <strong className="fs-4">{count}</strong>
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="row">
        <div className="col-12">
          <section className="card" aria-labelledby="promotion-list-title">
            <div className="card-body">
              <div className="d-flex flex-column gap-3 mb-4">
                <div className="d-flex flex-column flex-lg-row align-items-stretch align-items-lg-center justify-content-between gap-3">
                  <div>
                    <h5 className="card-title mb-1" id="promotion-list-title">Danh sách chương trình</h5>
                    <p className="text-muted mb-0">{promotions.length} chương trình khuyến mãi. Lượt dùng tính khi khách gửi đơn thành công, kể cả đơn hủy sau đó.</p>
                  </div>
                  <div className="input-group w-100" style={{ maxWidth: "24rem" }}>
                    <label className="visually-hidden" htmlFor="promotion-search">Tìm mã hoặc tên chương trình</label>
                    <input
                      className="form-control"
                      id="promotion-search"
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Tìm mã hoặc tên chương trình…"
                      type="search"
                      value={query}
                    />
                    <span className="input-group-text" aria-hidden="true"><i className="ri-search-line" /></span>
                  </div>
                </div>
                <div className="d-flex flex-wrap gap-2" role="group" aria-label="Lọc theo trạng thái khuyến mãi">
                  {statusOptions.map((option) => (
                    <button
                      aria-pressed={statusFilter === option.value}
                      className={`btn btn-sm ${statusFilter === option.value ? "btn-primary" : "btn-light"}`}
                      key={option.value}
                      onClick={() => setStatusFilter(option.value)}
                      type="button"
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>

              {loadError ? (
                <div className="alert alert-danger d-flex flex-column flex-sm-row justify-content-between align-items-start align-items-sm-center gap-2" role="alert">
                  <span>{loadError}</span>
                  <button className="btn btn-outline-danger" onClick={() => void loadPromotions()} type="button">Thử tải lại</button>
                </div>
              ) : loading ? (
                <div className="text-center py-5" role="status">
                  <div className="spinner-border text-primary" aria-hidden="true" />
                  <p className="text-muted mt-3 mb-0">Đang tải khuyến mãi…</p>
                </div>
              ) : filteredPromotions.length === 0 ? (
                <div className="text-center py-5">
                  <i className="ri-coupon-3-line fs-1 text-muted" aria-hidden="true" />
                  <h6 className="mt-2">{promotions.length === 0 ? "Chưa có khuyến mãi" : "Không tìm thấy chương trình phù hợp"}</h6>
                  <p className="text-muted mb-3">
                    {promotions.length === 0
                      ? "Tạo mã đầu tiên để bắt đầu quản lý ưu đãi cho khách sạn."
                      : "Thử đổi từ khóa hoặc trạng thái lọc."}
                  </p>
                  {promotions.length === 0 ? (
                    <button className="btn btn-primary" onClick={() => setShowForm(true)} type="button">Tạo khuyến mãi</button>
                  ) : null}
                </div>
              ) : (
                <div className="table-responsive" tabIndex={0} role="region" aria-label="Danh sách khuyến mãi, có thể cuộn ngang">
                  <table className="table table-hover align-middle mb-0" style={{ minWidth: "54rem" }}>
                    <thead className="table-light">
                      <tr>
                        <th scope="col">Mã khuyến mãi</th>
                        <th scope="col">Chương trình</th>
                        <th scope="col">Mức giảm</th>
                        <th scope="col">Thời hạn</th>
                        <th scope="col">Đã sử dụng</th>
                        <th scope="col">Trạng thái</th>
                        <th scope="col"><span className="visually-hidden">Hành động</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredPromotions.map((promotion) => {
                        const status = getPromotionStatus(promotion, today);
                        return (
                          <tr key={promotion.id}>
                            <td><span className="badge bg-primary-subtle text-primary font-monospace">{promotion.code}</span></td>
                            <td className="text-wrap">{promotion.name}</td>
                            <td className="fw-semibold">{formatDiscount(promotion.discount_type, promotion.discount_value)}</td>
                            <td className="text-nowrap">{formatDate(promotion.start_date)} – {formatDate(promotion.end_date)}</td>
                            <td>{promotion.usage_count.toLocaleString("vi-VN")} lượt</td>
                            <td><span className={`badge ${STATUS_STYLES[status]}`}>{STATUS_LABELS[status]}</span></td>
                            <td className="text-end">
                              <button
                                aria-label={`Xóa khuyến mãi ${promotion.code}`}
                                className="btn btn-sm btn-outline-danger"
                                disabled={deletingId !== null}
                                onClick={() => void handleDelete(promotion)}
                                type="button"
                              >
                                {deletingId === promotion.id ? "Đang xóa…" : <><i className="ri-delete-bin-line me-1" aria-hidden="true" />Xóa</>}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
