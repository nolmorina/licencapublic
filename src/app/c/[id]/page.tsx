import type { Metadata } from "next";
import { StandingView } from "@/components/standing/standing-view";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("standing.page.metaTitle"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The public check of a certificate of good standing: `/c/<certificate TAR id>#k=<key>`. The key is
 * in the fragment, which the browser never sends; only the view reads it, in the browser, and it
 * never leaves the page (see `StandingView`). The server sees the certificate id and nothing else.
 */
export default async function StandingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const certificateId = decode(id);
  return <StandingView key={certificateId} id={certificateId} />;
}
