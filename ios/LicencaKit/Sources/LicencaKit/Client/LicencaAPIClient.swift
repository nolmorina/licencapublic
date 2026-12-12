import Foundation

/// An error of the web app's own API (`ApiError` of api.ts): its `error` code, e.g. "not_found",
/// "invalid_input", "registry_unreachable", or "unexpected" when the app did not answer.
public struct LicencaAPIError: Error, Sendable, Equatable {
    public let code: String
    public let fields: [String]?

    public init(_ code: String, fields: [String]? = nil) {
        self.code = code
        self.fields = fields
    }
}

/// What `/api/config` says. The app reads it only for each chamber's profile and root schema ids;
/// the chain id and wallets are compared with the pinned ones, never taken from here.
public struct PublicConfig: Sendable, Hashable {
    public struct IssuerEntry: Sendable, Hashable {
        public let id: String
        public let wallet: String?
        public let profileId: String?
        public let rootId: String?
    }

    public let chainId: Double?
    public let chainName: String?
    public let issuers: [IssuerEntry]
    public let publicBaseUrl: String?
}

/// The web app's public read API, as the browser uses it (`src/lib/client/api.ts`): config, TAR
/// reads, withdrawal notices and the licence-number register. Its answers are never trusted; the
/// verifier checks every payload against the chain.
public struct LicencaAPIClient: PayloadSource {
    public let baseURL: URL
    private let transport: any HTTPTransport

    public init(baseURL: URL, transport: any HTTPTransport) {
        self.baseURL = baseURL
        self.transport = transport
    }

    /// `<baseURL><path>`; `path` is already percent-encoded.
    func url(_ path: String) -> URL {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        return URL(string: base + path)!
    }

    func transportSend(_ request: HTTPRequest) async throws -> HTTPResponse {
        try await transport.send(request)
    }

    static func tarPath(_ id: String) -> String { "/api/tar/\(encodeURIComponent(id))" }

    // MARK: - getJson

    private func getJSON(_ path: String) async throws(LicencaAPIError) -> JSONValue {
        let res: HTTPResponse
        do {
            res = try await transport.send(HTTPRequest(url: url(path)))
        } catch {
            throw LicencaAPIError("unexpected")
        }
        if !res.isOK {
            let body = try? JSONParser.parse(responseBody: res.body)
            let code = body?["error"]?.stringValue ?? "unexpected"
            let fields = body?["fields"]?.arrayValue?.compactMap(\.stringValue)
            throw LicencaAPIError(code, fields: fields)
        }
        guard let json = try? JSONParser.parse(responseBody: res.body) else { throw LicencaAPIError("unexpected") }
        return json
    }

    /// `GET /api/config`.
    public func config() async throws(LicencaAPIError) -> PublicConfig {
        let json = try await getJSON("/api/config")
        let issuers = (json["issuers"]?.arrayValue ?? []).compactMap { e -> PublicConfig.IssuerEntry? in
            guard let id = e["id"]?.stringValue else { return nil }
            return .init(id: id, wallet: e["wallet"]?.stringValue, profileId: e["profileId"]?.stringValue, rootId: e["rootId"]?.stringValue)
        }
        return PublicConfig(chainId: json["chainId"]?.numberValue, chainName: json["chainName"]?.stringValue, issuers: issuers,
                            publicBaseUrl: json["publicBaseUrl"]?.stringValue)
    }

    /// `lookupLicenceNumber`: the TAR id the public register holds for a licence number ("OIK-…"
    /// or "OMK-…"), or nil when there is none. Throws `LicencaAPIError` otherwise (for example
    /// "invalid_input" for something that is not a licence number).
    public func lookupLicenceNumber(_ number: String) async throws(LicencaAPIError) -> String? {
        let normalised = number.trimmingCharacters(in: JSONValue.jsWhitespace).uppercased()
        do throws(LicencaAPIError) {
            return try await getJSON("/api/register?number=\(encodeURIComponent(normalised))")["id"]?.stringValue
        } catch where error.code == "not_found" {
            return nil
        }
    }

    // MARK: - PayloadSource

    private func fetchVersionDTO(_ path: String) async throws -> FetchedVersion? {
        let res: HTTPResponse
        do {
            res = try await transport.send(HTTPRequest(url: url(path)))
        } catch {
            throw PayloadSourceError()
        }
        if res.status == 404 { return nil }
        if res.status == 410 { throw WithdrawnRecordError() }
        if !res.isOK { throw PayloadSourceError() }
        guard let dto = try? JSONParser.parse(responseBody: res.body), !dto.isNull else { throw PayloadSourceError() }
        return FetchedVersion(version: dto["version"], data: dto["data"], checksum: dto["checksum"])
    }

    public func fetchLatest(_ id: String) async throws -> FetchedVersion? {
        try await fetchVersionDTO(Self.tarPath(id))
    }

    public func fetchVersion(_ id: String, version: Int) async throws -> FetchedVersion? {
        try await fetchVersionDTO("\(Self.tarPath(id))/versions/\(version)")
    }

    public func fetchWithdrawal(_ id: String) async throws -> FetchedNotice? {
        let res: HTTPResponse
        do {
            res = try await transport.send(HTTPRequest(url: url("\(Self.tarPath(id))/withdrawal")))
        } catch {
            throw PayloadSourceError()
        }
        if res.status == 404 { return nil }
        if !res.isOK { throw PayloadSourceError() }
        guard let body = try? JSONParser.parse(responseBody: res.body), !body.isNull else { throw PayloadSourceError() }
        guard let notice = body["notice"], Self.truthy(notice) else { return nil }
        return FetchedNotice(id: notice["id"], version: FetchedVersion(version: notice["version"], data: notice["data"], checksum: notice["checksum"]))
    }

    /// JavaScript truthiness.
    static func truthy(_ v: JSONValue) -> Bool {
        switch v {
        case .null: false
        case .bool(let b): b
        case .number(let d): d != 0 && !d.isNaN
        case .string(let s), .invalidString(let s): !s.isEmpty
        case .array, .object: true
        }
    }
}

/// The licence file a holder downloads and shares: the TAR id, the version and that version's
/// payload (`licenca.credential/v1`).
public struct CredentialFile: Sendable, Hashable {
    public static let format = "licenca.credential/v1"
    public let id: String
    public let version: Int
    /// The payload (required in the file, though it may be any JSON value, even null).
    public let data: JSONValue

    /// `parseCredentialFile`: nil when `text` is not such a file.
    public init?(parsing text: String) {
        guard let json = try? JSONParser.parse(text), case .object(let o) = json,
              let format = o["format"]?.stringValue, exactlyEqual(format, Self.format),
              let id = o["id"]?.stringValue,
              let v = JSONValue.jsInteger(o["version"]), v > 0, v <= 9_007_199_254_740_991,
              let data = o["data"],
              TarID.isTarID(id)
        else { return nil }
        self.id = id
        self.version = Int(v)
        self.data = data
    }

    public init(id: String, version: Int, data: JSONValue) {
        self.id = id
        self.version = version
        self.data = data
    }

    /// The file's text, as the web app writes it.
    public var jsonText: String {
        var o = JSONObject()
        o["format"] = .string(Self.format)
        o["id"] = .string(id)
        o["version"] = .number(Double(version))
        o["data"] = data
        return (try? Canonical.canonicalize(.object(o))) ?? "{}"
    }
}
