import type { Metadata } from "next";
import { IssueForm } from "@/components/issuer/issue-form";
import { RoleGate } from "@/components/issuer/issuer-gate";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("issuer.meta.issue") };
}

export default function IssueLicencePage() {
  return <RoleGate permission="pending.issue"><IssueForm /></RoleGate>;
}
