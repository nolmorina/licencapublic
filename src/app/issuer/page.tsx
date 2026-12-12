import type { Metadata } from "next";
import { RegisterList } from "@/components/issuer/register-list";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.meta.register") };
}

export default function IssuerRegisterPage() {
  return <RegisterList />;
}
