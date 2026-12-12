import SwiftUI
import LicencaKit

/// The answer to one live check: the verdict word first, then the licence, then the actions, and
/// the evidence one tap deeper. "Could not be checked" is never shown as authentic.
struct ResultView: View {
    @Environment(Localizer.self) private var loc
    let result: VerificationResult
    /// The holder's presentation (`?t=&s=` in the scanned link), when there was one.
    var presence: PresentationCheck? = nil
    let onCheckAnother: () -> Void

    @State private var showEvidence = false

    var body: some View {
        VStack(alignment: .leading, spacing: Space.block) {
            pass
            if licence != nil {
                // The check proves the licence, not the person showing it, unless the holder's own
                // phone signed the code just now.
                if case .verified(let seconds) = presence {
                    Notice(tone: .valid, symbol: "iphone.gen3", title: loc.t("result.presence.title"),
                           message: seconds == 0 ? loc.t("result.presence.bodyNow") : loc.t("result.presence.body", ["n": String(seconds)]))
                } else {
                    Notice(tone: .neutral, symbol: "person.text.rectangle", title: loc.t("result.identity.title"), message: loc.t("result.identity.body"))
                    if let presence, presence.needsCaution {
                        Text(loc.t("result.presence.caution"))
                            .font(.secondary)
                            .foregroundStyle(Palette.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            actions
            if showEvidence {
                EvidenceView(result: result)
                    .id("evidence")
                    .transition(.opacity)
            }
        }
        .onAppear {
            #if DEBUG
            if DebugLaunch.flag("LicencaEvidence") { showEvidence = true }
            #endif
            AccessibilityNotification.Announcement("\(loc.verdict(result.verdict)). \(loc.verdictDetail(result.verdict, licence: result.licence))").post()
        }
    }

    private var licence: LicencePayload? {
        result.verdict.describesLicence ? result.licence : nil
    }

    private var pass: some View {
        let tone = result.verdict.tone
        return VStack(alignment: .leading, spacing: 0) {
            if let strip = loc.strip(for: result.verdict, licence: licence) {
                PassStrip(text: strip.text, symbol: strip.symbol, fill: strip.fill)
            }
            VStack(alignment: .leading, spacing: Space.tight) {
                VerdictHeadline(word: loc.verdict(result.verdict), symbol: result.verdict.symbol, tone: tone)
                Text(loc.verdictDetail(result.verdict, licence: licence))
                    .font(.bodyLarge)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                let reason = reasonLine
                if !reason.isEmpty {
                    Text(reason)
                        .font(.secondary)
                        .foregroundStyle(Palette.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(loc.t("result.checkedAt", ["dateTime": loc.dateTime(result.checkedAt)]))
                    .font(.caption)
                    .foregroundStyle(Palette.ink3)
            }
            .padding(Space.group)
            .accessibilityElement(children: .combine)
            if let licence {
                VStack(alignment: .leading, spacing: Space.group) {
                    DottedRule()
                    LicenceFields(licence: licence)
                }
                .padding([.horizontal, .bottom], Space.group)
            }
        }
        .civicCard(border: result.verdict == .valid ? Palette.accent : tone.border, radius: Radius.pass)
    }

    /// The reason, where it adds something to the detail sentence.
    private var reasonLine: String {
        switch result.reason {
        case .ok, .withdrawn: ""
        default: loc.reason(result.reason)
        }
    }

    private var actions: some View {
        VStack(alignment: .leading, spacing: Space.tight) {
            Button(action: onCheckAnother) {
                Text(loc.t("action.checkAnother"))
            }
            .buttonStyle(PrimaryButtonStyle())
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { showEvidence.toggle() }
            } label: {
                HStack(spacing: Space.pair) {
                    Text(loc.t(showEvidence ? "action.hideEvidence" : "action.showEvidence"))
                        .font(.buttonLabel)
                        .underline()
                    Image(systemName: showEvidence ? "chevron.up" : "chevron.down")
                        .font(.system(size: 14, weight: .bold))
                        .accessibilityHidden(true)
                }
                .foregroundStyle(Palette.brand)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(showEvidence ? .isSelected : [])
        }
    }
}
