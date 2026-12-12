"use client";

import { HashSeal } from "@/components/shared/hash-seal";
import { Mark } from "@/components/site/seal";
import { useI18n } from "@/i18n/provider";
import { ISSUERS } from "@/lib/licence/profile";
import type { LicencePayload } from "@/lib/licence/types";
import { STATUS_LOOK } from "@/lib/ui/verdict";
import { cn } from "@/lib/utils";
import {
  Bi, QrCode, both, bothDate, bothProfession, bothSpecialty, documentIssuer, documentStatus, isDate,
  useDocumentLinks, useLedgerFingerprint,
} from "./document-parts";
import { s } from "./document-parts";
import { TONE_VARS } from "./licence-certificate";

/**
 * The licence as a pass the size of a bank card (ID-1, 85.6 x 54 mm), for a badge or a wallet
 * inside Kosovo: issuer, holder, licence number, valid until, the QR code and a small seal. A
 * status strip appears only when the licence is not in force. The issuer row is the issuing
 * chamber's (from the number's prefix); a specialist doctor's specialty sits under the profession. Like the certificate it is its own
 * size container, bilingual, and prints at 1:1 when it is 85.6mm wide.
 */
export interface LicenceBadgeProps {
  licence: Pick<LicencePayload, "licenceNumber" | "holderName" | "profession" | "status" | "validUntil"> & Partial<Pick<LicencePayload, "validFrom" | "specialty">>;
  tarId: string;
  version?: number;
  /** The ledger's checksum of the version shown; looked up when left undefined. */
  fingerprint?: string | null;
  className?: string;
}

export function LicenceBadge({ licence, tarId, version, fingerprint, className }: LicenceBadgeProps) {
  const { t, locale } = useI18n();
  const links = useDocumentLinks(tarId, licence.licenceNumber);
  const hex = useLedgerFingerprint(tarId, version, fingerprint);
  const issuer = ISSUERS[documentIssuer(licence)];
  const profession = bothProfession(licence.profession);
  const specialty = bothSpecialty(licence.specialty);
  const status = documentStatus(licence);
  const look = STATUS_LOOK[status];
  const StatusIcon = look.icon;
  const inForce = status === "active";

  return (
    <article
      aria-label={t("documents.badge.label", { holder: licence.holderName })}
      className={cn(s.badge, className)}
      style={TONE_VARS[look.tone]}
    >
      <div className={s.card} data-void={inForce ? undefined : ""}>
        <div className={s.badgeMain}>
          <div className={s.badgeIssuer}>
            <Mark className={s.mark} />
            <p>
              <span lang="sq" className={cn("block", s.badgeIssuerSq)}>{issuer.shortName.sq}</span>
              <span lang="en" className={cn("block", s.badgeIssuerEn)}>{issuer.shortName.en}</span>
            </p>
          </div>
          <p className={s.badgeName}>{licence.holderName}</p>
          {profession && <p className={s.badgeProfession}><Bi text={profession} sepClassName={s.sep} /></p>}
          {specialty && <p className={s.badgeSpecialty}><Bi text={specialty} sepClassName={s.sep} /></p>}
          <div className={s.badgeFields}>
            <p>
              <span className={s.badgeLabel}><Bi text={both("documents.badge.licenceNo")} sepClassName={s.sep} /></span>
              <span className={cn(s.badgeNumber, s.mono)} translate="no">{licence.licenceNumber}</span>
            </p>
            {isDate(licence.validUntil) && (
              <p>
                <span className={s.badgeLabel}><Bi text={both("common.field.validUntil")} sepClassName={s.sep} /></span>
                <span className={s.badgeValue}><Bi text={bothDate(licence.validUntil)} sepClassName={s.sep} /></span>
              </p>
            )}
          </div>
        </div>

        <div className={s.badgeSide}>
          <div className={s.badgeSeal}>{hex && <HashSeal hash={hex} tone="neutral" size={30} decorative />}</div>
          <div>
            {links.full && <QrCode value={links.full} label={t("documents.certificate.qrLabel")} lang={locale} className={s.badgeQr} />}
          </div>
        </div>

        {!inForce && (
          <p className={s.badgeStrip}>
            <span>
              <StatusIcon aria-hidden="true" className={s.badgeStripIcon} strokeWidth={2} />
              <Bi text={both(`common.status.${status}`)} />
            </span>
          </p>
        )}
      </div>
    </article>
  );
}
