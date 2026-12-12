import Foundation
import Testing
@testable import LicencaKit

/// A check that began from a licence number: the register only suggests which record to check, and
/// the verified licence must carry that number. Mirrors `tests/unit/number-holding.test.ts`
/// (`holdToNumber` in `src/lib/licence/verify.ts`), then the `…/v/<id>?n=<number>` links the website
/// makes after a typed lookup.
@Suite("Holding a verified licence to the number the check began from")
struct NumberHoldingTests {
    /// The recorded result of a scenario in `scenarios.json`, verified here.
    static func verified(_ name: String) async throws -> VerificationResult {
        let s = ScenarioTests.scenario(name)
        let now = parseInstant(s["now"]!.string!)
        let verifier = LicenceVerifier(environment: .local, transport: RecordedTransport(recording: s["recording"]!), clock: { now })
        var presented: PresentedCredential?
        if let p = s["presented"], !p.isNull { presented = PresentedCredential(version: p["version"]!.int!, data: p["data"]) }
        return await verifier.verify(tarId: s["tarId"]!.string!, presented: presented)
    }

    static func verifier(_ name: String) -> LicenceVerifier {
        let s = ScenarioTests.scenario(name)
        let now = parseInstant(s["now"]!.string!)
        return LicenceVerifier(environment: .local, transport: RecordedTransport(recording: s["recording"]!), clock: { now })
    }

    static let oik1 = "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"

    // MARK: - holding(_:toNumber:), as holdToNumber

    @Test("The same number keeps the verdict and the licence")
    func sameNumber() async throws {
        let r = try await Self.verified("live OIK-100001")
        #expect(r.verdict == .valid)
        #expect(r.licence?.licenceNumber == "OIK-100001")
        #expect(LicenceVerifier.holding(r, toNumber: "OIK-100001") == r)
    }

    @Test("Compares trimmed and in upper case")
    func normalised() async throws {
        let r = try await Self.verified("live OIK-100001")
        let held = LicenceVerifier.holding(r, toNumber: "  oik-100001 ")
        #expect(held.verdict == .valid)
        #expect(held.licence?.licenceNumber == "OIK-100001")
        #expect(held == r)
    }

    @Test("A genuine licence with another number is unverifiable, and nothing of it is kept")
    func otherNumber() async throws {
        let r = try await Self.verified("live OIK-100001")
        #expect(r.verdict == .valid)
        #expect(r.latest != nil)
        let held = LicenceVerifier.holding(r, toNumber: "OIK-100002")
        #expect(held.verdict == .unverifiable)
        #expect(held.reason == .numberMismatch)
        #expect(held.licence == nil)
        #expect(held.latest == nil)
        #expect(held.presented == nil)
        #expect(held.presentedSuperseded == false)
        #expect(held.tarId == r.tarId)
    }

    @Test("A presented file of another number is dropped too")
    func presentedDropped() async throws {
        let r = try await Self.verified("presented old version")
        #expect(r.presented != nil)
        #expect(r.presentedSuperseded)
        let asked = r.licence!.licenceNumber == "OIK-999999" ? "OIK-999998" : "OIK-999999"
        let held = LicenceVerifier.holding(r, toNumber: asked)
        #expect(held.verdict == .unverifiable)
        #expect(held.presented == nil)
        #expect(held.presentedSuperseded == false)
        #expect(held.latest == nil)
        #expect(held.licence == nil)
    }

    @Test("Every authentic verdict is caught, not only valid")
    func revokedCaught() async throws {
        let r = try await Self.verified("live OIK-100007")
        #expect(r.verdict == .revoked)
        #expect(LicenceVerifier.holding(r, toNumber: "OIK-999999").verdict == .unverifiable)
    }

    @Test("The other chamber's licence answering a number is caught")
    func otherChamber() async throws {
        let r = try await Self.verified("live OMK-100001")
        #expect(r.licence != nil)
        let held = LicenceVerifier.holding(r, toNumber: "OIK-100001")
        #expect(held.verdict == .unverifiable)
        #expect(held.reason == .numberMismatch)
    }

    @Test("A result without a verified licence is returned unchanged")
    func noLicence() async throws {
        let missing = try await Self.verified("no contract at the address")
        #expect(missing.licence == nil)
        #expect(LicenceVerifier.holding(missing, toNumber: "OIK-123456") == missing)
        let tampered = try await Self.verified("tampered payload")
        #expect(tampered.verdict == .tampered)
        #expect(LicenceVerifier.holding(tampered, toNumber: "OIK-123456") == tampered)
    }

    // MARK: - Links that carry the number: …/v/<id>?n=<number>

    @Test("expectedNumber reads n from a verdict link as the website does")
    func expectedNumber() {
        let id = Self.oik1
        let cases: [(String, String?)] = [
            ("http://localhost:3000/v/\(id)?n=OIK-100001", "OIK-100001"),
            ("http://localhost:3000/v/\(id)?proof=1&n=oik-100001", "OIK-100001"),
            ("http://localhost:3000/v/\(id)?n=%20oik-100001%20", "OIK-100001"),
            ("http://localhost:3000/v/\(id)?n=oik+100001", "OIK 100001"),
            ("localhost:3000/v/\(id)?n=OIK-100002", "OIK-100002"),
            ("http://localhost:3000/v/\(id)?n=not-a-number", "NOT-A-NUMBER"),
            ("http://localhost:3000/v/\(id)?n=\(String(repeating: "x", count: 40))", String(repeating: "X", count: 32)),
            ("http://localhost:3000/v/\(id)", nil),
            ("http://localhost:3000/v/\(id)?n=", nil),
            ("http://localhost:3000/v/\(id)?n=%20%20", nil),
            ("http://localhost:3000/v/\(id)?n", nil),
            ("http://localhost:3000/v/\(id)?n=OIK-100001&n=OIK-100002", nil),
            ("http://localhost:3000/certificate/\(id)?n=OIK-100002", nil),
            ("http://localhost:3000/n/OIK-100001?n=OIK-100002", nil),
            (id, nil),
            ("OIK-100001", nil),
        ]
        for (input, expected) in cases { #expect(LinkParser.expectedNumber(input) == expected, "\(input)") }
        // The link still names the record it did before.
        #expect(LinkParser.classify("http://localhost:3000/v/\(id)?n=OIK-100001") == .tarID(id, link: URL(string: "http://localhost:3000/v/\(id)?n=OIK-100001")!))
    }

    @Test("A link with the licence's own number is valid")
    func linkMatchingNumber() async throws {
        let r = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)?n=OIK-100001")
        #expect(r.verdict == .valid)
        #expect(r.licence?.licenceNumber == "OIK-100001")
        let lower = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)?n=oik-100001")
        #expect(lower.verdict == .valid)
    }

    @Test("A link holding the check to another number is unverifiable and shows nothing of the licence")
    func linkOtherNumber() async throws {
        let r = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)?n=OIK-100002")
        #expect(r.verdict == .unverifiable)
        #expect(r.reason == .numberMismatch)
        #expect(r.licence == nil)
        #expect(r.latest == nil)
    }

    @Test("A malformed n holds the check to a number no licence carries, as on the web")
    func linkMalformedNumber() async throws {
        let r = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)?n=hello")
        #expect(r.verdict == .unverifiable)
        #expect(r.reason == .numberMismatch)
        #expect(r.licence == nil)
    }

    @Test("A link without n, or with a blank one, is not held")
    func linkWithoutNumber() async throws {
        let plain = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)")
        #expect(plain.verdict == .valid)
        let blank = try await Self.verifier("live OIK-100001").verify(scanned: "http://localhost:3000/v/\(Self.oik1)?n=")
        #expect(blank.verdict == .valid)
    }
}

/// Holder-key record dates as `isCalendarDay` in `holder-key.ts` reads them.
@Suite("Holder-key days: the TypeScript calendar check")
struct HolderKeyDayTests {
    @Test("Years 0000 to 0099 are refused for key records, accepted for licence dates (as in TypeScript)")
    func earlyYears() {
        // Outcomes from `isCalendarDay` (holder-key.ts) and `isCalendarDate` (types.ts), run in node.
        let cases: [(String, holderKey: Bool, licence: Bool)] = [
            ("0000-01-01", false, true),
            ("0050-02-29", false, false),
            ("0099-12-31", false, true),
            ("0100-01-01", true, true),
            ("0104-02-29", true, true),
            ("9999-12-31", true, true),
            ("2026-02-29", false, false),
            ("2024-02-29", true, true),
            ("2026-1-01", false, false),
        ]
        for c in cases {
            #expect(KosovoCalendar.isHolderKeyDay(c.0) == c.holderKey, "\(c.0)")
            #expect(KosovoCalendar.isCalendarDate(c.0) == c.licence, "\(c.0)")
        }
    }

    @Test("A key record dated in year 0099 is not a key record")
    func recordDate() {
        let key = SoftwareSigningKey().publicKeyText
        func record(_ date: String) -> JSONValue {
            [
                "@context": "urn:tar:eip155.31337:5fbdb2315678afecb367f032d93f642f64180aa3",
                "@type": .string(holderKeyType),
                "licence": .string(NumberHoldingTests.oik1),
                "algorithm": .string(holderKeyAlgorithm),
                "publicKey": .string(key),
                "stage": "phone",
                "date": .string(date),
            ]
        }
        #expect(HolderKeyPayload(validating: record("2026-11-25")) != nil)
        #expect(HolderKeyPayload(validating: record("0099-11-25")) == nil)
        #expect(HolderKeyPayload(validating: record("0000-01-01")) == nil)
        #expect(HolderLetter.daysSince("0099-11-25", now: parseInstant("2026-11-25T12:00:00Z")) == nil)
    }
}
