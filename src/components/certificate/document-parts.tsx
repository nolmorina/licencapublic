"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import QRCode from "qrcode";
import { formatDate, translate, type MessageKey, type Vars } from "@/i18n";
import { getConfig, shortVerifyUrl, verifyInBrowser, verifyPath, verifyUrl } from "@/lib/client/api";
import {
  ISSUERS, LICENCE_NUMBER_PATTERN, SPECIALTIES, issuerOfNumber, issuerOfProfession,
  type IssuerId, type Specialty,
} from "@/lib/licence/profile";
import { PROFESSIONS, isExpired, isNotYetValid, todayDate, type LicencePayload } from "@/lib/licence/types";
import { hexDigits, type DisplayStatus } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import "./documents.css";

/**
 * Shared by the certificate and the badge.
 *
 * Both documents are printed in Albanian and English at once, whatever language the reader has
 * chosen for the site: the same sheet is shown to a clinic in Kosovo and to an employer abroad.
 * Every fragment carries its own `lang`.
 */
export interface Bilingual {
  sq: string;
  /** Null when the English text is the same as the Albanian (a name, a number). */
  en: string | null;
}

export function both(key: MessageKey, vars?: Vars): Bilingual {
  const sq = translate("sq", key, vars);
  const en = translate("en", key, vars);
  return { sq, en: en === sq ? null : en };
}

/** The one date format of the documents: the long form, "24 nëntor 2026" / "24 November 2026". */
export function bothDate(isoDate: string): Bilingual {
  return { sq: formatDate("sq", isoDate), en: formatDate("en", isoDate) };
}

/** A sentence with a {date} in it, the date written in each language. */
export function bothDated(key: MessageKey, isoDate: string): Bilingual {
  return {
    sq: translate("sq", key, { date: formatDate("sq", isoDate) }),
    en: translate("en", key, { date: formatDate("en", isoDate) }),
  };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = (value: string | undefined) => typeof value === "string" && ISO_DATE.test(value);

/** Like `displayStatus`, but a validity date the issuer has not typed yet counts for nothing. */
export function documentStatus(licence: Pick<LicencePayload, "status" | "validUntil"> & Partial<Pick<LicencePayload, "validFrom">>): DisplayStatus {
  if (licence.status === "suspended" || licence.status === "revoked") return licence.status;
  if (isDate(licence.validUntil) && isExpired(licence)) return "expired";
  if (licence.validFrom && isDate(licence.validFrom) && isNotYetValid({ validFrom: licence.validFrom })) return "not_yet_valid";
  return "active";
}

const noSubscription = () => () => {};

/**
 * Class names of documents.css: `s.sheet` is "lc-sheet". The stylesheet is plain global CSS with
 * prefixed names, because this project's Turbopack CSS rule does not build CSS modules.
 */
export const s: Record<string, string> = new Proxy({}, { get: (_, name) => `lc-${String(name)}` });

/** Today's date, known only in the browser (empty while rendering on the server). */
export function useToday(): string {
  return useSyncExternalStore(noSubscription, () => todayDate(), () => "");
}

/**
 * The chamber a document speaks for: from the licence number's prefix, else (on the issuing
 * form's live preview, before a number is typed) from the profession, else the nurses.
 */
export function documentIssuer(licence: { licenceNumber: string; profession: string }): IssuerId {
  return issuerOfNumber(licence.licenceNumber.trim()) ?? issuerOfProfession(licence.profession) ?? "oik";
}

/** "OMK-000000": the faint placeholder of a number not typed yet, in the chamber's own form. */
export function numberPlaceholder(issuer: IssuerId): string {
  return `${ISSUERS[issuer].numberPrefix}-000000`;
}

/** The profession in both languages, or null when it is not (yet) a known one. */
export function bothProfession(profession: unknown): Bilingual | null {
  return typeof profession === "string" && (PROFESSIONS as readonly string[]).includes(profession)
    ? both(`common.profession.${profession as (typeof PROFESSIONS)[number]}`)
    : null;
}

/** A specialist doctor's specialty in both languages, or null when there is none. */
export function bothSpecialty(specialty: unknown): Bilingual | null {
  return typeof specialty === "string" && (SPECIALTIES as readonly string[]).includes(specialty)
    ? both(`common.specialty.${specialty as Specialty}`)
    : null;
}

/**
 * The two links a document carries: the full verification link (in the QR code) and the short
 * one printed as text, host and `/n/<licence number>` without the scheme.
 */
export function useDocumentLinks(tarId: string | undefined, licenceNumber: string): { full: string | null; short: { href: string; text: string } | null } {
  const [cfg, setCfg] = useState<{ publicBaseUrl: string } | null>(null);
  useEffect(() => {
    let live = true;
    getConfig().then(
      (c) => { if (live) setCfg({ publicBaseUrl: c.publicBaseUrl }); },
      () => { if (live) setCfg({ publicBaseUrl: "" }); },
    );
    return () => { live = false; };
  }, []);
  if (!cfg) return { full: null, short: null };
  const full = tarId ? (cfg.publicBaseUrl ? verifyUrl(cfg, tarId) : `${window.location.origin}${verifyPath(tarId)}`) : null;
  const number = licenceNumber.trim();
  const href = LICENCE_NUMBER_PATTERN.test(number) ? shortVerifyUrl(cfg, number) : null;
  const short = href ? { href, text: href.replace(/^https?:\/\//, "") } : null;
  return { full, short };
}

/**
 * The fingerprint the seal and the guilloché are drawn from, when the caller did not pass one:
 * the current version is verified in this browser, and its fingerprint is used only when it
 * matches the ledger and is the version shown. Undefined `provided` means "look it up".
 */
export function useLedgerFingerprint(tarId: string | undefined, version: number | undefined, provided: string | null | undefined): string | null {
  const [found, setFound] = useState<{ tarId: string; hash: string | null } | null>(null);
  const lookUp = provided === undefined && !!tarId;
  useEffect(() => {
    if (!lookUp || !tarId) return;
    let live = true;
    verifyInBrowser(tarId).then(
      (r) => {
        const proof = r.latest;
        const usable = proof && proof.match && (version === undefined || proof.version === version);
        if (live) setFound({ tarId, hash: usable ? proof.onChain : null });
      },
      () => { if (live) setFound({ tarId, hash: null }); },
    );
    return () => { live = false; };
  }, [lookUp, tarId, version]);
  if (provided !== undefined) return hexDigits(provided);
  return found && found.tarId === tarId ? hexDigits(found.hash) : null;
}

/** "7d3b 319a … ": the 64 characters as 16 groups of 4. */
export function hexGroups(hex: string): string[] {
  return Array.from({ length: 16 }, (_, g) => hex.slice(g * 4, g * 4 + 4));
}

/**
 * The QR code's modules (error correction M), row by row: `dark[row * size + col]`. The quiet zone
 * (4 modules) is not included. Null when the value cannot be encoded.
 */
export function qrModules(value: string): { size: number; dark: ArrayLike<number | boolean> } | null {
  try {
    const { modules } = QRCode.create(value, { errorCorrectionLevel: "M" });
    return { size: modules.size, dark: modules.data };
  } catch {
    return null;
  }
}

/** A QR code drawn as one SVG path, in ink on white, with the standard 4-module quiet zone. */
export function QrCode({ value, label, lang, className }: { value: string; label: string; lang?: string; className?: string }) {
  const code = useMemo(() => {
    const modules = qrModules(value);
    if (!modules) return null;
    let path = "";
    for (let row = 0; row < modules.size; row += 1) {
      for (let col = 0; col < modules.size; col += 1) {
        if (modules.dark[row * modules.size + col]) path += `M${col} ${row}h1v1h-1z`;
      }
    }
    return { size: modules.size, path };
  }, [value]);
  if (!code) return null;
  const quiet = 4;
  return (
    <svg
      role="img"
      aria-label={label}
      lang={lang}
      viewBox={`${-quiet} ${-quiet} ${code.size + quiet * 2} ${code.size + quiet * 2}`}
      shapeRendering="crispEdges"
      className={cn("block bg-white", className)}
    >
      <path d={code.path} fill="var(--ink)" />
    </svg>
  );
}

/**
 * The guilloché's strands as SVG path data in a `width` x `height` box (any unit; the documents use
 * millimetres). Pure, so the sheet and the PDF draw the same band.
 */
export function guillochePaths(hex: string, width: number, height: number): string[] {
  const b = Array.from({ length: 32 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
  const mid = height / 2;
  const steps = 1400;
  const out: string[] = [];
  // Two families of strands crossing each other, like the border of a banknote. Each family
  // has a fast wave (about 3mm long) riding on a slow one; bytes set both and the phases.
  for (let family = 0; family < 2; family += 1) {
    const o = family * 8;
    const fast = 48 + (b[o] % 24);
    const slow = 2 + (b[o + 1] % 5);
    const aFast = height * (0.2 + (b[o + 2] % 6) / 100);
    const aSlow = height * (0.1 + (b[o + 3] % 6) / 100);
    const pFast = (b[o + 4] / 255) * 2 * Math.PI;
    const pSlow = (b[o + 5] / 255) * 2 * Math.PI;
    const strands = 5 + (b[o + 6] % 3);
    const dir = family === 0 ? 1 : -1;
    for (let j = 0; j < strands; j += 1) {
      const shift = ((2 * Math.PI) / strands) * j;
      let d = "";
      for (let s = 0; s <= steps; s += 1) {
        const x = (s / steps) * width;
        const u = (x / width) * 2 * Math.PI;
        const y = mid + aFast * Math.sin(fast * u + pFast + shift) + dir * aSlow * Math.sin(slow * u + pSlow + shift / 3);
        d += `${s === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(3)}`;
      }
      out.push(d);
    }
  }
  return out;
}

/**
 * The guilloché band: interlaced waves whose frequencies, amplitudes and phases come from the
 * record's fingerprint, the same parametric idea as the Hash Seal, drawn flat across the sheet.
 * `width` and `height` are in millimetres; strokes are 0.3pt.
 */
export function Guilloche({ hex, width, height, className }: { hex: string; width: number; height: number; className?: string }) {
  const paths = useMemo(() => guillochePaths(hex, width, height), [hex, width, height]);
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className={className} fill="none">
      {paths.map((d, i) => (
        <path key={i} d={d} stroke="var(--accent)" strokeOpacity={0.6} strokeWidth={0.106} />
      ))}
    </svg>
  );
}

/** Both languages on one line, Albanian first: "Statusi / Status". */
export function Bi({ text, sepClassName }: { text: Bilingual; sepClassName?: string }) {
  return (
    <>
      <span lang="sq">{text.sq}</span>
      {text.en && (
        <>
          <span aria-hidden="true" className={sepClassName}> / </span>
          <span lang="en">{text.en}</span>
        </>
      )}
    </>
  );
}

/** Albanian first, English on the line beneath it. */
export function Stacked({ text, className, enClassName }: { text: Bilingual; className?: string; enClassName?: string }) {
  return (
    <>
      <span lang="sq" className={cn("block", className)}>{text.sq}</span>
      {text.en && <span lang="en" className={cn("block", enClassName)}>{text.en}</span>}
    </>
  );
}
