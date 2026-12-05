"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import toast from "react-hot-toast";
import {
  createVendorPromotion,
  deleteVendorPromotion,
  getVendorPromotions,
  updateVendorPromotion,
  type PromotionDiscountType,
  type PromotionGuestScope,
  type VendorPromotion,
  type VendorPromotionInput,
} from "@/lib/api/vendorApi";
import { BackendApiError } from "@/lib/api/backend";

type PromotionStatus = "active" | "upcoming" | "ended" | "paused" | "exhausted";
type StatusFilter = "all" | PromotionStatus;
type PromotionFormState = Omit<VendorPromotionInput,
  "discount_value" | "min_nights" | "min_subtotal" | "stay_start_date" | "stay_end_date" | "usage_limit" | "per_user_limit" | "guest_scope"> & {
  discount_value: string;
  min_nights: string;
  min_subtotal: string;
  stay_start_date: string;
  stay_end_date: string;
  usage_limit: string;
  per_user_limit: string;
  guest_scope: PromotionGuestScope;
};

const EMPTY_FORM: PromotionFormState = {
  code: "",
  name: "",
  discount_type: "percentage",
  discount_value: "20",
  min_nights: "1",
  min_subtotal: "0",
  stay_start_date: "",
  stay_end_date: "",
  usage_limit: "",
  per_user_limit: "",
  guest_scope: "all",
  start_date: "",
  end_date: "",
  is_active: true,
};

const STATUS_LABELS: Record<PromotionStatus, string> = {
  active: "Đang diễn ra",
  upcoming: "Sắp diễn ra",
  ended: "Đã kết thúc",
  paused: "Đang tạm dừng",
  exhausted: "Hết lượt",
};

const STATUS_STYLES: Record<PromotionStatus, string> = {
  active: "bg-success-subtle text-success",
  upcoming: "bg-primary-subtle text-primary",
  ended: "bg-secondary-subtle text-secondary",
  paused: "bg-warning-subtle text-warning-emphasis",
  exhausted: "bg-danger-subtle text-danger",
};

const GUEST_SCOPE_LABELS: Record<PromotionGuestScope, string> = {
  all: "Tất cả khách",
  new_guests: "Khách mới",
  returning_guests: "Khách quay lại",
};

function validGuestScope(value: unknown): value is PromotionGuestScope {
  return value === "all" || value === "new_guests" || value === "returning_guests";
}

function localDateKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function getPromotionStatus(promotion: VendorPromotion, today: string): PromotionStatus {
  if (!promotion.is_active) return "paused";
  if (promotion.start_date && promotion.start_date > today) return "upcoming";
  if (promotion.end_date && promotion.end_date < today) return "ended";
  if (remainingPromotionUses(promotion) === 0) return "exhausted";
  return "active";
}

function remainingPromotionUses(promotion: VendorPromotion): number | null {
  if (promotion.usage_limit == null) return null;
  return promotion.remaining_uses ?? Math.max(0, promotion.usage_limit - promotion.usage_count - (promotion.reserved_count ?? 0));
}

function formatDate(value: string | null): string {
  if (!value || !validDateInput(value)) return "—";
  return new Date(`${value}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" });
}

function formatDiscount(type: PromotionDiscountType, value: number): string {
  if (type === "percentage") return `${value}%`;
  return `${new Intl.NumberFormat("vi-VN").format(value)} ₫`;
}

function integerInput(value: string, minimum: number, maximum: number): number | undefined {
  if (!/^\d+$/.test(value.trim())) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum && number <= maximum
    ? number
    : undefined;
}

function validDateInput(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01" || value > "9999-12-31") return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export default function ExtranetPromotions() {
  const [promotions, setPromotions] = useState<VendorPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [form, setForm] = useState<PromotionFormState>(EMPTY_FORM);
  const loadSequence = useRef(0);
  const saveInFlight = useRef(false);
  const deleteInFlight = useRef(false);
  const toggleInFlight = useRef(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const [today, setToday] = useState(localDateKey);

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

  useEffect(() => {
    if (showForm) codeInput.current?.focus();
  }, [showForm, editingId]);

  useEffect(() => {
    const timer = setInterval(() => setToday(localDateKey()), 60_000);
    return () => clearInterval(timer);
  }, []);

  function closeForm() {
    setShowForm(false);
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setFieldErrors({});
  }

  function editPromotion(promotion: VendorPromotion) {
    if (saveInFlight.current || deleteInFlight.current || toggleInFlight.current) return;
    setEditingId(promotion.id);
    setForm({ code: promotion.code, name: promotion.name, discount_type: promotion.discount_type,
      discount_value: String(promotion.discount_value), min_nights: String(promotion.min_nights ?? 1),
      min_subtotal: String(promotion.min_subtotal ?? 0), start_date: promotion.start_date || "",
      stay_start_date: promotion.stay_start_date ?? "", stay_end_date: promotion.stay_end_date ?? "",
      usage_limit: promotion.usage_limit == null ? "" : String(promotion.usage_limit),
      per_user_limit: promotion.per_user_limit == null ? "" : String(promotion.per_user_limit),
      guest_scope: promotion.guest_scope ?? "all",
      end_date: promotion.end_date || "", is_active: promotion.is_active });
    setFormError(null);
    setFieldErrors({});
    setActionError(null);
    setShowForm(true);
  }

  function inputAccessibility(field: string, descriptionId?: string) {
    return { "aria-invalid": !!fieldErrors[field],
      "aria-describedby": [descriptionId, fieldErrors[field] ? `promotion-${field}-error` : undefined]
        .filter(Boolean).join(" ") || undefined };
  }

  function fieldError(field: string) {
    return fieldErrors[field] ? <p id={`promotion-${field}-error`} className="small text-danger mt-1 mb-0">{fieldErrors[field]}</p> : null;
  }
  const statuses = useMemo(
    () => promotions.map((promotion) => getPromotionStatus(promotion, today)),
    [promotions, today],
  );
  const statusCounts = useMemo(() => ({
    active: statuses.filter((status) => status === "active").length,
    upcoming: statuses.filter((status) => status === "upcoming").length,
    ended: statuses.filter((status) => status === "ended").length,
    paused: statuses.filter((status) => status === "paused").length,
    exhausted: statuses.filter((status) => status === "exhausted").length,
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

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveInFlight.current || toggleInFlight.current || (editingId !== null && deleteInFlight.current)) return;
    setFormError(null);
    setFieldErrors({});
    const discountValue = Number(form.discount_value);
    if (!Number.isInteger(discountValue) || discountValue < 1 ||
      (form.discount_type === "percentage" && discountValue > 100)) {
      setFormError(form.discount_type === "percentage"
        ? "Phần trăm giảm giá phải từ 1 đến 100."
        : "Nhập số tiền giảm hợp lệ.");
      return;
    }

    const minNights = integerInput(form.min_nights, 1, 30);
    const minSubtotal = integerInput(form.min_subtotal, 0, 1_000_000_000);
    const usageLimit = form.usage_limit === "" ? null : integerInput(form.usage_limit, 1, 1_000_000);
    const perUserLimit = form.per_user_limit === "" ? null : integerInput(form.per_user_limit, 1, 1_000_000);
    const conditionErrors: Record<string, string> = {};
    if (minNights === undefined) conditionErrors.min_nights = "Nhập số nguyên từ 1 đến 30 đêm.";
    if (minSubtotal === undefined) conditionErrors.min_subtotal = "Nhập số nguyên từ 0 đến 1.000.000.000 VND.";
    if (usageLimit === undefined) conditionErrors.usage_limit = "Nhập số nguyên từ 1 đến 1.000.000 lượt hoặc để trống để không giới hạn.";
    if (perUserLimit === undefined) conditionErrors.per_user_limit = "Nhập số nguyên từ 1 đến 1.000.000 lượt cho mỗi tài khoản hoặc để trống để không giới hạn.";
    if (!validGuestScope(form.guest_scope)) conditionErrors.guest_scope = "Chọn nhóm khách áp dụng hợp lệ.";
    if (form.stay_start_date && !validDateInput(form.stay_start_date)) {
      conditionErrors.stay_start_date = "Chọn ngày nhận phòng hợp lệ.";
    }
    if (form.stay_end_date && !validDateInput(form.stay_end_date)) {
      conditionErrors.stay_end_date = "Chọn ngày trả phòng hợp lệ.";
    }
    if (form.stay_start_date && form.stay_end_date &&
      !conditionErrors.stay_start_date && !conditionErrors.stay_end_date && form.stay_end_date <= form.stay_start_date) {
      conditionErrors.stay_end_date = "Ngày trả phòng muộn nhất phải sau ngày nhận phòng sớm nhất.";
    }
    if (minNights === undefined || minSubtotal === undefined || usageLimit === undefined || perUserLimit === undefined || Object.keys(conditionErrors).length > 0) {
      setFieldErrors(conditionErrors);
      setFormError("Vui lòng kiểm tra điều kiện áp dụng.");
      return;
    }

    const payload: VendorPromotionInput = {
      ...form,
      code: form.code.trim().toUpperCase(),
      name: form.name.trim(),
      discount_value: discountValue,
      min_nights: minNights,
      min_subtotal: minSubtotal,
      stay_start_date: form.stay_start_date || null,
      stay_end_date: form.stay_end_date || null,
      usage_limit: usageLimit,
      per_user_limit: perUserLimit,
    };

    saveInFlight.current = true;
    setSaving(true);
    setActionError(null);
    setActionMessage(null);
    ++loadSequence.current;
    try {
      if (editingId !== null) {
        const response = await updateVendorPromotion(editingId, payload);
        setPromotions((current) => current.map((item) => item.id === editingId ? response.promotion : item));
        setActionMessage("Đã cập nhật khuyến mãi.");
      } else {
        await createVendorPromotion(payload);
        toast.success("Đã tạo khuyến mãi.");
      }
      closeForm();
      await loadPromotions();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Không thể lưu khuyến mãi.");
      if (error instanceof BackendApiError) setFieldErrors(error.fields);
      await loadPromotions();
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  async function togglePromotion(promotion: VendorPromotion) {
    if (saveInFlight.current || deleteInFlight.current || toggleInFlight.current || editingId !== null) return;
    toggleInFlight.current = true;
    setTogglingId(promotion.id);
    setActionError(null);
    setActionMessage(null);
    ++loadSequence.current;
    try {
      const response = await updateVendorPromotion(promotion.id, { is_active: !promotion.is_active });
      setPromotions((current) => current.map((item) => item.id === promotion.id ? response.promotion : item));
      setActionMessage(response.promotion.is_active ? "Đã kích hoạt khuyến mãi." : "Đã tạm dừng khuyến mãi.");
      await loadPromotions();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không thể cập nhật trạng thái khuyến mãi.");
      await loadPromotions();
    } finally {
      toggleInFlight.current = false;
      setTogglingId(null);
    }
  }

  async function handleDelete(promotion: VendorPromotion) {
    if (deleteInFlight.current || saveInFlight.current || toggleInFlight.current || editingId !== null) return;
    if (!window.confirm(`Xóa chương trình “${promotion.name}” (${promotion.code})?`)) return;
    deleteInFlight.current = true;
    setDeletingId(promotion.id);
    try {
      await deleteVendorPromotion(promotion.id);
      setPromotions((current) => current.filter((item) => item.id !== promotion.id));
      toast.success("Đã xóa khuyến mãi.");
      await loadPromotions();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Không thể xóa khuyến mãi.");
    } finally {
      deleteInFlight.current = false;
      setDeletingId(null);
    }
  }

  const statusOptions: Array<{ value: StatusFilter; label: string }> = [
    { value: "all", label: `Tất cả (${promotions.length})` },
    { value: "active", label: `Đang diễn ra (${statusCounts.active})` },
    { value: "upcoming", label: `Sắp diễn ra (${statusCounts.upcoming})` },
    { value: "ended", label: `Đã kết thúc (${statusCounts.ended})` },
    { value: "paused", label: `Tạm dừng (${statusCounts.paused})` },
    { value: "exhausted", label: `Hết lượt (${statusCounts.exhausted})` },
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
              onClick={() => { if (showForm) closeForm(); else { setEditingId(null); setShowForm(true); } }}
              disabled={saving || togglingId !== null}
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
                <h5 className="card-title mb-1" id="promotion-form-title">{editingId !== null ? "Chỉnh sửa chương trình" : "Chương trình mới"}</h5>
                <p className="text-muted mb-4">Khách có thể nhập mã tại bước đặt phòng. Mã giảm trên tiền phòng trước thuế và phải còn hiệu lực trong ngày đặt (giờ Việt Nam). Hệ thống kiểm tra điều kiện khi khách áp mã. Thay đổi chỉ áp dụng cho lần nhập mã tiếp theo; báo giá đã giữ và đơn đã tạo vẫn giữ mức giá cũ.</p>
                {formError && <div className="alert alert-danger" role="alert">{formError}</div>}
                <form onSubmit={handleSave}>
                  <fieldset className="border-0 p-0 m-0 w-100" disabled={saving || togglingId !== null}>
                    <div className="row g-3">
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-code">Mã khuyến mãi</label>
                      <input
                        autoCapitalize="characters"
                        className="form-control form-control-lg"
                        id="promotion-code"
                        ref={codeInput}
                        {...inputAccessibility("code")}
                        maxLength={50}
                        onChange={(event) => setForm((current) => ({ ...current, code: event.target.value }))}
                        pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]*"
                        placeholder="VD: SUMMER20"
                        required
                        value={form.code}
                      />
                      {fieldError("code")}
                      <div className="form-text">Dùng chữ cái, số, dấu gạch ngang hoặc gạch dưới.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-name">Tên chương trình</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-name"
                        {...inputAccessibility("name")}
                        maxLength={255}
                        onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                        placeholder="VD: Ưu đãi mùa hè"
                        required
                        value={form.name}
                      />
                      {fieldError("name")}
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-discount-type">Loại giảm giá</label>
                      <select
                        className="form-select form-select-lg"
                        id="promotion-discount-type"
                        {...inputAccessibility("discount_type")}
                        onChange={(event) => setForm((current) => ({
                          ...current,
                          discount_type: event.target.value as PromotionDiscountType,
                        }))}
                        value={form.discount_type}
                      >
                        <option value="percentage">Theo phần trăm</option>
                        <option value="fixed">Theo số tiền</option>
                      </select>
                      {fieldError("discount_type")}
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-discount-value">
                        Mức giảm {form.discount_type === "percentage" ? "(%)" : "(₫)"}
                      </label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-discount-value"
                        {...inputAccessibility("discount_value")}
                        max={form.discount_type === "percentage" ? 100 : 1000000000}
                        min={1}
                        onChange={(event) => setForm((current) => ({ ...current, discount_value: event.target.value }))}
                        required
                        step={1}
                        type="number"
                        value={form.discount_value}
                      />
                      {fieldError("discount_value")}
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-min-nights">Số đêm tối thiểu</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-min-nights"
                        {...inputAccessibility("min_nights", "promotion-min-nights-help")}
                        max={30}
                        min={1}
                        onChange={(event) => setForm((current) => ({ ...current, min_nights: event.target.value }))}
                        required
                        step={1}
                        type="number"
                        value={form.min_nights}
                      />
                      {fieldError("min_nights")}
                      <div className="form-text" id="promotion-min-nights-help">Mặc định 1 đêm. Tính theo thời gian lưu trú, không nhân với số phòng.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-min-subtotal">Tiền phòng tối thiểu (VND)</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-min-subtotal"
                        {...inputAccessibility("min_subtotal", "promotion-min-subtotal-help")}
                        max={1_000_000_000}
                        min={0}
                        onChange={(event) => setForm((current) => ({ ...current, min_subtotal: event.target.value }))}
                        required
                        step={1}
                        type="number"
                        value={form.min_subtotal}
                      />
                      {fieldError("min_subtotal")}
                      <div className="form-text" id="promotion-min-subtotal-help">Mặc định 0: không yêu cầu mức tiền tối thiểu. Tính tổng tiền phòng của cả đơn trước giảm giá và thuế.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-start-date">Ngày bắt đầu</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-start-date"
                        {...inputAccessibility("start_date", "promotion-start-date-help")}
                        onChange={(event) => setForm((current) => ({ ...current, start_date: event.target.value }))}
                        required
                        type="date"
                        value={form.start_date}
                      />
                      {fieldError("start_date")}
                      <div className="form-text" id="promotion-start-date-help">Ngày khách bắt đầu được nhập mã, theo giờ Việt Nam.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-end-date">Ngày kết thúc</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-end-date"
                        {...inputAccessibility("end_date", "promotion-end-date-help")}
                        min={form.start_date || undefined}
                        onChange={(event) => setForm((current) => ({ ...current, end_date: event.target.value }))}
                        required
                        type="date"
                        value={form.end_date}
                      />
                      {fieldError("end_date")}
                      <div className="form-text" id="promotion-end-date-help">Ngày cuối khách được nhập mã, độc lập với ngày lưu trú.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-stay-start-date">Nhận phòng từ ngày</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-stay-start-date"
                        {...inputAccessibility("stay_start_date", "promotion-stay-start-date-help")}
                        min="0001-01-01"
                        max="9999-12-31"
                        onChange={(event) => setForm((current) => ({ ...current, stay_start_date: event.target.value }))}
                        type="date"
                        value={form.stay_start_date}
                      />
                      {fieldError("stay_start_date")}
                      <div className="form-text" id="promotion-stay-start-date-help">Để trống nếu không giới hạn ngày nhận phòng. Khách nhận phòng đúng ngày này vẫn được áp mã.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-stay-end-date">Trả phòng chậm nhất</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-stay-end-date"
                        {...inputAccessibility("stay_end_date", "promotion-stay-end-date-help")}
                        min="0001-01-01"
                        max="9999-12-31"
                        onChange={(event) => setForm((current) => ({ ...current, stay_end_date: event.target.value }))}
                        type="date"
                        value={form.stay_end_date}
                      />
                      {fieldError("stay_end_date")}
                      <div className="form-text" id="promotion-stay-end-date-help">Để trống nếu không giới hạn ngày trả phòng. Khách phải trả phòng vào hoặc trước ngày này.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-usage-limit">Giới hạn lượt dùng</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-usage-limit"
                        {...inputAccessibility("usage_limit", "promotion-usage-limit-help promotion-usage-reservation-help")}
                        min={1}
                        max={1_000_000}
                        onChange={(event) => setForm((current) => ({ ...current, usage_limit: event.target.value }))}
                        step={1}
                        type="number"
                        value={form.usage_limit}
                      />
                      {fieldError("usage_limit")}
                      <div className="form-text" id="promotion-usage-limit-help">Để trống để không giới hạn. Nếu có, nhập số nguyên từ 1 đến 1.000.000 lượt.</div>
                    </div>
                    <div className="col-12 col-md-6">
                      <label className="form-label" htmlFor="promotion-per-user-limit">Giới hạn mỗi tài khoản</label>
                      <input
                        className="form-control form-control-lg"
                        id="promotion-per-user-limit"
                        {...inputAccessibility("per_user_limit", "promotion-per-user-limit-help promotion-usage-reservation-help")}
                        min={1}
                        max={1_000_000}
                        onChange={(event) => setForm((current) => ({ ...current, per_user_limit: event.target.value }))}
                        step={1}
                        type="number"
                        value={form.per_user_limit}
                      />
                      {fieldError("per_user_limit")}
                      <div className="form-text" id="promotion-per-user-limit-help">Để trống để không giới hạn. Nếu có, nhập số nguyên từ 1 đến 1.000.000 lượt cho mỗi tài khoản đặt phòng.</div>
                    </div>
                    <div className="col-12">
                      <label className="form-label" htmlFor="promotion-guest-scope">Nhóm khách áp dụng</label>
                      <select
                        className="form-select form-select-lg"
                        id="promotion-guest-scope"
                        {...inputAccessibility("guest_scope", "promotion-guest-scope-help")}
                        onChange={(event) => setForm((current) => ({ ...current, guest_scope: event.target.value as PromotionGuestScope }))}
                        value={form.guest_scope}
                      >
                        <option value="all">Tất cả khách</option>
                        <option value="new_guests">Khách mới</option>
                        <option value="returning_guests">Khách quay lại</option>
                      </select>
                      {fieldError("guest_scope")}
                      <div className="form-text" id="promotion-guest-scope-help">
                        <p className="mb-1">Khách mới là tài khoản chưa có đơn hoàn tất tại khách sạn này.</p>
                        <p className="mb-0">Khách quay lại là tài khoản đã có đơn hoàn tất tại khách sạn này; các đơn đang chờ hoặc đã hủy không tính.</p>
                      </div>
                    </div>
                    <div className="col-12">
                      <div className="form-check form-switch">
                        <input
                          checked={form.is_active}
                          className="form-check-input"
                          id="promotion-active"
                          {...inputAccessibility("is_active")}
                          onChange={(event) => setForm((current) => ({ ...current, is_active: event.target.checked }))}
                          type="checkbox"
                        />
                        <label className="form-check-label" htmlFor="promotion-active">Kích hoạt chương trình</label>
                      </div>
                      {fieldError("is_active")}
                    </div>
                    <div className="col-12">
                      <p className="form-text mt-0 mb-0" id="promotion-usage-reservation-help">Khi khách áp mã, hệ thống giữ một lượt đến khi lượt giữ phòng hết hạn, được trả lại hoặc khách bỏ/đổi mã. Mỗi đơn đặt thành công dùng một lượt của tài khoản và của chương trình; hủy đơn hoặc đổi email không trả lại lượt. Giảm một trong hai giới hạn chỉ ảnh hưởng lần áp mã mới, các lượt giữ đã chấp nhận vẫn được dùng để đặt phòng.</p>
                    </div>
                    <div className="col-12 d-flex flex-column flex-sm-row justify-content-end gap-2">
                      <button
                        className="btn btn-light btn-lg"
                        onClick={closeForm}
                        type="button"
                      >
                        Hủy
                      </button>
                      <button className="btn btn-primary btn-lg" disabled={saving || togglingId !== null} type="submit">
                        {saving ? "Đang lưu…" : editingId !== null ? "Lưu thay đổi" : "Tạo khuyến mãi"}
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

      {actionError && <div className="alert alert-danger" role="alert">{actionError}</div>}
      {actionMessage && <p role="status" className="text-success">{actionMessage}</p>}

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
                    <p className="text-muted mb-0">{promotions.length} chương trình khuyến mãi. Lượt dùng tính khi khách gửi đơn thành công, kể cả đơn hủy sau đó. Thời hạn theo giờ Việt Nam.</p>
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
                    <button className="btn btn-primary" onClick={() => setShowForm(true)} disabled={saving || togglingId !== null} type="button">Tạo khuyến mãi</button>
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
                            <td className="text-wrap">
                              <div className="fw-semibold">{formatDiscount(promotion.discount_type, promotion.discount_value)}</div>
                              <div className="small text-muted mt-1">Nhóm khách: {GUEST_SCOPE_LABELS[promotion.guest_scope ?? "all"]}</div>
                              <div className="small text-muted">Từ {promotion.min_nights ?? 1} đêm</div>
                              <div className="small text-muted">
                                {(promotion.min_subtotal ?? 0) > 0
                                  ? `Tiền phòng từ ${formatDiscount("fixed", promotion.min_subtotal ?? 0)} trước giảm giá và thuế`
                                  : "Không yêu cầu tiền phòng tối thiểu"}
                              </div>
                              {promotion.stay_start_date ? (
                                <div className="small text-muted">Nhận phòng từ {formatDate(promotion.stay_start_date)}</div>
                              ) : null}
                              {promotion.stay_end_date ? (
                                <div className="small text-muted">Trả phòng chậm nhất {formatDate(promotion.stay_end_date)}</div>
                              ) : null}
                              {!promotion.stay_start_date && !promotion.stay_end_date ? (
                                <div className="small text-muted">Không giới hạn ngày lưu trú</div>
                              ) : null}
                            </td>
                            <td className="text-nowrap">{formatDate(promotion.start_date)} – {formatDate(promotion.end_date)}</td>
                            <td className="text-wrap">
                              <div>{promotion.usage_count.toLocaleString("vi-VN")} lượt</div>
                              {promotion.usage_limit == null ? (
                                <div className="small text-muted mt-1">Không giới hạn lượt dùng</div>
                              ) : (
                                <>
                                  <div className="small text-muted mt-1">Giới hạn {promotion.usage_limit.toLocaleString("vi-VN")} lượt</div>
                                  <div className="small text-muted">Đang giữ {(promotion.reserved_count ?? 0).toLocaleString("vi-VN")} lượt</div>
                                  <div className="small text-muted">Còn {remainingPromotionUses(promotion)?.toLocaleString("vi-VN")} lượt</div>
                                </>
                              )}
                              <div className="small text-muted mt-1">
                                {promotion.per_user_limit == null
                                  ? "Không giới hạn mỗi tài khoản"
                                  : `Mỗi tài khoản: ${promotion.per_user_limit.toLocaleString("vi-VN")} lượt`}
                              </div>
                            </td>
                            <td><span className={`badge ${STATUS_STYLES[status]}`}>{STATUS_LABELS[status]}</span></td>
                            <td className="text-end">
                              <div className="d-flex flex-wrap justify-content-end gap-2">
                              <button aria-label={`Sửa khuyến mãi ${promotion.code}`} className="btn btn-outline-primary"
                                disabled={saving || deletingId !== null || togglingId !== null || editingId !== null}
                                onClick={() => editPromotion(promotion)} type="button" style={{ minHeight: "2.75rem" }}>Sửa</button>
                              <button aria-label={`${promotion.is_active ? "Tạm dừng" : "Kích hoạt"} khuyến mãi ${promotion.code}`}
                                className="btn btn-outline-secondary" aria-busy={togglingId === promotion.id}
                                disabled={saving || deletingId !== null || togglingId !== null || editingId !== null}
                                onClick={() => void togglePromotion(promotion)} type="button" style={{ minHeight: "2.75rem" }}>
                                {togglingId === promotion.id ? "Đang cập nhật…" : promotion.is_active ? "Tạm dừng" : "Kích hoạt"}
                              </button>
                              <button
                                aria-label={`Xóa khuyến mãi ${promotion.code}`}
                                className="btn btn-outline-danger"
                                style={{ minHeight: "2.75rem" }}
                                disabled={deletingId !== null || saving || togglingId !== null || editingId !== null}
                                onClick={() => void handleDelete(promotion)}
                                type="button"
                              >
                                {deletingId === promotion.id ? "Đang xóa…" : <><i className="ri-delete-bin-line me-1" aria-hidden="true" />Xóa</>}
                              </button>
                              </div>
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
