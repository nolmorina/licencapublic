import type { Metadata } from "next";
import { VerdictView } from "@/components/verify/verdict-view";
import { getT } from "@/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("verify.result.pageTitle"), robots: { index: false } };
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The public check of one licence. The id is a TAR id; `?proof=1` opens the evidence; `?n=<number>`
 * (set by a lookup by licence number) holds the verified licence to that number. `?t=&s=` (shown
 * from the holder's phone) are read by the view itself.
 */
export default async function VerdictPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const tarId = decode(id);
  const expectedNumber = typeof query.n === "string" && query.n.trim() ? query.n.trim().toUpperCase().slice(0, 32) : null;
  return <VerdictView key={`${tarId}|${expectedNumber ?? ""}`} id={tarId} expectedNumber={expectedNumber} initialProofOpen={query.proof === "1"} />;
}
