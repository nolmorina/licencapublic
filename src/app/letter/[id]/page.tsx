import type { Metadata } from "next";
import Link from "next/link";
import { Notice, Page, PageHeader } from "@/components/shared/layout";
import { buttonVariants } from "@/components/ui/button";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("holder.publicPage.metaTitle"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

/**
 * What a normal phone camera opens from a holder letter's code: `/letter/<licence id>#k=<key>`.
 * A server component with no script of its own: the fragment (the key) never reaches the server,
 * and nothing on this page reads it, stores it or puts it in a request. It only says to use the app.
 * The licence id in the path is not looked up either.
 */
export default async function LetterPage() {
  const { t } = await getT();
  return (
    <Page>
      <PageHeader title={t("holder.publicPage.title")} lead={t("holder.publicPage.lead")} />
      <div className="flex max-w-[68ch] flex-col gap-6">
        <p className="type-body-lg">{t("holder.publicPage.how")}</p>
        <Notice tone="neutral">{t("holder.publicPage.private")}</Notice>
        <p className="text-ink-2">{t("holder.publicPage.check")}</p>
        <div>
          <Link href="/" className={buttonVariants({ variant: "secondary" })} rel="noreferrer">{t("holder.publicPage.checkAction")}</Link>
        </div>
      </div>
    </Page>
  );
}
