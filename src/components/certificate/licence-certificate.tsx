"use client";

import type { CSSProperties, ReactNode } from "react";
import { Field } from "@/components/shared/layout";
import { HashSeal } from "@/components/shared/hash-seal";
import { Mark } from "@/components/site/seal";
import { useI18n } from "@/i18n/provider";
import { ISSUERS } from "@/lib/licence/profile";
import type { LicencePayload } from "@/lib/licence/types";
import { STATUS_LOOK } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import {
  Bi, Guilloche, QrCode, Stacked, both, bothDate, bothDated, bothProfession, bothSpecialty, documentIssuer,
  documentStatus, hexGroups, isDate, numberPlaceholder, useDocumentLinks, useLedgerFingerprint, useToday,
} from "./document-parts";
import { s } from "./document-parts";

/**
 * CONTRACT (do not change the props): the certificate as a document. Used full-size on
 * /certificate/[id] (printable A4) and scaled down as the live preview on the issuing form.
 * Before a licence is issued there is no TAR id: then `tarId` is undefined, there is no seal and
 * the QR area is an outlined box. Fields the issuer has not typed yet arrive as empty strings and
 * show as faint placeholders.
 *
 * The sheet is A4 portrait and is its own size container: every measure inside is in millimetres
 * of the sheet (documents.module.css), so it looks the same at any width and prints at 1:1 when
 * it is 210mm wide. It is bilingual, Albanian then English, whatever the reader's language.
 *
 * The letterhead is the issuing chamber's, found from the licence number's prefix (on the issuing
 * form's preview, before a number is typed, from the profession; failing both, the nurses'). A
 * specialist doctor's specialty is a field of its own: the particulars are then seven, laid out on
 * the sheet's 12-column grid as three over four instead of three over three.
 */
export interface LicenceCertificateProps {
  licence: Pick<LicencePayload, "licenceNumber" | "holderName" | "profession" | "status" | "validFrom" | "validUntil">
    /** A specialist doctor's specialty. The issuing form's empty choice ("") shows no field. */
    & { specialty?: LicencePayload["specialty"] | "" };
  /** Set once the licence is registered; the QR code encodes its verification link. */
  tarId?: string;
  version?: number;
  className?: string;
}

export function LicenceCertificate(props: LicenceCertificateProps) {
  return <CertificateSheet {...props} />;
}

/** The tone colours the not-in-force band uses, as custom properties. */
export const TONE_VARS: Record<string, CSSProperties> = {
  valid: { "--tone": "var(--valid)", "--tone-ink": "var(--valid-ink)" } as CSSProperties,
  caution: { "--tone": "var(--caution)", "--tone-ink": "var(--caution-ink)" } as CSSProperties,
  danger: { "--tone": "var(--danger)", "--tone-ink": "var(--danger-ink)" } as CSSProperties,
  neutral: { "--tone": "var(--neutral)", "--tone-ink": "var(--neutral-ink)" } as CSSProperties,
};

/**
 * The sheet itself. `fingerprint` is the checksum of the version shown, as read from the ledger;
 * the page that verified the licence passes it. When it is left undefined and a `tarId` is given,
 * the sheet verifies the licence itself to find it; null means there is none (no seal is drawn).
 */
export function CertificateSheet({ licence, tarId, version, className, fingerprint }: LicenceCertificateProps & { fingerprint?: string | null }) {
  const { t, locale } = useI18n();
  const today = useToday();
  const links = useDocumentLinks(tarId, licence.licenceNumber);
  const hex = useLedgerFingerprint(tarId, version, tarId ? fingerprint : null);

  const holder = licence.holderName.trim();
  const number = licence.licenceNumber.trim();
  const issuer = ISSUERS[documentIssuer(licence)];
  const blankNumber = numberPlaceholder(issuer.id);
  const profession = bothProfession(licence.profession);
  const specialty = bothSpecialty(licence.specialty);
  // Six particulars sit three over three; with a specialty, three over four.
  const lower = specialty ? s.fieldQuarter : s.fieldThird;
  const status = documentStatus(licence);
  const look = STATUS_LOOK[status];
  const StatusIcon = look.icon;
  const inForce = status === "active";
  const statusWords = both(`common.status.${status}`);
  const docNumber = number ? (version !== undefined ? `${number}/${version}` : number) : null;

  const dateValue = (iso: string) =>
    isDate(iso)
      ? <Stacked text={bothDate(iso)} enClassName={s.fieldEn} />
      : <Placeholder><Bi text={both("documents.certificate.datePlaceholder")} /></Placeholder>;

  return (
    <article
      aria-label={holder ? t("documents.certificate.documentLabel", { holder }) : t("documents.certificate.previewLabel")}
      className={cn(s.sheet, className)}
      style={TONE_VARS[look.tone]}
    >
      <div className={s.page}>
        {/* Letterhead and document number */}
        <header className={s.head}>
          <div className={s.issuer}>
            <Mark className={s.mark} />
            <div>
              <p lang="sq" className={s.issuerSq}>{issuer.name.sq}</p>
              <p lang="en" className={s.issuerEn}>{issuer.name.en}</p>
            </div>
          </div>
          <div className={s.docNo}>
            <p className={s.docNoLabel}><Bi text={both("documents.certificate.docNumber")} sepClassName={s.sep} /></p>
            <p className={cn(s.docNoValue, s.mono)} translate="no">{docNumber ?? <Placeholder>{blankNumber}</Placeholder>}</p>
          </div>
        </header>

        {hex ? <Guilloche hex={hex} width={174} height={6} className={s.band} /> : <div aria-hidden="true" className={s.bandRule} />}

        {/* The free height of the sheet is shared out evenly between the four blocks: letterhead,
            holder, particulars and verification. The gaps give way when a not-in-force band
            needs the room. */}
        <div aria-hidden="true" className={s.gap} />

        {/* Title and holder */}
        <p className={s.title}><Bi text={both("documents.certificate.title")} sepClassName={s.sep} /></p>
        <p className={s.name}>{holder || <Placeholder><span lang="sq">{both("documents.certificate.holderPlaceholder").sq}</span></Placeholder>}</p>
        <p className={s.statement}>
          <Stacked text={both(inForce ? "documents.certificate.statement" : "documents.certificate.statementNotInForce")} />
        </p>

        {/* Not in force: stated across the face, in words, in both languages. */}
        {!inForce && (
          <div className={s.void}>
            <div className={s.voidInner}>
              <StatusIcon aria-hidden="true" className={s.voidIcon} strokeWidth={1.75} />
              <p className={s.voidText}>
                <span className={s.voidStatus}><Bi text={statusWords} /></span>
                <span className={s.voidLine}><Bi text={both("documents.certificate.notInForce")} /></span>
                <span className={s.voidDetail}><Stacked text={both("documents.certificate.notInForceDetail")} /></span>
              </p>
            </div>
          </div>
        )}

        <div aria-hidden="true" className={s.gap} />

        {/* Particulars: who and what on the first row, status and validity below. */}
        <div className={s.fields}>
          <Field className={cn(s.field, s.fieldThird)} label={<Stacked text={both("common.field.licenceNumber")} />}>
            {number ? <span className={s.mono} translate="no">{number}</span> : <Placeholder>{blankNumber}</Placeholder>}
          </Field>
          <Field className={cn(s.field, s.fieldThird)} label={<Stacked text={both("common.field.profession")} />}>
            {profession ? <Stacked text={profession} enClassName={s.fieldEn} /> : <Placeholder>—</Placeholder>}
          </Field>
          {specialty ? (
            <Field className={cn(s.field, s.fieldThird)} label={<Stacked text={both("common.field.specialty")} />}>
              <Stacked text={specialty} enClassName={s.fieldEn} />
            </Field>
          ) : null}
          <Field className={cn(s.field, specialty ? lower : s.fieldThird)} label={<Stacked text={both("common.field.status")} />}>
            <span className={s.statusValue} style={inForce ? undefined : { color: "var(--tone-ink)" }}>
              <StatusIcon aria-hidden="true" className={s.statusIcon} strokeWidth={1.75} />
              <span><Stacked text={statusWords} enClassName={inForce ? s.fieldEn : undefined} /></span>
            </span>
          </Field>
          <Field className={cn(s.field, lower)} label={<Stacked text={both("common.field.validFrom")} />}>{dateValue(licence.validFrom)}</Field>
          <Field className={cn(s.field, lower)} label={<Stacked text={both("common.field.validUntil")} />}>{dateValue(licence.validUntil)}</Field>
          <Field className={cn(s.field, lower)} label={<Stacked text={both("documents.certificate.registerVersion")} />}>
            {version !== undefined ? <span>{version}</span> : <Placeholder>—</Placeholder>}
          </Field>
        </div>

        <div aria-hidden="true" className={s.gap} />

        {/* Verification */}
        <section className={s.verify}>
          <div className={s.seal}>
            {hex && (
              <>
                <HashSeal hash={hex} tone="neutral" size={160} decorative />
                <Mark className={s.sealMark} />
              </>
            )}
          </div>

          <div className={s.verifyText}>
            <div>
              <p className={s.verifyTitle}><Bi text={both("documents.certificate.verifyTitle")} sepClassName={s.sep} /></p>
              <p className={s.verifyLead}><Bi text={both("documents.certificate.verifyLead")} sepClassName={s.sep} /></p>
              {links.short ? (
                <a href={links.short.href} className={cn(s.shortLink, s.mono)} translate="no">{links.short.text}</a>
              ) : (
                <span className={cn(s.shortLink, s.mono)}><Placeholder>…/n/{blankNumber}</Placeholder></span>
              )}
            </div>
            <div>
              <p className={s.smallLabel}><Bi text={both("documents.certificate.fingerprint")} sepClassName={s.sep} /></p>
              {hex ? (
                <p className={cn(s.hex, s.mono)} translate="no">
                  {hexGroups(hex).map((g, i) => <span key={i}>{g}</span>)}
                </p>
              ) : (
                <p className={s.note}><Bi text={both("documents.certificate.fingerprintPending")} /></p>
              )}
            </div>
            <p className={s.note}><Stacked text={both("documents.certificate.verifyNote")} /></p>
          </div>

          {links.full ? (
            <QrCode value={links.full} label={t("documents.certificate.qrLabel")} lang={locale} className={s.qr} />
          ) : (
            <div className={s.qrPending}><span><Stacked text={both("documents.certificate.qrPending")} /></span></div>
          )}
        </section>

        <footer className={s.footer}>
          <p>{today ? <Stacked text={bothDated("documents.certificate.printedOn", today)} /> : null}</p>
          <p><Stacked text={both("documents.certificate.demo")} /></p>
        </footer>
      </div>
    </article>
  );
}

/** A value not filled in yet: faint on the sheet, "not yet filled in" to a screen reader. */
function Placeholder({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return (
    <span className={s.placeholder}>
      <span aria-hidden="true">{children}</span>
      <span className="sr-only">{t("documents.certificate.blank")}</span>
    </span>
  );
}
