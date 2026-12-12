import Foundation
@testable import LicencaKit

/// Loads a fixture written by `scripts/ios-fixtures.ts`.
enum Fixtures {
    static func load(_ name: String) throws -> JSONValue {
        guard let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") else {
            throw FixtureError.missing(name)
        }
        return try JSONParser.parse(String(decoding: try Data(contentsOf: url), as: UTF8.self))
    }

    enum FixtureError: Error { case missing(String) }
}

extension JSONValue {
    var string: String? { stringValue }
    var int: Int? { numberValue.flatMap { Int(exactly: $0) } }
    var bool: Bool? { if case .bool(let b) = self { return b } else { return nil } }
    var array: [JSONValue] { arrayValue ?? [] }
}

func parseInstant(_ s: String) -> Date {
    (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(s))
        ?? (try? Date.ISO8601FormatStyle().parse(s))
        ?? Date(timeIntervalSince1970: 0)
}

/// Answers requests from a recording of `scripts/ios-fixtures.ts`, keyed the same way:
/// HTTP by `<METHOD> <decoded path and query>`, RPC by `<method> <JCS of lower-cased params>`.
actor RecordedTransport: HTTPTransport {
    enum Answer: Sendable {
        case response(Int, String)
        case network
    }

    private var http: [String: Answer] = [:]
    private var rpc: [String: Answer] = [:]
    private var httpFallback: Answer?
    private var rpcFallback: Answer?
    private(set) var misses: [String] = []
    private(set) var requests: [String] = []

    init(recording: JSONValue) {
        func answers(_ v: JSONValue?) -> [String: Answer] {
            var out: [String: Answer] = [:]
            for m in v?.objectValue ?? JSONObject() { out[m.key] = Self.answer(m.value) }
            return out
        }
        http = answers(recording["http"])
        rpc = answers(recording["rpc"])
        httpFallback = recording["httpFallback"].flatMap(Self.answer)
        rpcFallback = recording["rpcFallback"].flatMap(Self.answer)
    }

    static func answer(_ v: JSONValue) -> Answer? {
        if v["network"]?.bool == true { return .network }
        guard let status = v["status"]?.int, let body = v["body"]?.string else { return nil }
        return .response(status, body)
    }

    func set(http key: String, _ answer: Answer) { http[key] = answer }
    func set(rpc key: String, _ answer: Answer) { rpc[key] = answer }

    static func lower(_ v: JSONValue) -> JSONValue {
        switch v {
        case .string(let s): .string(s.lowercased())
        case .array(let a): .array(a.map(lower))
        case .object(let o): .object(JSONObject(o.members.map { ($0.key, lower($0.value)) }))
        default: v
        }
    }

    static func key(for request: HTTPRequest) -> (key: String, rpc: Bool) {
        let c = URLComponents(url: request.url, resolvingAgainstBaseURL: false)!
        if c.path == "/api/rpc" {
            let body = (try? JSONParser.parse(String(decoding: request.body ?? Data(), as: UTF8.self))) ?? .null
            let params = body["params"] ?? .array([])
            let canonical = (try? Canonical.canonicalize(lower(params))) ?? "?"
            return ("\(body["method"]?.string ?? "?") \(canonical)", true)
        }
        var raw = c.percentEncodedPath
        if let q = c.percentEncodedQuery { raw += "?" + q }
        return ("\(request.method.uppercased()) \(raw.removingPercentEncoding ?? raw)", false)
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let (key, isRPC) = Self.key(for: request)
        requests.append(key)
        guard let answer = (isRPC ? rpc[key] : http[key]) ?? (isRPC ? rpcFallback : httpFallback) else {
            misses.append(key)
            throw URLError(.cannotConnectToHost)
        }
        switch answer {
        case .network: throw URLError(.cannotConnectToHost)
        case .response(let status, let body): return HTTPResponse(status: status, body: Data(body.utf8))
        }
    }
}
