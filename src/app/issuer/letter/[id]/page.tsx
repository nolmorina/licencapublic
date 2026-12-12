import type { Metadata } from "next";
import { HolderLetterView } from "@/components/issuer/holder-letter";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("holder.office.metaTitle"), referrer: "no-referrer" };
}

/** The office page that makes and prints a holder letter for one licence (the key pair is made in the browser). */
export default async function HolderLetterPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <RoleGate permission="holder.letter"><HolderLetterView tarId={decodeURIComponent(id)} /></RoleGate>;
}
