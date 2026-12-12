import Foundation
import Testing
@testable import LicencaKit

/// Opt-in: `LICENCA_LIVE=1 swift test --filter LiveTests` with the web app running at
/// http://localhost:3000. READ ONLY: it verifies every licence in the register and compares the
/// Swift verdict with the TypeScript verifier's (recorded by `scripts/ios-fixtures.ts` into
/// live-expected.json, the code the website runs in the browser).
@Suite("Live stack (LICENCA_LIVE=1)", .enabled(if: ProcessInfo.processInfo.environment["LICENCA_LIVE"] == "1"))
struct LiveTests {
    @Test("Every seeded licence: the Swift verdict equals the website's")
    func everyLicence() async throws {
        let expected = try Fixtures.load("live-expected")["licences"]!.array
        #expect(expected.count == 14)
        let verifier = LicenceVerifier(environment: .local)
        for e in expected {
            let number = e["number"]!.string!
            let id = e["id"]!.string!
            let resolved = try await verifier.resolve(number)
            #expect(resolved == id, "\(number): register")
            let result = await verifier.verify(tarId: id)
            #expect(result.verdict.rawValue == e["verdict"]!.string!, "\(number): \(result.verdict) / \(result.reason)")
            #expect(result.reason.rawValue == e["reason"]!.string!, "\(number)")
            #expect(result.totalVersions == e["version"]!.int!, "\(number): versions")
            #expect(result.trust.issuer?.rawValue == e["issuer"]!.string!, "\(number): issuer")
            if result.verdict != .withdrawn { #expect(result.licence?.licenceNumber == number) }
            print("live \(number): \(result.verdict.rawValue) / \(result.reason.rawValue), v\(result.totalVersions ?? 0), \(result.trust.issuer?.rawValue ?? "-")")
        }
    }

    @Test("History of every seeded licence verifies against the chain")
    func histories() async throws {
        let verifier = LicenceVerifier(environment: .local)
        for e in try Fixtures.load("live-expected")["licences"]!.array {
            let entries = try await verifier.history(tarId: e["id"]!.string!)
            #expect(entries.count == e["version"]!.int!)
            #expect(entries.allSatisfy { $0.proof.match }, "\(e["number"]!.string!)")
        }
    }

    @Test("A register that answers a number with another valid licence is not believed")
    func lyingRegister() async throws {
        let all = try Fixtures.load("live-expected")["licences"]!.array
        let valid = all.filter { $0["verdict"]!.string! == "valid" }
        let asked = valid[0]["number"]!.string!
        let other = valid[1]
        let honest = LicenceVerifier(environment: .local)
        #expect(try await honest.verify(scanned: asked).verdict == .valid)
        let lying = LicenceVerifier(environment: .local, transport: LyingRegister(answer: other["id"]!.string!))
        let result = try await lying.verify(scanned: asked)
        #expect(result.verdict == .unverifiable)
        #expect(result.reason == .numberMismatch)
        #expect(result.licence == nil)
        // A link to a TAR id asks for that record, so there is no number to hold it to.
        #expect(try await lying.verify(scanned: other["id"]!.string!).licence?.licenceNumber == other["number"]!.string!)
    }
}

/// The real stack, except that every register lookup is answered with one fixed TAR id.
private struct LyingRegister: HTTPTransport {
    let answer: String
    let inner = URLSessionTransport()

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.url.path == "/api/register" {
            return HTTPResponse(status: 200, body: Data("{\"id\":\"\(answer)\"}".utf8))
        }
        return try await inner.send(request)
    }
}
