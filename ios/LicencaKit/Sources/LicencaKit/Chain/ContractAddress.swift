/// Where a plain deployment puts a contract: `keccak256(rlp([sender, nonce]))[12...]`.
///
/// This is what ties a TAR to its issuer. `owner()` alone proves nothing (a contract written by
/// someone else can answer any address); a contract at an address derived from a chamber's wallet
/// can only have been deployed by that wallet.
public enum ContractAddress {
    /// The address of the contract `deployer` creates with its transaction number `nonce`, as
    /// lower-case `0x` hex. Nil when `deployer` is not a 20-byte hex address.
    public static func derive(deployer: String, nonce: UInt64) -> String? {
        guard let sender = Hex.decode(deployer), sender.count == 20 else { return nil }
        let payload = rlpBytes(sender) + rlpUInt(nonce)
        let list = rlpLength(payload.count, offset: 0xC0) + payload
        return "0x" + Hex.encode(Keccak256.hash(list).suffix(20))
    }

    static func rlpUInt(_ value: UInt64) -> [UInt8] {
        if value == 0 { return [0x80] }
        var bytes: [UInt8] = []
        var v = value
        while v > 0 { bytes.insert(UInt8(v & 0xFF), at: 0); v >>= 8 }
        return rlpBytes(bytes)
    }

    static func rlpBytes(_ bytes: [UInt8]) -> [UInt8] {
        if bytes.count == 1, bytes[0] < 0x80 { return bytes }
        return rlpLength(bytes.count, offset: 0x80) + bytes
    }

    static func rlpLength(_ length: Int, offset: UInt8) -> [UInt8] {
        if length < 56 { return [offset + UInt8(length)] }
        var lenBytes: [UInt8] = []
        var v = length
        while v > 0 { lenBytes.insert(UInt8(v & 0xFF), at: 0); v >>= 8 }
        return [offset + 55 + UInt8(lenBytes.count)] + lenBytes
    }
}

/// `deploymentNonce` of chain.ts: which of a wallet's transactions created a contract.
///
/// Derived addresses are cached per deployer and extended as the wallet's transaction count grows,
/// up to 500,000 nonces, like the TypeScript original. An actor, so one cache serves every check.
public actor DeploymentIndex {
    public static let maxNonces = 500_000
    private var next: [String: Int] = [:]
    private var nonceOf: [String: [String: Int]] = [:]

    public init() {}

    /// The nonce of the transaction of `deployer` that created `contract`, or nil when none of its
    /// first `transactionCount` transactions did. Letter case does not matter.
    public func deploymentNonce(deployer: String, contract: String, transactionCount: Int) -> Int? {
        let key = deployer.lowercased()
        var start = next[key] ?? 0
        var table = nonceOf[key] ?? [:]
        let upTo = min(transactionCount, Self.maxNonces)
        while start < upTo {
            if let address = ContractAddress.derive(deployer: key, nonce: UInt64(start)) { table[address] = start }
            start += 1
        }
        next[key] = start
        nonceOf[key] = table
        guard let nonce = table[contract.lowercased()], nonce < transactionCount else { return nil }
        return nonce
    }
}
