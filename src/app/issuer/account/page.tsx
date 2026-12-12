import type { Metadata } from "next";
import { AccountPage } from "@/components/issuer/account-page";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.account.title") };
}

export default function Page() {
  return <AccountPage />;
}
