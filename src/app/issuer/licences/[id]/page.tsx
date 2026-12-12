import type { Metadata } from "next";
import { LicenceDetail } from "@/components/issuer/licence-detail";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { getT } from "@/i18n/server";

/** The holder's name replaces this title once the licence has loaded (see LicenceDetail). */
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.licence.metaTitle") };
}

export default async function IssuerLicencePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <RoleGate permission="licences.read"><LicenceDetail tarId={decodeURIComponent(id)} /></RoleGate>;
}
