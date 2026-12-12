/// Withdrawal of a licence record from public view. Port of `src/lib/licence/withdrawal.ts`.
///
/// A Chamber may be ordered to take a record out of public view. It registers a withdrawal NOTICE,
/// a TAR of its own deployed by the same wallet, naming the licence and holding no personal data.
/// A notice counts only when it is verified like a licence (see `LicenceVerification`).

public let withdrawalType = "LicenceWithdrawal"

/// Why a record was withdrawn: a category only, never the decision itself.
public enum WithdrawalCategory: String, Sendable, Hashable, Codable, CaseIterable {
    case courtOrder = "court_order"
    case privacyAuthorityOrder = "privacy_authority_order"
    case chamberDecision = "chamber_decision"
}

/// A withdrawal notice's content (`withdrawalPayloadSchema`, a strict object).
public struct WithdrawalPayload: Sendable, Hashable {
    /// The issuing Chamber's root asset schema TAR id.
    public let context: String
    /// The licence's TAR id, exactly as the Registry returned it.
    public let licence: String
    /// When the Chamber recorded the withdrawal, UTC to the second.
    public let date: String
    public let category: WithdrawalCategory

    public init?(validating value: JSONValue?) {
        guard case .object(let o)? = value else { return nil }
        let allowed = ["@context", "@type", "licence", "date", "category"]
        guard o.members.allSatisfy({ m in allowed.contains { exactlyEqual($0, m.key) } }),
              let context = o["@context"]?.stringValue, TarID.isTarID(context),
              let type = o["@type"]?.stringValue, exactlyEqual(type, withdrawalType),
              let licence = o["licence"]?.stringValue, TarID.isTarID(licence),
              let date = o["date"]?.stringValue, LicencePayload.isISOInstant(date),
              let category = exactCase(WithdrawalCategory.self, o["category"])
        else { return nil }
        self.context = context
        self.licence = licence
        self.date = date
        self.category = category
    }
}

/// What replaces each stored version of an erased licence: `{"withdrawn":"<notice id>"}`.
public func isTombstone(_ value: JSONValue?) -> Bool {
    guard case .object(let o)? = value, o.count == 1, let id = o["withdrawn"]?.stringValue else { return false }
    return TarID.isTarID(id)
}
