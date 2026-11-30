"use client";

import { useState, useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { UserProfile } from "@/types/user";
import { BookingReview, BookingSummary } from "@/types/booking";
import { updateCurrentUser } from "@/lib/api/userApi";
import { cancelBooking, createBookingReview } from "@/lib/api/bookingApi";
import { useAuth } from "@/lib/auth/AuthContext";
import { useLanguage } from "@/lib/i18n/LanguageContext";
import toast from "react-hot-toast";

interface ProfileDashboardProps {
  user: UserProfile;
  bookings?: BookingSummary[];
}

function ReviewEditor({ bookingId, onCreated }: { bookingId: string; onCreated: (review: BookingReview) => void }) {
  const { t } = useLanguage();
  const [rating, setRating] = useState(5);
  const [content, setContent] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!content.trim()) {
      setError(t("profile.reviewRequired"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const review = await createBookingReview(bookingId, { rating, content: content.trim() });
      onCreated(review);
      toast.success(t("profile.reviewSubmitted"));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : t("profile.updateError"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="w-100 border-top pt-4 mt-2" onSubmit={submit}>
      <h5 className="fw-semibold mb-3">{t("profile.writeReview")}</h5>
      <div className="row g-3">
        <div className="col-sm-4 col-md-3">
          <label className="form-label" htmlFor={`review-rating-${bookingId}`}>{t("profile.reviewRating")}</label>
          <select
            className="form-select"
            id={`review-rating-${bookingId}`}
            value={rating}
            onChange={event => setRating(Number(event.target.value))}
          >
            {[5, 4, 3, 2, 1].map(value => <option key={value} value={value}>{value}/5</option>)}
          </select>
        </div>
        <div className="col-sm-8 col-md-9">
          <label className="form-label" htmlFor={`review-content-${bookingId}`}>{t("profile.reviewContent")}</label>
          <textarea
            className={`form-control ${error ? "is-invalid" : ""}`}
            id={`review-content-${bookingId}`}
            maxLength={2000}
            onChange={event => setContent(event.target.value)}
            placeholder={t("profile.reviewPlaceholder")}
            rows={3}
            value={content}
          />
          {error && <p className="invalid-feedback d-block mb-0">{error}</p>}
        </div>
      </div>
      <div className="d-flex justify-content-end mt-3">
        <button className="btn btn-main" disabled={submitting} type="submit">
          {submitting ? "..." : t("profile.submitReview")}
        </button>
      </div>
    </form>
  );
}

export default function ProfileDashboard({ user, bookings = [] }: ProfileDashboardProps) {
  const { handleLogout, setUser } = useAuth();
  const { language, t } = useLanguage();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const [activeTab, setActiveTab] = useState<"profile" | "bookings">(tabParam === "bookings" ? "bookings" : "profile");
  const [appCurrency, setAppCurrency] = useState("VND");
  useEffect(() => {
    if (typeof window !== "undefined") {
      setAppCurrency(localStorage.getItem("app_currency") || "VND");
    }
  }, []);

  const formatMoney = (amount: number, bCurr: string = "VND") => {
    let finalAmount = amount;
    if (bCurr === "USD" && appCurrency === "VND") {
      finalAmount = amount * 25300;
    } else if (bCurr === "VND" && appCurrency === "USD") {
      finalAmount = amount / 25300;
    }
    return new Intl.NumberFormat(language === "vi" ? "vi-VN" : "en-US", {
      style: "currency",
      currency: appCurrency,
    }).format(finalAmount);
  };

  useEffect(() => {
    if (tabParam === "bookings") {
      setActiveTab("bookings");
    } else if (tabParam === "profile") {
      setActiveTab("profile");
    }
  }, [tabParam]);

  const [localBookings, setLocalBookings] = useState<BookingSummary[]>(bookings);
  const [loadingCancel, setLoadingCancel] = useState<string | null>(null);

  useEffect(() => {
    setLocalBookings(bookings);
  }, [bookings]);

  const [formData, setFormData] = useState({
    full_name: user.full_name || "",
    phone: user.phone || "",
    email: user.email || "",
  });
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const updatedUser = await updateCurrentUser({
        full_name: formData.full_name,
        phone: formData.phone,
        email: formData.email,
      });
      setUser(updatedUser); // Update AuthContext state
      toast.success(updatedUser.pending_email ? `Kiểm tra ${updatedUser.pending_email} để xác nhận thay đổi email.` : t("profile.updateSuccess"));
    } catch (error: any) {
      toast.error(error.message || t("profile.updateError"));
    } finally {
      setLoading(false);
    }
  };

  const handleCancelBooking = async (bookingId: string) => {
    if (!window.confirm(t("profile.confirmCancel") || "Bạn có chắc chắn muốn hủy đơn này?")) {
      return;
    }
    setLoadingCancel(bookingId);
    try {
      const updatedBooking = await cancelBooking(bookingId);
      setLocalBookings(prev => prev.map(b => b.booking_id === bookingId ? updatedBooking : b));
      toast.success(t("profile.cancelSuccess") || "Hủy đơn thành công");
    } catch (error: any) {
      toast.error(error.message || t("profile.cancelError") || "Có lỗi xảy ra khi hủy đơn");
    } finally {
      setLoadingCancel(null);
    }
  };

  const handleReviewCreated = (bookingId: string, review: BookingReview) => {
    setLocalBookings(prev => prev.map(booking => booking.booking_id === bookingId ? { ...booking, review } : booking));
  };

  return (
    <div className="container tw-my-16">
      <div className="row justify-content-center">
        <div className="col-lg-10">

          <ul className="nav nav-tabs tw-mb-6 border-bottom-0 tw-gap-2">
            <li className="nav-item">
              <button 
                className={`nav-link tw-rounded-t-lg tw-px-6 tw-py-3 fw-medium ${activeTab === 'profile' ? 'active bg-white text-main-600 border-bottom-0 shadow-sm' : 'text-neutral-500 bg-neutral-100 border-0'}`} 
                onClick={() => setActiveTab('profile')}
              >
                {t("profile.tabProfile")}
              </button>
            </li>
            <li className="nav-item">
              <button 
                className={`nav-link tw-rounded-t-lg tw-px-6 tw-py-3 fw-medium ${activeTab === 'bookings' ? 'active bg-white text-main-600 border-bottom-0 shadow-sm' : 'text-neutral-500 bg-neutral-100 border-0'}`} 
                onClick={() => setActiveTab('bookings')}
              >
                {t("profile.tabBookings")}
              </button>
            </li>
          </ul>

          <div className="card border-0 shadow-sm tw-rounded-xl tw-rounded-tl-none">
            <div className="card-body tw-p-8">
              
              {activeTab === 'profile' && (
                <>
                  <h3 className="tw-mb-6">{t("profile.accountInfo")}</h3>
                  
                  <div className="d-flex align-items-center tw-gap-4 tw-mb-8">
                    <div 
                      className="bg-main-600 text-white rounded-circle d-flex justify-content-center align-items-center fw-bold"
                      style={{ width: 80, height: 80, fontSize: 32 }}
                    >
                      {(user.full_name?.[0] || user.email?.[0] || "U").toUpperCase()}
                    </div>
                    <div>
                      <h4 className="tw-mb-1">{user.full_name || user.email}</h4>
                      <p className="text-neutral-500 tw-mb-0">{user.email}</p>
                      <span className="badge bg-primary tw-mt-2">{user.role?.toUpperCase() || 'CUSTOMER'}</span>
                    </div>
                  </div>

                  <form onSubmit={handleSubmit}>
                    <div className="mb-4">
                      <label className="form-label fw-semibold">{t("profile.emailLocked")}</label>
                      <input 
                        type="email" 
                        className="form-control" 
                        value={formData.email} 
                        onChange={(e) => setFormData({...formData, email: e.target.value})}
                        required 
                      />
                    </div>
                    
                    <div className="mb-4">
                      <label className="form-label fw-semibold">{t("profile.fullName")}</label>
                      <input 
                        type="text" 
                        className="form-control" 
                        value={formData.full_name}
                        onChange={(e) => setFormData({...formData, full_name: e.target.value})}
                        placeholder={t("profile.fullNamePlaceholder")}
                        required
                      />
                    </div>

                    <div className="mb-4">
                      <label className="form-label fw-semibold">{t("profile.phone")}</label>
                      <input 
                        type="text" 
                        className="form-control" 
                        value={formData.phone}
                        onChange={(e) => setFormData({...formData, phone: e.target.value})}
                        placeholder={t("profile.phonePlaceholder")}
                      />
                    </div>

                    <div className="d-flex align-items-center justify-content-between tw-mt-8 pt-4 border-top">
                      <button type="button" onClick={handleLogout} className="btn btn-outline-danger">
                        {t("profile.logout")}
                      </button>
                      <button type="submit" disabled={loading} className="btn btn-main">
                        {loading ? t("profile.saving") : t("profile.save")}
                      </button>
                    </div>
                  </form>
                </>
              )}

              {activeTab === 'bookings' && (
                <>
                  <div className="d-flex justify-content-between align-items-center tw-mb-6">
                    <h3 className="mb-0">{t("profile.bookingHistory")}</h3>
                    <Link className="btn btn-outline-main" href="/room">
                      {t("profile.bookNow")}
                    </Link>
                  </div>

                  {localBookings.length === 0 ? (
                    <div className='bg-neutral-100 tw-rounded-lg tw-p-10 text-center'>
                      <h4 className='fw-normal tw-mb-3'>{t("profile.noBookings")}</h4>
                      <p className='tw-mb-6'>
                        {t("profile.noBookingsDesc")}
                      </p>
                      <Link className='text-main-600 fw-bold hover-text-main-800' href='/room'>
                        {t("profile.browseHotels")}
                      </Link>
                    </div>
                  ) : (
                    <div className='d-flex flex-column tw-gap-5'>
                      {localBookings.map((booking) => (
                        <article
                          className='bg-neutral-50 border tw-rounded-lg tw-p-5 d-flex flex-wrap tw-gap-5 align-items-center'
                          key={booking.booking_id}
                        >
                          {booking.hotel_thumbnail ? (
                            <Image
                              alt={booking.hotel_name}
                              className='tw-rounded-lg object-fit-cover'
                              height={130}
                              src={booking.hotel_thumbnail}
                              width={170}
                            />
                          ) : null}
                          <div className='flex-grow-1'>
                            <div className='d-flex align-items-center tw-gap-3 flex-wrap tw-mb-2'>
                              <h4 className='fw-normal mb-0'>
                                {booking.hotel_name}
                              </h4>
                              <span className={`badge text-capitalize ${
                                booking.status === 'cancelled' ? 'bg-danger' : 
                                booking.status === 'completed' ? 'bg-success' : 'bg-warning text-dark'
                              }`}>
                                {booking.status === 'cancelled' ? (t("profile.statusCancelled") || 'Đã hủy') : 
                                 booking.status === 'completed' ? (t("profile.statusCompleted") || 'Hoàn thành') : 
                                 (t("profile.statusPending") || 'Đang chờ')}
                              </span>
                            </div>
                            {booking.rooms && booking.rooms.length > 0 && (
                              <div className="tw-mb-2">
                                {booking.rooms.map((room, idx) => (
                                  <p key={idx} className="tw-text-sm text-main-600 fw-medium tw-mb-0">
                                    {room.quantity}x {room.room_type_name}
                                  </p>
                                ))}
                              </div>
                            )}
                            <p className='tw-mb-2'>
                              <i className="ph ph-calendar-blank tw-me-2"></i>
                              {booking.check_in} — {booking.check_out}
                            </p>
                            <p className='mb-0 text-neutral-500'>
                              {t("profile.bookingCode")}: <strong className="text-dark">{booking.booking_id}</strong>
                            </p>
                          </div>
                          <div className='text-xl-end d-flex flex-column justify-content-between h-100 align-items-end'>
                            <strong className='tw-text-xl text-main-600 d-block tw-mb-3'>
                              {formatMoney(booking.total || 0, booking.currency)}
                            </strong>
                            <div className="d-flex align-items-center tw-gap-3">
                              {booking.status !== 'cancelled' && booking.status !== 'completed' && (
                                <button
                                  onClick={() => handleCancelBooking(booking.booking_id)}
                                  disabled={loadingCancel === booking.booking_id}
                                  className="btn btn-outline-danger btn-sm fw-medium tw-px-4"
                                >
                                  {loadingCancel === booking.booking_id ? "..." : (t("profile.cancelBooking") || "Hủy phòng")}
                                </button>
                              )}
                              <Link
                                className='font-heading text-heading hover-text-main-600 d-flex align-items-center tw-gap-1'
                                href={`/hotel/${booking.hotel_id}`}
                              >
                                {t("profile.viewHotel")} <i className='ph ph-arrow-up-right' />
                              </Link>
                            </div>
                          </div>
                          {booking.status === "completed" && (booking.review ? (
                            <div className="w-100 border-top pt-4 mt-2">
                              <h5 className="fw-semibold mb-2">{t("profile.writeReview")}</h5>
                              <p className="mb-2" aria-label={`${booking.review.rating}/5`}>
                                {"★".repeat(booking.review.rating)}{"☆".repeat(5 - booking.review.rating)}
                              </p>
                              <p className="mb-2">{booking.review.content}</p>
                              {booking.review.reply && <div className="bg-white border tw-rounded-lg tw-p-3">
                                <strong>{t("profile.reviewReply")}</strong>
                                <p className="mb-0 mt-1">{booking.review.reply}</p>
                              </div>}
                            </div>
                          ) : (
                            <ReviewEditor bookingId={booking.booking_id} onCreated={review => handleReviewCreated(booking.booking_id, review)} />
                          ))}
                        </article>
                      ))}
                    </div>
                  )}
                </>
              )}

            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
