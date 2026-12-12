import type { Metadata } from "next";
import { Suspense } from "react";
import { GateSkeleton, IssuerGate } from "@/components/issuer/issuer-gate";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  // The template again here: a nested layout's own title would otherwise end the root's template for the pages below it.
  return { title: { default: t("issuer.meta.title"), template: `%s · ${t("common.brand.name")}` }, robots: { index: false } };
}

export default function IssuerLayout({ children }: { children: React.ReactNode }) {
  // The gate reads the chosen chamber from the address (?chamber=), which is known only in the browser.
  return (
    <Suspense fallback={<GateSkeleton />}>
      <IssuerGate>{children}</IssuerGate>
    </Suspense>
  );
}
