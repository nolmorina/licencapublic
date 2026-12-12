/**
 * English strings of the "standing" namespace: the public page of a certificate of good standing
 * (`/c/[id]`) and its printed sheet.
 *
 * `page` is the page's own chrome, in the site's language. `doc` is the certificate's text, shown and
 * printed in the language chosen on the page (German, English or Albanian); German lives in
 * `src/i18n/de/standing.ts` with the same shape. The default view uses no blockchain vocabulary;
 * proof terms appear only under `page.evidence`.
 */
export const standing = {
  page: {
    metaTitle: "Certificate of good standing",
    checking: "Checking the certificate…",
    checkingShort: "Checking…",
    checkedAt: "Checked {dateTime}",
    actionsLabel: "Actions for this certificate",
    languageLabel: "Language of the certificate",
    openLicence: "Open the licence's public page",
    checkLicence: "Check a licence",
    evidence: {
      title: "The evidence",
      titleFailed: "What was found",
      lead: "Everything below was checked in this browser, not taken from the register's word.",
      checkWallet: "The certificate's contract was deployed by the wallet of the {chamber} (its transaction no. {nonce}).",
      checkUnchanged: "The stored certificate matches the fingerprint recorded for its latest version.",
      checkOpened: "The key in this link opened the certificate, and the licence it names was checked in full, as of now.",
      certificateId: "Certificate TAR id",
      licenceId: "Licence TAR id",
      licenceTitle: "The licence",
      licenceLead: "The licence named in the certificate has its own evidence and history on its public page.",
      licenceLink: "Show the evidence of the licence",
    },
  },
  doc: {
    title: "Certificate of good standing",
    country: "Republic of Kosovo",
    legalBasis: "Law No. 04/L-150 on Chambers of Healthcare Professionals",
    /** Statement "v2": the licence was valid on the day of issue; then the measures in force (or none); then what is not stated. */
    statement: "The {chamber} confirms that, on the date of issue, the holder named below held a valid licence to practise the profession in the Republic of Kosovo.",
    measuresNone: "No measure of the chamber's Ethical Council is in force against the holder.",
    measuresIntro: "The following measures of the chamber's Ethical Council are in force against the holder:",
    measureItem: "{measure}, decided on {date}",
    measuresScope: "This certificate states decided measures in force only: a procedure in which no measure has been decided is not stated. It says nothing about criminal records.",
    /** The measures of the Ethical Council (Law No. 04/L-150, Art. 25) that leave a licence valid. */
    measure: {
      collegial_recommendation: "Collegial recommendation",
      apology_to_patient: "Apology to the patient",
      critique: "Critique",
      public_critique: "Public critique",
      mandatory_training: "Mandatory additional training",
      mandatory_treatment: "Mandatory treatment",
      fine: "Fine",
    },
    /** Under the answer of a current certificate that states measures in force. */
    measuresNotice: {
      titleOne: "1 measure of the Ethical Council in force",
      title: "{n} measures of the Ethical Council in force",
      text: "The licence is valid, and the certificate states these measures in force against the holder:",
    },
    statementTitle: "The statement",
    statementOnIssue: "What the certificate stated on {date}",
    /** The answer, by verdict. `current_old` is `current` issued more than three months ago. */
    verdict: {
      current: "In good standing today",
      /** `current` when the certificate states measures in force: it must not read as a clean record. */
      current_measuresOne: "Valid today · 1 measure in force",
      current_measures: "Valid today · {n} measures in force",
      current_old: "Current, but more than three months old",
      not_current: "No longer current",
      cancelled: "Cancelled by the chamber",
      wrong_key: "Incomplete link",
      tampered: "Altered certificate",
      untrusted: "Not issued by a chamber",
      not_found: "No such certificate",
      unverifiable: "Could not be checked",
    },
    sentence: {
      current: "The statement of the {chamber} below still holds today. The licence was checked just now and is valid.",
      current_measures: "The statement of the {chamber} below still holds today, with the measures of its Ethical Council that it states. The licence was checked just now and is valid.",
      current_old: "The statement of the {chamber} below still holds today, but the certificate was issued on {date}, more than three months ago. Many authorities accept a certificate only within three months of its issue; where that applies, ask the holder for a new one.",
      not_current: "The licence this certificate names is no longer valid, so the statement no longer holds.",
      cancelled: "The {chamber} cancelled this certificate on {date}. It no longer confirms anything.",
      wrong_key: "This link is missing its key or carries a wrong one, so the certificate cannot be opened. Ask the holder for the full link, or scan the code on the printed certificate.",
      tampered: "The stored content does not match what the chamber recorded. Do not rely on this certificate.",
      untrusted: "This record exists, but it was not issued as a certificate by either chamber. Do not rely on it.",
      not_found: "There is no certificate under this reference. Check that the link is complete.",
      unverifiable: "The check could not be completed, so no answer can be given. Nothing on this page confirms the certificate. Please try again.",
    },
    /** For `not_current`: what happened to the licence, by its verdict today. */
    notCurrent: {
      suspended: "The chamber suspended the licence on {date}.",
      revoked: "The chamber revoked the licence on {date}.",
      expired: "The licence expired on {date}.",
      withdrawn: "The chamber withdrew the licence from public view on {date}.",
      not_yet_valid: "The licence is not in force until {date}.",
      undated: "The licence is not valid today.",
    },
    /** Why, where it adds something. */
    reason: {
      licence: "The answer comes from the licence the certificate names, which was checked just now.",
      licence_other_chamber: "The certificate names a licence of the other chamber.",
      unknown_issuer: "The record was not registered by either chamber.",
      unknown_context: "The record is not of the certificate type of the chamber that registered it.",
      not_a_certificate: "The record is authentic but is not a certificate of good standing.",
      unchecked: "This browser cannot open the certificate. Open the link over a secure (https) connection.",
      wrong_chain: "This reference belongs to a different network than this register uses.",
      rpc_unreachable: "The public record of versions could not be reached.",
      registry_unreachable: "The register's record store could not be reached.",
      registry_behind: "The record store has not caught up with the latest change. Try again shortly.",
      registry_mismatch: "The stored record differs from the version the chamber recorded.",
      unexpected: "Something unexpected happened during the check.",
    },
    field: {
      holder: "Holder",
      profession: "Profession",
      licenceNumber: "Licence number",
      licenceValidity: "Licence valid",
      chamber: "Issuing chamber",
      country: "Country",
      legalBasis: "Legal basis",
      recipient: "Addressed to",
      issued: "Issued on",
      age: "Age of the certificate",
      measures: "Measures in force",
      validity: "Validity",
    },
    withSpecialty: "{profession} ({specialty})",
    licenceRange: "{from} to {until}",
    ageToday: "Issued today",
    ageOne: "Issued 1 day ago",
    ageMany: "Issued {n} days ago",
    validFor: "Valid for three months from the date of issue, until {date}",
    live: {
      unchanged: "Nothing has changed since issue.",
      changed: "The licence has been renewed or corrected since issue; it is valid today.",
    },
    recipientOther: "Other authority",
    recipientUnknown: "An authority no longer on the chamber's list",
    /** For the browser tab: the answer and, when measures are in force, how many. */
    titleMeasuresOne: "1 measure in force",
    titleMeasures: "{n} measures in force",
    sheet: {
      label: "Certificate of good standing, printable sheet",
      reference: "Certificate reference",
      qrLabel: "QR code that opens this certificate's check",
      qrCaption: "Check that this certificate is still current: scan the code or open the link",
      checkedOn: "Checked and found current on {date}.",
      demo: "Demonstration document, not an official certificate. The people shown are fictional.",
    },
  },
} as const;
