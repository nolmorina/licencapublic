/**
 * The particulars a certificate of good standing shows, once, for the page's detail list and the
 * printed sheet. Holder, profession, number and validity come from the licence verified just now
 * (`StandingResult.licence`), never from anywhere else.
 */
import type { IssuerId } from "@/lib/licence/profile";
import type { LicencePayload } from "@/lib/licence/types";
import type { DocText } from "./doc-text";
import { ageForm, kosovoDay, threeMonthsEnd, type StatedMeasure } from "./standing-model";

export interface CertificateFacts {
  issuer: IssuerId;
  licence: LicencePayload;
  /** The recipient id from the certificate. */
  recipient: string;
  /** The instant of issue. */
  issued: string;
  ageDays: number | null;
  /** The measures of the Ethical Council the certificate states as in force (from the opened certificate), oldest first; empty for none. */
  measures: StatedMeasure[];
}

export interface CertificateRow {
  id: string;
  label: string;
  value: string;
  /** How the value is set: the holder's name, an id in monospace, or emphasised. */
  kind?: "name" | "mono" | "strong";
  /** Not translated (a name, a number, an authority's own name). */
  noTranslate?: boolean;
  /** Spans both columns on the sheet. */
  wide?: boolean;
}

export function professionText(doc: DocText, licence: Pick<LicencePayload, "profession" | "specialty">): string {
  const profession = doc.profession(licence.profession);
  return licence.specialty ? doc.t("withSpecialty", { profession, specialty: doc.specialty(licence.specialty) }) : profession;
}

export function ageText(doc: DocText, days: number): string {
  const form = ageForm(days);
  return form === "today" ? doc.t("ageToday") : form === "one" ? doc.t("ageOne") : doc.t("ageMany", { n: days });
}

/** `withAge`: the page shows how old the certificate is today; paper does not (it would be out of date tomorrow). */
export function certificateRows(doc: DocText, facts: CertificateFacts, { withAge }: { withAge: boolean }): CertificateRow[] {
  const { licence } = facts;
  const rows: CertificateRow[] = [
    { id: "holder", label: doc.t("field.holder"), value: licence.holderName, kind: "name", noTranslate: true },
    { id: "profession", label: doc.t("field.profession"), value: professionText(doc, licence) },
    { id: "number", label: doc.t("field.licenceNumber"), value: licence.licenceNumber, kind: "mono", noTranslate: true },
    { id: "licenceValidity", label: doc.t("field.licenceValidity"), value: doc.t("licenceRange", { from: doc.date(licence.validFrom), until: doc.date(licence.validUntil) }) },
    { id: "chamber", label: doc.t("field.chamber"), value: doc.chamber(facts.issuer) },
    { id: "country", label: doc.t("field.country"), value: doc.t("country") },
    { id: "legalBasis", label: doc.t("field.legalBasis"), value: doc.t("legalBasis"), wide: true },
    { id: "recipient", label: doc.t("field.recipient"), value: doc.recipient(facts.recipient), kind: "strong", noTranslate: facts.recipient !== "other", wide: true },
    { id: "issued", label: doc.t("field.issued"), value: doc.date(kosovoDay(facts.issued)) },
  ];
  if (withAge && facts.ageDays !== null) rows.push({ id: "age", label: doc.t("field.age"), value: ageText(doc, facts.ageDays) });
  rows.push({ id: "validity", label: doc.t("field.validity"), value: doc.t("validFor", { date: doc.date(threeMonthsEnd(facts.issued)) }), kind: "strong", wide: !withAge });
  return rows;
}

/** "Critique, decided on 3 November 2026": one stated measure in the document language. */
export function measureLine(doc: DocText, m: StatedMeasure): string {
  return doc.t("measureItem", { measure: doc.measure(m.measure), date: doc.date(m.decided) });
}

/** The heading of the stated measures: "1 measure of the Ethical Council in force" or "{n} measures …". */
export function measuresNoticeTitle(doc: DocText, n: number): string {
  return n === 1 ? doc.t("measuresNotice.titleOne") : doc.t("measuresNotice.title", { n });
}
