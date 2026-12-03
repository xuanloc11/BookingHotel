"use client";

import { ReactNode, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth/AuthContext";
import Script from "next/script";

function getVisibleSidebarFocusableElements() {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "#extranet-navigation a[href], #extranet-navigation button:not(:disabled)",
    ),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      element.getClientRects().length > 0 &&
      !element.closest("[inert], [aria-hidden='true']"),
  );
}

function useAdminStyles() {
  useEffect(() => {
    const links = [
      "/admin-assets/css/app.min.css",
      "/admin-assets/css/icons.min.css",
      "/admin-assets/css/extranet.css",
    ];
    const addedLinks: HTMLLinkElement[] = [];
    links.forEach((href) => {
      if (!document.querySelector(`link[href="${href}"]`)) {
        const el = document.createElement("link");
        el.rel = "stylesheet";
        el.href = href;
        document.head.appendChild(el);
        addedLinks.push(el);
      }
    });
    return () => {
      addedLinks.forEach((el) => el.parentNode?.removeChild(el));
    };
  }, []);
}

export default function ExtranetLayout({ children }: { children: ReactNode }) {
  useAdminStyles();
  const { user, loading, handleLogout } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  const [currency, setCurrency] = useState("VND");
  const [isCompactViewport, setIsCompactViewport] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSidebarCondensed, setIsSidebarCondensed] = useState(false);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const wasSidebarOpen = useRef(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setCurrency(localStorage.getItem("app_currency") || "VND");
    }
  }, []);

  const toggleCurrency = () => {
    const newCurr = currency === "VND" ? "USD" : "VND";
    localStorage.setItem("app_currency", newCurr);
    window.location.reload();
  };

  useEffect(() => {
    if (!loading) {
      if (!user) {
        router.push("/login");
      } else if (user.role !== "vendor" && user.role !== "admin") {
        router.push("/");
      }
    }
  }, [user, loading, router]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      document.documentElement.setAttribute("data-menu-color", "light");
    }
  }, []);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 1199.98px)");
    const root = document.documentElement;
    const syncViewport = () => {
      setIsCompactViewport(mediaQuery.matches);
      if (!mediaQuery.matches) {
        root.classList.remove("sidebar-enable");
        setIsSidebarOpen(false);
      }
    };

    syncViewport();
    mediaQuery.addEventListener("change", syncViewport);
    return () => {
      mediaQuery.removeEventListener("change", syncViewport);
      root.setAttribute("data-sidenav-size", "default");
      root.classList.remove("sidebar-enable");
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute(
      "data-sidenav-size",
      isCompactViewport ? "full" : isSidebarCondensed ? "condensed" : "default",
    );
  }, [isCompactViewport, isSidebarCondensed]);

  useEffect(() => {
    document.documentElement.classList.toggle(
      "sidebar-enable",
      isCompactViewport && isSidebarOpen,
    );
    return () => document.documentElement.classList.remove("sidebar-enable");
  }, [isCompactViewport, isSidebarOpen]);

  useEffect(() => {
    if (!isCompactViewport || !isSidebarOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsSidebarOpen(false);
      if (event.key !== "Tab") return;

      const focusable = getVisibleSidebarFocusableElements();
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (focusable.length && event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (focusable.length && !event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [isCompactViewport, isSidebarOpen]);

  useEffect(() => {
    if (isSidebarOpen) {
      const focusable = getVisibleSidebarFocusableElements();
      const firstNavigationLink = focusable.find((element) => element.matches(".side-nav-link"));
      (firstNavigationLink || focusable[0])?.focus();
    } else if (wasSidebarOpen.current) {
      menuToggleRef.current?.focus();
    }
    wasSidebarOpen.current = isSidebarOpen;
  }, [isSidebarOpen]);

  useEffect(() => {
    setIsSidebarOpen(false);
  }, [pathname]);


  if (loading || !user || (user.role !== "vendor" && user.role !== "admin")) {
    return (
      <div className="d-flex justify-content-center align-items-center vh-100">
        <div className="spinner-border text-primary" role="status">
          <span className="visually-hidden">Loading...</span>
        </div>
      </div>
    );
  }

  const navLinks = [
    { label: "Tổng quan", href: "/extranet/dashboard", icon: "ri-dashboard-2-line" },
    { label: "Quản lý khách sạn", href: "/extranet/hotels", icon: "ri-building-line" },
    { label: "Quản lý đơn đặt", href: "/extranet/bookings", icon: "ri-calendar-check-line" },
    // { label: "Đánh giá của khách", href: "/extranet/reviews", icon: "ri-star-line" },
    { label: "Khuyến mãi", href: "/extranet/promotions", icon: "ri-coupon-3-line" },
    { label: "Tài chính & Doanh thu", href: "/extranet/finance", icon: "ri-wallet-3-line" },
    { label: "Cài đặt & Thanh toán", href: "/extranet/settings", icon: "ri-settings-3-line" },
  ];

  return (
    <>
      <Script src="/admin-assets/js/config.js" strategy="afterInteractive" />
      {/* Wrapper */}
      <div className="wrapper">
        {/* Topbar */}
        <div className="navbar-custom">
          <div className="topbar container-fluid">
            <div className="d-flex align-items-center gap-1">
              <div aria-hidden={isCompactViewport && isSidebarOpen} className="logo-topbar" inert={isCompactViewport && isSidebarOpen}>
                <Link href="/extranet/dashboard" className="logo-light">
                  <span className="logo-lg">
                    <h3 className="text-white mt-3">Booking Extranet</h3>
                  </span>
                  <span className="logo-sm">
                    <h3 className="text-white mt-3">BV</h3>
                  </span>
                </Link>
                <Link href="/extranet/dashboard" className="logo-dark">
                  <span className="logo-lg">
                    <h3 className="mt-3">Booking Extranet</h3>
                  </span>
                  <span className="logo-sm">
                    <h3 className="mt-3">BV</h3>
                  </span>
                </Link>
              </div>

              <button
                aria-controls="extranet-navigation"
                aria-expanded={isCompactViewport ? isSidebarOpen : !isSidebarCondensed}
                aria-label={isCompactViewport
                  ? isSidebarOpen ? "Đóng menu điều hướng" : "Mở menu điều hướng"
                  : isSidebarCondensed ? "Mở rộng menu điều hướng" : "Thu gọn menu điều hướng"}
                className="extranet-menu-toggle"
                onClick={() => {
                  if (isCompactViewport) setIsSidebarOpen((open) => !open);
                  else setIsSidebarCondensed((condensed) => !condensed);
                }}
                ref={menuToggleRef}
                type="button"
              >
                <i className={`mdi ${isCompactViewport && isSidebarOpen ? "mdi-close" : "mdi-menu"}`} aria-hidden="true"></i>
              </button>

              <h4 className="page-title d-none d-sm-block">Đối Tác</h4>
            </div>

            <ul aria-hidden={isCompactViewport && isSidebarOpen} className="topbar-menu d-flex align-items-center gap-3" inert={isCompactViewport && isSidebarOpen}>
              {/* Currency & Language (same logic as client app) */}
              <li className="dropdown d-none d-lg-flex align-items-center gap-3 me-2">
                <button
                  onClick={toggleCurrency}
                  className="btn btn-sm btn-light d-flex align-items-center gap-1 fw-bold border"
                  title="Chọn tiền tệ"
                  style={{ padding: "6px 12px", borderRadius: "8px", background: "#f8f9fa", color: "#333", borderColor: "#dee2e6" }}
                >
                  <i className="ri-money-dollar-circle-line fs-18"></i>
                  {currency}
                </button>
              </li>

              <li className="dropdown">
                <button
                  aria-label={`Mở menu tài khoản: ${user.full_name || "người dùng"}`}
                  className="extranet-account-menu nav-link dropdown-toggle arrow-none nav-user"
                  data-bs-toggle="dropdown"
                  type="button"
                >
                  <span className="account-user-avatar">
                    <span className="bg-primary text-white rounded-circle d-flex align-items-center justify-content-center" style={{ width: 32, height: 32 }}>
                      {(user.full_name?.[0] || "U").toUpperCase()}
                    </span>
                  </span>
                  <span className="d-lg-block d-none">
                    <span className="my-0 fw-normal">{user.full_name} <i className="ri-arrow-down-s-line fs-22 d-none d-sm-inline-block align-middle"></i></span>
                  </span>
                </button>
                <div className="dropdown-menu dropdown-menu-end dropdown-menu-animated profile-dropdown">
                  <div className="dropdown-header noti-title">
                    <h6 className="text-overflow m-0">Xin chào!</h6>
                  </div>
                  <Link href="/" className="dropdown-item">
                    <i className="ri-home-4-line fs-16 align-middle me-1"></i>
                    <span>Về trang chủ khách</span>
                  </Link>
                  <button onClick={handleLogout} className="dropdown-item">
                    <i className="ri-logout-circle-r-line align-middle me-1"></i>
                    <span>Đăng xuất</span>
                  </button>
                </div>
              </li>
            </ul>
          </div>
        </div>
        {/* End Topbar */}

        {/* Left Sidebar */}
        <div
          aria-hidden={isCompactViewport && !isSidebarOpen}
          className="leftside-menu"
          id="extranet-navigation"
          role={isCompactViewport && isSidebarOpen ? "dialog" : undefined}
          aria-label={isCompactViewport && isSidebarOpen ? "Menu điều hướng" : undefined}
          aria-modal={isCompactViewport && isSidebarOpen ? "true" : undefined}
        >
          <Link href="/extranet/dashboard" className="logo logo-light">
            <span className="logo-lg">
              <h3 className="text-white mt-3 text-center">VPL Booking</h3>
            </span>
            <span className="logo-sm">
              <h3 className="text-white mt-3 text-center">B</h3>
            </span>
          </Link>
          <Link href="/extranet/dashboard" className="logo logo-dark">
            <span className="logo-lg">
              <h3 className="mt-3 text-center">VPL Booking</h3>
            </span>
            <span className="logo-sm">
              <h3 className="mt-3 text-center">B</h3>
            </span>
          </Link>

          <div data-simplebar>
            <ul aria-label="Điều hướng chính" className="side-nav">
              <li className="side-nav-title">Menu Chính</li>
              {navLinks.map((link) => {
                const isActive = pathname.startsWith(link.href);
                return (
                  <li className="side-nav-item" key={link.href}>
                    <Link
                      href={link.href}
                      className={`side-nav-link ${isActive ? "active" : ""}`}
                      onClick={() => setIsSidebarOpen(false)}
                    >
                      <i className={link.icon}></i>
                      <span> {link.label} </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
        {/* End Left Sidebar */}

        {isCompactViewport && isSidebarOpen ? (
          <button
            aria-hidden="true"
            aria-label="Đóng menu điều hướng"
            className="extranet-sidebar-backdrop"
            onClick={() => setIsSidebarOpen(false)}
            tabIndex={-1}
            type="button"
          />
        ) : null}

        {/* Content Page */}
        <div
          aria-hidden={isCompactViewport && isSidebarOpen}
          className="content-page"
          inert={isCompactViewport && isSidebarOpen}
        >
          <div className="content">
            <div className="container-fluid">
              {children}
            </div>
          </div>
          {/* Footer */}
          <footer className="footer">
            <div className="container-fluid">
              <div className="row">
                <div className="col-12 text-center">
                  <script>document.write(new Date().getFullYear())</script> © BookingHotel - Vendor Portal
                </div>
              </div>
            </div>
          </footer>
          </div>
          {/* End Content Page */}
        </div>

        {/* Template Scripts */}
        <Script src="/admin-assets/js/vendor.min.js" strategy="lazyOnload" />
        <Script src="/admin-assets/js/app.min.js" strategy="lazyOnload" />
    </>
  );
}
