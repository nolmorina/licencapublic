import Foundation
import CryptoKit
import Testing
@testable import LicencaKit

/// The holder letter in Swift against the TypeScript fixtures (`scripts/holder-key-fixtures.ts`):
/// byte formats, letter links, presentations, the handover message, the 30 days, and
/// `checkHolderKey` scenarios on mocked chain and Registry answers. Then the activation flow
/// against a recorded licence plus an in-memory key record and handover endpoint.
@Suite("Holder letter: cross-language vectors")
struct HolderKeyVectorTests {
    static let v: JSONValue = (try? Fixtures.load("holder-key-vectors")) ?? .null

    @Test("base64url vectors")
    func base64url() throws {
        for c in Self.v["base64url"]!["valid"]!.array {
            let data = Data(hexString: c["hex"]!.string!)
            #expect(Base64URL.encode(data) == c["text"]!.string!)
            #expect(Base64URL.decode(c["text"]!.string!) == data)
        }
        let invalid = Self.v["base64url"]!["invalid"]!.array
        #expect(invalid.count >= 7)
        for t in invalid { #expect(Base64URL.decode(t.string!) == nil, "\(t.string!)") }
    }

    @Test("Letter links parse like TypeScript; the scalar derives the registered key")
    func letterLinks() throws {
        let holder = Self.v["holder"]!
        for link in Self.v["letterLinks"]!["valid"]!.array {
            let parsed = try #require(HolderLetter.parse(link.string!), "\(link.string!)")
            #expect(parsed.privateKey == holder["privateKey"]!.string!)
            #expect(TarID.same(parsed.licenceId, Self.v["licenceId"]!.string!))
        }
        for link in Self.v["letterLinks"]!["invalid"]!.array { #expect(HolderLetter.parse(link.string!) == nil, "\(link.string!)") }
        let key = try #require(SoftwareSigningKey(privateScalar: holder["privateKey"]!.string!))
        #expect(key.publicKeyText == holder["publicKey"]!.string!)
    }

    @Test("node:crypto's signature verifies with CryptoKit")
    func signature() {
        let s = Self.v["signature"]!
        let pub = Self.v["holder"]!["publicKey"]!.string!
        #expect(Presentations.verifySignature(publicKey: pub, message: s["message"]!.string!, signature: s["signature"]!.string!))
        #expect(!Presentations.verifySignature(publicKey: pub, message: s["message"]!.string! + "0", signature: s["signature"]!.string!))
        #expect(!Presentations.verifySignature(publicKey: Self.v["stranger"]!["publicKey"]!.string!, message: s["message"]!.string!, signature: s["signature"]!.string!))
    }

    static let presentationNames: [String] = v["presentations"]?.array.compactMap { $0["name"]?.string } ?? []

    @Test("Presentations: the outcome TypeScript gave", arguments: presentationNames)
    func presentation(name: String) throws {
        let c = Self.v["presentations"]!.array.first { $0["name"]?.string == name }!
        let pub = Self.v["holder"]!["publicKey"]!.string!
        func evidence(_ publicKey: String?, _ stage: HolderKeyStage) -> HolderKeyEvidence {
            HolderKeyEvidence(recordId: "r", contract: "0x0", publicKey: publicKey, stage: stage, date: "2026-11-18",
                              proof: VersionProof(version: 1, payload: .null, canonical: "", bytes: 0, computed: "0x", onChain: nil, registryClaim: nil, match: true),
                              deployedAtNonce: 3)
        }
        let key: HolderKeyCheck = switch c["key"]!.string! {
        case "none": .none
        case "cancelled": .cancelled(evidence(nil, .cancelled))
        case "letter": .registered(evidence(pub, .letter))
        default: .registered(evidence(pub, .phone))
        }
        let parsed = try #require(Presentations.parse(link: c["link"]!.string!))
        let now = Date(timeIntervalSince1970: Double(Self.v["now"]!.int!))
        let got = Presentations.verify(licenceId: parsed.licenceId, input: parsed.input, key: key, now: now)
        let want = c["expected"]!
        #expect(got.status == want["status"]!.string!, "\(name)")
        switch got {
        case .verified(let n), .stale(let n): #expect(n == want["secondsAgo"]!.int!, "\(name)")
        default: break
        }
    }

    @Test("The handover message and signature; a replay does not verify")
    func handover() {
        let h = Self.v["handover"]!
        let id = Self.v["licenceId"]!.string!
        #expect(HolderLetter.handoverMessage(licenceId: id, version: h["version"]!.int!, newPublicKey: h["newPublicKey"]!.string!) == h["message"]!.string!)
        #expect(Presentations.verifySignature(publicKey: h["letterPublicKey"]!.string!, message: h["message"]!.string!, signature: h["signature"]!.string!))
        #expect(!Presentations.verifySignature(publicKey: h["letterPublicKey"]!.string!, message: h["replayMessage"]!.string!, signature: h["signature"]!.string!))
    }

    @Test("A letter works for 30 Kosovo days, as on the server")
    func expiry() {
        for c in Self.v["letterExpiry"]!.array {
            #expect(HolderLetter.expired(c["date"]!.string!, now: parseInstant(c["now"]!.string!)) == c["expired"]!.bool!, "\(c)")
        }
    }

    /// Writes a Swift-made vector for `tests/unit/holder-key-swift.test.ts` when asked:
    /// `LICENCA_WRITE_SWIFT_VECTOR=1 swift test --filter HolderKeyVectorTests`.
    @Test("Swift-made vector (written only when asked)")
    func swiftVector() throws {
        guard ProcessInfo.processInfo.environment["LICENCA_WRITE_SWIFT_VECTOR"] == "1" else { return }
        let letter = SoftwareSigningKey()
        let phone = SoftwareSigningKey()
        let id = Self.v["licenceId"]!.string!
        let base = URL(string: "http://localhost:3000")!
        let t = 1_795_000_000
        let presentation = try phone.sign(Data(Presentations.message(licenceId: id, t: t).utf8))
        let handover = HolderLetter.handoverMessage(licenceId: id, version: 1, newPublicKey: phone.publicKeyText)
        var o = JSONObject()
        o["note"] = "TEST VECTOR ONLY, made by HolderKeyTests.swiftVector with CryptoKit. These keys protect nothing."
        o["licenceId"] = .string(id)
        o["letterPrivateKey"] = .string(Base64URL.encode(letter.key.rawRepresentation))
        o["letterPublicKey"] = .string(letter.publicKeyText)
        o["phonePublicKey"] = .string(phone.publicKeyText)
        o["t"] = .number(Double(t))
        o["presentationLink"] = .string(Presentations.link(base: base, licenceId: id, presentation: Presentation(t: t, s: Base64URL.encode(presentation)))!.absoluteString)
        o["handoverMessage"] = .string(handover)
        o["handoverSignature"] = .string(Base64URL.encode(try letter.sign(Data(handover.utf8))))
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Fixtures/holder-key-swift.json")
        try (try Canonical.canonicalize(.object(o)) + "\n").write(to: url, atomically: true, encoding: .utf8)
    }
}

// MARK: - checkHolderKey scenarios

/// A chain answering from a scenario's contracts.
struct ScenarioChain: ChainReading {
    let rpcURL = "mock://chain"
    let s: JSONValue

    private func down() throws(ChainError) { if s["chainDown"]?.bool == true { throw ChainError(.rpcUnreachable, "down") } }
    private func contract(_ c: String) throws(ChainError) -> JSONValue {
        guard let found = s["contracts"]?[c.lowercased()] else { throw ChainError(.noContract, "none") }
        return found
    }
    func chainId() async throws(ChainError) -> Int { 31337 }
    func state(_ c: String) async throws(ChainError) -> ContractState {
        try down()
        let x = try contract(c)
        return ContractState(totalVersions: x["checksums"]!.array.count, owner: x["owner"]!.string!.lowercased())
    }
    func checksum(_ c: String, version: Int) async throws(ChainError) -> String {
        try down()
        let sums = try contract(c)["checksums"]!.array
        guard version >= 1, version <= sums.count else { throw ChainError(.noSuchVersion, "none") }
        return sums[version - 1].string!
    }
    func transactionCount(_ account: String) async throws(ChainError) -> Int {
        try down()
        return s["transactions"]?[account.lowercased()]?.int ?? 0
    }
}

@Suite("Holder key record scenarios match the TypeScript verifier")
struct HolderKeyScenarioTests {
    static let file: JSONValue = (try? Fixtures.load("holder-key-scenarios")) ?? .null
    static let names: [String] = file["scenarios"]?.array.compactMap { $0["name"]?.string } ?? []

    @Test("The design's cases are all there")
    func coverage() {
        for n in ["genuine", "deployed by another wallet", "owner() names the chamber, but its wallet did not deploy it", "names another licence",
                  "older version presented as current", "tampered content", "cancelled key", "Registry down"] { #expect(Self.names.contains(n), "\(n)") }
    }

    @Test("checkHolderKey", arguments: names)
    func scenario(name: String) async throws {
        let s = Self.file["scenarios"]!.array.first { $0["name"]?.string == name }!
        let i = s["issuer"]!
        let issuer = TrustedIssuer(id: IssuerID(rawValue: i["id"]!.string!)!, wallet: i["wallet"]!.string!, profileId: nil, rootId: i["rootId"]!.string!)
        let source = s["source"]!
        let check = await LicenceVerification.checkHolderKey(
            licenceId: s["licenceId"]!.string!, issuer: issuer, chain: ScenarioChain(s: s), chainId: 31337, nonces: DeploymentIndex(),
            fetch: {
                if source.string == "down" { throw PayloadSourceError() }
                if source.isNull { return nil }
                return FetchedNotice(id: source["id"], version: FetchedVersion(version: source["version"], data: source["data"], checksum: source["checksum"]))
            })
        let want = s["expected"]!
        #expect(check.status == want["status"]!.string!, "\(name)")
        if let e = check.evidence {
            #expect(e.recordId == want["recordId"]!.string!)
            #expect(e.contract == want["contract"]!.string!)
            #expect(e.publicKey == want["publicKey"]?.string)
            #expect(e.stage.rawValue == want["stage"]!.string!)
            #expect(e.date == want["date"]!.string!)
            #expect(e.deployedAtNonce == want["deployedAtNonce"]!.int!)
            #expect(e.proof.version == want["version"]!.int!)
            #expect(e.proof.computed == want["computed"]!.string!)
        }
    }
}

extension Data {
    init(hexString: String) {
        var bytes: [UInt8] = []
        var i = hexString.startIndex
        while i < hexString.endIndex {
            let j = hexString.index(i, offsetBy: 2)
            bytes.append(UInt8(hexString[i..<j], radix: 16)!)
            i = j
        }
        self.init(bytes)
    }
}
