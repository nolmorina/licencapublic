import Foundation
import CryptoKit
import Synchronization
import Testing
@testable import LicencaKit

/// The letter's activation on the phone (`LicenceVerifier.activate`) and presentations
/// (`LicenceVerifier.presentation`), end to end in Swift: a recorded live licence (OIK-100003, from
/// scenarios.json) plus an in-memory holder key record on a mocked chain and a mocked handover
/// endpoint that behaves as the server does (or lies). No network.
actor HolderWorld: HTTPTransport {
    enum Mode {
        case honest, refuse, lie
        /// The request never leaves the phone (no connection to the host).
        case unreachable
        /// The server writes the phone's key, then the answer is lost (time-out).
        case writeThenTimeout
        /// The server writes the phone's key and answers, but every later key-record read fails.
        case writeThenReadsFail
    }

    let base: RecordedTransport
    let licenceId: String
    let rootId: String
    let wallet = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
    let recordAddress: String
    var versions: [JSONValue] = []
    var mode: Mode = .honest
    var handoverPosts = 0
    var readsFail = false

    init(recording: JSONValue, licenceId: String, rootId: String) {
        base = RecordedTransport(recording: recording)
        self.licenceId = licenceId
        self.rootId = rootId
        recordAddress = ContractAddress.derive(deployer: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", nonce: 15)!
    }

    var recordId: String { "urn:tar:eip155.31337:\(recordAddress.dropFirst(2))" }

    func payload(_ publicKey: String?, stage: HolderKeyStage, date: String) -> JSONValue {
        var o = JSONObject()
        o["@context"] = .string(rootId)
        o["@type"] = .string(holderKeyType)
        o["licence"] = .string(licenceId)
        o["algorithm"] = .string(holderKeyAlgorithm)
        o["publicKey"] = publicKey.map { .string($0) } ?? .null
        o["stage"] = .string(stage.rawValue)
        o["date"] = .string(date)
        return .object(o)
    }

    func add(_ publicKey: String?, stage: HolderKeyStage, date: String) { versions.append(payload(publicKey, stage: stage, date: date)) }
    func set(mode: Mode) { self.mode = mode }
    func set(readsFail: Bool) { self.readsFail = readsFail }

    private func ok(_ result: String) -> HTTPResponse {
        HTTPResponse(status: 200, body: Data("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"\(result)\"}".utf8))
    }
    private func word(_ n: Int) -> String { "0x" + String(String(n, radix: 16).reversed()).padding(toLength: 64, withPad: "0", startingAt: 0).reversed() }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let c = URLComponents(url: request.url, resolvingAgainstBaseURL: false)!
        if c.path == "/api/rpc", let body = try? JSONParser.parse(String(decoding: request.body ?? Data(), as: UTF8.self)),
           let method = body["method"]?.string, let params = body["params"]?.array {
            let to = params.first?["to"]?.string?.lowercased() ?? params.first?.string?.lowercased()
            if to == recordAddress, !versions.isEmpty {
                if method == "eth_getCode" { return ok("0x6080") }
                let data = params[0]["data"]!.string!
                if data == "0x0644f83a" { return ok(word(versions.count)) }
                if data == "0x8da5cb5b" { return ok("0x000000000000000000000000" + wallet.dropFirst(2)) }
                if data.hasPrefix("0x4c9c2757"), let n = Int(data.dropFirst(10), radix: 16), n < versions.count {
                    return ok(try Canonical.digest(versions[n]).checksum)
                }
                return HTTPResponse(status: 200, body: Data("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":3,\"message\":\"execution reverted: TAR: version does not exist\"}}".utf8))
            }
        }
        if c.path == "/api/tar/\(licenceId)/holder-key" {
            if readsFail { throw URLError(.timedOut) }
            guard let latest = versions.last else { return HTTPResponse(status: 200, body: Data("{\"record\":null}".utf8)) }
            var r = JSONObject()
            r["id"] = .string(recordId)
            r["version"] = .number(Double(versions.count))
            r["data"] = latest
            r["checksum"] = .string(try Canonical.digest(latest).checksum.uppercased())
            var o = JSONObject()
            o["record"] = .object(r)
            return HTTPResponse(status: 200, body: Data(try Canonical.canonicalize(.object(o)).utf8))
        }
        if c.path == "/api/tar/\(licenceId)/holder-key/handover", request.method == "POST" {
            handoverPosts += 1
            let refused = HTTPResponse(status: 403, body: Data("{\"error\":\"handover_refused\"}".utf8))
            switch mode {
            case .refuse: return refused
            case .lie: return HTTPResponse(status: 200, body: Data("{}".utf8))
            case .unreachable: throw URLError(.cannotConnectToHost)
            case .honest, .writeThenTimeout, .writeThenReadsFail: break
            }
            let body = try JSONParser.parse(String(decoding: request.body ?? Data(), as: UTF8.self))
            guard let version = body["version"]?.int, version == versions.count,
                  let current = versions.last, current["stage"]?.string == "letter", let letterKey = current["publicKey"]?.string,
                  let newKey = body["publicKey"]?.string, let signature = body["signature"]?.string,
                  Presentations.verifySignature(publicKey: letterKey, message: HolderLetter.handoverMessage(licenceId: licenceId, version: version, newPublicKey: newKey), signature: signature)
            else { return refused }
            versions.append(payload(newKey, stage: .phone, date: "2026-11-25"))
            if mode == .writeThenTimeout { throw URLError(.timedOut) }
            if mode == .writeThenReadsFail { readsFail = true }
            return HTTPResponse(status: 200, body: Data("{\"key\":{}}".utf8))
        }
        return try await base.send(request)
    }
}

@Suite("Activating a holder letter and presenting from the phone")
struct HolderActivationTests {
    static let scenario: JSONValue = {
        let file = (try? Fixtures.load("scenarios")) ?? .null
        return file["scenarios"]!.array.first { $0["name"]?.string == "live OIK-100003" }!
    }()
    static let now = parseInstant(scenario["now"]!.string!)

    func world() throws -> (HolderWorld, LicenceVerifier) {
        let recording = Self.scenario["recording"]!
        let config = try JSONParser.parse(recording["http"]!["GET /api/config"]!["body"]!.string!)
        let rootId = config["issuers"]!.array.first { $0["id"]?.string == "oik" }!["rootId"]!.string!
        let w = HolderWorld(recording: recording, licenceId: Self.scenario["tarId"]!.string!, rootId: rootId)
        let now = Self.now
        return (w, LicenceVerifier(environment: .local, transport: w, clock: { now }))
    }

    func letterLink(_ key: SoftwareSigningKey, id: String) -> String {
        "http://localhost:3000/letter/\(id)#k=\(Base64URL.encode(key.key.rawRepresentation))"
    }

    @Test("Genuine: the phone's key is anchored and confirmed; the same letter is then used up")
    func genuine() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        let phone = SoftwareSigningKey()
        let outcome = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone)
        guard case .activated(let result, let evidence) = outcome else { Issue.record("got \(outcome)"); return }
        #expect(result.verdict == .valid)
        #expect(evidence.stage == .phone)
        #expect(evidence.publicKey == phone.publicKeyText)
        #expect(evidence.proof.version == 2)
        // A photograph of the letter, scanned by another phone afterwards:
        let thief = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey())
        guard case .alreadyUsed = thief else { Issue.record("got \(thief)"); return }
        #expect(await w.handoverPosts == 1)

        // Presentations from the phone: fresh verifies; a link from two minutes ago is stale; the letter's key cannot present.
        let link = try #require(try phone.presentationLink(base: URL(string: "http://localhost:3000")!, licenceId: w.licenceId, at: Self.now.addingTimeInterval(-10)))
        #expect(await verifier.presentation(scanned: link.absoluteString, result: result) == .verified(secondsAgo: 10))
        let old = try #require(try phone.presentationLink(base: URL(string: "http://localhost:3000")!, licenceId: w.licenceId, at: Self.now.addingTimeInterval(-120)))
        #expect(await verifier.presentation(scanned: old.absoluteString, result: result) == .stale(secondsAgo: 120))
        let byLetter = try #require(try letter.presentationLink(base: URL(string: "http://localhost:3000")!, licenceId: w.licenceId, at: Self.now))
        #expect(await verifier.presentation(scanned: byLetter.absoluteString, result: result) == .badSignature)
        #expect(await verifier.presentation(scanned: "http://localhost:3000/v/\(w.licenceId)", result: result) == .absent)
    }

    @Test("Before the handover, the letter's key cannot present")
    func letterCannotPresent() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        let result = await verifier.verify(tarId: w.licenceId)
        let link = try #require(try letter.presentationLink(base: URL(string: "http://localhost:3000")!, licenceId: w.licenceId, at: Self.now))
        let check = await verifier.presentation(scanned: link.absoluteString, result: result)
        #expect(check == .letterKey)
        #expect(check.needsCaution)
    }

    @Test("A letter older than 30 days is not sent")
    func expired() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-10-25")
        let outcome = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey())
        guard case .expired = outcome else { Issue.record("got \(outcome)"); return }
        #expect(await w.handoverPosts == 0)
    }

    @Test("A letter replaced by a newer one, or a cancelled key: not current, nothing sent")
    func replaced() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.add(SoftwareSigningKey().publicKeyText, stage: .letter, date: "2026-11-21")
        guard case .letterNotCurrent = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("replaced"); return }
        await w.add(nil, stage: .cancelled, date: "2026-11-22")
        guard case .letterNotCurrent = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("cancelled"); return }
        #expect(await w.handoverPosts == 0)
    }

    @Test("The server refuses, or says yes without writing: nothing is bound")
    func refusedOrLying() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.set(mode: .refuse)
        guard case .failed("handover_refused") = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("refuse"); return }
        await w.set(mode: .lie)
        // A 200 that the chain does not bear out: not confirmed, so the phone keeps its key (it can never
        // be adopted while the record stays at the letter's version, but nothing proves the write failed).
        guard case .unconfirmed("not_confirmed") = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("lie"); return }
        // The letter still works afterwards.
        await w.set(mode: .honest)
        guard case .activated = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("honest"); return }
    }

    @Test("Not a letter; a letter for a licence that does not verify")
    func notALetter() async throws {
        let (_, verifier) = try world()
        guard case .notALetter = await verifier.activate(letter: "http://localhost:3000/v/urn:tar:eip155.31337:dc64a140aa3e981100a9beca4e685f962f0cf6c9", newKey: SoftwareSigningKey()) else { Issue.record("v link"); return }
        let unknown = "http://localhost:3000/letter/urn:tar:eip155.31337:\(String(repeating: "de", count: 20))#k=\(Base64URL.encode(SoftwareSigningKey().key.rawRepresentation))"
        guard case .licenceNotVerified = await verifier.activate(letter: unknown, newKey: SoftwareSigningKey()) else { Issue.record("unknown licence"); return }
    }

    // MARK: - A lost answer

    @Test("The request never leaves the phone: nothing was sent, the letter still works")
    func notSent() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.set(mode: .unreachable)
        let kept = Mutex<[Int]>([])
        let outcome = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) { _, version in kept.withLock { $0.append(version) } }
        guard case .failed("not_sent") = outcome else { Issue.record("got \(outcome)"); return }
        #expect(kept.withLock { $0 } == [1]) // the key was kept as pending before sending
        await w.set(mode: .honest)
        guard case .activated = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("honest"); return }
    }

    @Test("Keeping the new key fails: nothing is sent")
    func pendingNotKept() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        struct Full: Error {}
        let outcome = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) { _, _ in throw Full() }
        guard case .failed("storage") = outcome else { Issue.record("got \(outcome)"); return }
        #expect(await w.handoverPosts == 0)
    }

    @Test("The server writes, the answer is lost, the confirming read sees it: activated")
    func timeoutAfterWrite() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.set(mode: .writeThenTimeout)
        let phone = SoftwareSigningKey()
        guard case .activated(_, let e) = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone) else { Issue.record("timeout"); return }
        #expect(e.publicKey == phone.publicKeyText)
    }

    @Test("The server writes, the answer and the confirming read are lost: unconfirmed, then adopted later")
    func confirmingReadFailsThenAdopted() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.set(mode: .writeThenReadsFail)
        let phone = SoftwareSigningKey()
        let outcome = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone)
        guard case .unconfirmed("not_confirmed") = outcome else { Issue.record("got \(outcome)"); return }
        // Still unreadable: nothing decides it.
        guard case .pending = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 1) else { Issue.record("pending"); return }
        // The register answers again: the record names this phone's key.
        await w.set(readsFail: false)
        guard case .adopted(let result, let e) = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 1) else { Issue.record("adopt"); return }
        #expect(result.verdict == .valid)
        #expect(e.stage == .phone && e.publicKey == phone.publicKeyText)
        // Scanning the same letter again with the pending key finishes too, without sending anything.
        let posts = await w.handoverPosts
        guard case .activated = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone) else { Issue.record("rescan"); return }
        #expect(await w.handoverPosts == posts)
        // Another key (a thief's photo of the letter) is told the letter was used.
        guard case .alreadyUsed = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: SoftwareSigningKey()) else { Issue.record("used"); return }
    }

    @Test("A time-out before the server wrote: unconfirmed; resending with the same key finishes")
    func timeoutWithoutWriteThenResend() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        await w.set(mode: .lie) // 200 without writing stands in for "sent, nothing written"
        let phone = SoftwareSigningKey()
        guard case .unconfirmed = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone) else { Issue.record("first"); return }
        guard case .pending = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 1) else { Issue.record("pending"); return }
        await w.set(mode: .honest)
        guard case .activated(_, let e) = await verifier.activate(letter: letterLink(letter, id: w.licenceId), newKey: phone) else { Issue.record("resend"); return }
        #expect(e.publicKey == phone.publicKeyText)
    }

    @Test("A pending key is superseded only by a later verified version that does not name it")
    func superseded() async throws {
        let (w, verifier) = try world()
        let letter = SoftwareSigningKey()
        await w.add(letter.publicKeyText, stage: .letter, date: "2026-11-20")
        let phone = SoftwareSigningKey()
        await w.add(SoftwareSigningKey().publicKeyText, stage: .phone, date: "2026-11-25")
        guard case .superseded = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 1) else { Issue.record("other phone"); return }
        // Still at the version it was signed for: undecided.
        guard case .pending = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 2) else { Issue.record("same version"); return }
        await w.add(nil, stage: .cancelled, date: "2026-11-25")
        guard case .superseded = await verifier.resumeHandover(licenceId: w.licenceId, publicKey: phone.publicKeyText, sentVersion: 2) else { Issue.record("cancelled"); return }
    }

    @Test("Handover answers: which prove that nothing was written")
    func handoverAnswers() async {
        struct Answer: HTTPTransport {
            let result: Result<HTTPResponse, URLError>
            func send(_ request: HTTPRequest) async throws -> HTTPResponse { try result.get() }
        }
        func post(_ r: Result<HTTPResponse, URLError>) async -> HandoverPost {
            await LicencaAPIClient(baseURL: URL(string: "http://localhost:3000")!, transport: Answer(result: r))
                .sendHandover("urn:tar:eip155.31337:\(String(repeating: "ab", count: 20))", version: 1, publicKey: "k", signature: "s")
        }
        func body(_ status: Int, _ code: String) -> Result<HTTPResponse, URLError> { .success(HTTPResponse(status: status, body: Data("{\"error\":\"\(code)\"}".utf8))) }
        #expect(await post(.success(HTTPResponse(status: 200, body: Data("{}".utf8)))) == .accepted)
        #expect(await post(body(403, "handover_refused")) == .refused("handover_refused"))
        #expect(await post(body(429, "rate_limited")) == .refused("rate_limited"))
        #expect(await post(body(504, "not_confirmed")) == .unknown("not_confirmed"))
        #expect(await post(body(500, "unexpected")) == .unknown("unexpected"))
        #expect(await post(body(409, "registry_conflict")) == .unknown("registry_conflict"))
        #expect(await post(.failure(URLError(.cannotConnectToHost))) == .notSent)
        #expect(await post(.failure(URLError(.notConnectedToInternet))) == .notSent)
        #expect(await post(.failure(URLError(.timedOut))) == .unknown("unexpected"))
        #expect(await post(.failure(URLError(.networkConnectionLost))) == .unknown("unexpected"))
    }

    @Test("A cancelled chain read is not retried")
    func cancelledReadIsNotRetried() async {
        actor Cancelled: HTTPTransport {
            var sends = 0
            func send(_ request: HTTPRequest) async throws -> HTTPResponse {
                sends += 1
                throw URLError(.cancelled)
            }
        }
        let t = Cancelled()
        let reader = RPCChainReader(rpcURL: URL(string: "http://localhost:3000/api/rpc")!, transport: t)
        do {
            _ = try await reader.transactionCount("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266")
            Issue.record("no error")
        } catch {
            #expect(error.failure == .rpcUnreachable)
        }
        #expect(await t.sends == 1)
    }
}
