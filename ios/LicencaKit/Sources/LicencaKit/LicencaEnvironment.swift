import Foundation

/// Where the app checks licences, and whom it trusts there.
///
/// The chamber wallets are PINNED here, in the app. They are never taken from a server: the web
/// app's `/api/config` is read only for each chamber's profile id, and a server that names another
/// chain id or other wallets is refused (`VerdictReason.serverMismatch`).
public struct LicencaEnvironment: Sendable, Hashable {
    /// A name for display and logs ("Local test chain").
    public let name: String
    /// The web app: config, payload reads, the licence-number register. Links in QR codes point here.
    public let baseURL: URL
    /// A JSON-RPC endpoint the device calls itself. Nil: the web app's read-only relay `<baseURL>/api/rpc`.
    public let rpcURL: URL?
    public let chainId: Int
    /// Each chamber's wallet, lower-case `0x` hex.
    public let pinnedIssuers: [IssuerID: String]

    public init(name: String, baseURL: URL, rpcURL: URL?, chainId: Int, pinnedIssuers: [IssuerID: String]) {
        self.name = name
        self.baseURL = baseURL
        self.rpcURL = rpcURL
        self.chainId = chainId
        self.pinnedIssuers = pinnedIssuers.mapValues { $0.lowercased() }
    }

    /// False until every chamber has a pinned wallet. An unconfigured environment checks nothing
    /// (`VerdictReason.notConfigured`).
    public var isConfigured: Bool {
        IssuerID.allCases.allSatisfy { id in pinnedIssuers[id].map { $0.count == 42 && $0.hasPrefix("0x") } ?? false }
    }

    /// The RPC endpoint actually used.
    public var effectiveRPCURL: URL {
        if let rpcURL { return rpcURL }
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: base + "/api/rpc")!
    }

    /// The local test chain (anvil, chain 31337) behind the web app on this Mac, read through the
    /// app's relay. The wallets are anvil's first two public accounts, as `registry/docker-compose.yml`
    /// and `/api/config` name them: nurses (`oik`) and doctors (`omk`). Local only, never a live network.
    public static let local = LicencaEnvironment(
        name: "Local test chain",
        baseURL: URL(string: "http://localhost:3000")!,
        rpcURL: nil,
        chainId: 31337,
        pinnedIssuers: [
            .oik: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
            .omk: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
        ])

    /// Placeholder for Etherlink mainnet (chain 42793) through a public read-only RPC. Disabled:
    /// no wallets are pinned until the chambers' real wallets exist, so `isConfigured` is false and
    /// every check answers `unverifiable / not_configured`. The base URL is a placeholder too.
    public static let production = LicencaEnvironment(
        name: "Etherlink",
        baseURL: URL(string: "https://licenca.example")!,
        rpcURL: URL(string: "https://node.mainnet.etherlink.com")!,
        chainId: 42793,
        pinnedIssuers: [:])

    /// The verification link a QR code carries, as the website prints it: `<baseURL>/v/<tarId>`
    /// (the id unencoded; colons are legal in a path).
    public func verificationLink(tarId: String) -> URL? {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: "\(base)/v/\(tarId)")
    }

    /// The short link printed on a certificate: `<baseURL>/n/<licence number>`.
    public func shortLink(licenceNumber: String) -> URL? {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: "\(base)/n/\(licenceNumber)")
    }

    /// The same environment reached at another base URL (for example the Mac's LAN address, so a
    /// phone can reach the local stack). The relay follows the base URL when `rpcURL` is nil.
    public func with(baseURL: URL) -> LicencaEnvironment {
        LicencaEnvironment(name: name, baseURL: baseURL, rpcURL: rpcURL, chainId: chainId, pinnedIssuers: pinnedIssuers)
    }
}

/// Errors of the app-level API (`LicenceVerifier.resolve`, `history`).
public enum LicencaError: Error, Sendable, Equatable {
    /// The text is neither a TAR id, a licence number, nor a verification link.
    case unrecognisedInput
    case invalidTarID
    /// The register has no licence with this number.
    case licenceNumberNotFound(String)
    /// The register could not be asked; the web app's error code ("unexpected" when it did not answer).
    case lookupFailed(String)
    case notConfigured
}
