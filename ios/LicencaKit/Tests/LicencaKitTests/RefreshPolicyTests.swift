import Foundation
import Testing
@testable import LicencaKit

@Suite("Holder refresh policy")
struct RefreshPolicyTests {
    static let hour: TimeInterval = 3600
    static let day: TimeInterval = 24 * hour

    static func licence(validFrom: String = "2024-01-01", validUntil: String = "2026-11-25", status: LicenceStatus = .active) -> LicencePayload {
        let value: JSONValue = [
            "@context": "urn:tar:eip155.31337:e7f1725e7734ce288f8367e1bb143e90bb3f0512", "@type": "NursingLicence",
            "licenceNumber": "OIK-100001", "holderName": "Arbër Çollaku", "profession": "nurse", "status": .string(status.rawValue),
            "validFrom": .string(validFrom), "validUntil": .string(validUntil), "event": ["type": "issued", "date": "2024-01-01T09:00:00Z"],
        ]
        return LicencePayload(validating: value)!
    }

    static func stored(_ verdict: Verdict = .valid, lastChecked: Date, licence: LicencePayload = licence(), version: Int = 1) -> StoredLicence {
        StoredLicence(tarId: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", version: version, licence: licence,
                      lastVerdict: verdict, lastChecked: lastChecked, lastChanged: lastChecked)
    }

    static func result(_ verdict: Verdict, version: Int, licence: LicencePayload?, at: Date) -> VerificationResult {
        var r = VerificationResult(tarId: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", rpcURL: "x", checkedAt: at)
        r.verdict = verdict
        r.reason = verdict == .unverifiable ? .rpcUnreachable : .ok
        r.totalVersions = verdict == .unverifiable ? nil : version
        r.licence = licence
        return r
    }

    let now = parseInstant("2026-11-20T12:00:00Z")

    @Test("Background interval is 24 hours")
    func interval() {
        #expect(RefreshPolicy.backgroundInterval == 24 * 3600)
    }

    @Test("Check on open: never checked, or a minute old or more")
    func checkOnOpen() {
        #expect(RefreshPolicy.needsCheckOnOpen(lastChecked: nil, now: now))
        #expect(!RefreshPolicy.needsCheckOnOpen(lastChecked: now, now: now))
        #expect(!RefreshPolicy.needsCheckOnOpen(lastChecked: now - 59, now: now))
        #expect(RefreshPolicy.needsCheckOnOpen(lastChecked: now - 60, now: now))
        #expect(RefreshPolicy.needsCheckOnOpen(lastChecked: now - Self.day, now: now))
        #expect(RefreshPolicy.needsCheckOnOpen(lastChecked: now - 3 * Self.day, now: now))
        #expect(!RefreshPolicy.needsCheckOnOpen(lastChecked: now + 60, now: now), "clock skew of a minute is tolerated")
        #expect(RefreshPolicy.needsCheckOnOpen(lastChecked: now + Self.hour, now: now), "a clock that went back forces a check")
    }

    @Test("Fresh: the last verified verdict")
    func fresh() {
        #expect(RefreshPolicy.displayState(stored: Self.stored(lastChecked: now - Self.hour), now: now) == .verified(.valid))
        #expect(RefreshPolicy.displayState(stored: Self.stored(.suspended, lastChecked: now - Self.day), now: now) == .verified(.suspended))
        #expect(RefreshPolicy.displayState(stored: Self.stored(lastChecked: now - Self.hour), now: now).isValid)
    }

    @Test("Seven days without a successful check: not checked recently, never valid")
    func stale() {
        let exactly7 = Self.stored(lastChecked: now - 7 * Self.day)
        #expect(RefreshPolicy.displayState(stored: exactly7, now: now) == .verified(.valid))
        let over7 = Self.stored(lastChecked: now - 7 * Self.day - 1)
        #expect(RefreshPolicy.displayState(stored: over7, now: now) == .notCheckedRecently)
        #expect(!RefreshPolicy.displayState(stored: over7, now: now).isValid)
        #expect(RefreshPolicy.displayState(stored: Self.stored(.suspended, lastChecked: now - 30 * Self.day), now: now) == .notCheckedRecently)
        #expect(RefreshPolicy.displayState(stored: Self.stored(lastChecked: now), lastChecked: nil, now: now) == .notCheckedRecently)
        // A clock set back by a day: the last check lies in the future.
        #expect(RefreshPolicy.displayState(stored: Self.stored(lastChecked: now + Self.day), now: now) == .notCheckedRecently)
    }

    @Test("Final verdicts stay, however old")
    func final() {
        #expect(RefreshPolicy.displayState(stored: Self.stored(.revoked, lastChecked: now - 90 * Self.day), now: now) == .verified(.revoked))
        #expect(RefreshPolicy.displayState(stored: Self.stored(.withdrawn, lastChecked: now - 90 * Self.day), now: now) == .verified(.withdrawn))
    }

    @Test("Expired offline at Kosovo midnight, not UTC midnight")
    func offlineExpiry() {
        let l = Self.licence(validUntil: "2026-11-25") // CET, UTC+1
        let lastChecked = parseInstant("2026-11-22T10:00:00Z")
        let s = Self.stored(lastChecked: lastChecked, licence: l)
        #expect(RefreshPolicy.displayState(stored: s, now: parseInstant("2026-11-25T22:59:59Z")) == .verified(.valid))
        #expect(RefreshPolicy.displayState(stored: s, now: parseInstant("2026-11-25T23:00:00Z")) == .expired)
        // Expiry is shown even when the copy is stale (offline for weeks).
        let old = Self.stored(lastChecked: parseInstant("2026-10-01T10:00:00Z"), licence: l)
        #expect(RefreshPolicy.displayState(stored: old, now: parseInstant("2026-11-26T08:00:00Z")) == .expired)
        // Summer time (CEST, UTC+2).
        let summer = Self.stored(lastChecked: parseInstant("2025-09-29T10:00:00Z"), licence: Self.licence(validFrom: "2020-10-01", validUntil: "2025-09-30"))
        #expect(RefreshPolicy.displayState(stored: summer, now: parseInstant("2025-09-30T21:59:59Z")) == .verified(.valid))
        #expect(RefreshPolicy.displayState(stored: summer, now: parseInstant("2025-09-30T22:00:00Z")) == .expired)
        // Setting the clock back does not undo an expiry seen at the last check.
        let seen = Self.stored(.expired, lastChecked: parseInstant("2026-11-27T10:00:00Z"), licence: l)
        #expect(RefreshPolicy.displayState(stored: seen, now: parseInstant("2026-11-20T10:00:00Z")) == .expired)
        // A suspended licence stays suspended past its end date, as the verifier says.
        let suspended = Self.stored(.suspended, lastChecked: parseInstant("2026-11-25T10:00:00Z"), licence: Self.licence(validUntil: "2026-11-25", status: .suspended))
        #expect(RefreshPolicy.displayState(stored: suspended, now: parseInstant("2026-11-26T10:00:00Z")) == .verified(.suspended))
    }

    @Test("Not yet valid turns valid on its first day in Kosovo")
    func notYetValid() {
        let l = Self.licence(validFrom: "2026-02-02", validUntil: "2031-02-01")
        let s = Self.stored(.notYetValid, lastChecked: parseInstant("2026-02-01T20:00:00Z"), licence: l)
        #expect(RefreshPolicy.displayState(stored: s, now: parseInstant("2026-02-01T22:59:59Z")) == .verified(.notYetValid))
        #expect(RefreshPolicy.displayState(stored: s, now: parseInstant("2026-02-01T23:00:00Z")) == .verified(.valid))
    }

    @Test("Change detection: new version or different verdict")
    func changes() {
        let s = Self.stored(lastChecked: now - Self.day, version: 2)
        let l = Self.licence()
        #expect(!RefreshPolicy.didChange(old: s, new: Self.result(.valid, version: 2, licence: l, at: now)))
        #expect(RefreshPolicy.didChange(old: s, new: Self.result(.valid, version: 3, licence: l, at: now)), "renewal")
        #expect(RefreshPolicy.didChange(old: s, new: Self.result(.suspended, version: 3, licence: Self.licence(status: .suspended), at: now)), "suspension")
        #expect(RefreshPolicy.didChange(old: s, new: Self.result(.revoked, version: 3, licence: Self.licence(status: .revoked), at: now)), "revocation")
        #expect(RefreshPolicy.didChange(old: s, new: Self.result(.withdrawn, version: 2, licence: nil, at: now)), "withdrawal")
        #expect(RefreshPolicy.didChange(old: s, new: Self.result(.expired, version: 2, licence: l, at: now)), "expiry")
        #expect(!RefreshPolicy.didChange(old: s, new: Self.result(.unverifiable, version: 0, licence: nil, at: now)), "offline is not a change")
        #expect(!RefreshPolicy.didChange(old: s, new: Self.result(.tampered, version: 2, licence: nil, at: now)), "a failed check is not a change")
    }

    @Test("Stored copy: created only from a conclusive result, replaced on change, kept on failure")
    func storedLicence() {
        let l = Self.licence()
        #expect(StoredLicence(result: Self.result(.tampered, version: 1, licence: nil, at: now)) == nil)
        #expect(StoredLicence(result: Self.result(.unverifiable, version: 1, licence: nil, at: now)) == nil)
        let first = StoredLicence(result: Self.result(.valid, version: 1, licence: l, at: now))!
        #expect(first.lastChecked == now && first.lastChanged == now && first.version == 1)

        let later = now + Self.day
        let same = first.updated(with: Self.result(.valid, version: 1, licence: l, at: later))
        #expect(!same.changed)
        #expect(same.licence.lastChecked == later && same.licence.lastChanged == now)

        let failed = first.updated(with: Self.result(.unverifiable, version: 0, licence: nil, at: later))
        #expect(!failed.changed)
        #expect(failed.licence == first, "a failed check changes nothing, lastChecked included")

        let revoked = Self.licence(status: .revoked)
        let changed = first.updated(with: Self.result(.revoked, version: 2, licence: revoked, at: later))
        #expect(changed.changed)
        #expect(changed.licence.licence == revoked && changed.licence.version == 2 && changed.licence.lastChanged == later)

        let withdrawn = first.updated(with: Self.result(.withdrawn, version: 1, licence: nil, at: later))
        #expect(withdrawn.changed)
        #expect(withdrawn.licence.licence == l, "the holder keeps the last verified copy")
        #expect(withdrawn.licence.lastVerdict == .withdrawn)
    }

    @Test("StoredLicence survives Codable round-trip")
    func codable() throws {
        let s = Self.stored(lastChecked: now)
        let data = try JSONEncoder().encode(s)
        #expect(try JSONDecoder().decode(StoredLicence.self, from: data) == s)
    }
}
