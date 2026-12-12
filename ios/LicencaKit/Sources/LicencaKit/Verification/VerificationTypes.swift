import Foundation

/// The one answer a verifier sees. Raw values are the TypeScript verdicts.
public enum Verdict: String, Sendable, Hashable, Codable, CaseIterable {
    /// Authentic, issued by one of the trusted chambers, in force today.
    case valid
    /// Authentic, but its validity has not started.
    case notYetValid = "not_yet_valid"
    /// Authentic, but past its validity date.
    case expired
    /// Authentic, currently suspended.
    case suspended
    /// Authentic, permanently revoked.
    case revoked
    /// The issuing Chamber withdrew the record from public view (verified notice). Show nothing about it.
    case withdrawn
    /// The content does not match what was anchored.
    case tampered
    /// Anchored, but not by a trusted chamber, or not under that chamber's profile and type.
    case untrusted
    /// No such record.
    case notFound = "not_found"
    /// The check could not be completed. Never shown as authentic.
    case unverifiable
}

/// Why, in machine terms. Raw values are the TypeScript reasons, plus three that exist only in
/// the app (marked).
public enum VerdictReason: String, Sendable, Hashable, Codable, CaseIterable {
    case ok
    /// The presented file differs from the anchored version.
    case fileMismatch = "file_mismatch"
    /// What the Registry serves differs from the anchored version.
    case registryMismatch = "registry_mismatch"
    case invalidID = "invalid_id"
    /// The id names another chain than this verifier is configured for.
    case wrongChain = "wrong_chain"
    case noContract = "no_contract"
    case noSuchVersion = "no_such_version"
    /// Not deployed by a trusted issuer's wallet, or owner() names another.
    case unknownIssuer = "unknown_issuer"
    /// @context is not the anchoring issuer's profile, or @type is not its type.
    case unknownProfile = "unknown_profile"
    /// The profile itself failed its own check.
    case profileUnverified = "profile_unverified"
    /// The profile could not be read, so nothing can be said.
    case profileUnreadable = "profile_unreadable"
    /// Authentic, but not shaped like a licence.
    case notALicence = "not_a_licence"
    case rpcUnreachable = "rpc_unreachable"
    case registryUnreachable = "registry_unreachable"
    /// The contract has more versions than the Registry serves.
    case registryBehind = "registry_behind"
    /// The file is an old version and the current one cannot be read.
    case supersededUnreadable = "superseded_unreadable"
    /// A verified withdrawal notice of the issuing Chamber names this record.
    case withdrawn
    /// The server says the record is withdrawn, but no notice could be verified here.
    case withdrawalUnverified = "withdrawal_unverified"
    case unexpected
    /// App only: the web app's /api/config could not be read, so the profiles are unknown.
    case configUnreachable = "config_unreachable"
    /// App only: the web app names another chain or other chamber wallets than the app has pinned.
    /// The server is not trusted; nothing was checked. See `VerificationResult.serverMismatch`.
    case serverMismatch = "server_mismatch"
    /// App only: the environment has no pinned wallets (for example the production placeholder).
    case notConfigured = "not_configured"
    /// App only: a licence number was asked for and the register answered with a record that
    /// verifies as a licence with another number. The licence asked for was not checked.
    case numberMismatch = "number_mismatch"
}

/// The evidence for one version: both hashes, side by side.
public struct VersionProof: Sendable, Hashable {
    public let version: Int
    /// The payload as served (or presented).
    public let payload: JSONValue
    /// The RFC 8785 string that was hashed.
    public let canonical: String
    public let bytes: Int
    /// SHA-256 computed on this device, lower-case `0x` hex.
    public let computed: String
    /// `getChecksum(version - 1)` read from the contract. Nil only in a history entry whose
    /// content could not be read.
    public let onChain: String?
    /// The checksum the Registry reported, lower-cased. Shown for comparison, never used.
    public let registryClaim: String?
    public let match: Bool

    public init(version: Int, payload: JSONValue, canonical: String, bytes: Int, computed: String, onChain: String?, registryClaim: String?, match: Bool) {
        self.version = version
        self.payload = payload
        self.canonical = canonical
        self.bytes = bytes
        self.computed = computed
        self.onChain = onChain
        self.registryClaim = registryClaim
        self.match = match
    }
}

public struct TrustEvidence: Sendable, Hashable {
    /// owner() of the record's contract.
    public var owner: String?
    /// Which transaction of the anchoring issuer's wallet created the contract, or nil.
    public var deployedAtNonce: Int?
    /// True when a trusted issuer's wallet deployed the contract and owner() names that wallet.
    public var ownerTrusted: Bool
    /// The trusted issuer whose wallet deployed the contract (and whom owner() names).
    public var issuer: IssuerID?
    /// The record's @context.
    public var profileId: String?
    public var profileTrusted: Bool
    /// The profile TAR checked against its own contract; nil when not attempted.
    public var profileVerified: Bool?
    /// The chamber's name as its verified profile states it.
    public var issuerName: LocalizedText?

    static let empty = TrustEvidence(owner: nil, deployedAtNonce: nil, ownerTrusted: false, issuer: nil, profileId: nil, profileTrusted: false, profileVerified: nil, issuerName: nil)
}

/// The evidence for a withdrawal: the notice, checked like a licence.
public struct WithdrawalEvidence: Sendable, Hashable {
    public let noticeId: String
    /// The notice's own contract.
    public let contract: String
    public let date: String
    public let category: WithdrawalCategory
    public let proof: VersionProof
    /// Which transaction of the Chamber's wallet deployed the notice's contract.
    public let deployedAtNonce: Int
}

/// What the app's server said that disagrees with what the app has pinned.
public struct ServerMismatch: Sendable, Hashable {
    /// The server's chain id when it differs from the pinned one.
    public let chainId: Int?
    /// Issuers whose wallet on the server differs from the pinned one (or is missing there).
    public let issuers: [IssuerID]
}

/// The result of one check. Mirrors the TypeScript `VerificationResult`.
public struct VerificationResult: Sendable, Hashable {
    public var verdict: Verdict
    public var reason: VerdictReason
    public var tarId: String
    public var chainId: Int?
    /// Lower-case `0x` contract address.
    public var contract: String?
    /// Number of versions the contract holds.
    public var totalVersions: Int?
    /// The current version: fetched, checked against the contract.
    public var latest: VersionProof?
    /// The version in a presented credential file, checked against the contract.
    public var presented: VersionProof?
    /// True when a file was presented and it is an older version than the current one.
    public var presentedSuperseded: Bool
    /// The licence, set only when its content is verified and well formed.
    public var licence: LicencePayload?
    /// The verified withdrawal notice, set only when the verdict is `withdrawn`.
    public var withdrawal: WithdrawalEvidence?
    public var trust: TrustEvidence
    /// Where the chain was read from.
    public var rpcURL: String
    public var checkedAt: Date
    /// App only: set when the reason is `serverMismatch`.
    public var serverMismatch: ServerMismatch?

    /// True only for a licence that is authentic and in force today.
    public var isValid: Bool { verdict == .valid }

    public init(tarId: String, rpcURL: String, checkedAt: Date) {
        verdict = .unverifiable
        reason = .unexpected
        self.tarId = tarId
        chainId = nil
        contract = nil
        totalVersions = nil
        latest = nil
        presented = nil
        presentedSuperseded = false
        licence = nil
        withdrawal = nil
        trust = .empty
        self.rpcURL = rpcURL
        self.checkedAt = checkedAt
        serverMismatch = nil
    }
}

/// A version as fetched from wherever payloads are stored, raw as served (a server may send
/// anything; the verifier treats each field as the browser does). Nil fields are absent.
public struct FetchedVersion: Sendable, Hashable {
    public var version: JSONValue?
    public var data: JSONValue?
    public var checksum: JSONValue?

    public init(version: JSONValue?, data: JSONValue?, checksum: JSONValue?) {
        self.version = version
        self.data = data
        self.checksum = checksum
    }

    public init(version: Int, data: JSONValue, checksum: String?) {
        self.init(version: .number(Double(version)), data: data, checksum: checksum.map(JSONValue.string))
    }
}

/// A withdrawal notice as fetched: its TAR id and its latest version.
public struct FetchedNotice: Sendable, Hashable {
    public var id: JSONValue?
    public var version: FetchedVersion

    public init(id: JSONValue?, version: FetchedVersion) {
        self.id = id
        self.version = version
    }
}

/// A credential file's content, checked against the contract on its own.
public struct PresentedCredential: Sendable, Hashable {
    public var version: Double
    public var data: JSONValue?

    public init(version: Int, data: JSONValue?) {
        self.version = Double(version)
        self.data = data
    }
}

/// One trust anchor: a chamber's wallet and the TAR id of its licence profile.
public struct TrustedIssuer: Sendable, Hashable {
    public var id: IssuerID
    /// Lower-case `0x` address.
    public var wallet: String
    /// Nil before the chamber's first licence registered its profile.
    public var profileId: String?
    /// The chamber's root asset schema TAR id; when given, its withdrawal notices must name it.
    public var rootId: String?

    public init(id: IssuerID, wallet: String, profileId: String?, rootId: String?) {
        self.id = id
        self.wallet = wallet
        self.profileId = profileId
        self.rootId = rootId
    }
}

/// The source cannot be reached (network failure, error status, unreadable answer).
public struct PayloadSourceError: Error, Sendable, Equatable {
    public init() {}
}

/// The source refuses to serve a record because, it says, the record was withdrawn (HTTP 410).
/// A claim, not evidence.
public struct WithdrawnRecordError: Error, Sendable, Equatable {
    public init() {}
}

/// Where payloads come from. Every answer is verified against the chain, never trusted.
public protocol PayloadSource: Sendable {
    /// The latest version, or nil when the source has no such record. Throws `PayloadSourceError`
    /// when down, `WithdrawnRecordError` on a withdrawal claim.
    func fetchLatest(_ id: String) async throws -> FetchedVersion?
    /// One version (1-based), or nil.
    func fetchVersion(_ id: String, version: Int) async throws -> FetchedVersion?
    /// The withdrawal notice the source holds for a record, or nil.
    func fetchWithdrawal(_ id: String) async throws -> FetchedNotice?
}
