import type { Metadata } from "next";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { ApprovalsList } from "@/components/issuer/pending-panel";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.pending.title") };
}

export default function Page() {
  return <RoleGate permission="pending.read"><ApprovalsList /></RoleGate>;
}
