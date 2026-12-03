"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { applyHoldPromotion, createBooking, createQuote, fetchRoomHold, holdRoom } from "@/lib/api/bookingApi";
import { BackendApiError } from "@/lib/api/backend";
import { useLanguage } from "@/lib/i18n/LanguageContext";
import { useCurrency } from "@/lib/currency/CurrencyContext";
import type { CheckoutSelection, CreateBookingRequest, RoomHoldResponse } from "@/types/booking";
import type { HotelDetails } from "@/types/hotel";
import type { UserProfile } from "@/types/user";
import styles from "./CheckoutForm.module.css";

const formSchema = z.object({
  first_name: z.string().trim().min(1, "Vui lòng nhập tên.").max(80),
  last_name: z.string().trim().min(1, "Vui lòng nhập họ.").max(80),
  email: z.string().trim().email("Email không hợp lệ.").max(254),
  phone: z.string().trim().max(30).refine(value => value.replace(/\D/g, "").length >= 7, "Cần ít nhất 7 chữ số."),
  country: z.string().trim().min(1, "Vui lòng nhập quốc gia.").max(80),
  special_requests: z.string().max(500),
  accepted: z.boolean().refine(Boolean, "Vui lòng xác nhận thông tin và chính sách đặt phòng."),
});
type FormData = z.infer<typeof formSchema>;
type SavedCheckout = { quote_id?: string; hold_id?: string; pending?: CreateBookingRequest };

function readSaved(key: string): SavedCheckout {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch { return {}; }
}
function save(key: string, value: SavedCheckout) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* Checkout still works without storage. */ }
}

export default function CheckoutForm({ hotel, selection, user }: { hotel: HotelDetails; selection: CheckoutSelection; user: UserProfile }) {
  const router = useRouter();
  const { t } = useLanguage();
  const { currency, formatMoney } = useCurrency();
  const [hold, setHold] = useState<RoomHoldResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [timeLeft, setTimeLeft] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [promotionCode, setPromotionCode] = useState("");
  const [promotionError, setPromotionError] = useState<string | null>(null);
  const [promotionMessage, setPromotionMessage] = useState<string | null>(null);
  const [promotionBusy, setPromotionBusy] = useState(false);
  const [promotionNeedsSync, setPromotionNeedsSync] = useState(false);
  const operation = useRef(false);
  const bootstrap = useRef<Promise<RoomHoldResponse | null> | null>(null);
  const pending = useRef<CreateBookingRequest | null>(null);
  const storageKey = `booking.checkout.${user.id}.${JSON.stringify(selection)}`;
  const { register, handleSubmit, setValue, setError: setFieldError, formState: { errors } } = useForm<FormData>({
    resolver: zodResolver(formSchema), mode: "onBlur",
    defaultValues: { email: user.email, phone: user.phone || "", country: "Việt Nam", special_requests: "", accepted: false },
  });

  useEffect(() => {
    let active = true;
    setPreparing(true);
    setError(null);
    if (!bootstrap.current) {
      bootstrap.current = (async () => {
        const saved = readSaved(storageKey);
        if (saved.pending) {
          pending.current = saved.pending;
          setUncertain(true);
          try {
            const result = await createBooking(saved.pending);
            pending.current = null;
            setUncertain(false);
            save(storageKey, {});
            router.replace(`/booking-success?bookingId=${encodeURIComponent(result.booking_id)}`);
            return null;
          } catch (requestError) {
            if (requestError instanceof BackendApiError && requestError.status < 500) {
              pending.current = null;
              setUncertain(false);
              save(storageKey, { quote_id: saved.pending.quote_id, hold_id: saved.pending.hold_id });
              if (["hold_expired", "quote_expired", "quote_changed", "rooms_unavailable"].includes(requestError.code || "")) {
                const restored = await fetchRoomHold(saved.pending.hold_id);
                save(storageKey, { quote_id: restored.quote_id, hold_id: restored.hold_id });
                setPromotionMessage("Đã đồng bộ báo giá hiện tại. Vui lòng kiểm tra tổng tiền và xác nhận lại thông tin đặt phòng.");
                return restored;
              }
            }
            throw requestError;
          }
        }
        if (saved.hold_id) {
          try {
            const restored = await fetchRoomHold(saved.hold_id);
            save(storageKey, { quote_id: restored.quote_id, hold_id: restored.hold_id });
            return restored;
          } catch (error) {
            if (!(error instanceof BackendApiError) || (error.status !== 404 && !["quote_expired", "hold_expired"].includes(error.code || ""))) throw error;
            save(storageKey, {});
          }
        }
        if (saved.quote_id) {
          try {
            const restored = await holdRoom({ quote_id: saved.quote_id });
            save(storageKey, { quote_id: restored.quote_id, hold_id: restored.hold_id });
            return restored;
          }
          catch (error) {
            if (!(error instanceof BackendApiError) || !["quote_expired", "quote_not_found"].includes(error.code || "")) throw error;
          }
        }
        const quote = await createQuote(selection);
        save(storageKey, { quote_id: quote.quote_id });
        const result = await holdRoom({ quote_id: quote.quote_id });
        save(storageKey, { quote_id: result.quote_id, hold_id: result.hold_id });
        return result;
      })();
    }
    bootstrap.current.then(result => {
      if (active) {
        setHold(result);
        setPromotionCode(result?.price.promotion?.code || "");
      }
    }).catch(requestError => {
      if (!active) return;
      if (pending.current && requestError instanceof BackendApiError && requestError.status < 500) {
        pending.current = null;
        setUncertain(false);
        save(storageKey, {});
      } else if (!pending.current && requestError instanceof BackendApiError && ["quote_expired", "hold_expired", "rooms_unavailable"].includes(requestError.code || "")) save(storageKey, {});
      setError(requestError instanceof Error ? requestError.message : "Không thể giữ phòng. Vui lòng thử lại.");
    }).finally(() => { if (active) setPreparing(false); });
    return () => { active = false; };
  }, [attempt, router, selection, storageKey]);

  useEffect(() => {
    if (!hold) { setTimeLeft(0); return; }
    const tick = () => setTimeLeft(Math.max(0, Math.ceil((Date.parse(hold.expires_at) - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [hold]);

  const retry = () => {
    if (operation.current || pending.current || uncertain) return;
    bootstrap.current = null;
    pending.current = null;
    setUncertain(false);
    setHold(null);
    setPromotionNeedsSync(false);
    setPromotionError(null);
    setPromotionMessage(null);
    setValue("accepted", false);
    setAttempt(value => value + 1);
  };

  const acceptUpdatedHold = (result: RoomHoldResponse) => {
    save(storageKey, { quote_id: result.quote_id, hold_id: result.hold_id });
    bootstrap.current = Promise.resolve(result);
    setHold(result);
    setPromotionCode(result.price.promotion?.code || "");
    setPromotionNeedsSync(false);
    setValue("accepted", false);
  };

  const syncPromotionHold = async (holdId: string) => {
    try {
      const current = await fetchRoomHold(holdId);
      acceptUpdatedHold(current);
      setPromotionError(null);
      setPromotionMessage("Đã đồng bộ báo giá hiện tại. Vui lòng kiểm tra tổng tiền và xác nhận lại thông tin đặt phòng.");
    } catch (requestError) {
      if (requestError instanceof BackendApiError && (requestError.status === 404 || ["hold_expired", "quote_expired"].includes(requestError.code || ""))) {
        save(storageKey, {});
        setHold(null);
        setPromotionNeedsSync(false);
        setError(requestError.message);
      } else {
        setPromotionNeedsSync(true);
      }
      setPromotionError("Chưa đồng bộ được báo giá. Vui lòng đồng bộ lại trước khi đặt phòng.");
    }
  };

  const updatePromotion = async (code: string) => {
    if (operation.current || !hold || timeLeft <= 0 || uncertain || promotionNeedsSync || preparing) return;
    operation.current = true;
    setPromotionBusy(true);
    setPromotionError(null);
    setPromotionMessage(null);
    try {
      const result = await applyHoldPromotion(hold.hold_id, { quote_id: hold.quote_id, promotion_code: code.trim() });
      acceptUpdatedHold(result);
      setPromotionMessage(result.price.promotion
        ? `Đã áp dụng mã ${result.price.promotion.code}. Vui lòng kiểm tra tổng tiền và xác nhận lại thông tin đặt phòng.`
        : "Đã bỏ mã khuyến mãi. Vui lòng kiểm tra tổng tiền và xác nhận lại thông tin đặt phòng.");
    } catch (requestError) {
      if (requestError instanceof BackendApiError && requestError.status === 400) {
        setPromotionError(requestError.fields.promotion_code || requestError.message);
      } else {
        await syncPromotionHold(hold.hold_id);
      }
    } finally {
      operation.current = false;
      setPromotionBusy(false);
    }
  };

  const retryPromotionSync = async () => {
    if (operation.current || !hold || uncertain) return;
    operation.current = true;
    setPromotionBusy(true);
    setPromotionMessage(null);
    try { await syncPromotionHold(hold.hold_id); }
    finally { operation.current = false; setPromotionBusy(false); }
  };

  const submitBooking = async (request: CreateBookingRequest) => {
    if (operation.current || preparing) return;
    operation.current = true;
    setError(null);
    setSubmitting(true);
    pending.current = request;
    save(storageKey, { quote_id: request.quote_id, hold_id: request.hold_id, pending: request });
    try {
      const result = await createBooking(request);
      save(storageKey, {});
      pending.current = null;
      setUncertain(false);
      router.push(`/booking-success?bookingId=${encodeURIComponent(result.booking_id)}`);
    } catch (requestError) {
      const knownFailure = requestError instanceof BackendApiError && requestError.status < 500;
      setUncertain(!knownFailure);
      if (knownFailure) {
        pending.current = null;
        save(storageKey, { quote_id: request.quote_id, hold_id: request.hold_id });
        Object.entries(requestError.fields).forEach(([key, message]) => {
          const field = key.replace("customer.", "") as keyof FormData;
          if (field in formSchema.shape) setFieldError(field, { message });
        });
        if (["hold_expired", "quote_expired", "quote_changed", "rooms_unavailable"].includes(requestError.code || "")) {
          // Another tab may have changed the quote while keeping these rooms held.
          await syncPromotionHold(request.hold_id);
        }
      }
      setError(requestError instanceof Error ? requestError.message : "Chưa xác nhận được kết quả. Vui lòng thử lại yêu cầu.");
    } finally { operation.current = false; setSubmitting(false); }
  };

  const onSubmit = async (data: FormData) => {
    if (uncertain || promotionNeedsSync || !hold || timeLeft <= 0) return;
    await submitBooking({
      quote_id: hold.quote_id, hold_id: hold.hold_id, idempotency_key: crypto.randomUUID(),
      customer: { first_name: data.first_name, last_name: data.last_name, email: data.email,
        phone: data.phone, country: data.country, special_requests: data.special_requests },
      payment: { method: "pay_at_hotel", provider: "manual" },
    });
  };

  const price = hold?.price;
  const expired = !!hold && timeLeft <= 0;
  const promotionDisabled = preparing || submitting || uncertain || promotionBusy || promotionNeedsSync || !hold || expired;
  const timerText = `${Math.floor(timeLeft / 60).toString().padStart(2, "0")}:${(timeLeft % 60).toString().padStart(2, "0")}`;
  const fields = [
    { name: "first_name", label: t("checkout.firstName"), type: "text", autoComplete: "given-name", max: 80 },
    { name: "last_name", label: t("checkout.lastName"), type: "text", autoComplete: "family-name", max: 80 },
    { name: "email", label: t("checkout.email"), type: "email", autoComplete: "email", max: 254 },
    { name: "phone", label: t("checkout.phone"), type: "tel", autoComplete: "tel", max: 30 },
    { name: "country", label: t("checkout.country"), type: "text", autoComplete: "country-name", max: 80 },
  ] as const;

  return (
    <section className={`bg_2 py-5 ${styles.checkout}`}>
      <div className="container">
        <div className="row g-4 align-items-start">
          <div className="col-lg-4">
            <aside className={`bg-white border border-neutral tw-rounded-lg ${styles.panel}`} aria-label="Thông tin đặt phòng">
              {hotel.thumbnail && <Image alt={hotel.name} className={`w-100 tw-rounded-lg mb-3 ${styles.photo}`} height={300} src={hotel.thumbnail} width={520} />}
              <h2 className="tw-text-6 fw-bold mb-2">{hotel.name}</h2>
              <p className="text-secondary">{hotel.address}</p>
              <dl className={styles.details}>
                <div><dt>{t("calendar.checkIn")}</dt><dd>{selection.check_in}</dd></div>
                <div><dt>{t("calendar.checkOut")}</dt><dd>{selection.check_out}</dd></div>
                <div><dt>Số khách / phòng</dt><dd>{selection.guests.adults + selection.guests.children} khách / {selection.guests.rooms} phòng</dd></div>
              </dl>
              {preparing && <p role="status">Đang kiểm tra giá và giữ phòng…</p>}
              {hold?.room_lines.map(line => <p className="mb-2" key={line.room_type_id}>{line.quantity} × {line.room_type_name}</p>)}
              <section className="border-top pt-3 mt-3" aria-label="Khuyến mãi đặt phòng">
                <form onSubmit={event => { event.preventDefault(); void updatePromotion(promotionCode); }} aria-busy={promotionBusy}>
                  <label htmlFor="checkout-promotion" className="fw-semibold mb-2">Mã khuyến mãi</label>
                  <div className={styles.promotionControls}>
                    <input id="checkout-promotion" name="promotion_code" className={`form-control ${promotionError ? "is-invalid" : ""}`}
                      value={promotionCode} onChange={event => { setPromotionCode(event.target.value); setPromotionError(null); setPromotionMessage(null); }}
                      autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={50} pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" required
                      disabled={promotionDisabled} aria-invalid={!!promotionError}
                      aria-describedby={`checkout-promotion-help${promotionError ? " checkout-promotion-error" : ""}`} />
                    <button className="btn btn-outline-primary" type="submit" disabled={promotionDisabled || !promotionCode.trim()}>
                      {promotionBusy ? "Đang cập nhật…" : "Áp dụng"}
                    </button>
                    {price?.promotion && <button className="btn btn-outline-secondary" type="button" disabled={promotionDisabled} onClick={() => void updatePromotion("")}>Bỏ mã</button>}
                  </div>
                  <p id="checkout-promotion-help" className="small text-secondary mt-2 mb-0">Một mã cho mỗi đơn, giảm trên tiền phòng trước thuế. Mã phải còn hiệu lực trong ngày đặt phòng.</p>
                </form>
                {promotionError && <p id="checkout-promotion-error" className="small text-danger mt-2 mb-0" role="alert">{promotionError}</p>}
                {promotionMessage && <p className="small mt-2 mb-0" role="status">{promotionMessage}</p>}
                {promotionNeedsSync && <button className="btn btn-outline-primary mt-2" type="button" disabled={promotionBusy} onClick={() => void retryPromotionSync()}>Đồng bộ báo giá</button>}
              </section>
              {price && <>
                <h3 className="tw-text-lg fw-bold border-top pt-3 mt-3">{t("checkout.priceDetails")}</h3>
                <dl className={styles.details} aria-live="polite" aria-atomic="true">
                  {price.nightly_totals?.map(day => <div key={day.date}><dt>{day.date}</dt><dd>{formatMoney(day.total)}</dd></div>)}
                  <div><dt>Tiền phòng ({price.nights} đêm)</dt><dd>{formatMoney(price.subtotal)}</dd></div>
                  {!!price.promotion && <div><dt>Khuyến mãi ({price.promotion.code})</dt><dd>−{formatMoney(price.discount_amount || 0)}</dd></div>}
                  <div><dt>Thuế và phí ({Number(price.tax_rate || 0) * 100}%)</dt><dd>{formatMoney(price.taxes_and_fees)}</dd></div>
                  <div className="border-top pt-3"><dt className="fw-bold">{t("checkout.totalAmount")}</dt><dd className="fw-bold">{formatMoney(price.total)}</dd></div>
                </dl>
                {currency !== "VND" && <p className="small text-secondary">Giá quy đổi để tham khảo. Thanh toán {new Intl.NumberFormat("vi-VN").format(price.total)} VND tại khách sạn.</p>}
                <p className="small mb-0">{price.cancellation_policy}</p>
              </>}
            </aside>
          </div>
          <div className="col-lg-8">
            <div className={`bg-white border border-neutral tw-rounded-lg ${styles.panel}`}>
              <h2 className="tw-text-8 fw-bold mb-4">{t("checkout.customerInfo")}</h2>
              {hold && !expired && <div className="alert alert-info">Phòng được giữ trong <strong aria-live="off">{timerText}</strong>. Hoàn tất thông tin trước khi hết hạn.</div>}
              {expired && <div className="alert alert-warning" role="alert">Lượt giữ phòng đã hết hạn. Vui lòng kiểm tra lại giá và phòng trống.</div>}
              {error && <div className="alert alert-danger" role="alert">{error} <Link href="/profile?tab=bookings">Xem đơn của tôi</Link></div>}
              {uncertain && <p role="status">Chưa xác nhận được kết quả. Thử lại sẽ kiểm tra cùng yêu cầu đã gửi; vui lòng giữ nguyên thông tin.</p>}
              {!preparing && !uncertain && (!hold || expired) && <button className="btn btn-outline-primary mb-4" onClick={retry} disabled={promotionBusy} type="button">Kiểm tra và giữ phòng lại</button>}
              <form onSubmit={handleSubmit(onSubmit)} noValidate aria-busy={submitting || preparing || promotionBusy}>
                <fieldset disabled={submitting || uncertain || promotionBusy || promotionNeedsSync}>
                  <div className="row g-3">
                    {fields.map(field => <div className="col-md-6" key={field.name}>
                      <label className="fw-semibold mb-2" htmlFor={`checkout-${field.name}`}>{field.label} <span aria-hidden="true">*</span></label>
                      <input {...register(field.name)} id={`checkout-${field.name}`} type={field.type} autoComplete={field.autoComplete} maxLength={field.max} required
                        className={`form-control ${errors[field.name] ? "is-invalid" : ""}`} aria-invalid={!!errors[field.name]} aria-describedby={errors[field.name] ? `${field.name}-error` : undefined} />
                      {errors[field.name] && <p className="invalid-feedback d-block" id={`${field.name}-error`}>{errors[field.name]?.message}</p>}
                    </div>)}
                    <div className="col-12">
                      <p className="fw-semibold mb-1">{t("checkout.paymentMethod")}</p>
                      <p className="mb-0">{t("checkout.payAtHotel")}. Yêu cầu của bạn cần được khách sạn xác nhận.</p>
                    </div>
                    <div className="col-12">
                      <label htmlFor="checkout-requests" className="fw-semibold mb-2">{t("checkout.specialRequests")}</label>
                      <textarea {...register("special_requests")} id="checkout-requests" className="form-control" rows={4} maxLength={500} aria-invalid={!!errors.special_requests} />
                      {errors.special_requests && <p className="text-danger small">{errors.special_requests.message}</p>}
                    </div>
                    <div className="col-12">
                      <label className={`d-flex gap-3 align-items-start ${styles.acceptance}`}><input {...register("accepted")} type="checkbox" className="form-check-input flex-shrink-0" aria-describedby={errors.accepted ? "accepted-error" : undefined} />
                        <span>Tôi xác nhận thông tin người đặt và đã đọc chính sách hủy nêu trong báo giá.</span></label>
                      {errors.accepted && <p id="accepted-error" className="text-danger small">{errors.accepted.message}</p>}
                    </div>
                  </div>
                </fieldset>
                <button className="btn btn-primary w-100 py-3 mt-4" type={uncertain ? "button" : "submit"}
                  onClick={uncertain ? () => { if (pending.current) void submitBooking(pending.current); } : undefined}
                  disabled={submitting || preparing || promotionBusy || promotionNeedsSync || (!hold && !uncertain) || (expired && !uncertain)}>
                  {submitting ? t("checkout.creatingBooking") : uncertain ? "Thử lại yêu cầu đã gửi" : "Gửi yêu cầu đặt phòng"}
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
