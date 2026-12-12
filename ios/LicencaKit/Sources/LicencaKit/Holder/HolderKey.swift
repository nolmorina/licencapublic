import Foundation
import CryptoKit

/// The holder letter. Port of `src/lib/licence/holder-key.ts`.
///
/// The Chamber registers a HOLDER KEY RECORD (a TAR of its own, anchored by its wallet) naming a
/// licence and an ECDSA P-256 public key. The office's letter carries the private key of a
/// `stage: "letter"` version; the holder's phone hands over to a key of its own (Secure Enclave
/// where there is one), which becomes a `stage: "phone"` version. Only a phone key presents. A
/// record counts only when `verifyHolderKey` accepts it, with the same rules as a withdrawal notice.

public let holderKeyType = "LicenceHolderKey"
public let holderKeyAlgorithm = "ES256"

// MARK: - base64url

/// Unpadded base64url (RFC 4648 section 5), strict: one text per byte string.
public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// Nil for padding, another alphabet, an impossible length or non-zero unused bits.
    public static func decode(_ text: String) -> Data? {
        let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".unicodeScalars)
        guard text.unicodeScalars.allSatisfy({ allowed.contains($0) }), text.count % 4 != 1 else { return nil }
        var b64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64), encode(data) == text else { return nil }
        return data
    }

    /// Exactly `bytes` long once decoded.
    static func decode(_ text: String?, bytes: Int) -> Data? {
        guard let text, text.count == (bytes * 8 + 5) / 6, let d = decode(text), d.count == bytes else { return nil }
        return d
    }
}

public enum HolderKeyBytes {
    public static let publicKey = 65
    public static let privateKey = 32
    public static let signature = 64

    /// 65 bytes, 0x04 first (uncompressed). Not checked to be on the curve.
    public static func publicKey(_ text: String?) -> Data? {
        guard let d = Base64URL.decode(text, bytes: publicKey), d.first == 0x04 else { return nil }
        return d
    }
    public static func privateKey(_ text: String?) -> Data? { Base64URL.decode(text, bytes: privateKey) }
    public static func signature(_ text: String?) -> Data? { Base64URL.decode(text, bytes: signature) }
}

// MARK: - The record

public enum HolderKeyStage: String, Sendable, Hashable, Codable, CaseIterable {
    case letter, phone, cancelled
}

/// A key record's content (`holderKeyPayloadSchema`, a strict object).
public struct HolderKeyPayload: Sendable, Hashable {
    public let context: String
    public let licence: String
    /// Nil exactly when `stage` is `.cancelled`.
    public let publicKey: String?
    public let stage: HolderKeyStage
    public let date: String

    public init?(validating value: JSONValue?) {
        guard case .object(let o)? = value else { return nil }
        let allowed = ["@context", "@type", "licence", "algorithm", "publicKey", "stage", "date"]
        guard o.members.allSatisfy({ m in allowed.contains { exactlyEqual($0, m.key) } }),
              let context = o["@context"]?.stringValue, TarID.isTarID(context),
              let type = o["@type"]?.stringValue, exactlyEqual(type, holderKeyType),
              let licence = o["licence"]?.stringValue, TarID.isTarID(licence),
              let algorithm = o["algorithm"]?.stringValue, exactlyEqual(algorithm, holderKeyAlgorithm),
              let stage = exactCase(HolderKeyStage.self, o["stage"]),
              let date = o["date"]?.stringValue, KosovoCalendar.isHolderKeyDay(date),
              let key = o["publicKey"]
        else { return nil }
        let publicKey: String?
        switch key {
        case .null: publicKey = nil
        case .string(let s) where HolderKeyBytes.publicKey(s) != nil: publicKey = s
        default: return nil
        }
        guard (stage == .cancelled) == (publicKey == nil) else { return nil }
        self.context = context
        self.licence = licence
        self.publicKey = publicKey
        self.stage = stage
        self.date = date
    }
}

/// The evidence for a key record: its latest version, checked like a licence.
public struct HolderKeyEvidence: Sendable, Hashable {
    public let recordId: String
    public let contract: String
    public let publicKey: String?
    public let stage: HolderKeyStage
    public let date: String
    public let proof: VersionProof
    public let deployedAtNonce: Int

    public init(recordId: String, contract: String, publicKey: String?, stage: HolderKeyStage, date: String, proof: VersionProof, deployedAtNonce: Int) {
        self.recordId = recordId
        self.contract = contract
        self.publicKey = publicKey
        self.stage = stage
        self.date = date
        self.proof = proof
        self.deployedAtNonce = deployedAtNonce
    }
}

/// The holder key of a verified licence, as far as this device can tell.
public enum HolderKeyCheck: Sendable, Hashable {
    /// The licence did not verify as a trusted Chamber's own: no key is looked for.
    case notApplicable
    /// The key source or the chain could not be read: nothing can be said.
    case unavailable
    /// No key record, or none that verifies.
    case none
    case cancelled(HolderKeyEvidence)
    /// A verified record with a registered key (`evidence.publicKey` is set).
    case registered(HolderKeyEvidence)

    public var status: String {
        switch self {
        case .notApplicable: "not_applicable"
        case .unavailable: "unavailable"
        case .none: "none"
        case .cancelled: "cancelled"
        case .registered: "registered"
        }
    }

    public var evidence: HolderKeyEvidence? {
        switch self {
        case .cancelled(let e), .registered(let e): e
        default: nil
        }
    }
}

extension LicenceVerification {
    /// `verifyHolderKey`: the same rules as `verifyWithdrawalNotice`. Nil when any check fails;
    /// throws a ChainError only when the chain could not be read.
    public static func verifyHolderKey(
        _ record: FetchedNotice, licenceId: String, issuer: TrustedIssuer, chain: any ChainReading, chainId: Int, nonces: DeploymentIndex, transactions: Int? = nil
    ) async throws -> HolderKeyEvidence? {
        guard let recordId = record.id?.stringValue, let parsed = TarID(recordId), let licence = TarID(licenceId) else { return nil }
        let chainValue = Double(chainId)
        let contract = parsed.contract
        if parsed.chainIdValue != chainValue || licence.chainIdValue != chainValue || contract == licence.contract { return nil }
        let wallet = issuer.wallet.lowercased()
        let count: Int
        if let transactions { count = transactions } else { count = try await chain.transactionCount(wallet) }
        if await nonces.deploymentNonce(deployer: wallet, contract: licence.contract, transactionCount: count) == nil { return nil }
        guard let nonce = await nonces.deploymentNonce(deployer: wallet, contract: contract, transactionCount: count) else { return nil }

        guard let payload = HolderKeyPayload(validating: record.version.data), TarID.same(payload.licence, licenceId) else { return nil }
        guard let context = TarID(payload.context), context.chainIdValue == chainValue else { return nil }
        if await nonces.deploymentNonce(deployer: wallet, contract: context.contract, transactionCount: count) == nil { return nil }
        if let root = issuer.rootId, !root.isEmpty, !TarID.same(payload.context, root) { return nil }

        let state: ContractState
        do {
            state = try await chain.state(contract)
        } catch where error.failure == .noContract {
            return nil
        }
        guard state.owner == wallet, let v = JSONValue.jsInteger(record.version.version), v == Double(state.totalVersions) else { return nil }
        let proof: VersionProof
        do {
            proof = try await proveVersion(chain, contract: contract, version: record.version.version, payload: record.version.data, registryClaim: record.version.checksum)
        } catch let error as ChainError where error.failure == .noSuchVersion {
            return nil
        }
        if !proof.match { return nil }
        return HolderKeyEvidence(recordId: recordId, contract: contract, publicKey: payload.publicKey, stage: payload.stage, date: payload.date, proof: proof, deployedAtNonce: nonce)
    }

    /// `checkHolderKey`: the verified key record of a licence whose anchoring Chamber is `issuer`
    /// (nil when the licence did not verify as a Chamber's own).
    public static func checkHolderKey(
        licenceId: String, issuer: TrustedIssuer?, chain: any ChainReading, chainId: Int, nonces: DeploymentIndex,
        fetch: @Sendable () async throws -> FetchedNotice?
    ) async -> HolderKeyCheck {
        guard let issuer else { return .notApplicable }
        let record: FetchedNotice?
        do {
            record = try await fetch()
        } catch {
            return .unavailable
        }
        guard let record else { return .none }
        let evidence: HolderKeyEvidence?
        do {
            evidence = try await verifyHolderKey(record, licenceId: licenceId, issuer: issuer, chain: chain, chainId: chainId, nonces: nonces)
        } catch {
            return .unavailable
        }
        guard let evidence else { return .none }
        return evidence.publicKey == nil ? .cancelled(evidence) : .registered(evidence)
    }
}

// MARK: - Letters

/// A letter works for this many Kosovo days after the day its key was registered.
public let letterValidDays = 30

public enum HolderLetter {
    /// `parseLetterLink`: `<base>/letter/<licence TAR id>#k=<32-byte private scalar, base64url>`.
    public static func parse(_ text: String) -> (licenceId: String, privateKey: String)? {
        let t = text.trimmingCharacters(in: JSONValue.jsWhitespace)
        guard let c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https", c.host != nil else { return nil }
        let segments = c.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count >= 2, segments[segments.count - 2] == "letter",
              let id = segments[segments.count - 1].removingPercentEncoding, TarID.isTarID(id),
              let fragment = c.percentEncodedFragment, fragment.hasPrefix("k=") else { return nil }
        let key = String(fragment.dropFirst(2))
        guard HolderKeyBytes.privateKey(key) != nil else { return nil }
        return (id, key)
    }

    /// True when the text is a holder letter's code (whatever else it may be).
    public static func isLetter(_ text: String) -> Bool { parse(text) != nil }

    /// Whole days from `date` to today in Kosovo.
    public static func daysSince(_ date: String, now: Date) -> Int? {
        let today = KosovoCalendar.today(now)
        func day(_ s: String) -> Int? {
            guard KosovoCalendar.isHolderKeyDay(s) else { return nil }
            var c = Calendar(identifier: .gregorian)
            c.timeZone = TimeZone(identifier: "UTC")!
            let parts = s.split(separator: "-").compactMap { Int($0) }
            return c.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2])).map { Int(($0.timeIntervalSince1970 / 86_400).rounded()) }
        }
        guard let a = day(date), let b = day(today) else { return nil }
        return b - a
    }

    /// `letterExpired`: more than 30 days ago, or a date in the future.
    public static func expired(_ date: String, now: Date) -> Bool {
        guard let age = daysSince(date, now: now) else { return true }
        return !(age >= 0 && age <= letterValidDays)
    }

    /// `handoverMessage`.
    public static func handoverMessage(licenceId: String, version: Int, newPublicKey: String) -> String {
        "licenca-key-handover:v1:\(licenceId):\(version):\(newPublicKey)"
    }
}

// MARK: - Presentations

public struct Presentation: Sendable, Hashable {
    /// Unix seconds by the phone's clock.
    public let t: Int
    /// base64url of the 64-byte raw r||s signature.
    public let s: String
}

public enum PresentationInput: Sendable, Hashable {
    case absent
    case malformed
    case present(Presentation)
}

public enum PresentationCheck: Sendable, Hashable {
    case absent
    case verified(secondsAgo: Int)
    case noKey
    case keyCancelled
    case letterKey
    case badSignature
    case stale(secondsAgo: Int)
    case future

    /// Whether the verifier is asked for caution ("old or not made by the holder's phone").
    public var needsCaution: Bool {
        switch self {
        case .badSignature, .stale, .keyCancelled, .letterKey: true
        default: false
        }
    }

    public var status: String {
        switch self {
        case .absent: "absent"
        case .verified: "verified"
        case .noKey: "no_key"
        case .keyCancelled: "key_cancelled"
        case .letterKey: "letter_key"
        case .badSignature: "bad_signature"
        case .stale: "stale"
        case .future: "future"
        }
    }
}

public enum Presentations {
    public static let window = 90
    public static let refreshSeconds = 30

    public static func message(licenceId: String, t: Int) -> String { "licenca-presentation:v1:\(licenceId):\(t)" }

    public static func link(base: URL, licenceId: String, presentation p: Presentation) -> URL? {
        var b = base.absoluteString
        while b.hasSuffix("/") { b.removeLast() }
        return URL(string: "\(b)/v/\(licenceId)?t=\(p.t)&s=\(p.s)")
    }

    /// The licence id exactly as it appears in a verification link's path, and its presentation.
    public static func parse(link text: String) -> (licenceId: String, input: PresentationInput)? {
        let trimmed = text.trimmingCharacters(in: JSONValue.jsWhitespace)
        guard let c = URLComponents(string: trimmed), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        let segments = c.percentEncodedPath.split(separator: "/").map(String.init)
        guard segments.count >= 2, segments[segments.count - 2].lowercased() == "v",
              let id = segments[segments.count - 1].removingPercentEncoding, TarID.isTarID(id) else { return nil }
        let items = c.queryItems ?? []
        let ts = items.filter { $0.name == "t" }, ss = items.filter { $0.name == "s" }
        if ts.isEmpty && ss.isEmpty { return (id, .absent) }
        guard ts.count == 1, ss.count == 1, let tText = ts[0].value, let s = ss[0].value,
              tText.range(of: "^[1-9][0-9]{0,11}$", options: .regularExpression) != nil, let t = Int(tText),
              HolderKeyBytes.signature(s) != nil else { return (id, .malformed) }
        return (id, .present(Presentation(t: t, s: s)))
    }

    /// ECDSA P-256 / SHA-256 over the UTF-8 message, raw r||s.
    public static func verifySignature(publicKey: String, message: String, signature: String) -> Bool {
        guard let pub = HolderKeyBytes.publicKey(publicKey), let sig = HolderKeyBytes.signature(signature),
              let key = try? P256.Signing.PublicKey(x963Representation: pub),
              let s = try? P256.Signing.ECDSASignature(rawRepresentation: sig) else { return false }
        return key.isValidSignature(s, for: Data(message.utf8))
    }

    /// `verifyPresentation`: never changes a verdict. `licenceId` exactly as in the link.
    public static func verify(licenceId: String, input: PresentationInput, key: HolderKeyCheck, now: Date) -> PresentationCheck {
        guard case .present = input else {
            if case .absent = input { return .absent }
            if case .cancelled = key { return .keyCancelled }
            guard case .registered(let e) = key else { return .noKey }
            return e.stage == .phone ? .badSignature : .letterKey
        }
        guard case .present(let p) = input else { return .absent }
        if case .cancelled = key { return .keyCancelled }
        guard case .registered(let e) = key, let publicKey = e.publicKey else { return .noKey }
        if e.stage != .phone { return .letterKey }
        guard verifySignature(publicKey: publicKey, message: message(licenceId: licenceId, t: p.t), signature: p.s) else { return .badSignature }
        let age = Int(now.timeIntervalSince1970.rounded(.down)) - p.t
        if age < -window { return .future }
        if age > window { return .stale(secondsAgo: age) }
        return .verified(secondsAgo: max(0, age))
    }
}

// MARK: - Keys that sign

/// A P-256 signing key: a letter's (in memory only), or the phone's own (Secure Enclave or Keychain).
public protocol HolderSigningKey: Sendable {
    /// base64url of the 65-byte X9.63 public key.
    var publicKeyText: String { get }
    /// Raw r||s signature over SHA-256 of `data`.
    func sign(_ data: Data) throws -> Data
}

/// A software key (CryptoKit). Used for the letter's key during activation, and on devices
/// without a Secure Enclave for the phone's key.
public struct SoftwareSigningKey: HolderSigningKey {
    public let key: P256.Signing.PrivateKey

    public init(_ key: P256.Signing.PrivateKey = P256.Signing.PrivateKey()) { self.key = key }

    /// From a letter's base64url private scalar; nil when it is not a valid P-256 scalar.
    public init?(privateScalar text: String) {
        guard let raw = HolderKeyBytes.privateKey(text), let k = try? P256.Signing.PrivateKey(rawRepresentation: raw) else { return nil }
        key = k
    }

    public var publicKeyText: String { Base64URL.encode(key.publicKey.x963Representation) }

    public func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

extension HolderSigningKey {
    /// A presentation of `licenceId` made now by this key, as a link.
    public func presentationLink(base: URL, licenceId: String, at now: Date) throws -> URL? {
        let t = Int(now.timeIntervalSince1970.rounded(.down))
        let signature = try sign(Data(Presentations.message(licenceId: licenceId, t: t).utf8))
        return Presentations.link(base: base, licenceId: licenceId, presentation: Presentation(t: t, s: Base64URL.encode(signature)))
    }
}
