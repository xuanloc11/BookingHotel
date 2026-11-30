import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import Footer from "@/components/layout/Footer";
import Header from "@/components/layout/Header";
import AOSWrap from "@/helper/AOSWrap";
import Preloader from "@/helper/Preloader";
import { BackendApiError } from "@/lib/api/backend";
import type { BookingSummary } from "@/types/booking";
import { fetchCurrentUser } from "@/lib/api/userApi";
import { fetchMyBookings } from "@/lib/api/bookingApi";
import { Suspense } from "react";
import ProfilePageClient from "@/components/profile/ProfilePageClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Hồ sơ cá nhân",
  description: "Quản lý thông tin hồ sơ cá nhân của bạn.",
};

export default async function ProfilePage() {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get("sessionid")?.value;

  if (!sessionId) {
    redirect("/login?next=/profile");
  }

  const authHeaders = { Cookie: `sessionid=${sessionId}` };
  let user;
  let bookings: BookingSummary[] = [];

  try {
    const [fetchedUser, fetchedBookings] = await Promise.all([
      fetchCurrentUser({ headers: authHeaders }),
      fetchMyBookings({ headers: authHeaders })
    ]);
    user = fetchedUser;
    bookings = fetchedBookings;
  } catch (requestError) {
    if (requestError instanceof BackendApiError && requestError.status === 401) redirect("/login?next=/profile");
    throw requestError;
  }

  if (!user) {
    redirect("/login?next=/profile");
  }

  return (
    <AOSWrap>
      <Preloader />
      <Header />
      <Suspense fallback={<div>Loading...</div>}>
        <ProfilePageClient user={user} bookings={bookings} />
      </Suspense>
      <Footer />
    </AOSWrap>
  );
}
