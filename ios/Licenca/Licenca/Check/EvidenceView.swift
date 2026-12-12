import SwiftUI
import LicencaKit

/// One tap deeper: the proof. Proof vocabulary is allowed here, and every id is monospace.
struct EvidenceView: View {
    @Environment(Localizer.self) private var loc
    let result: VerificationResult
    private let environment = AppConfig.environment

    var body: some View {
        VStack(alignment: .leading, spacing: Space.block) {
            SectionTitle(text: loc.t(result.verdict.describesLicence ? "evidence.title" : "evidence.titleFailed"))
            if result.latest != nil {
                Text(loc.t("evidence.lead"))
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            comparison
            anchored
            if let latest = result.latest {
                canonical(latest)
            }
        }
    }

    // MARK: - The comparison

    private var comparison: some View {
        panel(title: loc.t("evidence.comparison")) {
            if let latest = result.latest {
                Text(loc.t("proof.versionOf", ["n": "\(latest.version)", "total": "\(result.totalVersions ?? latest.version)"]))
                    .font(.secondaryStrong)
                    .foregroundStyle(Palette.ink)
                hashRow(loc.t("proof.computedHash"), hint: loc.t("proof.computedHashHint"), value: latest.computed)
                hashRow(loc.t("proof.onChainHash"), hint: loc.t("proof.onChainHashHint", ["index": "\(latest.version - 1)"]), value: latest.onChain)
                HStack(spacing: Space.pair) {
                    Image(systemName: latest.match ? "checkmark.circle.fill" : "xmark.circle.fill")
                        .foregroundStyle(latest.match ? Tone.valid.ink : Tone.danger.ink)
                        .accessibilityHidden(true)
                    Text(loc.t(latest.match ? "proof.matchCount" : "proof.mismatch"))
                        .font(.bodyStrong)
                        .foregroundStyle(latest.match ? Tone.valid.ink : Tone.danger.ink)
                }
                .accessibilityElement(children: .combine)
                if let claim = latest.registryClaim {
                    hashRow(loc.t("proof.registryClaimNote"), hint: nil, value: claim)
                }
            } else {
                Text(loc.t(result.reason == .numberMismatch ? "evidence.noneNumber" : "evidence.none"))
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: - Where it is anchored

    private var anchored: some View {
        panel(title: loc.t("evidence.anchored")) {
            monoRow(loc.t("proof.tarId"), result.tarId, what: loc.t("proof.tarId"))
            DetailRow(loc.t("proof.chain"), text: loc.t("proof.chainValue", ["name": loc.t(AppConfig.networkNameKey(environment)), "id": "\(result.chainId ?? environment.chainId)"]))
            if let contract = result.contract {
                monoRow(loc.t("proof.contract"), contract, what: loc.t("proof.contract"))
            }
            if let owner = result.trust.owner {
                monoRow(loc.t("proof.owner"), owner, what: loc.t("proof.owner"))
            }
            if result.contract != nil {
                Text(result.trust.ownerTrusted
                     ? loc.t("proof.deployed", ["nonce": "\(result.trust.deployedAtNonce ?? 0)"])
                     : loc.t("proof.notDeployed"))
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let issuer = result.trust.issuer, let wallet = environment.pinnedIssuers[issuer] {
                monoRow("\(loc.t("proof.issuerWallet")) · \(loc.issuer(issuer))", wallet, what: loc.t("proof.issuerWallet"))
            }
            if let profile = result.trust.profileId {
                monoRow(loc.t("field.profile"), profile, what: loc.t("field.profile"))
                Text(profileState)
                    .font(.secondary)
                    .foregroundStyle(Palette.ink2)
            }
            if let notice = result.withdrawal {
                monoRow(loc.t("verdict.withdrawn"), notice.noticeId, what: loc.t("proof.tarId"))
            }
            if let mismatch = result.serverMismatch, let chain = mismatch.chainId {
                Text(loc.t("proof.serverMismatchChain", ["id": "\(chain)"]))
                    .font(.secondary)
                    .foregroundStyle(Tone.danger.ink)
            }
            monoRow(loc.t("proof.readThrough"), result.rpcURL, what: loc.t("proof.readThrough"))
        }
    }

    private var profileState: String {
        switch result.trust.profileVerified {
        case .some(true): loc.t("proof.profileVerified")
        case .some(false): loc.t("proof.profileUnverified")
        case .none: loc.t("proof.profileUnchecked")
        }
    }

    // MARK: - Canonical text

    private func canonical(_ proof: VersionProof) -> some View {
        panel(title: loc.t("proof.canonical")) {
            Text(loc.t("proof.canonicalMeta", ["bytes": "\(proof.bytes)"]))
                .font(.caption)
                .foregroundStyle(Palette.ink3)
            MonoValue(value: proof.canonical, what: loc.t("proof.canonical"))
                .padding(Space.tight)
                .background(RoundedRectangle(cornerRadius: Radius.control).fill(Palette.sunken))
        }
    }

    // MARK: - Pieces

    private func panel<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Space.group) {
            Text(title).font(.h3).foregroundStyle(Palette.ink).accessibilityAddTraits(.isHeader)
            content()
        }
        .padding(Space.group)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Palette.lineStrong, lineWidth: 1))
    }

    private func hashRow(_ label: String, hint: String?, value: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.secondaryStrong).foregroundStyle(Palette.ink)
            if let hint { Text(hint).font(.caption).foregroundStyle(Palette.ink3) }
            if let value {
                MonoValue(value: value, what: label)
            } else {
                Text(loc.t("proof.notRead")).font(.secondary).foregroundStyle(Palette.ink2)
            }
        }
    }

    private func monoRow(_ label: String, _ value: String, what: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(Palette.ink3)
            MonoValue(value: value, what: what)
        }
    }
}
