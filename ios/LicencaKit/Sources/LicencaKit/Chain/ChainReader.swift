import Foundation

/// Why the chain could not answer a question. Port of `ChainFailure` in `src/lib/registry/chain.ts`.
public enum ChainFailure: String, Sendable, Codable {
    /// The RPC endpoint did not answer.
    case rpcUnreachable = "rpc_unreachable"
    /// The endpoint answered for a different chain than the TAR id names.
    case wrongChain = "wrong_chain"
    /// There is no contract at the address: the TAR does not exist on this chain.
    case noContract = "no_contract"
    /// The contract has no such version.
    case noSuchVersion = "no_such_version"
    case unexpected
}

public struct ChainError: Error, Sendable, Equatable {
    public let failure: ChainFailure
    public let message: String

    public init(_ failure: ChainFailure, _ message: String) {
        self.failure = failure
        self.message = message
    }
}

/// `owner()` and `totalVersions()` of a TAR's contract.
public struct ContractState: Sendable, Equatable {
    /// Number of versions the contract holds (clamped to `Int.max`).
    public let totalVersions: Int
    /// Lower-case `0x` address.
    public let owner: String
}

/// Read-only access to TAR contracts. Port of `ChainReader` in chain.ts.
public protocol ChainReading: Sendable {
    var rpcURL: String { get }
    func chainId() async throws(ChainError) -> Int
    func state(_ contract: String) async throws(ChainError) -> ContractState
    /// `version` is the Registry's version number, starting at 1 (contract index `version - 1`).
    func checksum(_ contract: String, version: Int) async throws(ChainError) -> String
    /// Number of transactions an account has sent (its next nonce).
    func transactionCount(_ account: String) async throws(ChainError) -> Int
}

/// The contract functions a TAR exposes.
enum TarABI {
    static let getChecksum = "0x4c9c2757"
    static let totalVersions = "0x0644f83a"
    static let owner = "0x8da5cb5b"
}

/// Reads TAR contracts over JSON-RPC (`eth_chainId`, `eth_getCode`, `eth_call`,
/// `eth_getTransactionCount`), either from a node or through the web app's read-only relay.
///
/// Failures are classified as chain.ts classifies viem's errors: a revert saying "version does not
/// exist" (or a panic) is `noSuchVersion`; no answer, or an HTTP error status, is `rpcUnreachable`;
/// "returned no data" is `noContract`; anything else is `unexpected`.
public struct RPCChainReader: ChainReading {
    public let rpcURL: String
    private let url: URL
    private let transport: any HTTPTransport
    /// viem's `retryCount: 1`.
    private let retries = 1
    private let timeout: TimeInterval = 15

    public init(rpcURL: URL, transport: any HTTPTransport) {
        self.url = rpcURL
        self.rpcURL = rpcURL.absoluteString
        self.transport = transport
    }

    public func chainId() async throws(ChainError) -> Int {
        let result = try await call("eth_chainId", [])
        guard let n = Self.hexNumber(result) else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        return n
    }

    public func transactionCount(_ account: String) async throws(ChainError) -> Int {
        let result = try await call("eth_getTransactionCount", [.string(account), "latest"])
        guard let n = Self.hexNumber(result) else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        return n
    }

    public func state(_ contract: String) async throws(ChainError) -> ContractState {
        try await assertContract(contract)
        // Both reads are sent together, as chain.ts does with Promise.all.
        async let totalTask = readResult { () async throws(ChainError) -> [UInt8] in try await self.ethCall(contract, TarABI.totalVersions, function: "totalVersions") }
        async let ownerTask = readResult { () async throws(ChainError) -> [UInt8] in try await self.ethCall(contract, TarABI.owner, function: "owner") }
        let total = try await totalTask.get()
        let owner = try await ownerTask.get()
        guard total.count >= 32, owner.count >= 32 else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        return ContractState(totalVersions: Self.clampedUInt(total[0..<32]), owner: "0x" + Hex.encode(owner[12..<32]))
    }

    public func checksum(_ contract: String, version: Int) async throws(ChainError) -> String {
        guard version >= 1 else { throw ChainError(.noSuchVersion, "Versions start at 1") }
        let index = String(UInt64(version - 1), radix: 16)
        let data = TarABI.getChecksum + String(repeating: "0", count: 64 - index.count) + index
        do throws(ChainError) {
            let word = try await ethCall(contract, data, function: "getChecksum")
            guard word.count >= 32 else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
            return "0x" + Hex.encode(word[0..<32])
        } catch {
            if error.failure == .unexpected {
                // A revert on a contract that exists means the version is not there.
                try await assertContract(contract)
                throw ChainError(.noSuchVersion, "The contract has no such version")
            }
            throw error
        }
    }

    // MARK: - JSON-RPC

    private func assertContract(_ contract: String) async throws(ChainError) {
        let result = try await call("eth_getCode", [.string(contract), "latest"])
        guard let code = result.stringValue else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        if code.isEmpty || code == "0x" { throw ChainError(.noContract, "No contract at this address") }
    }

    /// `readContract`: an eth_call whose empty answer means "no contract" (viem's
    /// ContractFunctionZeroDataError), and whose answer must be hex.
    private func ethCall(_ contract: String, _ data: String, function: String) async throws(ChainError) -> [UInt8] {
        let params: JSONValue = [["to": .string(contract), "data": .string(data)], "latest"]
        let result = try await call("eth_call", params.arrayValue ?? [])
        guard let hex = result.stringValue else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        if hex == "0x" || hex.isEmpty { throw ChainError(.noContract, "No contract at this address") }
        guard hex.hasPrefix("0x"), let bytes = Hex.decode(hex) else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        return bytes
    }

    /// One JSON-RPC call; returns `result`.
    func call(_ method: String, _ params: [JSONValue]) async throws(ChainError) -> JSONValue {
        let envelope: JSONValue = ["jsonrpc": "2.0", "id": 1, "method": .string(method), "params": .array(params)]
        // JCS gives compact JSON; the order of members does not matter to a node.
        let body = (try? Canonical.canonicalize(envelope)) ?? "{}"
        let request = HTTPRequest(method: "POST", url: url, headers: ["Content-Type": "application/json"], body: Data(body.utf8), timeout: timeout)
        var attempt = 0
        var response: HTTPResponse?
        while true {
            do {
                let r = try await transport.send(request)
                if !r.isOK, attempt < retries, [408, 413, 429, 500, 502, 503, 504].contains(r.status) {
                    attempt += 1
                    try? await Task.sleep(for: .milliseconds(150))
                    continue
                }
                response = r
            } catch {
                // A cancelled call is not retried: URLSession reports it as URLError(.cancelled).
                let cancelled = Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled
                if attempt < retries, !cancelled {
                    attempt += 1
                    try? await Task.sleep(for: .milliseconds(150))
                    continue
                }
                throw ChainError(.rpcUnreachable, "The blockchain node did not answer")
            }
            break
        }
        guard let response else { throw ChainError(.rpcUnreachable, "The blockchain node did not answer") }
        // viem: any HTTP error status is an HttpRequestError, which chain.ts reads as "unreachable".
        guard response.isOK else { throw ChainError(.rpcUnreachable, "The blockchain node did not answer") }
        guard let json = try? JSONParser.parse(responseBody: response.body) else {
            throw ChainError(.unexpected, "Unexpected answer from the blockchain node")
        }
        if let error = json["error"], !error.isNull {
            throw Self.classify(rpcError: error)
        }
        guard let result = json["result"] else { throw ChainError(.unexpected, "Unexpected answer from the blockchain node") }
        return result
    }

    /// chain.ts's `classify`, applied to what a node says in a JSON-RPC error.
    static func classify(rpcError: JSONValue) -> ChainError {
        var text = rpcError["message"]?.stringValue ?? ""
        if let data = rpcError["data"]?.stringValue { text += " " + revertReason(data) }
        return classify(text: text)
    }

    static func classify(text: String) -> ChainError {
        func matches(_ pattern: String) -> Bool {
            text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
        }
        if matches("version does not exist|out of bounds|Panic") {
            return ChainError(.noSuchVersion, "The contract has no such version")
        }
        if matches("HttpRequestError|fetch failed|Failed to fetch|ECONNREFUSED|timed out|TimeoutError|NetworkError|Load failed|status: 5[0-9][0-9]") {
            return ChainError(.rpcUnreachable, "The blockchain node did not answer")
        }
        if matches("returned no data|ContractFunctionZeroDataError|not a contract") {
            return ChainError(.noContract, "No contract at this address")
        }
        return ChainError(.unexpected, "Unexpected answer from the blockchain node")
    }

    /// The reason of an `Error(string)` revert, "Panic" for a `Panic(uint256)`, "" otherwise.
    static func revertReason(_ data: String) -> String {
        guard let bytes = Hex.decode(data), bytes.count >= 4 else { return "" }
        let selector = Hex.encode(bytes[0..<4])
        if selector == "4e487b71" { return "Panic" }
        guard selector == "08c379a0", bytes.count >= 4 + 64 else { return "" }
        let length = clampedUInt(bytes[(4 + 32)..<(4 + 64)])
        let start = 4 + 64
        guard length >= 0, start + length <= bytes.count else { return "" }
        return String(decoding: bytes[start..<(start + length)], as: UTF8.self)
    }

    static func hexNumber(_ value: JSONValue) -> Int? {
        guard let s = value.stringValue, s.hasPrefix("0x"), s.count > 2 else { return nil }
        let digits = s.dropFirst(2)
        guard digits.allSatisfy(\.isHexDigit) else { return nil }
        let trimmed = digits.drop { $0 == "0" }
        if trimmed.count > 15 { return Int.max }
        return Int(trimmed.isEmpty ? "0" : String(trimmed), radix: 16)
    }

    static func clampedUInt(_ word: ArraySlice<UInt8>) -> Int {
        var value = 0
        for b in word {
            if value > (Int.max >> 8) { return Int.max }
            value = value << 8 | Int(b)
        }
        return value
    }

    private func readResult(_ body: @Sendable () async throws(ChainError) -> [UInt8]) async -> Result<[UInt8], ChainError> {
        do { return .success(try await body()) } catch { return .failure(error) }
    }
}
