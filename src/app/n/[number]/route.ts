/**
 * The short link printed on a certificate: /n/OIK-100001 (or /n/OMK-100001) leads to the licence's
 * verification page.
 * It only looks the number up; the page it leads to does the checking, including that the licence
 * it verified carries this number.
 */
import { redirect } from "next/navigation";
import { licenceNumberSchema } from "@/lib/licence/types";
import { limitPublic } from "@/lib/server/auth/limits";
import { findByLicenceNumber } from "@/lib/server/service";

export async function GET(request: Request, { params }: { params: Promise<{ number: string }> }) {
  // The same lookup as /api/register, under the same limit.
  const limited = limitPublic(request, "reads");
  if (limited) return limited;
  const number = (await params).number.trim().toUpperCase();
  let id: string | null = null;
  if (licenceNumberSchema.safeParse(number).success) {
    try {
      id = (await findByLicenceNumber(number))?.id ?? null;
    } catch {
      id = null;
    }
  }
  // The verification page holds the licence it verifies to the number asked for (`?n=`): the lookup
  // only suggests which record to check. An unknown or unreadable number goes to the home page,
  // where the lookup explains itself.
  redirect(id ? `/v/${id}?n=${encodeURIComponent(number)}` : `/?number=${encodeURIComponent(number.slice(0, 16))}`);
}
