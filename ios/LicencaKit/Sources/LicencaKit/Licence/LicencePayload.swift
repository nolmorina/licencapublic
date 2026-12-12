import Foundation

/// The licence payload and its rules. Port of the relevant parts of `src/lib/licence/types.ts`.

public enum LicenceStatus: String, Sendable, Hashable, Codable, CaseIterable {
    case active, suspended, revoked
}

public enum LicenceEventType: String, Sendable, Hashable, Codable, CaseIterable {
    case issued, renewed, amended, suspended, reinstated, revoked
}

/// Reason categories. Deliberately coarse: the decision itself stays in the Chamber's files.
public enum LicenceReason: String, Sendable, Hashable, Codable, CaseIterable {
    case disciplinaryDecision = "disciplinary_decision"
    case administrative
    case holderRequest = "holder_request"
    case issuedInError = "issued_in_error"
    case correction
}

/// The last event recorded on a licence.
public struct LicenceEvent: Sendable, Hashable, Codable {
    public let type: LicenceEventType
    /// When the Chamber recorded the event, UTC to the second: "2026-11-25T09:49:01Z".
    public let date: String
    public let reason: LicenceReason?
}

/// A licence as stored in its TAR, verified and well formed.
///
/// Only `LicencePayload(validating:)` makes one from data, and it applies every rule of the
/// TypeScript `licencePayloadSchema` (a strict object: unknown members make it not a licence; the
/// number prefix, profession and specialty agree with the `@type`).
public struct LicencePayload: Sendable, Hashable, Codable {
    /// The TAR id of the issuer's profile.
    public let context: String
    public let type: LicenceType
    /// "OIK-100001" or "OMK-100001".
    public let licenceNumber: String
    public let holderName: String
    public let profession: Profession
    /// Only on a specialist doctor's licence, and required there.
    public let specialty: Specialty?
    public let status: LicenceStatus
    /// First day of validity, "yyyy-mm-dd", a day in Kosovo.
    public let validFrom: String
    /// Last day of validity, "yyyy-mm-dd", a day in Kosovo.
    public let validUntil: String
    public let event: LicenceEvent

    enum CodingKeys: String, CodingKey {
        case context = "@context"
        case type = "@type"
        case licenceNumber, holderName, profession, specialty, status, validFrom, validUntil, event
    }

    /// The issuer whose licences have this `@type`.
    public var issuer: IssuerID { Issuer.issuer(ofType: type) }

    /// Validates `value` as the TypeScript `licencePayloadSchema.safeParse` does. Nil when it is not
    /// a licence.
    public init?(validating value: JSONValue?) {
        guard case .object(let o)? = value else { return nil }
        let allowed = ["@context", "@type", "licenceNumber", "holderName", "profession", "specialty", "status", "validFrom", "validUntil", "event"]
        guard o.members.allSatisfy({ m in allowed.contains { exactlyEqual($0, m.key) } }) else { return nil }
        guard let context = o["@context"]?.stringValue,
              let type = exactCase(LicenceType.self, o["@type"]),
              let number = o["licenceNumber"]?.stringValue, Issuer.isLicenceNumber(number),
              let name = o["holderName"]?.stringValue, Self.isStoredName(name),
              let profession = exactCase(Profession.self, o["profession"]),
              let status = exactCase(LicenceStatus.self, o["status"]),
              let from = o["validFrom"]?.stringValue, KosovoCalendar.isCalendarDate(from),
              let until = o["validUntil"]?.stringValue, KosovoCalendar.isCalendarDate(until),
              let event = Self.event(o["event"])
        else { return nil }
        var specialty: Specialty?
        if let raw = o["specialty"] {
            guard let s = exactCase(Specialty.self, raw) else { return nil }
            specialty = s
        }
        let issuer = Issuer.issuer(ofType: type)
        guard Self.consistencyProblems(issuer: issuer, number: number, profession: profession, specialty: specialty).isEmpty else { return nil }
        self.context = context
        self.type = type
        self.licenceNumber = number
        self.holderName = name
        self.profession = profession
        self.specialty = specialty
        self.status = status
        self.validFrom = from
        self.validUntil = until
        self.event = event
    }

    private static func event(_ value: JSONValue?) -> LicenceEvent? {
        guard case .object(let o)? = value else { return nil }
        guard o.members.allSatisfy({ m in ["type", "date", "reason"].contains { exactlyEqual($0, m.key) } }) else { return nil }
        guard let type = exactCase(LicenceEventType.self, o["type"]),
              let date = o["date"]?.stringValue, isISOInstant(date) else { return nil }
        var reason: LicenceReason?
        if let raw = o["reason"] {
            guard let r = exactCase(LicenceReason.self, raw) else { return nil }
            reason = r
        }
        return LicenceEvent(type: type, date: date, reason: reason)
    }

    /// `licenceConsistency` of profile.ts: the problems, by field; empty when consistent.
    static func consistencyProblems(issuer: IssuerID, number: String, profession: Profession, specialty: Specialty?) -> [String] {
        var problems: [String] = []
        let spec = issuer.issuer
        if Issuer.issuer(ofNumber: number) != issuer { problems.append("licenceNumber") }
        if !spec.professions.contains(profession) { problems.append("profession") }
        let needs = spec.specialistProfession != nil && profession == spec.specialistProfession
        if needs && specialty == nil { problems.append("specialty") }
        if !needs && specialty != nil { problems.append("specialty") }
        if let specialty, !spec.specialties.contains(specialty) { problems.append("specialty") }
        return problems
    }

    /// The stored-name rule: 3 to 80 UTF-16 units, `/^[\p{L}][\p{L}\p{M} .'’-]*$/u`, and already
    /// tidy (no leading, trailing or doubled spaces).
    static func isStoredName(_ s: String) -> Bool {
        let length = s.utf16.count
        guard length >= 3, length <= 80 else { return false }
        var first = true
        var previousWasSpace = false
        for scalar in s.unicodeScalars {
            let letter = isLetter(scalar)
            if first {
                guard letter else { return false }
                first = false
                continue
            }
            let isSpace = scalar == " "
            guard letter || isMark(scalar) || isSpace || ".'’-".unicodeScalars.contains(scalar) else { return false }
            if isSpace && previousWasSpace { return false }
            previousWasSpace = isSpace
        }
        return !previousWasSpace
    }

    private static func isLetter(_ s: Unicode.Scalar) -> Bool {
        switch s.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: true
        default: false
        }
    }

    private static func isMark(_ s: Unicode.Scalar) -> Bool {
        switch s.properties.generalCategory {
        case .nonspacingMark, .spacingMark, .enclosingMark: true
        default: false
        }
    }

    /// `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/`.
    static func isISOInstant(_ s: String) -> Bool {
        let pattern = Array("dddd-dd-ddTdd:dd:ddZ".unicodeScalars)
        let scalars = Array(s.unicodeScalars)
        guard scalars.count == pattern.count else { return false }
        for (c, p) in zip(scalars, pattern) {
            if p == "d" { guard ("0"..."9").contains(c) else { return false } } else if c != p { return false }
        }
        return true
    }

    /// The payload as JSON, members named as in the TAR.
    public var jsonValue: JSONValue {
        var o = JSONObject()
        o["@context"] = .string(context)
        o["@type"] = .string(type.rawValue)
        o["licenceNumber"] = .string(licenceNumber)
        o["holderName"] = .string(holderName)
        o["profession"] = .string(profession.rawValue)
        if let specialty { o["specialty"] = .string(specialty.rawValue) }
        o["status"] = .string(status.rawValue)
        o["validFrom"] = .string(validFrom)
        o["validUntil"] = .string(validUntil)
        var e = JSONObject()
        e["type"] = .string(event.type.rawValue)
        e["date"] = .string(event.date)
        if let r = event.reason { e["reason"] = .string(r.rawValue) }
        o["event"] = .object(e)
        return .object(o)
    }

    /// Its validity has not started on `now`'s day in Kosovo.
    public func isNotYetValid(at now: Date) -> Bool {
        validFrom > KosovoCalendar.today(now)
    }

    /// Its last day of validity is before `now`'s day in Kosovo.
    public func isExpired(at now: Date) -> Bool {
        validUntil < KosovoCalendar.today(now)
    }
}

/// Days as Kosovo counts them: a licence's validity begins and ends at midnight in Europe/Belgrade.
public enum KosovoCalendar {
    public static let timeZone = TimeZone(identifier: "Europe/Belgrade")!

    /// `todayDate`: the date in Kosovo at `now`, "yyyy-mm-dd".
    public static func today(_ now: Date) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let c = cal.dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// `/^\d{4}-\d{2}-\d{2}$/` and a real day of the proleptic Gregorian calendar.
    public static func isCalendarDate(_ s: String) -> Bool {
        let scalars = Array(s.unicodeScalars)
        guard scalars.count == 10, scalars[4] == "-", scalars[7] == "-" else { return false }
        for (i, c) in scalars.enumerated() where i != 4 && i != 7 {
            guard ("0"..."9").contains(c) else { return false }
        }
        let num = { (r: Range<Int>) in scalars[r].reduce(0) { $0 * 10 + Int($1.value - 48) } }
        let y = num(0..<4), m = num(5..<7), d = num(8..<10)
        guard (1...12).contains(m), d >= 1 else { return false }
        let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)
        let days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
        return d <= days
    }

    /// `isCalendarDay` in `holder-key.ts`: a calendar date as above, but in year 0100 or later.
    /// That check builds the day with `Date.UTC`, which reads years 0 to 99 as 1900 to 1999, so it
    /// rejects "0000-01-01" to "0099-12-31"; this rejects them too. (A licence's dates use
    /// `isCalendarDate`, whose TypeScript twin in `types.ts` parses an ISO string and accepts them.)
    public static func isHolderKeyDay(_ s: String) -> Bool {
        guard isCalendarDate(s) else { return false }
        let year = s.unicodeScalars.prefix(4).reduce(0) { $0 * 10 + Int($1.value - 48) }
        return year >= 100
    }
}
