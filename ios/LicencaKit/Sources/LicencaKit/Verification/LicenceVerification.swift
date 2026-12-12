import Foundation

/// Independent verification, on the device. Port of `src/lib/licence/verify.ts`.
///
/// A record is authentic when SHA-256(JCS(payload)) equals the checksum its contract holds for that
/// version, read over RPC. The payload source is only where the content is fetched from; its own
/// checksum is shown as a claim and never trusted. Beyond the hash comparison:
///  - Latest version: `totalVersions()` comes from the contract, so an old version of a since
///    revoked licence cannot pass as the current one.
///  - Who anchored it: the contract's address must derive from a trusted chamber's wallet (see
///    `DeploymentIndex`), `owner()` must name that wallet, the record's @context must be THAT
///    chamber's profile (itself verified the same way) and its @type that chamber's type.
///  - Withdrawn from public view: asked before anything about the content; a notice counts only
///    when it is verified like a licence.
///  - In force: status and validity days in Kosovo (Europe/Belgrade).
public enum LicenceVerification {
    public struct Dependencies: Sendable {
        public var chain: any ChainReading
        /// The chain this verifier is configured for.
        public var chainId: Int
        /// Trust anchors: every issuer whose records this verifier accepts.
        public var trust: [TrustedIssuer]
        public var source: any PayloadSource
        public var nonces: DeploymentIndex
        public var now: Date

        public init(chain: any ChainReading, chainId: Int, trust: [TrustedIssuer], source: any PayloadSource, nonces: DeploymentIndex, now: Date) {
            self.chain = chain
            self.chainId = chainId
            self.trust = trust
            self.source = source
            self.nonces = nonces
            self.now = now
        }
    }

    /// An issuer whose wallet produced the record's contract address.
    struct Anchor {
        var issuer: TrustedIssuer
        var nonce: Int
        var transactions: Int
    }

    /// `verifyLicence`: the verdict for a TAR id, optionally with a presented credential file.
    public static func verify(tarId: String, deps: Dependencies, presented: PresentedCredential? = nil) async -> VerificationResult {
        var result = VerificationResult(tarId: tarId, rpcURL: deps.chain.rpcURL, checkedAt: deps.now)
        func end(_ verdict: Verdict, _ reason: VerdictReason) -> VerificationResult {
            var r = result
            r.verdict = verdict
            r.reason = reason
            return r
        }

        // 1. The id says where to look: which chain, which contract.
        guard let parsed = TarID(tarId) else { return end(.notFound, .invalidID) }
        result.chainId = parsed.chainId
        result.contract = parsed.contract
        let contract = parsed.contract
        if parsed.chainIdValue != Double(deps.chainId) { return end(.unverifiable, .wrongChain) }

        do {
            // 2. Ask the chain, not the Registry, whether the record exists and how many versions.
            if Double(try await deps.chain.chainId()) != parsed.chainIdValue { return end(.unverifiable, .wrongChain) }
            let state = try await deps.chain.state(contract)
            result.totalVersions = state.totalVersions
            result.trust.owner = state.owner
            var anchors: [Anchor] = []
            for issuer in deps.trust {
                let wallet = issuer.wallet.lowercased()
                let transactions = try await deps.chain.transactionCount(wallet)
                if let nonce = await deps.nonces.deploymentNonce(deployer: wallet, contract: contract, transactionCount: transactions) {
                    var i = issuer
                    i.wallet = wallet
                    anchors.append(Anchor(issuer: i, nonce: nonce, transactions: transactions))
                }
            }
            let owned = anchors.filter { $0.issuer.wallet == state.owner }
            result.trust.deployedAtNonce = (owned.first ?? anchors.first)?.nonce
            result.trust.ownerTrusted = !owned.isEmpty
            result.trust.issuer = owned.first?.issuer.id

            // 2b. Withdrawn from public view? Before anything about the content.
            if !owned.isEmpty {
                let notice: FetchedNotice?
                do {
                    notice = try await deps.source.fetchWithdrawal(tarId)
                } catch {
                    return end(.unverifiable, .registryUnreachable)
                }
                if let notice {
                    for a in owned {
                        if let evidence = try await verifyWithdrawalNotice(notice, licenceId: tarId, issuer: a.issuer, deps: deps, transactions: a.transactions) {
                            result.withdrawal = evidence
                            result.trust.issuer = a.issuer.id
                            result.trust.deployedAtNonce = a.nonce
                            return end(.withdrawn, .withdrawn)
                        }
                    }
                }
            }

            // 3. A presented file is checked against the contract on its own, before anything is fetched.
            if let presented {
                let v = presented.version
                if !(v.isFinite && v.rounded(.towardZero) == v) || v < 1 || v > Double(state.totalVersions) {
                    return end(.tampered, .noSuchVersion)
                }
                let proof = try await proveVersion(deps.chain, contract: contract, version: .number(v), payload: presented.data, registryClaim: nil)
                result.presented = proof
                if !proof.match { return end(.tampered, .fileMismatch) }
                result.presentedSuperseded = Int(v) < state.totalVersions
            }

            // 4. The current version. A file that is itself the latest version needs no Registry.
            let current: VersionProof
            if let p = result.presented, !result.presentedSuperseded {
                current = p
            } else {
                let fetched: FetchedVersion?
                do {
                    fetched = try await deps.source.fetchLatest(tarId)
                } catch is WithdrawnRecordError {
                    return end(.unverifiable, .withdrawalUnverified)
                } catch {
                    return end(.unverifiable, presented != nil ? .supersededUnreadable : .registryUnreachable)
                }
                guard let fetched else { return end(.unverifiable, .registryBehind) }
                if JSONValue.jsToNumber(fetched.version) < Double(state.totalVersions) { return end(.unverifiable, .registryBehind) }
                current = try await proveVersion(deps.chain, contract: contract, version: fetched.version, payload: fetched.data, registryClaim: fetched.checksum)
            }
            result.latest = current
            if !current.match { return end(.tampered, .registryMismatch) }

            // 5. Who issued it, and under which profile?
            if !result.trust.ownerTrusted { return end(.untrusted, .unknownIssuer) }
            result.trust.profileId = current.payload["@context"]?.stringValue
            let anchor = owned.first { a in
                guard let pid = result.trust.profileId, !pid.isEmpty, let ip = a.issuer.profileId, !ip.isEmpty else { return false }
                return TarID.same(pid, ip)
            }
            result.trust.profileTrusted = anchor != nil
            guard let anchor, let profileId = result.trust.profileId else { return end(.untrusted, .unknownProfile) }
            result.trust.issuer = anchor.issuer.id
            result.trust.deployedAtNonce = anchor.nonce
            let profile = try await verifyProfile(profileId, anchor: anchor, deps: deps)
            switch profile {
            case .unreadable:
                return end(.unverifiable, .profileUnreadable)
            case .failed:
                result.trust.profileVerified = false
                return end(.untrusted, .profileUnverified)
            case .verified(let p):
                result.trust.profileVerified = true
                result.trust.issuerName = p.organizationName
            }

            // 6. Only now is the content read as a licence, and it must be the anchoring issuer's type.
            guard let licence = LicencePayload(validating: current.payload) else { return end(.untrusted, .notALicence) }
            if licence.issuer != anchor.issuer.id { return end(.untrusted, .unknownProfile) }
            result.licence = licence
            if licence.status == .revoked { return end(.revoked, .ok) }
            if licence.status == .suspended { return end(.suspended, .ok) }
            if licence.isExpired(at: deps.now) { return end(.expired, .ok) }
            if licence.isNotYetValid(at: deps.now) { return end(.notYetValid, .ok) }
            return end(.valid, .ok)
        } catch let error as ChainError {
            if error.failure == .noContract { return end(.notFound, .noContract) }
            return end(.unverifiable, VerdictReason(rawValue: error.failure.rawValue) ?? .unexpected)
        } catch {
            return end(.unverifiable, .unexpected)
        }
    }

    /// Thrown where TypeScript would throw a TypeError on a malformed answer.
    struct MalformedAnswer: Error {}

    /// `proveVersion`: hash a payload and compare it with the contract's checksum for that version.
    /// `version` is the raw served value; it must be an integer of at least 1, as chain.ts requires.
    static func proveVersion(_ chain: any ChainReading, contract: String, version: JSONValue?, payload: JSONValue?, registryClaim: JSONValue?) async throws -> VersionProof {
        let digest = try Canonical.digest(payload)
        guard let v = JSONValue.jsInteger(version), v >= 1 else { throw ChainError(.noSuchVersion, "Versions start at 1") }
        // A version beyond Int is asked as the largest one; the contract reverts as it would.
        let n = v >= Double(Int.max / 2) ? Int.max / 2 : Int(v)
        let onChain = try await chain.checksum(contract, version: n)
        let claim: String?
        switch registryClaim {
        case nil, .null?: claim = nil
        case .string(let s)?, .invalidString(let s)?: claim = s.lowercased()
        default: throw MalformedAnswer() // `.toLowerCase` of a non-string
        }
        return VersionProof(version: n, payload: payload ?? .null, canonical: digest.canonical, bytes: digest.bytes,
                            computed: digest.checksum, onChain: onChain, registryClaim: claim,
                            match: Canonical.sameChecksum(digest.checksum, onChain))
    }

    /// `recheck`: an edited payload against a checksum already read from the contract (pure).
    public static func recheck(_ payload: JSONValue, onChain: String?, version: Int) throws(CanonicalizationError) -> VersionProof {
        let d = try Canonical.digest(payload)
        return VersionProof(version: version, payload: payload, canonical: d.canonical, bytes: d.bytes, computed: d.checksum,
                            onChain: onChain, registryClaim: nil, match: Canonical.sameChecksum(d.checksum, onChain))
    }

    enum ProfileCheck {
        case verified(LicenceProfile)
        case failed
        case unreadable
    }

    /// `verifyProfile`: the profile is a TAR too, deployed by the anchoring issuer's wallet, its
    /// content matching its own contract, shaped as that issuer's profile, naming that wallet.
    static func verifyProfile(_ profileId: String, anchor: Anchor, deps: Dependencies) async throws -> ProfileCheck {
        let wallet = anchor.issuer.wallet
        guard let contract = TarID(profileId)?.contract else { return .failed }
        let state: ContractState
        do {
            state = try await deps.chain.state(contract)
        } catch where error.failure == .noContract {
            return .failed
        }
        if state.owner != wallet { return .failed }
        if await deps.nonces.deploymentNonce(deployer: wallet, contract: contract, transactionCount: anchor.transactions) == nil { return .failed }
        let fetched: FetchedVersion?
        do {
            fetched = try await deps.source.fetchLatest(profileId)
        } catch {
            return .unreadable
        }
        guard let fetched else { return .unreadable }
        if fetched.version != .number(Double(state.totalVersions)) {
            return JSONValue.jsToNumber(fetched.version) < Double(state.totalVersions) ? .unreadable : .failed
        }
        let proof = try await proveVersion(deps.chain, contract: contract, version: fetched.version, payload: fetched.data, registryClaim: nil)
        if !proof.match { return .failed }
        guard let profile = LicenceProfile(fetched.data, issuer: anchor.issuer.id) else { return .failed }
        return walletFromDID(profile.publicKey) == wallet ? .verified(profile) : .failed
    }

    /// `verifyWithdrawalNotice`: the notice counts only when the licence's contract and the
    /// notice's contract were both deployed by `issuer`'s wallet, owner() names it, the notice is its
    /// contract's latest version and matches it, its shape is strict, it names exactly this licence,
    /// and its @context is a TAR of the same wallet (the issuer's root schema when known). Nil when
    /// any of it fails; throws a ChainError only when the chain could not be read.
    public static func verifyWithdrawalNotice(
        _ notice: FetchedNotice, licenceId: String, issuer: TrustedIssuer, deps: Dependencies, transactions: Int? = nil
    ) async throws -> WithdrawalEvidence? {
        guard let noticeId = notice.id?.stringValue, let parsedNotice = TarID(noticeId), let licence = TarID(licenceId) else { return nil }
        let chain = Double(deps.chainId)
        let contract = parsedNotice.contract
        if parsedNotice.chainIdValue != chain || licence.chainIdValue != chain || contract == licence.contract { return nil }
        let wallet = issuer.wallet.lowercased()
        let count: Int
        if let transactions { count = transactions } else { count = try await deps.chain.transactionCount(wallet) }
        if await deps.nonces.deploymentNonce(deployer: wallet, contract: licence.contract, transactionCount: count) == nil { return nil }
        guard let nonce = await deps.nonces.deploymentNonce(deployer: wallet, contract: contract, transactionCount: count) else { return nil }

        guard let payload = WithdrawalPayload(validating: notice.version.data), TarID.same(payload.licence, licenceId) else { return nil }
        guard let context = TarID(payload.context) else { return nil }
        if context.chainIdValue != chain { return nil }
        if await deps.nonces.deploymentNonce(deployer: wallet, contract: context.contract, transactionCount: count) == nil { return nil }
        if let root = issuer.rootId, !root.isEmpty, !TarID.same(payload.context, root) { return nil }

        let state: ContractState
        do {
            state = try await deps.chain.state(contract)
        } catch where error.failure == .noContract {
            return nil
        }
        guard state.owner == wallet, let v = JSONValue.jsInteger(notice.version.version), v == Double(state.totalVersions) else { return nil }
        let proof: VersionProof
        do {
            proof = try await proveVersion(deps.chain, contract: contract, version: notice.version.version, payload: notice.version.data, registryClaim: notice.version.checksum)
        } catch let error as ChainError where error.failure == .noSuchVersion {
            return nil
        }
        if !proof.match { return nil }
        return WithdrawalEvidence(noticeId: noticeId, contract: contract, date: payload.date, category: payload.category, proof: proof, deployedAtNonce: nonce)
    }

    /// One entry of a licence's history: a version checked against the contract.
    public struct TimelineEntry: Sendable, Hashable {
        public let proof: VersionProof
        /// The version's licence, when it matches the contract and is well formed.
        public let licence: LicencePayload?
    }

    /// A licence has a handful of versions; a contract claiming more than this is not listed.
    public static let maxHistory = 200

    /// `verifyHistory`: every version, each checked against the contract, oldest first. Throws a
    /// `ChainError` when the chain cannot be read, `WithdrawnRecordError` when the source refuses
    /// because the record was withdrawn, `PayloadSourceError` when it is down.
    public static func history(tarId: String, chain: any ChainReading, source: any PayloadSource) async throws -> [TimelineEntry] {
        guard let parsed = TarID(tarId) else { throw LicencaError.invalidTarID }
        let contract = parsed.contract
        let total = try await chain.state(contract).totalVersions
        if total > maxHistory { throw ChainError(.unexpected, "Too many versions to list") }
        return try await withThrowingTaskGroup(of: (Int, TimelineEntry).self) { group in
            for n in 1...max(total, 1) where total > 0 {
                group.addTask {
                    guard let fetched = try await source.fetchVersion(tarId, version: n) else {
                        let onChain = try await chain.checksum(contract, version: n)
                        return (n, TimelineEntry(proof: VersionProof(version: n, payload: .null, canonical: "", bytes: 0, computed: "0x", onChain: onChain, registryClaim: nil, match: false), licence: nil))
                    }
                    let proof = try await proveVersion(chain, contract: contract, version: .number(Double(n)), payload: fetched.data, registryClaim: fetched.checksum)
                    return (n, TimelineEntry(proof: proof, licence: proof.match ? LicencePayload(validating: fetched.data) : nil))
                }
            }
            var entries: [(Int, TimelineEntry)] = []
            for try await e in group { entries.append(e) }
            return entries.sorted { $0.0 < $1.0 }.map(\.1)
        }
    }
}
