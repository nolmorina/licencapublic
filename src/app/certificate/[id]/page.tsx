import type { Metadata } from "next";
import { CertificateView } from "@/components/certificate/certificate-view";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("documents.page.metaTitle") };
}

function decode(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** The printable certificate and badge of one licence. The TAR id arrives URL-encoded or not; `?doc=badge` opens the badge. */
export default async function CertificatePage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  return <CertificateView tarId={decode(id)} initialFormat={query.doc === "badge" ? "badge" : "certificate"} />;
}
