import type { Metadata } from "next";
import Link from "next/link";
import { Page, PageHeader } from "@/components/shared/layout";
import { buttonVariants } from "@/components/ui/button";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("common.notFound.metaTitle") };
}

/**
 * Any address the app does not serve, and any notFound() of a page. A Server Component, in the
 * reader's language (the `lang` cookie, else the browser's), rendered inside the root layout.
 */
export default async function NotFound() {
  const { t } = await getT();
  return (
    <Page>
      <PageHeader title={t("common.notFound.title")} lead={t("common.notFound.lead")} />
      <div className="flex max-w-[68ch] flex-col items-start gap-4">
        <p className="text-ink-2">{t("common.notFound.hint")}</p>
        <Link href="/" className={buttonVariants()}>{t("common.notFound.back")}</Link>
      </div>
    </Page>
  );
}
