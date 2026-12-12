import Foundation

/// A holder's own licence kept on the phone: the last copy that verified, and when.
/// Storage itself (Keychain, file, SwiftData) is the app's job; this is the value it stores.
///
/// A copy is only ever made from, and replaced by, a CONCLUSIVE result (see
/// `RefreshPolicy.isConclusive`): a check that failed (`unverifiable`, `tampered`, `untrusted`,
/// `notFound`) changes nothing here, so `lastChecked` is the time of the last successful check.
public struct StoredLicence: Sendable, Hashable, Codable {
    /// Exactly as received (a Registry looks ids up as exact strings).
    public var tarId: String
    /// The on-chain version count when last verified (`totalVersions`).
    public var version: Int
    /// The licence as last verified.
    public var licence: LicencePayload
    public var lastVerdict: Verdict
    /// When the last conclusive check ran.
    public var lastChecked: Date
    /// When the version or the verdict last changed (the first check counts as a change).
    public var lastChanged: Date

    public init(tarId: String, version: Int, licence: LicencePayload, lastVerdict: Verdict, lastChecked: Date, lastChanged: Date) {
        self.tarId = tarId
        self.version = version
        self.licence = licence
        self.lastVerdict = lastVerdict
        self.lastChecked = lastChecked
        self.lastChanged = lastChanged
    }

    /// A first copy from a result that verified a licence (valid, not yet valid, expired,
    /// suspended or revoked). Nil for any other result: nothing unverified is ever stored.
    public init?(result: VerificationResult) {
        guard RefreshPolicy.isConclusive(result.verdict), let licence = result.licence,
              let version = result.totalVersions ?? result.latest?.version else { return nil }
        self.init(tarId: result.tarId, version: version, licence: licence, lastVerdict: result.verdict,
                  lastChecked: result.checkedAt, lastChanged: result.checkedAt)
    }

    /// This copy after a new check. `changed` is `RefreshPolicy.didChange(old:new:)`: when true, the
    /// app tells the holder (renewed, suspended, revoked, withdrawn, expired...). An inconclusive
    /// result returns the copy unchanged.
    public func updated(with result: VerificationResult) -> (licence: StoredLicence, changed: Bool) {
        guard RefreshPolicy.isConclusive(result.verdict), TarID.same(result.tarId, tarId) || result.tarId == tarId else { return (self, false) }
        let changed = RefreshPolicy.didChange(old: self, new: result)
        var next = self
        next.version = result.totalVersions ?? result.latest?.version ?? version
        // A withdrawn record shows nothing; the holder keeps their last verified copy.
        if let licence = result.licence { next.licence = licence }
        next.lastVerdict = result.verdict
        next.lastChecked = result.checkedAt
        if changed { next.lastChanged = result.checkedAt }
        return (next, changed)
    }
}

/// How the app keeps a holder's stored licence current. Pure; every rule is unit-tested.
///
/// - A verifier's scan is always checked live. There is deliberately no cache API for it.
/// - A stored licence is re-checked every time the app opens or comes back to the front, unless
///   it was checked within the last minute (`needsCheckOnOpen`): a holder must never show a
///   "valid" that a revocation has overtaken. In the background it is checked every 24 hours
///   (`backgroundInterval`, for `BGAppRefreshTask`).
/// - What the holder sees (`displayState`): after 7 days without a successful check, "not checked
///   recently", never valid; past the validity end date, "expired" even offline (the date in
///   Kosovo); otherwise the last verified verdict.
public enum RefreshPolicy {
    public static let backgroundInterval: TimeInterval = 24 * 60 * 60
    /// Opening the app again within this time does not check again (no burst of requests).
    public static let checkOnOpenAfter: TimeInterval = 60
    public static let staleAfter: TimeInterval = 7 * 24 * 60 * 60
    /// How far a last check may lie in the future (clock skew) before the clock is distrusted.
    public static let clockTolerance: TimeInterval = 5 * 60

    /// What the holder's screen shows.
    public enum DisplayState: Sendable, Hashable {
        /// The last verified verdict, still current (a final one, revoked or withdrawn, stays).
        case verified(Verdict)
        /// Past the last day of validity in Kosovo, known without a network.
        case expired
        /// No successful check for 7 days (or the phone's clock went back): never shown as valid.
        case notCheckedRecently

        /// True only when the screen may present the licence as valid.
        public var isValid: Bool { self == .verified(.valid) }
    }

    /// Verdicts that say something about the licence itself, so a check that returns one is a
    /// successful check. The others mean the check failed or the answer cannot be trusted.
    public static func isConclusive(_ verdict: Verdict) -> Bool {
        switch verdict {
        case .valid, .notYetValid, .expired, .suspended, .revoked, .withdrawn: true
        case .tampered, .untrusted, .notFound, .unverifiable: false
        }
    }

    /// True when the app should check the stored licence as it opens: never checked, last
    /// checked a minute ago or more, or a last check that lies in the future (the clock moved).
    public static func needsCheckOnOpen(lastChecked: Date?, now: Date) -> Bool {
        guard let lastChecked else { return true }
        let age = now.timeIntervalSince(lastChecked)
        return age >= checkOnOpenAfter || age < -clockTolerance
    }

    public static func displayState(stored: StoredLicence, now: Date) -> DisplayState {
        displayState(stored: stored, lastChecked: stored.lastChecked, now: now)
    }

    /// The state to show for `stored`, last successfully checked at `lastChecked`.
    public static func displayState(stored: StoredLicence, lastChecked: Date?, now: Date) -> DisplayState {
        // Final verdicts never change back.
        if stored.lastVerdict == .revoked || stored.lastVerdict == .withdrawn { return .verified(stored.lastVerdict) }
        // A clock set back must not undo an expiry: judge the date at the later of the two.
        let judgedAt = max(now, lastChecked ?? now)
        let dateBased: Set<Verdict> = [.valid, .notYetValid, .expired]
        // Expiry is known offline. (A suspended licence stays "suspended", as the verifier says.)
        if dateBased.contains(stored.lastVerdict), stored.licence.isExpired(at: judgedAt) { return .expired }
        guard let lastChecked else { return .notCheckedRecently }
        let age = now.timeIntervalSince(lastChecked)
        if age > staleAfter || age < -clockTolerance { return .notCheckedRecently }
        switch stored.lastVerdict {
        case .valid, .notYetValid, .expired:
            // The days move on between checks; the stored copy is verified, so its dates are too.
            return .verified(stored.licence.isNotYetValid(at: judgedAt) ? .notYetValid : .valid)
        default:
            return .verified(stored.lastVerdict)
        }
    }

    /// True when a new check shows something the holder must be told: a new on-chain version
    /// (renewal, correction, suspension, revocation) or a different verdict (including withdrawal
    /// and expiry). An inconclusive result is never a change.
    public static func didChange(old: StoredLicence, new: VerificationResult) -> Bool {
        guard isConclusive(new.verdict) else { return false }
        if let version = new.totalVersions ?? new.latest?.version, version != old.version { return true }
        return new.verdict != old.lastVerdict
    }
}
