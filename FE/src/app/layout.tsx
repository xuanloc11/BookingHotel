import { AuthProvider } from "@/lib/auth/AuthContext";
import { LanguageProvider } from "@/lib/i18n/LanguageContext";
import { CurrencyProvider } from "@/lib/currency/CurrencyContext";
import { Toaster } from "react-hot-toast";
import { Inter, Outfit } from "next/font/google";
import type { Metadata } from "next";
import { getSiteOrigin } from "@/lib/seo";

const inter = Inter({ subsets: ["latin", "vietnamese"], variable: "--body-font" });
const outfit = Outfit({ subsets: ["latin", "latin-ext"], variable: "--heading-font" });

export async function generateMetadata(): Promise<Metadata> {
  return {
    metadataBase: new URL(getSiteOrigin()),
    title: {
      default: "Booking Hotel App",
      template: "%s | Booking Hotel",
    },
    description: "Nền tảng đặt phòng khách sạn tiện lợi và nhanh chóng.",
  };
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang='vi' className={`${inter.variable} ${outfit.variable}`}>
      <body>
        <LanguageProvider>
          <CurrencyProvider>
            <AuthProvider>
              {children}
              <Toaster position="top-right" />
            </AuthProvider>
          </CurrencyProvider>
        </LanguageProvider>
      </body>
    </html>
  );
}
