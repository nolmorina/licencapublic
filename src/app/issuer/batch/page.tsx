import type { Metadata } from "next";
import { BatchIssue } from "@/components/issuer/batch-issue";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.meta.batch") };
}

export default function BatchIssuePage() {
  return <RoleGate permission="pending.issue"><BatchIssue /></RoleGate>;
}
