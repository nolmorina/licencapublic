import { describe, expect, it } from "vitest";
import { splitRecords } from "@/components/issuer/licence-helpers";

describe("splitRecords: where one pasted licence ends and the next begins", () => {
  it("starts a licence at each line that begins with the mark", () => {
    expect(splitRecords("* OIK-1; A B; nurse\n* OIK-2; C D; midwife")).toEqual(["OIK-1; A B; nurse", "OIK-2; C D; midwife"]);
  });

  it("joins a line without the mark to the licence above it", () => {
    const text = "* OIK-100010; Maria Theresa Shqiponja\nKrasniqi-Berisha; nurse;\n  2026-11-24; 2031-11-23\n\n* OIK-100011; C D; midwife";
    expect(splitRecords(text)).toEqual([
      "OIK-100010; Maria Theresa Shqiponja Krasniqi-Berisha; nurse; 2026-11-24; 2031-11-23",
      "OIK-100011; C D; midwife",
    ]);
  });

  it("reads text with no mark at all as one licence per line (a spreadsheet)", () => {
    expect(splitRecords("OIK-1\tA B\tnurse\r\n\r\nOIK-2\tC D\tmidwife\n")).toEqual(["OIK-1\tA B\tnurse", "OIK-2\tC D\tmidwife"]);
  });

  it("accepts a bullet, a mark without a space, and an unmarked first line", () => {
    expect(splitRecords("number; holder\n*OIK-1; A B\n • OIK-2; C D")).toEqual(["number; holder", "OIK-1; A B", "OIK-2; C D"]);
  });

  it("drops a mark with nothing after it, and returns nothing for empty text", () => {
    expect(splitRecords("* \n* OIK-1; A B")).toEqual(["OIK-1; A B"]);
    expect(splitRecords(" \n")).toEqual([]);
  });
});
