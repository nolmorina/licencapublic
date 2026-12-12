import type { Metadata } from "next";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { AuditLog } from "@/components/issuer/audit-log";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.audit.title") };
}

export default function Page() {
  return <RoleGate permission="audit.read"><AuditLog /></RoleGate>;
}
