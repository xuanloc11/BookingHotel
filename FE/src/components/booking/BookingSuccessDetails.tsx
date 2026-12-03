"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchBookingById, fetchGuestBooking } from "@/lib/api/bookingApi";
import { useCurrency } from "@/lib/currency/CurrencyContext";
import type { BookingStatus, BookingSummary } from "@/types/booking";
import InvoiceGenerator from "./InvoiceGenerator";
import styles from "./CheckoutForm.module.css";

const labels: Record<BookingStatus, string> = {
  pending: "Đã nhận yêu cầu, đang chờ khách sạn xác nhận", confirmed: "Khách sạn đã xác nhận",
  cancelled: "Đã hủy", completed: "Đã hoàn tất lưu trú", no_show: "Khách không đến nhận phòng", relocated: "Đã chuyển chỗ nghỉ",
};

export default function BookingSuccessDetails({ bookingId, contact }: { bookingId?: string; contact?: string }) {
  const { formatMoney } = useCurrency();
  const [booking, setBooking] = useState<BookingSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    if (!bookingId) { setError("Thiếu mã đơn đặt phòng."); setLoading(false); return; }
    const request = contact ? fetchGuestBooking(bookingId, contact) : fetchBookingById(bookingId);
    request.then(data => { if (active) setBooking(data); })
      .catch(error => { if (active) setError(error instanceof Error ? error.message : "Không tải được đơn đặt phòng."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [bookingId, contact]);

  return <section className={`bg_2 py-5 ${styles.checkout}`}><div className="container"><div className="row justify-content-center"><div className="col-lg-8">
    <div className={`bg-white tw-rounded-lg ${styles.panel}`}>
      <h1 className="tw-text-8 fw-bold mb-3">Chi tiết đặt phòng</h1>
      {loading && <p role="status">Đang kiểm tra trạng thái đơn…</p>}
      {error && <div role="alert" className="alert alert-warning">{error} <Link href={`/login?next=${encodeURIComponent(`/booking-success?bookingId=${bookingId || ""}`)}`}>Đăng nhập để xem đơn</Link></div>}
      {booking && <>
        <p className="alert alert-info" role="status">{labels[booking.status]}</p>
        {booking.status === "pending" && <p>Yêu cầu đã được gửi. Khách sạn sẽ thông báo khi xác nhận. Bạn thanh toán trực tiếp tại khách sạn.</p>}
        <dl className={styles.details}>
          <div><dt>Mã đơn</dt><dd><strong>{booking.booking_id}</strong></dd></div>
          <div><dt>Khách sạn</dt><dd>{booking.hotel_name}</dd></div>
          <div><dt>Nhận phòng / trả phòng</dt><dd>{booking.check_in} / {booking.check_out}</dd></div>
          <div><dt>Người đặt</dt><dd>{booking.customer?.first_name} {booking.customer?.last_name}</dd></div>
          {booking.rooms.map(room => <div key={`${room.room_type_id}-${room.room_type_name}`}><dt>{room.room_type_name}</dt><dd>{room.quantity} phòng</dd></div>)}
          {booking.price?.promotion && <>
            <div><dt>Tiền phòng</dt><dd>{formatMoney(booking.price.subtotal)}</dd></div>
            <div><dt>Khuyến mãi ({booking.price.promotion.code})</dt><dd>−{formatMoney(booking.price.discount_amount || 0)}</dd></div>
            <div><dt>Thuế và phí</dt><dd>{formatMoney(booking.price.taxes_and_fees)}</dd></div>
          </>}
          <div className="border-top pt-3"><dt className="fw-bold">Tổng tiền</dt><dd className="fw-bold">{formatMoney(booking.total)}</dd></div>
        </dl>
        <p>{booking.price?.cancellation_policy}</p>
      </>}
      <div className="d-flex flex-wrap gap-3 mt-4">
        {booking && <InvoiceGenerator booking={booking} />}
        <Link className="btn btn-primary py-3" href="/profile?tab=bookings">Đơn của tôi</Link>
        <Link className="btn btn-outline-secondary py-3" href="/room">Tìm khách sạn</Link>
      </div>
    </div>
  </div></div></div></section>;
}
