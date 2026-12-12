import Foundation

/// The app's entry point: checks licences on the device, against the chain.
///
/// Every call is live: there is no cache of verdicts (a verifier's scan must always be checked
/// now). The only thing kept between calls is the table of addresses derived from the chambers'
/// wallets, which is arithmetic, not an answer from anyone.
///
/// ```swift
/// let verifier = LicenceVerifier(environment: .local)
/// let id = try await verifier.resolve(scannedText)   // link, id or licence number
/// let result = await verifier.verify(tarId: id)
/// ```
public final class LicenceVerifier: Sendable {
    public let environment: LicencaEnvironment
    public let api: LicencaAPIClient
    private let chain: RPCChainReader
    private let nonces = DeploymentIndex()
    private let clock: @Sendable () -> Date

    var chainReader: any ChainReading { chain }
    var deploymentIndex: DeploymentIndex { nonces }
    func clockNow() -> Date { clock() }

    /// - Parameters:
    ///   - transport: how requests are sent; tests pass recorded answers.
    ///   - clock: the time verdicts are judged at (validity days in Kosovo).
    public init(environment: LicencaEnvironment, transport: any HTTPTransport = URLSessionTransport(), clock: @escaping @Sendable () -> Date = { Date() }) {
        self.environment = environment
        self.api = LicencaAPIClient(baseURL: environment.baseURL, transport: transport)
        self.chain = RPCChainReader(rpcURL: environment.effectiveRPCURL, transport: transport)
        self.clock = clock
    }

    // MARK: - Verify

    /// Verifies a licence by its TAR id: the same verdict and evidence as the website, computed here.
    /// Never throws: every failure is a verdict (`unverifiable` with a reason).
    public func verify(tarId: String) async -> VerificationResult {
        await verify(tarId: tarId, presented: nil)
    }

    /// Verifies a downloaded licence file: its own content against the contract, then the current
    /// version (an old file of a since-revoked licence is caught).
    public func verify(credential: CredentialFile) async -> VerificationResult {
        await verify(tarId: credential.id, presented: PresentedCredential(version: credential.version, data: credential.data))
    }

    public func verify(tarId: String, presented: PresentedCredential?) async -> VerificationResult {
        let now = clock()
        switch await trustAnchors() {
        case .failure(let failure):
            var r = VerificationResult(tarId: tarId, rpcURL: chain.rpcURL, checkedAt: now)
            r.reason = failure.reason
            r.serverMismatch = failure.mismatch
            return r
        case .success(let trust):
            let deps = LicenceVerification.Dependencies(chain: chain, chainId: environment.chainId, trust: trust, source: api, nonces: nonces, now: now)
            return await LicenceVerification.verify(tarId: tarId, deps: deps, presented: presented)
        }
    }

    /// Verifies what scanned or typed text names (see `resolve`). When the text is a licence number,
    /// the register only suggests which record to check: the verified licence must carry that very
    /// number, or the answer is `unverifiable` with reason `numberMismatch` and no licence is shown.
    /// So a register that answers a number with another (genuine) licence cannot make it look valid.
    ///
    /// A verification link that carries the number it was looked up by (`…/v/<id>?n=<number>`, the
    /// website's form after a typed lookup) is held to that number the same way, as on the web.
    public func verify(scanned input: String) async throws(LicencaError) -> VerificationResult {
        let id = try await resolve(input)
        let result = await verify(tarId: id)
        switch LinkParser.classify(input) {
        case .licenceNumber(let asked, _):
            return Self.holding(result, toNumber: asked)
        case .tarID:
            guard let asked = LinkParser.expectedNumber(input) else { return result }
            return Self.holding(result, toNumber: asked)
        case .unrecognised:
            return result
        }
    }

    /// `result` held to the licence number the check began from: unchanged when it shows no
    /// verified licence or one with that number (compared trimmed and in upper case); otherwise
    /// `unverifiable` with reason `numberMismatch`, and nothing of the other licence is kept (no
    /// licence, no version proofs, so the evidence shows none of its content). The same rule as
    /// `holdToNumber` in `src/lib/licence/verify.ts`.
    static func holding(_ result: VerificationResult, toNumber asked: String) -> VerificationResult {
        guard let licence = result.licence,
              normaliseLicenceNumber(licence.licenceNumber) != normaliseLicenceNumber(asked)
        else { return result }
        var r = result
        r.verdict = .unverifiable
        r.reason = .numberMismatch
        r.licence = nil
        r.latest = nil
        r.presented = nil
        r.presentedSuperseded = false
        return r
    }

    /// A licence number as typed, compared the way the lookup compares it: trimmed, upper case.
    /// The TypeScript `normaliseLicenceNumber` in `verify.ts` (not `LinkParser`'s, which also
    /// rewrites spaces and dashes and rejects malformed numbers).
    static func normaliseLicenceNumber(_ raw: String) -> String {
        raw.trimmingCharacters(in: JSONValue.jsWhitespace).uppercased()
    }

    // MARK: - Resolve

    /// The TAR id named by scanned or typed text: a verification link `…/v/<id>`, a short link
    /// `…/n/<OIK-|OMK-number>`, a bare TAR id, or a bare licence number. A number is looked up in
    /// the web app's public register (its answer is then verified like any id).
    public func resolve(_ input: String) async throws(LicencaError) -> String {
        switch LinkParser.classify(input) {
        case .tarID(let id, _):
            return id
        case .licenceNumber(let number, _):
            let found: String?
            do throws(LicencaAPIError) {
                found = try await api.lookupLicenceNumber(number)
            } catch {
                throw .lookupFailed(error.code)
            }
            guard let found else { throw .licenceNumberNotFound(number) }
            return found
        case .unrecognised:
            throw .unrecognisedInput
        }
    }

    // MARK: - History

    /// Every version of a licence, oldest first, each checked against its contract. Throws
    /// `ChainError` (chain unreadable), `WithdrawnRecordError` (withdrawn from public view: show
    /// nothing), `PayloadSourceError` (web app down) or `LicencaError.invalidTarID`.
    public func history(tarId: String) async throws -> [LicenceVerification.TimelineEntry] {
        guard environment.isConfigured else { throw LicencaError.notConfigured }
        return try await LicenceVerification.history(tarId: tarId, chain: chain, source: api)
    }

    // MARK: - Trust

    public struct TrustFailure: Error, Sendable {
        public let reason: VerdictReason
        public let mismatch: ServerMismatch?
    }

    /// The trust anchors: the PINNED wallets, with each chamber's profile and root schema ids from
    /// `/api/config`. Fails when the environment is not configured, the config cannot be read, or
    /// the server names another chain id or other wallets than the pinned ones.
    public func trustAnchors() async -> Result<[TrustedIssuer], TrustFailure> {
        guard environment.isConfigured else { return .failure(TrustFailure(reason: .notConfigured, mismatch: nil)) }
        let config: PublicConfig
        do {
            config = try await api.config()
        } catch {
            return .failure(TrustFailure(reason: .configUnreachable, mismatch: nil))
        }
        let chainDiffers = config.chainId != Double(environment.chainId)
        var trust: [TrustedIssuer] = []
        var differing: [IssuerID] = []
        for id in IssuerID.allCases {
            guard let pinned = environment.pinnedIssuers[id] else { continue }
            let entry = config.issuers.first { exactlyEqual($0.id, id.rawValue) }
            guard let entry, let wallet = entry.wallet, exactlyEqual(wallet.lowercased(), pinned) else {
                differing.append(id)
                continue
            }
            trust.append(TrustedIssuer(id: id, wallet: pinned, profileId: entry.profileId, rootId: entry.rootId))
        }
        if chainDiffers || !differing.isEmpty {
            let serverChain = config.chainId.flatMap { Int(exactly: $0) }
            return .failure(TrustFailure(reason: .serverMismatch, mismatch: ServerMismatch(chainId: chainDiffers ? serverChain : nil, issuers: differing)))
        }
        return .success(trust)
    }
}
