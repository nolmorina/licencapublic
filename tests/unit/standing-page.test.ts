/**
 * The pure helpers of the good-standing page (`/c/[id]`) and its printed sheet:
 * src/components/standing/standing-model.ts, doc-text.ts and standing-fields.ts.
 */
import { describe, expect, it } from "vitest";
import { docText } from "@/components/standing/doc-text";
import { certificateRows, ageText, measureLine, measuresNoticeTitle, professionText } from "@/components/standing/standing-fields";
import {
  ageForm, chooseDocLanguage, formatDocDate, keyFromHash, kosovoDay, statedMeasures, threeMonthsEnd,
} from "@/components/standing/standing-model";
import { MEASURE_CATEGORIES } from "@/lib/licence/measure";
import { olderThanThreeMonths, standingAgeDays } from "@/lib/licence/standing";
import type { LicencePayload } from "@/lib/licence/types";

const KEY = "A".repeat(42) + "E"; // 43 characters of base64url, 32 bytes

describe("document language", () => {
  it("follows the receiving authority unless the site is in Albanian", () => {
    expect(chooseDocLanguage("de", "en")).toBe("de");
    expect(chooseDocLanguage("en", "en")).toBe("en");
    expect(chooseDocLanguage("de", "sq")).toBe("sq");
    expect(chooseDocLanguage("en", "sq")).toBe("sq");
  });
  it("is English when the authority is not known", () => {
    expect(chooseDocLanguage(null, "en")).toBe("en");
    expect(chooseDocLanguage(undefined, "en")).toBe("en");
  });
});

describe("dates", () => {
  it("formats German dates as German", () => {
    expect(formatDocDate("de", "2026-11-27")).toBe("27. November 2026");
    expect(formatDocDate("de", "2027-03-01")).toBe("1. März 2027");
  });
  it("formats English and Albanian dates as the site does", () => {
    expect(formatDocDate("en", "2026-11-27")).toBe("27 November 2026");
    expect(formatDocDate("sq", "2026-11-27")).toBe("27 nëntor 2026");
  });
  it("leaves what is not a date alone", () => {
    expect(formatDocDate("de", "nonsense")).toBe("nonsense");
  });
  it("takes the Kosovo day of an instant", () => {
    expect(kosovoDay("2026-11-27T23:30:00Z")).toBe("2026-11-28"); // 00:30 in Kosovo (CET)
    expect(kosovoDay("2026-07-01T21:59:00Z")).toBe("2026-07-01"); // 23:59 in Kosovo (CEST)
    expect(kosovoDay("2026-07-01")).toBe("2026-07-01");
  });
});

describe("the three months", () => {
  it("ends three calendar months after the Kosovo day of issue", () => {
    expect(threeMonthsEnd("2026-11-27T10:00:00Z")).toBe("2027-02-27");
    expect(threeMonthsEnd("2026-08-15T10:00:00Z")).toBe("2026-11-15");
  });
  it("is clamped to the end of a shorter month", () => {
    expect(threeMonthsEnd("2026-11-30T10:00:00Z")).toBe("2027-02-28");
    expect(threeMonthsEnd("2027-11-30T10:00:00Z")).toBe("2028-02-29");
    expect(threeMonthsEnd("2026-05-31T10:00:00Z")).toBe("2026-08-31");
  });
  it("agrees with the verifier's caution: the last day is still within, the next is not", () => {
    for (const issued of ["2026-11-27T10:00:00Z", "2026-11-30T10:00:00Z", "2026-03-31T10:00:00Z"]) {
      const end = threeMonthsEnd(issued);
      expect(olderThanThreeMonths(issued, new Date(`${end}T12:00:00Z`))).toBe(false);
      const next = new Date(`${end}T12:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      expect(olderThanThreeMonths(issued, next)).toBe(true);
    }
  });
});

describe("age line", () => {
  it("chooses the form", () => {
    expect(ageForm(0)).toBe("today");
    expect(ageForm(-1)).toBe("today");
    expect(ageForm(1)).toBe("one");
    expect(ageForm(41)).toBe("many");
  });
  it("reads in each language", () => {
    expect(ageText(docText("en"), 41)).toBe("Issued 41 days ago");
    expect(ageText(docText("en"), 1)).toBe("Issued 1 day ago");
    expect(ageText(docText("de"), 41)).toBe("Vor 41 Tagen ausgestellt");
    expect(ageText(docText("sq"), 0)).toBe("Lëshuar sot");
    expect(standingAgeDays("2026-10-17T10:00:00Z", new Date("2026-11-27T10:00:00Z"))).toBe(41);
  });
});

describe("key in the fragment", () => {
  it("takes a whole key only", () => {
    expect(keyFromHash(`#k=${KEY}`)).toBe(KEY);
    expect(keyFromHash("")).toBe("");
    expect(keyFromHash("#k=")).toBe("");
    expect(keyFromHash(`#k=${KEY.slice(1)}`)).toBe("");
    expect(keyFromHash(`#k=${KEY}&x=1`)).toBe("");
    expect(keyFromHash(`#x=${KEY}`)).toBe("");
  });
});

describe("certificate texts", () => {
  const nurse = {
    holderName: "Arta Krasniqi", licenceNumber: "OIK-100001", profession: "nurse", specialty: undefined,
    validFrom: "2025-01-01", validUntil: "2030-01-01",
  } as unknown as LicencePayload;
  const surgeon = { ...nurse, licenceNumber: "OMK-100001", profession: "specialist_doctor", specialty: "general_surgery" } as unknown as LicencePayload;

  it("names the chamber and the profession in German", () => {
    const de = docText("de");
    expect(de.chamber("oik")).toBe("Kammer der Pflegefachpersonen des Kosovo (OIK)");
    expect(de.chamber("omk")).toBe("Ärztekammer des Kosovo (OMK)");
    expect(professionText(de, surgeon)).toBe("Fachärztin/Facharzt (Allgemeinchirurgie)");
    expect(de.t("statement", { chamber: de.chamber("omk") })).toMatch(/^Die Ärztekammer des Kosovo \(OMK\) bestätigt/);
    expect(de.t("title")).toBe("Unbedenklichkeitsbescheinigung (Certificate of Good Standing)");
  });

  it("uses the site's words for English and Albanian", () => {
    expect(docText("en").chamber("oik")).toBe("Kosovo Chamber of Nurses");
    expect(docText("sq").chamber("omk")).toBe("Oda e Mjekëve të Kosovës");
    expect(docText("en").t("title")).toBe("Certificate of good standing");
    expect(docText("sq").t("title")).toBe("Vërtetim i gjendjes së mirë profesionale");
  });

  it("names the authority: its own name, 'other' translated, an unknown id as unlisted", () => {
    expect(docText("en").recipient("de-bw-rp-stuttgart")).toBe("Regierungspräsidium Stuttgart");
    expect(docText("de").recipient("other")).toBe("Andere Behörde");
    expect(docText("sq").recipient("other")).toBe("Autoritet tjetër");
    expect(docText("en").recipient("gone-from-list")).toBe("An authority no longer on the chamber's list");
  });

  it("leaves no placeholder unfilled", () => {
    for (const lang of ["de", "en", "sq"] as const) {
      const doc = docText(lang);
      const facts = { issuer: "omk" as const, licence: surgeon, recipient: "de-bw-rp-stuttgart", issued: "2026-10-17T10:00:00Z", ageDays: 41, measures: [] };
      for (const row of certificateRows(doc, facts, { withAge: true })) expect(row.value).not.toMatch(/[{}]/);
      expect(doc.t("statement", { chamber: doc.chamber("omk") })).not.toMatch(/[{}]/);
    }
  });

  it("lists the particulars; paper leaves out the age", () => {
    const facts = { issuer: "oik" as const, licence: nurse, recipient: "de-bw-rp-stuttgart", issued: "2026-10-17T10:00:00Z", ageDays: 41, measures: [] };
    const page = certificateRows(docText("en"), facts, { withAge: true });
    expect(page.map((r) => r.id)).toEqual(["holder", "profession", "number", "licenceValidity", "chamber", "country", "legalBasis", "recipient", "issued", "age", "validity"]);
    const value = (id: string) => page.find((r) => r.id === id)?.value;
    expect(value("holder")).toBe("Arta Krasniqi");
    expect(value("country")).toBe("Republic of Kosovo");
    expect(value("legalBasis")).toBe("Law No. 04/L-150 on Chambers of Healthcare Professionals");
    expect(value("issued")).toBe("17 October 2026");
    expect(value("age")).toBe("Issued 41 days ago");
    expect(value("validity")).toBe("Valid for three months from the date of issue, until 17 January 2027");
    const paper = certificateRows(docText("de"), facts, { withAge: false });
    expect(paper.some((r) => r.id === "age")).toBe(false);
    expect(paper.find((r) => r.id === "validity")?.value).toBe("Gültig drei Monate ab dem Ausstellungsdatum, bis zum 17. Januar 2027");
  });
});

describe("stated measures (statement v2)", () => {
  it("keeps the certificate's order: oldest decision first, ties as they came", () => {
    const list = [
      { measure: "fine" as const, decided: "2026-11-03" },
      { measure: "critique" as const, decided: "2026-09-01" },
      { measure: "apology_to_patient" as const, decided: "2026-11-03" },
    ];
    expect(statedMeasures(list).map((m) => m.measure)).toEqual(["critique", "fine", "apology_to_patient"]);
    expect(statedMeasures(null)).toEqual([]);
    expect(statedMeasures(undefined)).toEqual([]);
  });

  it("names all seven kinds in every document language", () => {
    for (const lang of ["de", "en", "sq"] as const) {
      const doc = docText(lang);
      for (const kind of MEASURE_CATEGORIES) {
        const name = doc.measure(kind);
        expect(name).not.toBe(`measure.${kind}`);
        expect(name).not.toMatch(/[{}]/);
      }
    }
    expect(docText("de").measure("critique")).toBe("Rüge");
    expect(docText("de").measure("public_critique")).toBe("Öffentliche Rüge");
    expect(docText("de").measure("fine")).toBe("Geldbuße");
    expect(docText("en").measure("apology_to_patient")).toBe("Apology to the patient");
    expect(docText("sq").measure("collegial_recommendation")).toBe("Rekomandim kolegial");
  });

  it("writes one measure as kind and date of decision", () => {
    const m = { measure: "mandatory_training" as const, decided: "2026-11-03" };
    expect(measureLine(docText("de"), m)).toBe("Verpflichtende Fortbildung, beschlossen am 3. November 2026");
    expect(measureLine(docText("en"), m)).toBe("Mandatory additional training, decided on 3 November 2026");
    expect(measureLine(docText("sq"), m)).toBe("Trajnim i detyrueshëm shtesë, vendosur më 3 nëntor 2026");
  });

  it("counts them for the notice", () => {
    expect(measuresNoticeTitle(docText("en"), 1)).toBe("1 measure of the Ethical Council in force");
    expect(measuresNoticeTitle(docText("en"), 2)).toBe("2 measures of the Ethical Council in force");
    expect(measuresNoticeTitle(docText("de"), 3)).toBe("3 Maßnahmen des Ethikrates in Kraft");
  });

  it("has a verdict line that does not read as clean when measures are in force", () => {
    expect(docText("en").t("verdict.current_measuresOne")).toBe("Valid today · 1 measure in force");
    expect(docText("en").t("verdict.current_measures", { n: 2 })).toBe("Valid today · 2 measures in force");
    expect(docText("de").t("verdict.current_measures", { n: 2 })).toBe("Heute gültig · 2 Maßnahmen in Kraft");
    expect(docText("sq").t("verdict.current_measuresOne")).toBe("I vlefshëm sot · 1 masë në fuqi");
  });

  it("states the scope, and no longer says that no procedure is open", () => {
    for (const lang of ["de", "en", "sq"] as const) {
      const doc = docText(lang);
      for (const key of ["statement", "measuresNone", "measuresIntro", "measuresScope"] as const) {
        expect(doc.t(key, { chamber: doc.chamber("oik") })).not.toMatch(/[{}]/);
      }
    }
    expect(docText("en").t("statement", { chamber: "X" })).not.toMatch(/procedure is open|no disciplinary/i);
    expect(docText("de").t("statement", { chamber: "X" })).not.toMatch(/anhängig/);
    expect(docText("en").t("measuresScope")).toMatch(/procedure in which no measure has been decided is not stated/);
  });
});
