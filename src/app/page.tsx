import { VerifyHome } from "@/components/verify/verify-home";

/**
 * The public register's front door: check a licence by number, by file, or by QR code.
 * `?number=` (set by the short link `/n/<number>` for an unknown number) prefills the lookup.
 */
export default async function Home({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const { number } = await searchParams;
  const initial = typeof number === "string" ? number.slice(0, 32) : "";
  return <VerifyHome key={initial} initialNumber={initial} />;
}
