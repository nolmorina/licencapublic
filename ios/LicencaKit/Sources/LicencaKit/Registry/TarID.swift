/// TAR ids: `urn:tar:eip155.<chain>:<contract>`.
///
/// Registry v0.0.5 returns the contract address without `0x`, v0.0.7 with it, and a Registry looks
/// ids up as exact strings. So an id is kept and sent exactly as it was received, and parsed only
/// to learn the chain id and the contract address. Port of `src/lib/registry/tar-id.ts`.
public struct TarID: Sendable, Hashable {
    /// The chain id as JavaScript's `Number(...)` reads the digits (a 20-digit id loses precision
    /// exactly as it does in the browser).
    public let chainIdValue: Double
    /// Lower-case, `0x`-prefixed contract address.
    public let contract: String

    /// The chain id, when it fits an `Int`.
    public var chainId: Int? {
        chainIdValue <= Double(Int.max) ? Int(exactly: chainIdValue) : nil
    }

    /// Parses `/^urn:tar:eip155\.(\d+):(?:0x)?([0-9a-fA-F]{40})$/`. Nil when `id` is not a TAR id.
    public init?(_ id: String) {
        let prefix = "urn:tar:eip155."
        guard id.unicodeScalars.starts(with: prefix.unicodeScalars) else { return nil }
        let rest = Array(id.unicodeScalars.dropFirst(prefix.unicodeScalars.count))
        var i = 0
        while i < rest.count, ("0"..."9").contains(rest[i]) { i += 1 }
        guard i > 0, i < rest.count, rest[i] == ":" else { return nil }
        let digits = String(String.UnicodeScalarView(rest[0..<i]))
        var addr = Array(rest[(i + 1)...])
        if addr.count == 42, addr[0] == "0", addr[1] == "x" { addr.removeFirst(2) }
        guard addr.count == 40, addr.allSatisfy({ $0.properties.isASCIIHexDigit }) else { return nil }
        guard let chain = Double(digits) else { return nil }
        chainIdValue = chain
        contract = "0x" + String(String.UnicodeScalarView(addr)).lowercased()
    }

    public static func isTarID(_ id: String) -> Bool { TarID(id) != nil }

    /// True when two ids name the same contract on the same chain, whatever their spelling.
    public static func same(_ a: String, _ b: String) -> Bool {
        guard let pa = TarID(a), let pb = TarID(b) else { return false }
        return pa.chainIdValue == pb.chainIdValue && pa.contract == pb.contract
    }

    /// The spellings a Registry might use for the same TAR: as given, without `0x`, with `0x`.
    public static func spellings(_ id: String) -> [String] {
        guard let p = TarID(id) else { return [] }
        let bare = String(p.contract.dropFirst(2))
        let chain = ECMAScriptNumber.format(p.chainIdValue)
        var out: [String] = []
        for form in [id, "urn:tar:eip155.\(chain):\(bare)", "urn:tar:eip155.\(chain):0x\(bare)"]
        where !out.contains(where: { exactlyEqual($0, form) }) {
            out.append(form)
        }
        return out
    }
}
