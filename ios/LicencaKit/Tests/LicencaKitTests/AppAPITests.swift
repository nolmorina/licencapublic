import Foundation
import Testing
@testable import LicencaKit

@Suite("Links, lookups and pinned trust")
struct AppAPITests {
    static let id = "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"

    @Test("LinkParser classifies links, ids and numbers without network")
    func linkParser() {
        let cases: [(String, ScannedInput)] = [
            (Self.id, .tarID(Self.id, link: nil)),
            ("  \(Self.id)\n", .tarID(Self.id, link: nil)),
            ("URN:TAR:EIP155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", .tarID(Self.id, link: nil)),
            ("urn:tar:eip155.31337:0X9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", .tarID("urn:tar:eip155.31337:0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", link: nil)),
            ("http://localhost:3000/v/\(Self.id)", .tarID(Self.id, link: URL(string: "http://localhost:3000/v/\(Self.id)")!)),
            ("http://192.168.1.20:3000/v/urn%3Atar%3Aeip155.31337%3A9fe46736679d2d9a65f0992f2272de9f3c7fa6e0?proof=1",
             .tarID(Self.id, link: URL(string: "http://192.168.1.20:3000/v/urn%3Atar%3Aeip155.31337%3A9fe46736679d2d9a65f0992f2272de9f3c7fa6e0?proof=1")!)),
            ("HTTPS://licenca.example/certificate/\(Self.id)#top", .tarID(Self.id, link: URL(string: "HTTPS://licenca.example/certificate/\(Self.id)#top")!)),
            ("localhost:3000/v/\(Self.id)", .tarID(Self.id, link: nil)),
            ("licenca.example/v/\(Self.id)", .tarID(Self.id, link: nil)),
            ("http://localhost:3000/n/OIK-100001", .licenceNumber("OIK-100001", link: URL(string: "http://localhost:3000/n/OIK-100001")!)),
            ("http://localhost:3000/n/omk-100003/", .licenceNumber("OMK-100003", link: URL(string: "http://localhost:3000/n/omk-100003/")!)),
            ("http://localhost:3000/?number=OIK-999999", .licenceNumber("OIK-999999", link: URL(string: "http://localhost:3000/?number=OIK-999999")!)),
            ("OIK-100001", .licenceNumber("OIK-100001", link: nil)),
            (" oik-100001 ", .licenceNumber("OIK-100001", link: nil)),
            ("OIK 100001", .licenceNumber("OIK-100001", link: nil)),
            ("omk100002", .licenceNumber("OMK-100002", link: nil)),
            ("OIK\u{2013}100001", .licenceNumber("OIK-100001", link: nil)),
            ("OIK-10001", .unrecognised),
            ("XYZ-100001", .unrecognised),
            ("OIK-１００００１", .unrecognised),
            ("urn:tar:eip155.31337:xyz", .unrecognised),
            ("ftp://host/v/\(Self.id)", .unrecognised),
            ("http://localhost:3000/v/", .unrecognised),
            ("", .unrecognised),
            ("hello", .unrecognised),
        ]
        for (input, expected) in cases { #expect(LinkParser.classify(input) == expected, "\(input)") }
    }

    @Test("Licence number lookups match lookupLicenceNumber", arguments: 0..<6)
    func lookups(index: Int) async throws {
        let all = try Fixtures.load("lookups").array
        let c = all[index]
        let transport = RecordedTransport(recording: c["recording"]!)
        let api = LicencaAPIClient(baseURL: URL(string: "http://localhost:3000")!, transport: transport)
        let expected = c["expected"]!
        do {
            let id = try await api.lookupLicenceNumber(c["input"]!.string!)
            #expect(expected["error"] == nil, "\(c["input"]!)")
            #expect(id == expected["id"]?.string, "\(c["input"]!)")
        } catch {
            #expect(error.code == expected["error"]?.string, "\(c["input"]!)")
        }
        #expect(await transport.misses.isEmpty)
    }

    @Test("A result without a licence, or with the number asked for, is left as it is")
    func holdingToNumber() {
        let r = VerificationResult(tarId: Self.id, rpcURL: "http://localhost:3000/api/rpc", checkedAt: Date(timeIntervalSince1970: 0))
        #expect(LicenceVerifier.holding(r, toNumber: "OIK-100001") == r)
    }

    @Test("resolve() turns links and numbers into TAR ids")
    func resolve() async throws {
        let all = try Fixtures.load("lookups").array
        let recording = all.first { $0["input"]!.string! == "OIK-100001" }!["recording"]!
        let verifier = LicenceVerifier(environment: .local, transport: RecordedTransport(recording: recording))
        let expected = all.first { $0["input"]!.string! == "OIK-100001" }!["expected"]!["id"]!.string!
        #expect(try await verifier.resolve("http://localhost:3000/n/OIK-100001") == expected)
        #expect(try await verifier.resolve("oik 100001") == expected)
        #expect(try await verifier.resolve("http://localhost:3000/v/\(Self.id)") == Self.id)
        await #expect(throws: LicencaError.unrecognisedInput) { try await verifier.resolve("not a licence") }

        let missing = all.first { $0["input"]!.string! == "OIK-999999" }!["recording"]!
        let v2 = LicenceVerifier(environment: .local, transport: RecordedTransport(recording: missing))
        await #expect(throws: LicencaError.licenceNumberNotFound("OIK-999999")) { try await v2.resolve("OIK-999999") }

        let down = LicenceVerifier(environment: .local, transport: RecordedTransport(recording: ["http": [:], "rpc": [:], "httpFallback": ["network": true]]))
        await #expect(throws: LicencaError.lookupFailed("unexpected")) { try await down.resolve("OIK-100001") }
    }

    /// The recording of a valid licence, to vary the server's config.
    static func validRecording() throws -> (JSONValue, String) {
        let s = try Fixtures.load("scenarios")["scenarios"]!.array.first { $0["name"]!.string! == "live OIK-100001" }!
        return (s["recording"]!, s["tarId"]!.string!)
    }

    static func config(chainId: Int = 31337, oik: String = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", omk: String? = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8") throws -> String {
        let (rec, _) = try validRecording()
        var cfg = try JSONParser.parse(rec["http"]!["GET /api/config"]!["body"]!.string!).objectValue!
        cfg["chainId"] = .number(Double(chainId))
        var issuers = cfg["issuers"]!.array
        issuers = issuers.compactMap { entry in
            guard var o = entry.objectValue else { return nil }
            if o["id"] == "oik" { o["wallet"] = .string(oik) }
            if o["id"] == "omk" { if let omk { o["wallet"] = .string(omk) } else { return nil } }
            return .object(o)
        }
        cfg["issuers"] = .array(issuers)
        return try Canonical.canonicalize(.object(cfg))
    }

    @Test("Unchanged config: the pinned wallets agree and the licence is valid")
    func pinnedAgree() async throws {
        let (rec, id) = try Self.validRecording()
        let t = RecordedTransport(recording: rec)
        await t.set(http: "GET /api/config", .response(200, try Self.config()))
        let r = await LicenceVerifier(environment: .local, transport: t, clock: { parseInstant("2026-11-25T12:00:00Z") }).verify(tarId: id)
        #expect(r.verdict == .valid)
    }

    @Test("A server naming another wallet is refused, even with mixed letter case accepted")
    func serverWalletMismatch() async throws {
        let (rec, id) = try Self.validRecording()
        let t = RecordedTransport(recording: rec)
        await t.set(http: "GET /api/config", .response(200, try Self.config(omk: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc")))
        let r = await LicenceVerifier(environment: .local, transport: t).verify(tarId: id)
        #expect(r.verdict == .unverifiable)
        #expect(r.reason == .serverMismatch)
        #expect(r.serverMismatch == ServerMismatch(chainId: nil, issuers: [.omk]))
        #expect(r.licence == nil)
        #expect(await t.requests.allSatisfy { !$0.hasPrefix("eth_") }, "nothing is read once the server is refused")

        let upper = RecordedTransport(recording: rec)
        await upper.set(http: "GET /api/config", .response(200, try Self.config(oik: "0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266")))
        #expect(await LicenceVerifier(environment: .local, transport: upper).verify(tarId: id).reason != .serverMismatch)
    }

    @Test("A server on another chain, or missing a chamber, is refused")
    func serverChainMismatch() async throws {
        let (rec, id) = try Self.validRecording()
        let t = RecordedTransport(recording: rec)
        await t.set(http: "GET /api/config", .response(200, try Self.config(chainId: 1)))
        let r = await LicenceVerifier(environment: .local, transport: t).verify(tarId: id)
        #expect(r.reason == .serverMismatch)
        #expect(r.serverMismatch == ServerMismatch(chainId: 1, issuers: []))

        let missing = RecordedTransport(recording: rec)
        await missing.set(http: "GET /api/config", .response(200, try Self.config(omk: nil)))
        let r2 = await LicenceVerifier(environment: .local, transport: missing).verify(tarId: id)
        #expect(r2.serverMismatch?.issuers == [.omk])
    }

    @Test("Config unreachable, or no wallets pinned: unverifiable, never valid")
    func configProblems() async throws {
        let (rec, id) = try Self.validRecording()
        let t = RecordedTransport(recording: rec)
        await t.set(http: "GET /api/config", .response(503, "{\"error\":\"unexpected\"}"))
        let r = await LicenceVerifier(environment: .local, transport: t).verify(tarId: id)
        #expect(r.verdict == .unverifiable)
        #expect(r.reason == .configUnreachable)

        #expect(!LicencaEnvironment.production.isConfigured)
        #expect(LicencaEnvironment.local.isConfigured)
        let prod = await LicenceVerifier(environment: .production, transport: RecordedTransport(recording: rec)).verify(tarId: id)
        #expect(prod.verdict == .unverifiable)
        #expect(prod.reason == .notConfigured)
    }

    @Test("The relay URL follows the base URL")
    func environment() {
        #expect(LicencaEnvironment.local.effectiveRPCURL.absoluteString == "http://localhost:3000/api/rpc")
        let lan = LicencaEnvironment.local.with(baseURL: URL(string: "http://192.168.1.20:3000/")!)
        #expect(lan.effectiveRPCURL.absoluteString == "http://192.168.1.20:3000/api/rpc")
        #expect(LicencaEnvironment.production.effectiveRPCURL.absoluteString == "https://node.mainnet.etherlink.com")
        #expect(LicencaEnvironment.production.chainId == 42793)
        let link = LicencaEnvironment.local.verificationLink(tarId: Self.id)!
        #expect(link.absoluteString == "http://localhost:3000/v/\(Self.id)")
        #expect(LinkParser.classify(link.absoluteString) == .tarID(Self.id, link: link))
        let short = LicencaEnvironment.local.shortLink(licenceNumber: "OIK-100001")!
        #expect(LinkParser.classify(short.absoluteString) == .licenceNumber("OIK-100001", link: short))
    }

    @Test("A credential file is verified through verify(credential:)")
    func credentialFile() async throws {
        let s = try Fixtures.load("scenarios")["scenarios"]!.array.first { $0["name"]!.string! == "presented old version" }!
        let p = s["presented"]!
        let file = CredentialFile(id: s["tarId"]!.string!, version: p["version"]!.int!, data: p["data"]!)
        let reparsed = try #require(CredentialFile(parsing: file.jsonText))
        #expect(reparsed == file)
        let now = parseInstant(s["now"]!.string!)
        let r = await LicenceVerifier(environment: .local, transport: RecordedTransport(recording: s["recording"]!), clock: { now }).verify(credential: reparsed)
        #expect(r.verdict.rawValue == s["expected"]!["verdict"]!.string!)
        #expect(r.presentedSuperseded)
    }
}
