import SwiftUI
import LicencaKit

/// How each verdict looks: tone plus a symbol whose shape carries the status too (never tone alone).
/// Tones match the website's VERDICT_LOOK.
extension Verdict {
    var tone: Tone {
        switch self {
        case .valid: .valid
        case .notYetValid, .expired, .suspended: .caution
        case .revoked, .tampered, .untrusted: .danger
        case .withdrawn, .notFound, .unverifiable: .neutral
        }
    }

    var symbol: String {
        switch self {
        case .valid: "checkmark.seal.fill"
        case .notYetValid: "clock.fill"
        case .expired: "calendar.badge.exclamationmark"
        case .suspended: "pause.circle.fill"
        case .revoked: "xmark.octagon.fill"
        case .withdrawn: "eye.slash.fill"
        case .tampered: "doc.badge.ellipsis"
        case .untrusted: "exclamationmark.shield.fill"
        case .notFound: "magnifyingglass.circle.fill"
        case .unverifiable: "questionmark.circle.fill"
        }
    }

    /// True for the verdicts that say something about a real licence of a Chamber.
    var describesLicence: Bool {
        switch self {
        case .valid, .notYetValid, .expired, .suspended, .revoked: true
        default: false
        }
    }
}

/// What the holder's screen shows for a stored licence (RefreshPolicy.DisplayState).
struct HolderLook: Equatable {
    let verdict: Verdict?
    let tone: Tone
    let symbol: String
    /// Greyed: not checked recently, or withdrawn.
    let muted: Bool

    init(_ state: RefreshPolicy.DisplayState) {
        switch state {
        case .verified(let v):
            verdict = v
            tone = v.tone
            symbol = v.symbol
            muted = v == .withdrawn
        case .expired:
            verdict = .expired
            tone = Verdict.expired.tone
            symbol = Verdict.expired.symbol
            muted = false
        case .notCheckedRecently:
            verdict = nil
            tone = .neutral
            symbol = "clock.arrow.circlepath"
            muted = true
        }
    }
}
