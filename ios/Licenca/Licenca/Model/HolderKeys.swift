import Foundation
import CryptoKit
import Security
import LicencaKit

/// Where this phone's own holder key lives. The key is made at activation (Secure Enclave where
/// there is one) and is the only key that presents the holder's licence. It is never in the licence
/// file, never in a backup (`…ThisDeviceOnly`), never synchronised and never logged. The letter's
/// key is never stored at all.
protocol HolderKeyStoring: Sendable {
    /// A new key, not yet stored (activation keeps it as PENDING just before the handover is sent).
    func makeKey() -> any HolderSigningKey
    /// The stored key, if it belongs to the licence `tarId`.
    func load(tarId: String) -> (any HolderSigningKey)?
    /// Stores `key` as this phone's key for `tarId`, replacing the old one in one step (never a moment
    /// with no key or two).
    func save(_ key: any HolderSigningKey, tarId: String) throws
    func delete()

    /// A key whose handover was sent but not yet confirmed on the chain (one at a time). It is kept
    /// with the same protection as the final key, so a lost answer never loses the key the chain may
    /// already name.
    func savePending(_ key: any HolderSigningKey, _ pending: PendingHandover) throws
    func loadPending() -> (PendingHandover, any HolderSigningKey)?
    func deletePending()
}

/// What is known about a handover sent from this phone and not yet confirmed. Not secret.
struct PendingHandover: Codable, Equatable, Sendable {
    /// The licence's TAR id, as in the letter.
    let tarId: String
    /// The key record version the handover was signed for.
    let version: Int
    /// base64url of the pending key's public key.
    let publicKey: String
}

/// Which kind of key a phone key is, for the debug-only label.
enum HolderKeyKind: String, Sendable {
    case secureEnclave = "Secure Enclave"
    case keychain = "Keychain (no Secure Enclave)"
}

/// A key in the Secure Enclave: its private half never leaves the chip; `dataRepresentation` is an
/// opaque blob only this device's Secure Enclave can use.
struct EnclaveSigningKey: HolderSigningKey {
    let key: SecureEnclave.P256.Signing.PrivateKey
    var publicKeyText: String { Base64URL.encode(key.publicKey.x963Representation) }
    func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

extension HolderSigningKey {
    var kind: HolderKeyKind { self is EnclaveSigningKey ? .secureEnclave : .keychain }
}

struct KeychainHolderKeys: HolderKeyStoring {
    static let service = "org.example.licenca.holder-key"
    static let account = "phone-key"

    func makeKey() -> any HolderSigningKey {
        if SecureEnclave.isAvailable,
           let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil),
           let key = try? SecureEnclave.P256.Signing.PrivateKey(accessControl: access) {
            return EnclaveSigningKey(key: key)
        }
        return SoftwareSigningKey()
    }

    /// The Keychain item: `{ tarId, kind, key }` (the key as the Secure Enclave blob or the raw
    /// scalar), plus `version` for a pending key.
    private struct Item: Codable {
        let tarId: String
        let kind: String
        let key: Data
        var version: Int?
    }

    private static let pendingAccount = "pending-phone-key"

    private func item(_ key: any HolderSigningKey, tarId: String, version: Int?) throws -> Data {
        let blob: Data
        switch key {
        case let k as EnclaveSigningKey: blob = k.key.dataRepresentation
        case let k as SoftwareSigningKey: blob = k.key.rawRepresentation
        default: throw KeychainError.unsupported
        }
        return try JSONEncoder().encode(Item(tarId: tarId, kind: key.kind.rawValue, key: blob, version: version))
    }

    private func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: account,
        ]
    }

    /// Writes the item in one step: updates it in place when there is one (the old key stays until
    /// the new one is written), else adds it. Never deletes first.
    private func write(_ data: Data, account: String) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updated = SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw KeychainError.status(updated) }
        var add = query(account)
        add[kSecAttrSynchronizable as String] = false
        add.merge(attributes) { $1 }
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError.status(status) }
    }

    private func read(_ account: String) -> (Item, any HolderSigningKey)? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data,
              let item = try? JSONDecoder().decode(Item.self, from: data) else { return nil }
        let key: (any HolderSigningKey)?
        if item.kind == HolderKeyKind.secureEnclave.rawValue {
            key = (try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: item.key)).map { EnclaveSigningKey(key: $0) }
        } else {
            key = (try? P256.Signing.PrivateKey(rawRepresentation: item.key)).map { SoftwareSigningKey($0) }
        }
        return key.map { (item, $0) }
    }

    func save(_ key: any HolderSigningKey, tarId: String) throws {
        try write(try item(key, tarId: tarId, version: nil), account: Self.account)
    }

    func load(tarId: String) -> (any HolderSigningKey)? {
        guard let (item, key) = read(Self.account), item.tarId == tarId else { return nil }
        return key
    }

    func delete() {
        SecItemDelete(query(Self.account) as CFDictionary)
    }

    func savePending(_ key: any HolderSigningKey, _ pending: PendingHandover) throws {
        try write(try item(key, tarId: pending.tarId, version: pending.version), account: Self.pendingAccount)
    }

    func loadPending() -> (PendingHandover, any HolderSigningKey)? {
        guard let (item, key) = read(Self.pendingAccount), let version = item.version else { return nil }
        return (PendingHandover(tarId: item.tarId, version: version, publicKey: key.publicKeyText), key)
    }

    func deletePending() {
        SecItemDelete(query(Self.pendingAccount) as CFDictionary)
    }

    enum KeychainError: Error {
        case unsupported
        case status(OSStatus)
    }
}
