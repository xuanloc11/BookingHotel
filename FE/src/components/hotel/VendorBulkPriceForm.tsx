"use client";

import { useState, type FormEvent } from "react";
import { BackendApiError } from "@/lib/api/backend";
import {
  addInventoryDays, inventoryDate, inventoryRangeDays, matchingInventoryDates,
  vietnamInventoryToday, type VendorBulkPriceInput,
} from "@/lib/vendorInventory";

const WEEKDAYS = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ nhật"];

type BulkPriceDraft = { start_date: string; end_date: string; nightly_rate: string; weekdays: number[] };
type Props = {
  room: { id: number; name: string; price: number };
  calendarStart: string;
  initialRate?: number;
  disabled: boolean;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (input: VendorBulkPriceInput) => Promise<boolean>;
};

function initialDraft(calendarStart: string, initialRate?: number): BulkPriceDraft {
  const today = vietnamInventoryToday();
  const lastDate = addInventoryDays(today, 365);
  const firstDate = inventoryDate(calendarStart)
    ? calendarStart < today ? today : calendarStart > lastDate ? lastDate : calendarStart
    : today;
  const endDate = addInventoryDays(firstDate, 13);
  return {
    start_date: firstDate,
    end_date: endDate > lastDate ? lastDate : endDate,
    nightly_rate: initialRate ? String(initialRate) : "",
    weekdays: WEEKDAYS.map((_, index) => index),
  };
}

export default function VendorBulkPriceForm({ room, calendarStart, initialRate, disabled, pending, onCancel, onSubmit }: Props) {
  const [draft, setDraft] = useState(() => initialDraft(calendarStart, initialRate));
  const [mode, setMode] = useState("fixed");
  const [percent, setPercent] = useState("");
  const relative = mode !== "fixed";
  const limit = mode === "decrease" ? 99 : 100;
  const adjustment = mode === "reset" ? 0 : Number(percent) * (mode === "decrease" ? -1 : 1);
  const validPercent = mode === "reset" || (/^[0-9]+$/.test(percent) && Number(percent) >= 1 && Number(percent) <= limit);
  const rate = relative ? Math.floor((room.price * (100 + adjustment) + 50) / 100) : Number(draft.nightly_rate);
  const validRate = Number.isSafeInteger(rate) && rate >= 1 && rate <= 1_000_000_000;
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const today = vietnamInventoryToday();
  const lastDate = addInventoryDays(today, 365);
  const matchedDates = matchingInventoryDates(draft.start_date, draft.end_date, draft.weekdays);

  const accessibility = (field: string, description?: string) => ({
    "aria-invalid": !!fieldErrors[field],
    "aria-describedby": [description, fieldErrors[field] ? `bulk-price-${field}-error` : undefined].filter(Boolean).join(" ") || undefined,
  });
  const fieldError = (field: string) => fieldErrors[field]
    ? <p id={`bulk-price-${field}-error`} className="small text-danger mt-1 mb-0">{fieldErrors[field]}</p> : null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setFormError(null);
    const errors: Record<string, string> = {};
    if (!inventoryDate(draft.start_date)) errors.start_date = "Chọn ngày bắt đầu hợp lệ.";
    else if (draft.start_date < today || draft.start_date > lastDate) errors.start_date = "Ngày bắt đầu phải từ hôm nay đến 365 ngày tới, theo giờ Việt Nam.";
    if (!inventoryDate(draft.end_date)) errors.end_date = "Chọn ngày kết thúc hợp lệ.";
    else if (draft.end_date < today || draft.end_date > lastDate) errors.end_date = "Ngày kết thúc phải từ hôm nay đến 365 ngày tới, theo giờ Việt Nam.";
    if (!errors.start_date && !errors.end_date) {
      if (draft.end_date < draft.start_date) errors.end_date = "Ngày kết thúc phải bằng hoặc sau ngày bắt đầu.";
      else if (inventoryRangeDays(draft.start_date, draft.end_date) > 90) errors.end_date = "Mỗi lần chỉ áp dụng tối đa 90 ngày, tính cả ngày đầu và ngày cuối.";
    }
    if (relative) {
      if (!validPercent) errors.adjustment_percent = `Nhập số nguyên từ 1 đến ${limit}%.`;
      else if (!validRate) errors.adjustment_percent = "Giá sau điều chỉnh phải từ 1 đến 1.000.000.000 VND.";
    } else if (!/^[0-9]+$/.test(draft.nightly_rate) || !validRate) {
      errors.nightly_rate = "Nhập giá nguyên từ 1 đến 1.000.000.000 VND.";
    }
    if (draft.weekdays.length === 0 || new Set(draft.weekdays).size !== draft.weekdays.length ||
      draft.weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
      errors.weekdays = "Chọn ít nhất một thứ trong tuần.";
    } else if (!errors.start_date && !errors.end_date && matchedDates.length === 0) {
      errors.weekdays = "Không có ngày nào trong khoảng đã chọn khớp với các thứ này.";
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setFormError("Vui lòng kiểm tra thông tin đặt giá.");
      return;
    }
    try {
      const input = {
        room_type_id: room.id, start_date: draft.start_date, end_date: draft.end_date,
        weekdays: [...draft.weekdays].sort((a, b) => a - b), nightly_rate: rate,
      };
      await onSubmit(relative ? { ...input, adjustment_percent: adjustment, expected_base_price: room.price } : input);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Không thể đặt giá hàng loạt.");
      if (error instanceof BackendApiError) setFieldErrors(error.fields);
    }
  }

  return <form id="inventory-bulk-prices" className="border rounded bg-light p-3 mb-3" aria-labelledby="bulk-price-title" onSubmit={submit} noValidate>
    <h5 id="bulk-price-title" className="fw-bold mb-2">Đặt giá theo khoảng ngày</h5>
    <p className="mb-2" style={{ overflowWrap: "anywhere" }} {...accessibility("room_type_id")}>Loại phòng áp dụng: <strong>{room.name}</strong></p>
    {fieldError("room_type_id")}
    <p id="bulk-price-help" className="small text-muted mb-3">Chỉ thay đổi giá mỗi đêm. Số phòng, lượng khóa bán và báo giá đã phát hành được giữ nguyên.</p>
    {formError && <p className="alert alert-danger" role="alert">{formError}</p>}
    <fieldset className="border-0 p-0 m-0" disabled={disabled} aria-busy={pending}>
      <legend className="visually-hidden">Thông tin đặt giá hàng loạt</legend>
      <div className="row g-3">
        <div className="col-12 col-md-6">
          <label className="form-label" htmlFor="bulk-price-start">Áp dụng từ ngày</label>
          <input id="bulk-price-start" className="form-control py-2" style={{ minHeight: "2.75rem" }} type="date"
            min={today} max={lastDate} value={draft.start_date} required {...accessibility("start_date", "bulk-price-range-help")}
            onChange={event => setDraft(current => ({ ...current, start_date: event.target.value }))} />
          {fieldError("start_date")}
        </div>
        <div className="col-12 col-md-6">
          <label className="form-label" htmlFor="bulk-price-end">Đến hết ngày</label>
          <input id="bulk-price-end" className="form-control py-2" style={{ minHeight: "2.75rem" }} type="date"
            min={draft.start_date >= today ? draft.start_date : today} max={lastDate} value={draft.end_date} required {...accessibility("end_date", "bulk-price-range-help")}
            onChange={event => setDraft(current => ({ ...current, end_date: event.target.value }))} />
          {fieldError("end_date")}
        </div>
        <div className="col-12"><p id="bulk-price-range-help" className="form-text mt-0 mb-0">Tối đa 90 ngày mỗi lần, tính cả ngày đầu và ngày cuối; trong 365 ngày tới theo giờ Việt Nam.</p></div>
        <div className="col-12 col-md-6">
          <label className="form-label" htmlFor="bulk-price-mode">Cách đặt giá</label>
          <select id="bulk-price-mode" className="form-select" style={{ minHeight: "2.75rem" }} value={mode}
            onChange={event => { setMode(event.target.value); setFieldErrors({}); setFormError(null); }}>
            <option value="fixed">Nhập giá cố định</option>
            <option value="increase">Tăng theo giá gốc</option>
            <option value="decrease">Giảm theo giá gốc</option>
            <option value="reset">Đặt lại bằng giá gốc</option>
          </select>
        </div>
        <div className="col-12 col-md-6">
          {relative ? <>
            {mode !== "reset" && <>
              <label className="form-label" htmlFor="bulk-price-percent">Mức điều chỉnh (%)</label>
              <input id="bulk-price-percent" className="form-control py-2" type="number" inputMode="numeric"
                style={{ minHeight: "2.75rem" }} min={1} max={limit} step={1} required value={percent}
                {...accessibility("adjustment_percent", "bulk-preview")} onChange={event => setPercent(event.target.value)} />
            </>}
            <div id="bulk-preview" className="form-text" aria-live="polite">
              Giá gốc {room.price.toLocaleString("vi-VN")} VND/đêm.
              {validPercent && validRate && <strong className="d-block text-dark">Giá mới {rate.toLocaleString("vi-VN")} VND/đêm</strong>}
              {mode !== "reset" && <span>Nhập từ 1 đến {limit}%. Giá mới được làm tròn đến đồng và thay thế giá từng ngày.</span>}
            </div>
            {fieldError("adjustment_percent")}
            {fieldError("expected_base_price")}
          </> : <>
          <label className="form-label" htmlFor="bulk-price-rate">Giá mỗi đêm (VND)</label>
          <input id="bulk-price-rate" className="form-control py-2" style={{ minHeight: "2.75rem" }} type="number" inputMode="numeric"
            min={1} max={1_000_000_000} step={1} value={draft.nightly_rate} required {...accessibility("nightly_rate", "bulk-price-help")}
            onChange={event => setDraft(current => ({ ...current, nightly_rate: event.target.value }))} />
          </>}
          {fieldError("nightly_rate")}
        </div>
        <div className="col-12">
          <fieldset {...accessibility("weekdays", "bulk-price-weekdays-help")}>
            <legend className="form-label fs-6 mb-2">Các thứ áp dụng</legend>
            <div className="row g-2">
              {WEEKDAYS.map((label, weekday) => <div className="col-12 col-sm-6 col-lg-4" key={weekday}>
                <label className="d-flex align-items-center gap-2 border rounded px-3 py-2 bg-white h-100" style={{ minHeight: "2.75rem" }}>
                  <input type="checkbox" className="form-check-input mt-0 flex-shrink-0" checked={draft.weekdays.includes(weekday)}
                    {...accessibility("weekdays", "bulk-price-weekdays-help")}
                    onChange={event => setDraft(current => ({ ...current, weekdays: event.target.checked
                      ? [...current.weekdays, weekday] : current.weekdays.filter(day => day !== weekday) }))} />
                  <span>{label}</span>
                </label>
              </div>)}
            </div>
            <p id="bulk-price-weekdays-help" className="form-text mb-0">Chỉ những ngày khớp với các thứ được chọn mới đổi giá.</p>
            {fieldError("weekdays")}
          </fieldset>
        </div>
        <div className="col-12">
          <p className="small mb-0" role="status" aria-live="polite" style={{ overflowWrap: "anywhere" }}>Sẽ cập nhật {matchedDates.length} ngày cho {room.name}.</p>
        </div>
        <div className="col-12 d-flex flex-column flex-sm-row gap-2">
          <button className="btn btn-primary py-2" style={{ minHeight: "2.75rem" }} type="submit">{pending ? "Đang áp dụng…" : "Áp dụng giá"}</button>
          <button className="btn btn-outline-secondary py-2" style={{ minHeight: "2.75rem" }} type="button" onClick={onCancel}>Hủy đặt giá hàng loạt</button>
        </div>
      </div>
    </fieldset>
  </form>;
}
