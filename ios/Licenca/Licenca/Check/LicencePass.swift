import SwiftUI
import LicencaKit

/// The solid band at the top of a pass: navy for "Issued by …", the status tone otherwise.
struct PassStrip: View {
    let text: String
    let symbol: String
    let fill: Color

    var body: some View {
        HStack(spacing: Space.pair) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .bold))
                .accessibilityHidden(true)
            Text(text)
                .font(.stripLabel)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, Space.group)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(fill)
    }
}

/// The verdict word, large, with its glyph in the tone (the only colour on it).
struct VerdictHeadline: View {
    let word: String
    let symbol: String
    let tone: Tone
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .largeTitle) private var glyphSize: CGFloat = 30

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.pair)) : AnyLayout(HStackLayout(alignment: .center, spacing: Space.tight))
        layout {
            Image(systemName: symbol)
                .font(.system(size: glyphSize, weight: .semibold))
                .foregroundStyle(tone.ink)
                .accessibilityHidden(true)
            Text(word)
                .font(.displayXL)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
        }
    }
}

/// The licence's facts, label over value.
struct LicenceFields: View {
    @Environment(Localizer.self) private var loc
    let licence: LicencePayload
    var showsName = true

    var body: some View {
        VStack(alignment: .leading, spacing: Space.group) {
            if showsName {
                DetailRow(label: loc.t("field.holderName")) {
                    Text(licence.holderName).font(.display).fixedSize(horizontal: false, vertical: true)
                }
            }
            DetailRow(loc.t("field.profession"), text: loc.professionLine(licence))
            DetailRow(loc.t("field.issuer"), text: loc.issuer(licence.issuer))
            DetailRow(label: loc.t("field.licenceNumber")) {
                Text(verbatim: licence.licenceNumber).font(.monoLarge).textSelection(.enabled)
            }
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: Space.group) {
                    DetailRow(loc.t("field.validFrom"), text: loc.day(licence.validFrom))
                    DetailRow(loc.t("field.validUntil"), text: loc.day(licence.validUntil))
                }
                VStack(alignment: .leading, spacing: Space.group) {
                    DetailRow(loc.t("field.validFrom"), text: loc.day(licence.validFrom))
                    DetailRow(loc.t("field.validUntil"), text: loc.day(licence.validUntil))
                }
            }
            DetailRow(loc.t("field.eventType"), text: lastEvent)
        }
    }

    private var lastEvent: String {
        var parts = ["\(loc.event(licence.event.type)), \(loc.eventDay(licence.event.date))"]
        if let r = licence.event.reason { parts.append(loc.eventReason(r)) }
        return parts.joined(separator: " · ")
    }
}

extension Localizer {
    /// The strip on a pass for a verdict about a real licence, or nil.
    func strip(for verdict: Verdict, licence: LicencePayload?) -> (text: String, symbol: String, fill: Color)? {
        guard let licence else { return nil }
        switch verdict {
        case .valid:
            return (t("result.pass.issuedBy", ["issuer": issuer(licence.issuer)]), "checkmark.seal.fill", Palette.navy)
        case .notYetValid:
            return (t("result.pass.notYetValid", ["date": day(licence.validFrom)]), verdict.symbol, verdict.tone.solid)
        case .expired:
            return (t("result.pass.expired", ["date": day(licence.validUntil)]), verdict.symbol, verdict.tone.solid)
        case .suspended:
            return (t("result.pass.suspended", ["date": eventDay(licence.event.date)]), verdict.symbol, verdict.tone.solid)
        case .revoked:
            return (t("result.pass.revoked", ["date": eventDay(licence.event.date)]), verdict.symbol, verdict.tone.solid)
        default:
            return nil
        }
    }
}
