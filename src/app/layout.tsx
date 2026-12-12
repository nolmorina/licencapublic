import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { Geist_Mono, Merriweather, Source_Sans_3 } from "next/font/google";
import { SiteFooter } from "@/components/site/site-footer";
import { SiteHeader } from "@/components/site/site-header";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocaleProvider } from "@/i18n/provider";
import { getT } from "@/i18n/server";
import "./globals.css";

/* Civic: Source Sans 3 for everything, Merriweather 700 for page titles only. */
const sans = Source_Sans_3({ variable: "--font-source-sans", weight: ["400", "600", "700"], subsets: ["latin", "latin-ext"] });
const serif = Merriweather({ variable: "--font-merriweather", weight: "700", subsets: ["latin", "latin-ext"] });
const mono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin", "latin-ext"] });

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return {
    title: { default: `${t("common.brand.name")} · ${t("common.brand.tagline")}`, template: `%s · ${t("common.brand.name")}` },
    description: t("common.brand.tagline"),
  };
}

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Every page renders per request, so Next can put the request's CSP nonce (src/proxy.ts) on its
  // scripts; a prerendered page would carry none and be blocked. getT() already reads cookies and
  // headers; this states it so it cannot be lost.
  await connection();
  const { locale } = await getT();
  return (
    <html lang={locale} className={`${sans.variable} ${serif.variable} ${mono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <LocaleProvider initialLocale={locale}>
          <TooltipProvider>
            <SiteHeader />
            <main id="main" className="flex flex-1 flex-col">{children}</main>
            <SiteFooter />
          </TooltipProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
