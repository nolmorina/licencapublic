import Foundation
import Testing
@testable import LicencaKit

/// Every recorded and derived verification scenario: the Swift verifier, answering from the same
/// recording as the TypeScript verifier did, must reach the same result, field by field.
@Suite("Verification scenarios match the TypeScript verifier")
struct ScenarioTests {
    static let file: JSONValue = (try? Fixtures.load("scenarios")) ?? .null
    static let names: [String] = file["scenarios"]?.array.compactMap { $0["name"]?.string } ?? []

    static func scenario(_ name: String) -> JSONValue {
        file["scenarios"]!.array.first { $0["name"]?.string == name }!
    }

    @Test("The fixtures hold all 14 seeded licences and the derived cases")
    func coverage() {
        let all = Self.file["scenarios"]!.array
        let live = all.filter { s in
            let name = s["name"]!.string!
            return s["origin"]?.string == "recorded" && name.hasPrefix("live ") && !name.contains(",")
        }
        #expect(live.count == 14)
        let verdicts = Set(all.compactMap { $0["expected"]?["verdict"]?.string })
        for v in Verdict.allCases { #expect(verdicts.contains(v.rawValue), "no scenario with verdict \(v.rawValue)") }
    }

    @Test("Verdict and evidence", arguments: names)
    func verify(name: String) async throws {
        let s = Self.scenario(name)
        let transport = RecordedTransport(recording: s["recording"]!)
        let now = parseInstant(s["now"]!.string!)
        let verifier = LicenceVerifier(environment: .local, transport: transport, clock: { now })
        var presented: PresentedCredential?
        if let p = s["presented"], !p.isNull {
            presented = PresentedCredential(version: p["version"]!.int!, data: p["data"])
        }
        let result = await verifier.verify(tarId: s["tarId"]!.string!, presented: presented)
        try Self.expectSame(result, s["expected"]!, name)
        let misses = await transport.misses
        #expect(misses.isEmpty, "\(name): requests the TypeScript verifier never made: \(misses)")
    }

    @Test("History", arguments: names)
    func history(name: String) async throws {
        let s = Self.scenario(name)
        guard let expected = s["expectedHistory"], !expected.isNull else { return }
        let transport = RecordedTransport(recording: s["recording"]!)
        let verifier = LicenceVerifier(environment: .local, transport: transport)
        do {
            let entries = try await verifier.history(tarId: s["tarId"]!.string!)
            let want = try #require(expected["entries"]?.arrayValue, "\(name): TypeScript threw \(expected)")
            #expect(entries.count == want.count, "\(name)")
            for (got, e) in zip(entries, want) {
                try Self.expectSameProof(got.proof, e["proof"]!, "\(name) history")
                #expect(Self.canonical(got.licence?.jsonValue) == Self.canonical(e["licence"]), "\(name) history licence")
            }
        } catch {
            let wantError = expected["error"]?.string
            switch error {
            case let e as ChainError:
                #expect(wantError == "ChainError", "\(name): \(e)")
                #expect(expected["failure"]?.string == e.failure.rawValue, "\(name)")
            case is WithdrawnRecordError: #expect(wantError == "WithdrawnRecordError", "\(name)")
            case is PayloadSourceError: #expect(wantError == "PayloadSourceError", "\(name)")
            default: Issue.record("\(name): unexpected error \(error), TypeScript: \(expected)")
            }
        }
    }

    // MARK: - Comparison

    static func canonical(_ v: JSONValue?) -> String? {
        guard let v, !v.isNull else { return nil }
        return try? Canonical.canonicalize(v)
    }

    static func expectSame(_ r: VerificationResult, _ e: JSONValue, _ name: String) throws {
        #expect(r.verdict.rawValue == e["verdict"]!.string!, "\(name): verdict")
        #expect(r.reason.rawValue == e["reason"]!.string!, "\(name): reason")
        #expect(r.tarId == e["tarId"]!.string!, "\(name)")
        #expect(r.chainId == e["chainId"]?.int, "\(name): chainId")
        #expect(r.contract == e["contract"]?.string, "\(name): contract")
        #expect(r.totalVersions == e["totalVersions"]?.int, "\(name): totalVersions")
        #expect(r.presentedSuperseded == e["presentedSuperseded"]!.bool!, "\(name): presentedSuperseded")
        #expect(r.rpcURL == e["rpcUrl"]!.string!, "\(name): rpcUrl")
        #expect(r.checkedAt == parseInstant(e["checkedAt"]!.string!), "\(name): checkedAt")
        try compareProof(r.latest, e["latest"], "\(name): latest")
        try compareProof(r.presented, e["presented"], "\(name): presented")
        #expect(canonical(r.licence?.jsonValue) == canonical(e["licence"]), "\(name): licence")

        let t = e["trust"]!
        #expect(r.trust.owner == t["owner"]?.string, "\(name): owner")
        #expect(r.trust.deployedAtNonce == t["deployedAtNonce"]?.int, "\(name): deployedAtNonce")
        #expect(r.trust.ownerTrusted == t["ownerTrusted"]!.bool!, "\(name): ownerTrusted")
        #expect(r.trust.issuer?.rawValue == t["issuer"]?.string, "\(name): issuer")
        #expect(r.trust.profileId == t["profileId"]?.string, "\(name): profileId")
        #expect(r.trust.profileTrusted == t["profileTrusted"]!.bool!, "\(name): profileTrusted")
        #expect(r.trust.profileVerified == t["profileVerified"]?.bool, "\(name): profileVerified")
        #expect(r.trust.issuerName?.sq == t["issuerName"]?["sq"]?.string, "\(name): issuerName")
        #expect(r.trust.issuerName?.en == t["issuerName"]?["en"]?.string, "\(name): issuerName")

        let w = e["withdrawal"]
        if let w, !w.isNull {
            let got = try #require(r.withdrawal, "\(name): withdrawal missing")
            #expect(got.noticeId == w["noticeId"]!.string!)
            #expect(got.contract == w["contract"]!.string!)
            #expect(got.date == w["date"]!.string!)
            #expect(got.category.rawValue == w["category"]!.string!)
            #expect(got.deployedAtNonce == w["deployedAtNonce"]!.int!)
            try expectSameProof(got.proof, w["proof"]!, "\(name): withdrawal proof")
        } else {
            #expect(r.withdrawal == nil, "\(name): withdrawal")
        }
    }

    static func compareProof(_ got: VersionProof?, _ want: JSONValue?, _ label: String) throws {
        guard let want, !want.isNull else {
            #expect(got == nil, "\(label) should be null")
            return
        }
        let g = try #require(got, "\(label) missing")
        try expectSameProof(g, want, label)
    }

    static func expectSameProof(_ g: VersionProof, _ want: JSONValue, _ label: String) throws {
        #expect(g.version == want["version"]!.int!, "\(label): version")
        #expect(g.canonical == want["canonical"]!.string!, "\(label): canonical")
        #expect(g.bytes == want["bytes"]!.int!, "\(label): bytes")
        #expect(g.computed == want["computed"]!.string!, "\(label): computed")
        #expect(g.onChain == want["onChain"]?.string, "\(label): onChain")
        #expect(g.registryClaim == want["registryClaim"]?.string, "\(label): registryClaim")
        #expect(g.match == want["match"]!.bool!, "\(label): match")
        #expect(canonical(g.payload) == canonical(want["payload"]), "\(label): payload")
    }
}
